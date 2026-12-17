import { afterEach, describe, expect, it, vi } from "vitest";
import { signatureEnvironment, signatureEnvironmentAllowed, signatureProductionBlockers, signatureLifecycleAllowed } from "@/lib/clicksign/environment";
import { csCancelDocument, csRequest, setClicksignHttpForTests, type ClicksignConn } from "@/lib/clicksign/http";
import { validatePlan, planHash, type SendPlan } from "@/lib/clicksign/plan";
// Script operacional importado sem executar subprocessos.
import { productionBuildPlan } from "../scripts/producao-build-seguro.mjs";

const ref = "abcdefghijklmnopqrst";
const ready = {
  APP_ENV: "production", VERCEL_ENV: "production", CLICKSIGN_PRODUCTION_ENABLED: "1", CLICKSIGN_INITIAL_INVITE: "notify",
  NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br", APP_URL: "https://finance.b2cgestao.com.br/",
  B2C_PRODUCTION_SUPABASE_PROJECT_REF: ref, B2C_PRODUCTION_SUPABASE_PROJECT_REFS: ref, NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`,
  POSTGRES_PRISMA_URL: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`,
  POSTGRES_URL_NON_POOLING: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`, DATABASE_URL: "",
};
const local = { APP_ENV: "local", POSTGRES_PRISMA_URL: "postgres://fixture:fixture@127.0.0.1:55432/b2c_finance_test" };
const conn: ClicksignConn = { id: "fixture", ownerId: "fixture", publicId: "fixture", token: "fixture-token", environment: "production", accountKey: null };
afterEach(() => { setClicksignHttpForTests(null); vi.unstubAllEnvs(); });

describe("produção separada e desligada por padrão", () => {
  it("flag isolada não libera chamadas reais nem confunde sandbox", () => {
    expect(signatureEnvironmentAllowed("production", {})).toBe(false);
    expect(signatureEnvironmentAllowed("production", { CLICKSIGN_PRODUCTION_ENABLED: "1" })).toBe(false);
    expect(signatureEnvironmentAllowed("sandbox", local)).toBe(true);
    expect(signatureEnvironmentAllowed("sandbox", ready)).toBe(false);
    expect(signatureEnvironmentAllowed("sandbox", {})).toBe(false);
    expect(signatureEnvironment(ready)).toBe("production");
    expect(signatureEnvironment(local)).toBe("sandbox");
  });
  it("destinos coerentes e liberação explícita permitem somente a conta real", () => {
    expect(signatureProductionBlockers(ready)).toEqual([]);
    expect(signatureEnvironmentAllowed("production", ready)).toBe(true);
  });
  it.each([
    { B2C_PRODUCTION_SUPABASE_PROJECT_REFS: "" }, { B2C_PRODUCTION_SUPABASE_PROJECT_REFS: "zyxwvutsrqponmlkjihg" },
    { NEXT_PUBLIC_SUPABASE_URL: `http://${ref}.supabase.co` }, { NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co/path` },
    { APP_ENV: "staging" }, { VERCEL_ENV: "preview" }, { CLICKSIGN_PRODUCTION_ENABLED: "true" },
    { CLICKSIGN_INITIAL_INVITE: "activation" }, { CLICKSIGN_INITIAL_INVITE: "" },
    { APP_URL: "https://b2c-finance-homolog.vercel.app" }, { NEXT_PUBLIC_APP_URL: "http://finance.b2cgestao.com.br" },
    { NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br.evil.test" },
    { NEXT_PUBLIC_APP_URL: "https://user:pass@finance.b2cgestao.com.br" },
    { B2C_PRODUCTION_SUPABASE_PROJECT_REF: "njhgeytzbobirubzpaaa" },
    { NEXT_PUBLIC_SUPABASE_URL: "https://njhgeytzbobirubzpaaa.supabase.co" },
    { POSTGRES_PRISMA_URL: local.POSTGRES_PRISMA_URL }, { DATABASE_URL: local.POSTGRES_PRISMA_URL },
    { POSTGRES_URL_NON_POOLING: "postgres://fixture:fixture@db.njhgeytzbobirubzpaaa.supabase.co:5432/postgres" },
  ])("recusa configuração cruzada/incompleta %o", (change) => expect(signatureEnvironmentAllowed("production", { ...ready, ...change })).toBe(false));
  it("recusa antes do POST e não transmite token quando desligado", async () => {
    const http = vi.fn(); setClicksignHttpForTests(http);
    await expect(csRequest(conn, "POST", "/api/v3/envelopes", {})).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    expect(http).not.toHaveBeenCalled();
  });
  it("host real fixo; revogar a flag bloqueia o próximo passo da mesma conexão", async () => {
    for (const [k, v] of Object.entries(ready)) vi.stubEnv(k, v);
    const http = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: [] }), { status: 200 })); setClicksignHttpForTests(http);
    await csRequest(conn, "GET", "/api/v3/envelopes");
    expect(http.mock.calls[0][0]).toBe("https://app.clicksign.com/api/v3/envelopes");
    vi.stubEnv("CLICKSIGN_PRODUCTION_ENABLED", "0");
    await expect(csRequest(conn, "POST", "/api/v3/envelopes", {})).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    expect(http).toHaveBeenCalledTimes(1);
  });
  it("suspensão mantém leituras e cancelamento específico; bloqueia qualquer outro efeito", async () => {
    for (const [k, v] of Object.entries(ready)) vi.stubEnv(k, v);
    vi.stubEnv("CLICKSIGN_PRODUCTION_ENABLED", "0");
    vi.stubEnv("CLICKSIGN_INITIAL_INVITE", "");
    expect(signatureLifecycleAllowed("production")).toBe(true);
    const http = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    setClicksignHttpForTests(http);
    await csRequest(conn, "GET", "/api/v3/envelopes/existing/documents");
    await csCancelDocument(conn, "existing", "document");
    expect(http.mock.calls[1][0]).toBe("https://app.clicksign.com/api/v3/envelopes/existing/documents/document");
    expect(JSON.parse(http.mock.calls[1][1].body as string)).toEqual({ data: { id: "document", type: "documents", attributes: { status: "canceled" } } });
    for (const method of ["POST", "PATCH", "DELETE"] as const) {
      await expect(csRequest(conn, method, "/api/v3/envelopes/existing", {})).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    }
    await expect(csCancelDocument(conn, "existing/notifications", "document")).rejects.toMatchObject({ code: "PATH_NOT_ALLOWED" });
    expect(http).toHaveBeenCalledTimes(2);
    // Nem leitura nem cancelamento atravessam uma troca de banco/instalação.
    vi.stubEnv("POSTGRES_PRISMA_URL", local.POSTGRES_PRISMA_URL);
    await expect(csRequest(conn, "GET", "/api/v3/envelopes/existing")).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    await expect(csCancelDocument(conn, "existing", "document")).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
    expect(http).toHaveBeenCalledTimes(2);
  });
  it("validação do plano e hash continuam prendendo o ambiente à autorização", () => {
    for (const [k, v] of Object.entries(ready)) vi.stubEnv(k, v);
    const p: SendPlan = { environment: "production", signers: [
      { partyRole: "CONTRATANTE", name: "Cliente Fictício", email: "cliente@example.test", qualification: "party", auth: "email", group: 1 },
      { partyRole: "CONTRATADA", name: "Agência Fictícia", email: "agencia@example.test", qualification: "party", auth: "email", group: 1 },
    ], deadlineAt: new Date(Date.now()+86400000).toISOString(), remindInterval: null, subject: "Fixture", message: "Fixture", locale: "pt-BR", autoClose: true, blockAfterRefusal: true, partialPolicy: "canceled" };
    expect(validatePlan(p)).toEqual([]);
    expect(validatePlan({ ...p, environment: "sandbox" }).length).toBeGreaterThan(0);
    expect(planHash(p,"v","pdf")).not.toBe(planHash({ ...p, environment: "sandbox" },"v","pdf"));
  });
});

describe("build de produção não aplica banco automaticamente", () => {
  const latest = "20261029043000_contract_clicksign_production_provider";
  const env = { ...ready, VERCEL_GIT_COMMIT_REF: "main", B2C_PRODUCTION_VERCEL_PROJECT_ID: "prj_FixtureProd", VERCEL_PROJECT_ID: "prj_FixtureProd", B2C_SKIP_DB_STEPS: latest };
  it("executa só verificações e build:ci", () => expect(productionBuildPlan(env, latest)).toEqual([["run","lint:tokens"],["run","n8n:check"],["run","build:ci"]]));
  it.each([{ B2C_SKIP_DB_STEPS: "" }, { B2C_SKIP_DB_STEPS: "1" }, { VERCEL_GIT_COMMIT_REF: "feat/contratos-etapa-1-dominio" }, { VERCEL_PROJECT_ID: "prj_zl2SU4OrsNrAlxbw81f06PGZmWl6" }, { APP_ENV: "staging" }])("bloqueia build inseguro %o", (change) => expect(() => productionBuildPlan({ ...env, ...change }, latest)).toThrow());
});
