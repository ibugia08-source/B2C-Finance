import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";

/**
 * CONEXÃO CLICKSIGN SEPARADA DA LIBERAÇÃO DO ENVIO (30/10/2026).
 *
 * Dois ciclos impediam configurar a produção com o envio desligado:
 *  1. preparar/conectar exigia as travas de ENVIO (produção liberada + convite verificado);
 *  2. a URL do webhook só nascia dentro do "Conectar", que já exigia o segredo HMAC — e a
 *     Clicksign só gera esse segredo DEPOIS que a URL é cadastrada (ajuda.clicksign.com, artigo 737).
 * Agora: (1) gerar a URL própria e estável; (2) a pessoa cadastra o webhook e cola token + segredo.
 * Configuração sintética, PostgreSQL local, provedor simulado; nenhum envelope ou convite.
 */

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return {
    can: (v: any, p: string) => hasPermission(v, p),
    tryPermission: async (p: string) => (hasPermission(sessao.viewer, p) ? sessao.viewer : null),
    getViewer: async () => sessao.viewer,
    NO_PERMISSION: { ok: false, error: "Sem permissão." },
  };
});
const falhas = vi.hoisted(() => ({ auditoria: false }));
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  const talvez = () => { if (falhas.auditoria) { falhas.auditoria = false; throw new Error("falha simulada na auditoria"); } };
  return {
    ...real,
    auditEvent: async (...a: Parameters<typeof real.auditEvent>) => { talvez(); return real.auditEvent(...a); },
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => { talvez(); return real.auditUpdate(...a); },
  };
});

import { prisma, createOwner, destroyOwner, asOwner, type TestOwner } from "./support/db";
import { disconnectClicksign, prepareWebhookUrl, saveConnection } from "@/lib/clicksign/send";
import { csRequest, loadConnection, setClicksignHttpForTests } from "@/lib/clicksign/http";
import { receiveClicksignWebhook } from "@/lib/clicksign/events";
import { validatePlan, type SendPlan } from "@/lib/clicksign/plan";
import { signatureConnectionAllowed, signatureEnvironmentAllowed } from "@/lib/clicksign/environment";
import { prepareClicksignWebhookAction, saveClicksignConnectionAction } from "@/lib/actions/clicksign";
import { resultadoDaAcao } from "@/app/contratos/dossies/[caseId]/resultado-da-acao";

const ref = "abcdefghijklmnopqrst";
/** Instalação de produção coerente, ENVIO DESLIGADO (sem liberação e sem convite verificado). */
const producaoEnvioOff = {
  APP_ENV: "production", VERCEL_ENV: "production", CLICKSIGN_PRODUCTION_ENABLED: "0", CLICKSIGN_INITIAL_INVITE: "",
  NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br", APP_URL: "https://finance.b2cgestao.com.br",
  B2C_PRODUCTION_SUPABASE_PROJECT_REF: ref, B2C_PRODUCTION_SUPABASE_PROJECT_REFS: ref, NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  POSTGRES_PRISMA_URL: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`,
  POSTGRES_URL_NON_POOLING: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`, DATABASE_URL: "",
};
const TOKEN = "fixture-credential-at-least-twenty";
const SEGREDO = "fixture-webhook-secret-at-least-sixteen";
const CONTA = "conta-b2c-sintetica";
const PROV = "CLICKSIGN_PRODUCTION";

let A: TestOwner, B: TestOwner, C: TestOwner, D: TestOwner, E: TestOwner;
const pessoa = (o: TestOwner) => ({ id: o.id, ownerId: o.id, label: o.email, origin: "UI" as const });
const linha = (o: TestOwner) => asOwner(o, async () => await prisma.contractIntegrationConnection.findMany({ where: { provider: PROV }, include: { secret: true } }));
let http: ReturnType<typeof vi.fn>;

