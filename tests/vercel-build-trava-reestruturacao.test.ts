import { describe, it, expect } from "vitest";
import { planoDeBuild, ultimaMigration } from "../scripts/vercel-build.mjs";

/** Trava da branch de reestruturação: preview na Vercel nunca toca banco sem liberação explícita. */
const ULTIMA = ultimaMigration();

describe("trava do build da branch reestruturacao-*", () => {
  it("recusa build na Vercel da branch de reestruturação", () => {
    expect(() => planoDeBuild({ VERCEL: "1", VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12" }, ULTIMA)).toThrow(/recusado/);
  });
  it("não afeta a main nem builds locais", () => {
    expect(() => planoDeBuild({ VERCEL: "1", VERCEL_GIT_COMMIT_REF: "main" }, ULTIMA)).not.toThrow();
    expect(() => planoDeBuild({ VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12" }, ULTIMA)).not.toThrow();
  });
  it("libera só com B2C_PERMITIR_BUILD_REESTRUTURACAO=sim", () => {
    expect(() => planoDeBuild({ VERCEL: "1", VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12", B2C_PERMITIR_BUILD_REESTRUTURACAO: "sim" }, ULTIMA)).not.toThrow();
  });
});
