import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { prisma, createOwner, destroyOwner, asOwner, type TestOwner } from "./support/db";
import { saveConnection } from "@/lib/clicksign/send";
import { csRequest, loadConnection, setClicksignHttpForTests } from "@/lib/clicksign/http";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
let owner: TestOwner;
beforeAll(async () => { owner = await createOwner(); });
afterAll(async () => { setClicksignHttpForTests(null); vi.unstubAllEnvs(); await destroyOwner(owner); });

describe("conexão real: configuração sintética, PostgreSQL local e provedor simulado", () => {
  it("grava produção sem tocar sandbox; suspensão permite renovar a conexão mas não envia; nenhum envelope/convite é criado", async () => {
    vi.stubEnv("CONTRACT_INTEGRATION_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
    const http = vi.fn(async () => new Response(JSON.stringify({ data: [] }), { status: 200 }));
    setClicksignHttpForTests(http);
    const actor = { id: owner.id, ownerId: owner.id, label: owner.email, origin: "UI" as const };
    const input = { token: "fixture-credential-at-least-twenty", webhookSecret: "fixture-webhook-secret-at-least-sixteen" };
    const localUrl = process.env.POSTGRES_PRISMA_URL;
    expect(localUrl).toContain("127.0.0.1:55432/b2c_finance_test");
    const sandbox = await asOwner(owner, () => saveConnection({ ...input, environment: "sandbox" }, actor));
    expect(sandbox.ok).toBe(true);
    const before = await asOwner(owner, async () => await prisma.contractIntegrationConnection.findFirstOrThrow({ where: { provider: "CLICKSIGN_SANDBOX" }, include: { secret: true } }));
    // Prisma já abriu o pool LOCAL acima. Estes destinos fictícios servem somente às guardas puras;
    // não se cria outro cliente e todo HTTP está substituído pelo stub deste teste.
    const ref = "abcdefghijklmnopqrst";
    const env = { APP_ENV: "production", VERCEL_ENV: "production", CLICKSIGN_PRODUCTION_ENABLED: "1", CLICKSIGN_INITIAL_INVITE: "notify", NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br", APP_URL: "https://finance.b2cgestao.com.br", B2C_PRODUCTION_SUPABASE_PROJECT_REF: ref, B2C_PRODUCTION_SUPABASE_PROJECT_REFS: ref, NEXT_PUBLIC_SUPABASE_URL: `https://${ref}.supabase.co`, POSTGRES_PRISMA_URL: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`, POSTGRES_URL_NON_POOLING: `postgres://fixture:fixture@db.${ref}.supabase.co:5432/postgres`, DATABASE_URL: "" };
    try {
      for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
      const production = await asOwner(owner, () => saveConnection({ ...input, environment: "production" }, actor));
      expect(production.ok).toBe(true);
      const conn = await asOwner(owner, async () => await prisma.contractIntegrationConnection.findFirstOrThrow({ where: { provider: "CLICKSIGN_PRODUCTION" }, include: { secret: true } }));
      expect(conn.environment).toBe("production");
      expect(conn.id).not.toBe(before.id);
      expect(conn.secret!.accessTokenCipher).not.toContain(input.token);
      expect(await asOwner(owner, async () => await prisma.contractIntegrationConnection.findUnique({ where: { id: before.id }, include: { secret: true } }))).toEqual(before);
      // 30/10/2026: conectar/renovar depende só da instalação; a suspensão do ENVIO continua barrando POSTs.
      vi.stubEnv("CLICKSIGN_PRODUCTION_ENABLED", "0");
      expect(await asOwner(owner, () => saveConnection({ ...input, environment: "production" }, actor))).toEqual({ ok: true, publicId: conn.publicId });
      const calls = http.mock.calls.length;
      const ativa = (await asOwner(owner, () => loadConnection("production")))!;
      await expect(csRequest(ativa, "POST", "/api/v3/envelopes", {})).rejects.toMatchObject({ code: "ENVIRONMENT_DISABLED" });
      expect(http).toHaveBeenCalledTimes(calls);
      vi.stubEnv("APP_URL", "https://b2c-finance-homolog.vercel.app");
      expect(await asOwner(owner, () => saveConnection({ ...input, environment: "production" }, actor))).toMatchObject({ ok: false });
      expect(http).toHaveBeenCalledTimes(calls);
      expect(await asOwner(owner, async () => await prisma.contractSignatureEnvelope.count())).toBe(0);
      expect(await asOwner(owner, async () => await prisma.contractSignatureNotice.count())).toBe(0);
    } finally { vi.unstubAllEnvs(); }
  });
});
