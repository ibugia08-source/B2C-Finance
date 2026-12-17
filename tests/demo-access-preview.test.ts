import { describe, it, expect } from "vitest";
import { demoAcessoHabilitado, bancoFicticioDePreview } from "../src/lib/auth/demo-access";

const NEON = "postgres://u:p@ep-x-123.sa-east-1.aws.neon.tech/neondb";
const SUPA = "postgres://u:p@aws-0-sa-east-1.pooler.supabase.com:6543/postgres";
const base = { B2C_DEMO_ACESSO: "sim", B2C_BANCO_FICTICIO: "sim", VERCEL: "1", VERCEL_ENV: "preview", NODE_ENV: "production", VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12", POSTGRES_PRISMA_URL: NEON };

describe("demo no preview da Vercel com banco fictício (Neon)", () => {
  it("liga só com todas as travas", () => {
    expect(demoAcessoHabilitado(base)).toBe(true);
    expect(bancoFicticioDePreview(base)).toBe(true);
  });
  it("desliga sem B2C_BANCO_FICTICIO, fora do preview, na main, em produção ou com banco que não é Neon", () => {
    expect(demoAcessoHabilitado({ ...base, B2C_BANCO_FICTICIO: undefined })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, VERCEL_ENV: "production" })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, VERCEL_ENV: "development" })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, VERCEL_GIT_COMMIT_REF: "main" })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, APP_ENV: "production" })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, POSTGRES_PRISMA_URL: SUPA })).toBe(false);
    expect(demoAcessoHabilitado({ ...base, B2C_DEMO_ACESSO: undefined })).toBe(false);
  });
});