beforeAll(async () => {
  // O pool LOCAL abre aqui; os destinos fictícios abaixo servem só às guardas puras (todo HTTP é simulado).
  [A, B, C, D, E] = await Promise.all([createOwner(), createOwner(), createOwner(), createOwner(), createOwner()]);
});
beforeEach(() => {
  vi.stubEnv("CONTRACT_INTEGRATION_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  for (const [k, v] of Object.entries(producaoEnvioOff)) vi.stubEnv(k, v);
  http = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
  setClicksignHttpForTests(http as any);
});
afterEach(() => { setClicksignHttpForTests(null); vi.unstubAllEnvs(); sessao.viewer = null; falhas.auditoria = false; });
afterAll(async () => { for (const o of [A, B, C, D, E]) await destroyOwner(o); });

describe("guardas: conectar ≠ liberar envio", () => {
  it("instalação de produção coerente permite preparar/conectar; o envio continua desligado", () => {
    expect(signatureConnectionAllowed("production")).toBe(true);
    expect(signatureEnvironmentAllowed("production")).toBe(false);
    expect(signatureConnectionAllowed("sandbox")).toBe(false); // produção nunca fala com o sandbox
  });
  it.each([
    { NEXT_PUBLIC_APP_URL: "https://b2c-finance-homolog.vercel.app" }, { VERCEL_ENV: "preview" },
    { B2C_PRODUCTION_SUPABASE_PROJECT_REF: "njhgeytzbobirubzpaaa" }, { NEXT_PUBLIC_SUPABASE_URL: "https://njhgeytzbobirubzpaaa.supabase.co" },
  ])("instalação incoerente %o recusa preparar e conectar antes de qualquer HTTP ou escrita", async (troca) => {
    for (const [k, v] of Object.entries(troca)) vi.stubEnv(k, v);
    expect(await asOwner(D, () => prepareWebhookUrl("production", pessoa(D)))).toMatchObject({ ok: false });
    expect(await asOwner(D, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, pessoa(D)))).toMatchObject({ ok: false });
    expect(http).not.toHaveBeenCalled();
    expect(await linha(D)).toEqual([]);
  });
});

describe("passo 1 → passo 2 com envio OFF (PostgreSQL local, provedor simulado)", () => {
  it("prepara a URL sem segredo nem HTTP; repetir devolve a mesma; webhook segue recusado", async () => {
    const p1 = await asOwner(A, () => prepareWebhookUrl("production", pessoa(A)));
    expect(p1).toMatchObject({ ok: true, created: true, publicId: expect.stringMatching(/^cs_[a-f0-9]{24}$/) });
    const p2 = await asOwner(A, () => prepareWebhookUrl("production", pessoa(A)));
    expect(p2).toEqual({ ok: true, created: false, publicId: (p1 as any).publicId });
    const [c] = await linha(A);
    expect(c).toMatchObject({ state: "DISCONNECTED", environment: "production", connectedAt: null, connectedById: null, secret: null });
    expect(http).not.toHaveBeenCalled();
    expect(await asOwner(A, () => loadConnection("production"))).toBeNull();
    const raw = JSON.stringify({ event: { name: "sign", data: {} } });
    const hmac = `sha256=${createHmac("sha256", SEGREDO).update(raw).digest("hex")}`;
    expect((await receiveClicksignWebhook({ publicId: c.publicId!, rawBody: raw, hmac, eventHeader: null })).status).toBe(404);
  });

  it("conecta na MESMA URL; token conferido só por leitura; nada devolve credencial; envio e POSTs continuam bloqueados", async () => {
    const { publicId } = (await linha(A))[0];
    const r = await asOwner(A, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO, accountKey: CONTA }, pessoa(A)));
    expect(r).toEqual({ ok: true, publicId });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    expect(http).toHaveBeenCalledTimes(1);
    const [url, init] = http.mock.calls[0] as [string, RequestInit];
    expect([url, init.method]).toEqual(["https://app.clicksign.com/api/v3/envelopes", "GET"]);
    const [c] = await linha(A);
    expect(c).toMatchObject({ state: "ACTIVE", publicId, accountKey: CONTA, connectedById: A.id });
    expect(c.secret!.accessTokenCipher).not.toContain(TOKEN);
    expect(c.secret!.webhookSecretCipher).not.toContain(SEGREDO);

    // Envio: plano de produção recusado e qualquer POST barrado ANTES de transmitir o token.
    const conn = (await asOwner(A, () => loadConnection("production")))!;
    expect(conn.publicId).toBe(publicId);
    await expect(csRequest(conn, "POST", "/api/v3/envelopes", {})).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    expect(http).toHaveBeenCalledTimes(1);
    const plano: SendPlan = { environment: "production", signers: [
      { partyRole: "CONTRATANTE", name: "Cliente Fictício", email: "cliente@example.test", qualification: "party", auth: "email", group: 1 },
      { partyRole: "CONTRATADA", name: "Agência Fictícia", email: "agencia@example.test", qualification: "party", auth: "email", group: 1 },
    ], deadlineAt: new Date(Date.now() + 86400000).toISOString(), remindInterval: null, subject: "Fixture", message: "Fixture", locale: "pt-BR", autoClose: true, blockAfterRefusal: true, partialPolicy: "canceled" };
    expect(validatePlan(plano).join(" ")).toMatch(/Ambiente de assinatura não autorizado/);

    // Webhook: HMAC continua obrigatório; HMAC válido de OUTRA conta é ignorado sem escrita.
    const raw = JSON.stringify({ event: { name: "sign", data: { account: { key: "outra-conta" } }, occurred_at: new Date().toISOString() }, document: { key: "doc", status: "running" } });
    expect((await receiveClicksignWebhook({ publicId: publicId!, rawBody: raw, hmac: "sha256=00", eventHeader: null })).status).toBe(401);
    const ok = await receiveClicksignWebhook({ publicId: publicId!, rawBody: raw, hmac: `sha256=${createHmac("sha256", SEGREDO).update(raw).digest("hex")}`, eventHeader: null });
    expect(ok).toMatchObject({ status: 200, body: { ignored: "account_mismatch" } });
    expect(await asOwner(A, async () => await prisma.contractIntegrationInbox.count())).toBe(0);
    expect(await asOwner(A, async () => await prisma.contractSignatureEnvelope.count())).toBe(0);
  });

  it("preparar de novo uma conexão ATIVA não troca estado, credenciais nem publicId", async () => {
    const antes = await linha(A);
    expect(await asOwner(A, () => prepareWebhookUrl("production", pessoa(A)))).toEqual({ ok: true, created: false, publicId: antes[0].publicId });
    expect(await linha(A)).toEqual(antes);
  });

  it("desconectar apaga credenciais e mantém a URL; reconectar reaproveita a mesma", async () => {
    const { publicId } = (await linha(A))[0];
    expect(await asOwner(A, () => disconnectClicksign("production", pessoa(A)))).toEqual({ ok: true });
    expect((await linha(A))[0]).toMatchObject({ state: "DISCONNECTED", publicId, secret: null });
    expect(await asOwner(A, () => prepareWebhookUrl("production", pessoa(A)))).toMatchObject({ created: false, publicId });
    expect(await asOwner(A, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, pessoa(A)))).toEqual({ ok: true, publicId });
  });
});

