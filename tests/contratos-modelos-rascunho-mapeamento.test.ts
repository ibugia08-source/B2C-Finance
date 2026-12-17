import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * MAPEAMENTO SALVO NO RASCUNHO E RECARREGADO (31/10/2026) — banco de testes local, DOCX sintéticos.
 * Falha vista em produção: "Salvar mapeamento" grava em ContractTemplateVersion (rascunho), mas o detalhe do
 * modelo lia ContractTemplate.variables; ao recarregar voltava "Nome fantasia". Pior: o editor de
 * Versões do modelo guardava o snapshot do 1º render e "Salvar e publicar" reenviaria o mapeamento antigo.
 * Cobre: recarregar mostra o rascunho; os dois editores na mesma tela não se desfazem; publicar leva o
 * mapeamento salvo; publicada/histórico intactos; rascunho com outro arquivo continua recusado no editor.
 */

const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  const tryPermission = async (p: string) => (sessao.viewer && hasPermission(sessao.viewer, p) ? sessao.viewer : null);
  return {
    can: (v: any, p: string) => !!v && hasPermission(v, p),
    tryPermission,
    requirePermission: async (p: string) => {
      const v = await tryPermission(p);
      if (!v) throw new Error("NEXT_REDIRECT /acesso-restrito");
      return v;
    },
    getViewer: async () => sessao.viewer,
    requirePagePermission: async () => sessao.viewer,
    NO_PERMISSION: { ok: false, error: "Você não tem permissão para esta ação — fale com o administrador." },
  };
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
// Gancho na auditoria do rascunho: permite outra escrita "entrar" no meio da gravação de A.
const gancho = vi.hoisted(() => ({ duranteAuditoria: null as null | (() => Promise<unknown>) }));
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      const f = gancho.duranteAuditoria;
      if (f && a[1] === "ContractTemplateVersion") {
        gancho.duranteAuditoria = null;
        await f();
      }
      return real.auditUpdate(...a);
    },
  };
});

import { readFileSync } from "fs";
import { createHash, randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, limparArquivos } from "./support/contracts";
import { createContractTemplate, updateTemplateVariables } from "@/lib/actions/contract-templates";
import { createDraftFromPublished, createTemplateVersion, publishTemplateVersion, updateTemplateVersionDraft, RASCUNHO_MUDOU } from "@/lib/contracts/template-versions";
import { variaveisDoEditor, mudouNoServidor } from "@/app/contratos/[id]/variaveis-do-editor";
import { effectiveField } from "@/lib/contracts/fields";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let A: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });
const admin = (o: TestOwner) => ({ id: o.id, name: "Admin", email: o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] });

const TEXTO = ["CONTRATANTE: {{Nome da empresa}}, CNPJ {{CNPJ}}.", "Fica eleito o foro da {{Foro}}."];
const OUTRO = ["CONTRATANTE: {{Nome da empresa}}, CNPJ {{CNPJ}}, e-mail {{E-mail}}.", "Fica eleito o foro da {{Foro}}."];
const FORO = "Comarca de Cidade Fictícia Ômega/PI";

