import { describe, it, expect } from "vitest";
import { planoDeBuild, ultimaMigration, cargaDemoPermitida } from "../scripts/vercel-build.mjs";

const ULTIMA = ultimaMigration();
const NEON = "postgres://u:p@ep-x.sa-east-1.aws.neon.tech/neondb";
const base = { VERCEL: "1", VERCEL_ENV: "preview", VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12", B2C_PERMITIR_BUILD_REESTRUTURACAO: "sim", B2C_DEMO_CARGA: "sim", B2C_BANCO_FICTICIO: "sim", POSTGRES_PRISMA_URL: NEON };
const cmd = (p: { passos: string[][] }) => p.passos.map((x) => x.join(" "));

describe("carga do banco fictício no preview", () => {
  it("inclui a carga só com todas as travas", () => {
    const passos = cmd(planoDeBuild(base, ULTIMA));
    expect(passos).toContain("tsx scripts/demo-carga.ts");
    // preparo (roles do Supabase + migration falha) vem ANTES do migrate deploy
    expect(passos.indexOf("tsx scripts/demo-preparo.ts")).toBeLessThan(passos.indexOf("prisma migrate deploy"));
  });
  it("nunca em produção, na main, sem flags ou fora do Neon", () => {
    for (const env of [
      { ...base, VERCEL_ENV: "production" },
      { ...base, VERCEL_GIT_COMMIT_REF: "main" },
      { ...base, B2C_DEMO_CARGA: undefined },
      { ...base, B2C_BANCO_FICTICIO: undefined },
      { ...base, APP_ENV: "production" },
      { ...base, POSTGRES_PRISMA_URL: "postgres://u:p@db.abc.supabase.co:5432/postgres" },
    ]) {
      expect(cargaDemoPermitida(env)).toBe(false);
    }
    expect(cmd(planoDeBuild({}, ULTIMA))).not.toContain("tsx scripts/demo-carga.ts");
    expect(cmd(planoDeBuild({}, ULTIMA))).not.toContain("tsx scripts/demo-preparo.ts");
  });
});
