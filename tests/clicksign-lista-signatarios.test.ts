import { afterAll, describe, expect, it } from "vitest";
import { setClicksignHttpForTests, type ClicksignConn } from "@/lib/clicksign/http";
import { findSigners } from "@/lib/clicksign/steps";

/**
 * Listagem de signatários (revisão de 22/10/2026): SÓ uma resposta íntegra e COMPLETA prova que o
 * e-mail não tem cadastro. Tudo o mais é inconclusivo — nunca "lista vazia" (o passo criaria de novo
 * um cadastro que uma tentativa anterior pode ter feito e perdido a resposta).
 * Sem banco e sem rede: o HTTP é trocado por respostas fixas.
 */

const conn: ClicksignConn = { id: "conn", ownerId: "owner", environment: "sandbox", token: "tok", publicId: "pub", accountKey: null };
const BASE = "/api/v3/envelopes/env-1/signers";
const EMAIL = "ibugia08@teste.b2c.local";
const sig = (id: string, email: string, name = "Representante Fictício da Agência") => ({ id, type: "signers", attributes: { email, name } });

/** Responde por caminho (pathname+search); registra os caminhos pedidos. */
function servidor(paginas: Record<string, string | object>) {
  const pedidos: string[] = [];
  setClicksignHttpForTests(async (url: string) => {
    const u = new URL(url);
    const p = u.pathname + u.search;
    pedidos.push(p);
    const b = paginas[p];
    if (b === undefined) return new Response(JSON.stringify({ errors: [{ detail: "sem página" }] }), { status: 404 });
    return new Response(typeof b === "string" ? b : JSON.stringify(b), { status: 200, headers: { "content-type": "application/vnd.api+json" } });
  });
  return pedidos;
}
const listar = () => findSigners(conn, "env-1", EMAIL);

afterAll(() => setClicksignHttpForTests(null));