function form(buf: Buffer) {
  const fd = new FormData();
  fd.set("file", new File([new Uint8Array(buf)], "modelo-ficticio.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
  fd.set("name", `Modelo rascunho ${randomBytes(2).toString("hex")}`);
  fd.set("expectedFileHash", sha(buf));
  return fd;
}
const ler = (id: string) => runWithoutScope(async () => ({
  t: await prisma.contractTemplate.findUniqueOrThrow({ where: { id } }),
  v: await prisma.contractTemplateVersion.findMany({ where: { templateId: id }, orderBy: { version: "asc" } }),
}));
/** O que a página entrega ao editor de mapeamento depois de recarregar (mesma regra do page.tsx). */
const telaRecarregada = async (id: string) => {
  const { t, v } = await ler(id);
  return variaveisDoEditor(t.variables, v.find((x) => x.status === "DRAFT")?.variables);
};
/** Linhas do editor de mapeamento como o componente monta (campo efetivo). */
const linhas = (vars: any[]) => vars.map((v) => ({ ...v, clientField: effectiveField(v) }));
const salvarMapeamento = (id: string, rows: any[]) => {
  const fd = new FormData();
  fd.set("id", id);
  fd.set("variables", JSON.stringify(rows));
  return asOwner(A, () => updateTemplateVariables(fd));
};
const campo = (vars: any[], nome: string) => effectiveField(vars.find((v) => v.rawName === nome));
const razaoSocial = (rows: any[]) => rows.map((r) => (r.rawName === "Nome da empresa" ? { ...r, clientField: "client.legalName" } : r));

beforeAll(async () => {
  A = await createOwner();
  sessao.viewer = admin(A);
});
afterAll(async () => {
  sessao.viewer = null;
  await destroyOwner(A);
  await limparArquivos();
});

describe("mapeamento do rascunho: salvar, recarregar e publicar", () => {
  it("modelo novo (só rascunho v1): Razão social salva continua após recarregar; publicar leva o mapeamento", async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const antes = await telaRecarregada(r.id);
    expect(campo(antes, "Nome da empresa")).not.toBe("client.legalName");

    const s = await salvarMapeamento(r.id, razaoSocial(linhas(antes)));
    expect(s).toMatchObject({ ok: true, warning: expect.stringMatching(/Salvo no rascunho v1/) });
    // O registro do modelo NÃO muda antes de publicar (por desenho); a tela lia dele — era o defeito.
    const { t } = await ler(r.id);
    expect(campo(t.variables as any[], "Nome da empresa")).not.toBe("client.legalName");
    // Agora a tela recarregada mostra o rascunho.
    expect(campo(await telaRecarregada(r.id), "Nome da empresa")).toBe("client.legalName");

    // Versões do modelo define o foro no MESMO rascunho; depois o editor de mapeamento salva de novo.
    const draftId = (await ler(r.id)).v[0].id;
    const comForo = (await telaRecarregada(r.id)).map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: FORO } : v));
    expect((await asOwner(A, () => updateTemplateVersionDraft(draftId, { variables: comForo }, actor(A)))).ok).toBe(true);
    const tela2 = await telaRecarregada(r.id);
    expect((await salvarMapeamento(r.id, linhas(tela2))).ok).toBe(true);
    const depois = await telaRecarregada(r.id);
    expect(depois.find((v) => v.rawName === "Foro")?.fixedValue).toBe(FORO); // não apagou o texto fixo
    expect(campo(depois, "Nome da empresa")).toBe("client.legalName");

    // "Salvar e publicar" com o estado que o editor de Versões tem após sincronizar com o servidor.
    const pub = await asOwner(A, () => updateTemplateVersionDraft(draftId, { variables: depois }, actor(A)));
    expect(pub.ok).toBe(true);
    expect((await asOwner(A, () => publishTemplateVersion(draftId, actor(A)))).ok).toBe(true);
    const fim = await ler(r.id);
    expect(fim.t.status).toBe("ACTIVE");
    expect(campo(fim.t.variables as any[], "Nome da empresa")).toBe("client.legalName");
    expect(campo(fim.v[0].variables as any[], "Nome da empresa")).toBe("client.legalName");
    // Sem rascunho, a tela mostra o publicado (= modelo).
    expect(campo(await telaRecarregada(r.id), "Nome da empresa")).toBe("client.legalName");
  });

  it("dois editores na mesma tela: o snapshot antigo é detectado e trocado pelo gravado (sem desfazer)", async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const snapshotVersoes = await telaRecarregada(r.id); // estado do 1º render de Versões do modelo
    expect((await salvarMapeamento(r.id, razaoSocial(linhas(snapshotVersoes)))).ok).toBe(true);
    const props = (await ler(r.id)).v[0].variables; // props novas após a revalidação
    // A regra dos componentes: props diferentes do que originou o estado → o estado passa a ser o gravado.
    expect(mudouNoServidor(snapshotVersoes, props)).toBe(true);
    expect(mudouNoServidor(props, JSON.parse(JSON.stringify(props)))).toBe(false); // mesma gravação: nada muda
    // Contraprova do risco: reenviar o snapshot antigo desfaria o mapeamento (é o que o sincronismo evita).
    const draftId = (await ler(r.id)).v[0].id;
    expect((await asOwner(A, () => updateTemplateVersionDraft(draftId, { variables: snapshotVersoes }, actor(A)))).ok).toBe(true);
    expect(campo(await telaRecarregada(r.id), "Nome da empresa")).not.toBe("client.legalName");
  });

  it("modelo publicado: ajuste vai para rascunho novo; publicada, modelo e histórico intactos até publicar", async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const foro = (await ler(r.id)).v[0].variables as any[];
    await asOwner(A, () => updateTemplateVersionDraft(r.versionId, { variables: foro.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: FORO } : v)) }, actor(A)));
    expect((await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)))).ok).toBe(true);
    const foto = await ler(r.id);

    const t = foto.t;
    expect((await asOwner(A, () => createDraftFromPublished({ template: t, actor: actor(A) }))).ok).toBe(true);
    const s = await salvarMapeamento(r.id, razaoSocial(linhas(await telaRecarregada(r.id))));
    expect(s).toMatchObject({ ok: true, warning: expect.stringMatching(/Salvo no rascunho v2/) });
    expect(campo(await telaRecarregada(r.id), "Nome da empresa")).toBe("client.legalName");
    const meio = await ler(r.id);
    expect(meio.t).toEqual(foto.t); // modelo (o que gera hoje) intacto
    expect(meio.v[0]).toEqual(foto.v[0]); // v1 publicada intacta
    expect(meio.v[1].status).toBe("DRAFT");
    expect((meio.v[1].variables as any[]).find((v) => v.rawName === "Foro").fixedValue).toBe(FORO); // herdado da publicada

    expect((await asOwner(A, () => publishTemplateVersion(meio.v[1].id, actor(A)))).ok).toBe(true);
    const fim = await ler(r.id);
    expect(fim.v.map((v) => [v.version, v.status])).toEqual([[1, "ARCHIVED"], [2, "PUBLISHED"]]);
    expect(fim.v[0].variables).toEqual(foto.v[0].variables); // histórico da v1 preservado
    expect(campo(fim.t.variables as any[], "Nome da empresa")).toBe("client.legalName");
  });

  it("rascunho com OUTRO arquivo (tokens diferentes da publicada): editor mostra o modelo e salvar é recusado sem gravar", async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const foro = (await ler(r.id)).v[0].variables as any[];
    await asOwner(A, () => updateTemplateVersionDraft(r.versionId, { variables: foro.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: FORO } : v)) }, actor(A)));
    expect((await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)))).ok).toBe(true);
    const t = (await ler(r.id)).t;
    const c = await asOwner(A, () => createTemplateVersion({ template: t, buffer: docx(OUTRO), fileName: "outro.docx", actor: actor(A) }));
    if (!c.ok) throw new Error(c.error);
    const foto = await ler(r.id);

    const tela = await telaRecarregada(r.id);
    expect(tela.map((v) => v.rawName).sort()).toEqual((foto.t.variables as any[]).map((v) => v.rawName).sort());
    const s = await salvarMapeamento(r.id, razaoSocial(linhas(tela)));
    expect(s).toMatchObject({ ok: false, error: expect.stringMatching(/rascunho v2 tem outro arquivo/) });
    expect(await ler(r.id)).toEqual(foto);
  });

  // Os editores montados (payloads, revalidação, corrida) estão em contratos-modelos-dois-editores-tela.test.ts.
  it("fonte: a página entrega ao editor o rascunho (regra testada acima) e o updatedAt dele", () => {
    const pagina = readFileSync("src/app/contratos/[id]/page.tsx", "utf8");
    expect(pagina).toMatch(/const variables = variaveisDoEditor\(template\.variables, rascunho\?\.variables\)/);
    expect(pagina).toMatch(/draftUpdatedAt=\{rascunho\?\.updatedAt\.toISOString\(\) \?\? ""\}/);
    expect(pagina).toMatch(/updatedAt: v\.updatedAt\.toISOString\(\)/);
  });
});