describe("falhas recuperáveis, concorrência e permissões", () => {
  it("token recusado (401) ou rede ambígua não gravam nada e preservam a preparação", async () => {
    const p = await asOwner(B, () => prepareWebhookUrl("production", pessoa(B)));
    const antes = await linha(B);
    http.mockImplementationOnce(async () => new Response(JSON.stringify({ errors: [{ detail: "x" }] }), { status: 401 }));
    expect(await asOwner(B, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, pessoa(B)))).toMatchObject({ ok: false, error: expect.stringMatching(/inválido/) });
    http.mockImplementationOnce(async () => { throw new Error("rede"); });
    expect(await asOwner(B, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, pessoa(B)))).toMatchObject({ ok: false, error: expect.stringMatching(/Nada foi gravado/) });
    expect(await linha(B)).toEqual(antes);
    expect(antes[0].publicId).toBe((p as any).publicId);
  });

  it("erro do banco no meio da transação: rollback, a action devolve orientação incerta (sem detalhe interno) e a nova tentativa funciona", async () => {
    sessao.viewer = { id: C.id, email: C.email, name: "Admin", role: "ADMIN", permissions: [], workspaceOwnerId: null };
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Biblioteca: a falha sobe e nada fica gravado.
    falhas.auditoria = true;
    await expect(asOwner(C, () => prepareWebhookUrl("production", pessoa(C)))).rejects.toThrow(/auditoria/);
    expect(await linha(C)).toEqual([]);
    // Action: a mesma falha vira mensagem recuperável; não afirma que nada foi gravado nem repete sozinha.
    falhas.auditoria = true;
    const r = await asOwner(C, () => prepareClicksignWebhookAction("production"));
    expect(r).toEqual({ ok: false, uncertain: true, error: expect.stringMatching(/Atualize a página e confira/) });
    expect(JSON.stringify(r)).not.toMatch(/auditoria|Nada foi gravado|prisma|postgres/i);
    expect(await linha(C)).toEqual([]);
    expect(await asOwner(C, () => prepareClicksignWebhookAction("production"))).toMatchObject({ ok: true, created: true });
    // Conectar: falha depois de conferir o token → rollback; a preparação fica como estava.
    const antes = await linha(C);
    falhas.auditoria = true;
    const c = await asOwner(C, () => saveClicksignConnectionAction({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }));
    expect(c).toMatchObject({ ok: false, uncertain: true });
    expect(JSON.stringify(c)).not.toMatch(new RegExp(`${TOKEN}|${SEGREDO}|auditoria`));
    expect(await linha(C)).toEqual(antes);
    vi.mocked(console.error).mockRestore();
  });

  it("painel: exceção da action (servidor/rede) vira mensagem recuperável, sem detalhe e sem repetir", async () => {
    const fn = vi.fn(async () => { throw new Error(`P1001 postgres://u:${SEGREDO}@db`); });
    const r = await resultadoDaAcao(fn, () => "ok");
    expect(r).toEqual({ ok: false, text: expect.stringMatching(/atualize a página e confira/) });
    expect(r.text).not.toMatch(/P1001|postgres|fixture/);
    expect(fn).toHaveBeenCalledTimes(1);
    // O painel usa esse caminho em todas as ações de conexão e padrões.
    const fonte = readFileSync("src/app/configuracoes/integracoes/clicksign/clicksign-panel.tsx", "utf8");
    expect(fonte).toMatch(/const r = await resultadoDaAcao\(fn, \(\) => ok\);/);
    expect(fonte).not.toMatch(/const r = await fn\(\)/);
  });

  it("dois donos: preparação e conexão de um não enxergam nem alteram as do outro (extensão de escopo do Prisma)", async () => {
    const deA = await linha(A);
    expect(deA).toHaveLength(1);
    const e = await asOwner(E, () => prepareWebhookUrl("production", pessoa(E)));
    expect(e).toMatchObject({ ok: true, created: true });
    expect((e as any).publicId).not.toBe(deA[0].publicId);
    expect(await linha(E)).toHaveLength(1);
    expect(await linha(A)).toEqual(deA);
    expect(await asOwner(A, () => prepareWebhookUrl("production", pessoa(A)))).toEqual({ ok: true, created: false, publicId: deA[0].publicId });
  });

  it("duplo clique: preparar e conectar em paralelo deixam UMA linha, UM publicId e UM segredo", async () => {
    await asOwner(D, async () => await prisma.contractIntegrationConnection.deleteMany({ where: { provider: PROV } }));
    const ps = await Promise.all([1, 2, 3].map(() => asOwner(D, () => prepareWebhookUrl("production", pessoa(D)))));
    const ids = new Set(ps.map((p: any) => p.publicId));
    expect(ps.every((p) => p.ok)).toBe(true);
    expect(ids.size).toBe(1);
    expect(ps.filter((p: any) => p.created)).toHaveLength(1);
    const cs = await Promise.all([1, 2].map(() => asOwner(D, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, pessoa(D)))));
    expect(cs).toEqual([{ ok: true, publicId: [...ids][0] }, { ok: true, publicId: [...ids][0] }]);
    const rows = await linha(D);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "ACTIVE", publicId: [...ids][0] });
    expect(rows[0].secret).not.toBeNull();
  });

  it("só uma pessoa com integracoes.gerenciar prepara/conecta; API/agente não", async () => {
    await asOwner(D, async () => await prisma.contractIntegrationConnection.deleteMany({ where: { provider: PROV } }));
    expect(await asOwner(D, () => prepareWebhookUrl("production", { ...pessoa(D), origin: "API" as any }))).toMatchObject({ ok: false });
    // GESTOR não tem integracoes.gerenciar por padrão; a concessão explícita libera só isto.
    sessao.viewer = { id: D.id, email: D.email, name: "Gestor", role: "GESTOR", permissions: [], workspaceOwnerId: null };
    expect(await asOwner(D, () => prepareClicksignWebhookAction("production"))).toEqual({ ok: false, error: "Sem permissão." });
    expect(await asOwner(D, () => saveClicksignConnectionAction({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }))).toEqual({ ok: false, error: "Sem permissão." });
    expect(await linha(D)).toEqual([]);
    expect(http).not.toHaveBeenCalled();
    sessao.viewer = { ...sessao.viewer, permissions: [{ permission: "integracoes.gerenciar", enabled: true }] };
    const r = await asOwner(D, () => prepareClicksignWebhookAction("production"));
    expect(r).toMatchObject({ ok: true, created: true });
    expect(JSON.stringify(await asOwner(D, () => saveClicksignConnectionAction({ environment: "production", token: TOKEN, webhookSecret: SEGREDO })))).not.toMatch(new RegExp(`${TOKEN}|${SEGREDO}`));
  });
});