describe("listagem inconclusiva NÃO vira ausência", () => {
  const casos: [string, string | object, string][] = [
    ["200 com JSON ilegível", "<html>gateway</html>", "BODY_UNREADABLE"],
    ["200 vazio", "", "BODY_UNREADABLE"],
    ["{}", {}, "DATA_MISSING"],
    ["data: null", { data: null }, "DATA_NULL"],
    ["data objeto", { data: { id: "x", type: "signers", attributes: { email: EMAIL, name: "A B" } } }, "DATA_NOT_ARRAY"],
    ["corpo array", [], "BODY_NOT_OBJECT"],
    ["errors num 200", { data: [], errors: [{ detail: "parcial" }] }, "BODY_HAS_ERRORS"],
    ["entrada sem id", { data: [{ type: "signers", attributes: { email: EMAIL, name: "A B" } }] }, "ENTRY_WITHOUT_ID"],
    ["entrada com id vazio", { data: [{ id: " ", type: "signers", attributes: { email: EMAIL, name: "A B" } }] }, "ENTRY_WITHOUT_ID"],
    ["entrada sem e-mail", { data: [{ id: "s1", type: "signers", attributes: { name: "A B" } }] }, "ENTRY_WITHOUT_EMAIL"],
    ["entrada sem atributos", { data: [{ id: "s1", type: "signers" }] }, "ENTRY_WITHOUT_EMAIL"],
    ["entrada sem nome", { data: [{ id: "s1", type: "signers", attributes: { email: EMAIL } }] }, "ENTRY_WITHOUT_NAME"],
    ["entrada de outro tipo", { data: [{ id: "s1", type: "documents", attributes: { email: EMAIL, name: "A B" } }] }, "ENTRY_WRONG_TYPE"],
    ["id repetido", { data: [sig("s1", "a@x.com"), sig("s1", "b@x.com")] }, "ENTRY_REPEATED"],
    ["total declarado maior que o lido (sem próxima página)", { data: [sig("s1", "a@x.com")], meta: { record_count: 2 } }, "INCOMPLETE_LISTING"],
    ["total declarado inválido", { data: [], meta: { record_count: "2" } }, "RECORD_COUNT_INVALID"],
    ["próxima página de outro recurso", { data: [sig("s1", "a@x.com")], links: { next: "https://sandbox.clicksign.com/api/v3/envelopes/OUTRO/signers?page[number]=2" } }, "PAGINATION_NEXT_INVALID"],
    ["próxima página sem parâmetros", { data: [sig("s1", "a@x.com")], links: { next: `https://sandbox.clicksign.com${BASE}` } }, "PAGINATION_NEXT_INVALID"],
  ];
  for (const [nome, corpo, motivo] of casos) {
    it(nome, async () => {
      servidor({ [BASE]: corpo });
      expect(await listar()).toEqual({ ok: false, reason: motivo });
    });
  }

  it("paginação: página seguinte que não existe (erro HTTP) sai como erro, não como lista", async () => {
    servidor({ [BASE]: { data: [sig("s1", "a@x.com")], links: { next: `${BASE}?page[number]=2` }, meta: { record_count: 2 } } });
    await expect(listar()).rejects.toMatchObject({ code: "CLICKSIGN_NOT_FOUND" });
  });

  it("paginação: total muda entre páginas → inconclusiva", async () => {
    servidor({
      [BASE]: { data: [sig("s1", "a@x.com")], links: { next: `${BASE}?page[number]=2` }, meta: { record_count: 2 } },
      [`${BASE}?page[number]=2`]: { data: [sig("s2", "b@x.com")], links: { next: null }, meta: { record_count: 3 } },
    });
    expect(await listar()).toEqual({ ok: false, reason: "RECORD_COUNT_INVALID" });
  });

  it("paginação: laço entre páginas → inconclusiva", async () => {
    servidor({
      [BASE]: { data: [], links: { next: `${BASE}?page[number]=2` } },
      [`${BASE}?page[number]=2`]: { data: [], links: { next: `${BASE}?page[number]=2` } },
    });
    expect(await listar()).toEqual({ ok: false, reason: "PAGINATION_LOOP" });
  });

  it("paginação: páginas demais → inconclusiva", async () => {
    const paginas: Record<string, object> = {};
    for (let n = 1; n <= 25; n++) paginas[n === 1 ? BASE : `${BASE}?page[number]=${n}`] = { data: [], links: { next: `${BASE}?page[number]=${n + 1}` } };
    servidor(paginas);
    expect(await listar()).toEqual({ ok: false, reason: "PAGINATION_TOO_LONG" });
  });
});

describe("listagem íntegra e completa", () => {
  it("vazia: prova a ausência", async () => {
    servidor({ [BASE]: { data: [] } });
    expect(await listar()).toEqual({ ok: true, signers: [] });
  });

  it("com outros e-mails e total conferido: ausência provada", async () => {
    servidor({ [BASE]: { data: [sig("s1", "outro@teste.b2c.local")], links: { next: null }, meta: { record_count: 1 } } });
    expect(await listar()).toEqual({ ok: true, signers: [] });
  });

  it("paginada: segue as páginas do MESMO recurso e acha o cadastro na 2ª (e-mail sem diferenciar maiúsculas)", async () => {
    const pedidos = servidor({
      [BASE]: { data: [sig("s1", "outro@teste.b2c.local")], links: { next: `https://sandbox.clicksign.com${BASE}?page[number]=2&page[size]=1` }, meta: { record_count: 2 } },
      [`${BASE}?page[number]=2&page[size]=1`]: { data: [sig("s2", EMAIL.toUpperCase())], links: { next: null }, meta: { record_count: 2 } },
    });
    expect(await listar()).toEqual({ ok: true, signers: [{ id: "s2", name: "Representante Fictício da Agência" }] });
    expect(pedidos).toEqual([BASE, `${BASE}?page[number]=2&page[size]=1`]);
  });

  it("vários com o mesmo e-mail: devolve todos (quem chama recusa)", async () => {
    servidor({ [BASE]: { data: [sig("s1", EMAIL), sig("s2", EMAIL, "Outro Nome")] } });
    expect(await listar()).toEqual({ ok: true, signers: [{ id: "s1", name: "Representante Fictício da Agência" }, { id: "s2", name: "Outro Nome" }] });
  });
});