describe("salvar/publicar com a tela desatualizada (dois editores, duas abas, cliques em sequência)", () => {
  const publicado = async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const foro = (await ler(r.id)).v[0].variables as any[];
    await asOwner(A, () => updateTemplateVersionDraft(r.versionId, { variables: foro.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: FORO } : v)) }, actor(A)));
    expect((await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)))).ok).toBe(true);
    const t = (await ler(r.id)).t;
    expect((await asOwner(A, () => createDraftFromPublished({ template: t, actor: actor(A) }))).ok).toBe(true);
    return r.id;
  };
  const mapear = (id: string, rows: any[], esperado: string) => {
    const fd = new FormData();
    fd.set("id", id);
    fd.set("variables", JSON.stringify(rows));
    fd.set("expectedDraftUpdatedAt", esperado);
    return asOwner(A, () => updateTemplateVariables(fd));
  };

  it("corrida da produção: mapeamento salvo e depois Salvar e publicar com o snapshot antigo → publicação recusada, nada publicado", async () => {
    const id = await publicado();
    const carga = await ler(id); // o que as duas partes da tela receberam
    const rascunho = carga.v[1];
    const t0 = rascunho.updatedAt.toISOString();
    const tela = await telaRecarregada(id);
    expect((await mapear(id, razaoSocial(linhas(tela)), t0)).ok).toBe(true);
    // Versões do modelo ainda com o snapshot e o updatedAt da carga.
    const salvo = await asOwner(A, () => updateTemplateVersionDraft(rascunho.id, { variables: rascunho.variables as any }, actor(A), { expectedUpdatedAt: t0 }));
    expect(salvo).toMatchObject({ ok: false, code: "DRAFT_CHANGED", error: RASCUNHO_MUDOU });
    const pub = await asOwner(A, () => publishTemplateVersion(rascunho.id, actor(A), { expectedUpdatedAt: t0 }));
    expect(pub).toMatchObject({ ok: false, code: "DRAFT_CHANGED" });
    const fim = await ler(id);
    expect(fim.v.map((v) => [v.version, v.status])).toEqual([[1, "PUBLISHED"], [2, "DRAFT"]]); // v1 não foi arquivada
    expect(fim.t).toEqual(carga.t);
    expect(campo(fim.v[1].variables as any[], "Nome da empresa")).toBe("client.legalName"); // mapeamento não desfeito
  });

  it("ordem inversa: Versões salva primeiro; o mapeamento com o updatedAt antigo é recusado sem gravar", async () => {
    const id = await publicado();
    const rascunho = (await ler(id)).v[1];
    const t0 = rascunho.updatedAt.toISOString();
    const tela = await telaRecarregada(id);
    const vars = (rascunho.variables as any[]).map((v) => (v.rawName === "Foro" ? { ...v, type: "long_text" } : v));
    const s = await asOwner(A, () => updateTemplateVersionDraft(rascunho.id, { variables: vars }, actor(A), { expectedUpdatedAt: t0 }));
    expect(s).toMatchObject({ ok: true, updatedAt: expect.any(String) });
    const antes = await ler(id);
    expect(await mapear(id, razaoSocial(linhas(tela)), t0)).toMatchObject({ ok: false, error: RASCUNHO_MUDOU });
    expect(await ler(id)).toEqual(antes);
  });

  it("tela sem rascunho ('' esperado) e rascunho criado em outra aba: mapeamento recusado", async () => {
    const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
    if (!r.ok) throw new Error(r.error);
    const antes = await ler(r.id);
    expect(await mapear(r.id, razaoSocial(linhas(await telaRecarregada(r.id))), "")).toMatchObject({ ok: false, error: RASCUNHO_MUDOU });
    expect(await ler(r.id)).toEqual(antes);
  });

  it("fluxo normal com os tokens da tela: salvar devolve o updatedAt novo e publicar com ele funciona; v1 arquivada intacta", async () => {
    const id = await publicado();
    const carga = await ler(id);
    const t0 = carga.v[1].updatedAt.toISOString();
    expect((await mapear(id, razaoSocial(linhas(await telaRecarregada(id))), t0)).ok).toBe(true);
    const meio = await ler(id);
    const s = await asOwner(A, () => updateTemplateVersionDraft(meio.v[1].id, { variables: meio.v[1].variables as any }, actor(A), { expectedUpdatedAt: meio.v[1].updatedAt.toISOString() }));
    if (!s.ok) throw new Error(s.error);
    expect((await asOwner(A, () => publishTemplateVersion(meio.v[1].id, actor(A), { expectedUpdatedAt: s.updatedAt }))).ok).toBe(true);
    const fim = await ler(id);
    expect(fim.v.map((v) => [v.version, v.status])).toEqual([[1, "ARCHIVED"], [2, "PUBLISHED"]]);
    expect(fim.v[0].variables).toEqual(carga.v[0].variables);
    expect(campo(fim.t.variables as any[], "Nome da empresa")).toBe("client.legalName");
  });


  it("A salva, B tenta gravar no meio da gravação de A, A publica: o token devolvido é o de A e nunca publica conteúdo de B com ele", async () => {
    const id = await publicado();
    const rascunho = (await ler(id)).v[1];
    const t0 = rascunho.updatedAt.toISOString();
    const varsA = razaoSocial(rascunho.variables as any[]);
    const varsB = (rascunho.variables as any[]).map((v) => (v.rawName === "Foro" ? { ...v, type: "long_text" } : v));
    let resultadoB: any = "não rodou";
    let b: Promise<any> | null = null;
    // B começa durante a auditoria de A. Espera no máximo 300 ms: com a gravação de A em transação, B fica
    // na trava da linha e só termina depois do commit de A (sem impasse).
    gancho.duranteAuditoria = async () => {
      b = asOwner(A, () => updateTemplateVersionDraft(rascunho.id, { variables: varsB }, actor(A))).then((r) => (resultadoB = r));
      await Promise.race([b, new Promise((r) => setTimeout(r, 300))]);
    };
    const a = await asOwner(A, () => updateTemplateVersionDraft(rascunho.id, { variables: varsA }, actor(A), { expectedUpdatedAt: t0 }));
    await b;
    if (!a.ok) throw new Error(a.error);
    const meio = await ler(id);
    if (resultadoB.ok) {
      // B gravou depois de A: o token de A não pode valer para o conteúdo de B.
      expect(resultadoB.updatedAt).not.toBe(a.updatedAt);
      expect(meio.v[1].updatedAt.toISOString()).toBe(resultadoB.updatedAt);
    } else {
      expect(resultadoB).toMatchObject({ code: "DRAFT_CHANGED" });
      expect(meio.v[1].updatedAt.toISOString()).toBe(a.updatedAt); // o token devolvido é o da gravação de A
    }
    const pub = await asOwner(A, () => publishTemplateVersion(rascunho.id, actor(A), { expectedUpdatedAt: a.updatedAt }));
    const fim = await ler(id);
    if (pub.ok) {
      // Publicou exatamente o que A salvou.
      expect(fim.v[1].status).toBe("PUBLISHED");
      expect(campo(fim.v[1].variables as any[], "Nome da empresa")).toBe("client.legalName");
      expect(campo(fim.v[1].variables as any[], "Foro")).not.toBe("long_text");
      expect((fim.v[1].variables as any[]).find((v) => v.rawName === "Foro").type).toBe("text");
    } else {
      expect(pub).toMatchObject({ code: "DRAFT_CHANGED" });
      expect(fim.v.map((v) => v.status)).toEqual(["PUBLISHED", "DRAFT"]);
    }
  });

  it("auditoria falha: a gravação do rascunho é desfeita junto (sem token devolvido)", async () => {
    const id = await publicado();
    const antes = await ler(id);
    gancho.duranteAuditoria = async () => { throw new Error("falha sintética na auditoria"); };
    await expect(asOwner(A, () => updateTemplateVersionDraft(antes.v[1].id, { variables: razaoSocial(antes.v[1].variables as any[]) }, actor(A), { expectedUpdatedAt: antes.v[1].updatedAt.toISOString() }))).rejects.toThrow(/falha sintética/);
    expect(await ler(id)).toEqual(antes);
  });
});
