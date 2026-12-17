import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { planoDeBuild, ultimaMigration } from "../scripts/vercel-build.mjs";

/**
 * BUILD DA VERCEL — publicação só de código (29/09/2026).
 * Sem variável: exatamente o build de sempre (migration + bootstrap).
 * Com B2C_SKIP_DB_STEPS = última migration: sem migration e sem bootstrap.
 * Qualquer outra coisa (1, nome errado, migration nova no commit): falha.
 */
const ULTIMA = ultimaMigration();
const cmd = (p: { passos: string[][] }) => p.passos.map((x) => x.join(" "));

describe("build da Vercel", () => {
  it("vercel.json usa o seletor protegido de projeto e preserva os scripts existentes", () => {
    const vercel = JSON.parse(readFileSync(join(process.cwd(), "vercel.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf8"));
    expect(vercel.buildCommand).toBe("node scripts/build-aplicacao-seguro.mjs");
    expect(pkg.scripts.build).toBe("node scripts/vercel-build.mjs");
    expect(pkg.scripts["build:ci"]).toBe("prisma generate && next build");
  });

  it("sem variável: o mesmo build de antes (generate → migrate deploy → bootstrap → next build)", () => {
    expect(cmd(planoDeBuild({}, ULTIMA))).toEqual(["prisma generate", "prisma migrate deploy", "tsx prisma/bootstrap.ts", "next build"]);
    expect(cmd(planoDeBuild({ B2C_SKIP_DB_STEPS: "  " }, ULTIMA))).toContain("prisma migrate deploy");
  });

  it("com a última migration: só generate → next build (nem migration, nem bootstrap)", () => {
    const p = planoDeBuild({ B2C_SKIP_DB_STEPS: ULTIMA }, ULTIMA);
    expect(p.pulaBanco).toBe(true);
    expect(cmd(p)).toEqual(["prisma generate", "next build"]);
    // Trava proposital: migration nova exige atualizar este nome — e lembra
    // que o próximo deploy NÃO pode ser "só código" (o banco precisa dela).
    // 16/10/2026: Clicksign e correções da Etapa 6 (Etapa 7).
    // 29/10/2026: conexão real exige a constraint nova; publicar SÓ depois de aplicá-la no destino.
    // Reestruturação 2026-12: M1 e M2 (aditivas) passaram a ser as últimas
    // (depois das migrations de contratos até 20261104120000_contract_preparation_draft).
    expect(ULTIMA).toBe("20261215110000_folha_reajuste_vinculo");
  });

  it("recusa: valor que não é migration, migration anterior (commit trouxe migration nova) e migration inexistente", () => {
    expect(() => planoDeBuild({ B2C_SKIP_DB_STEPS: "1" }, ULTIMA)).toThrow(/não é nome de migration/);
    expect(() => planoDeBuild({ B2C_SKIP_DB_STEPS: "20260929091000_activity_source_telegram" }, ULTIMA)).toThrow(/migration nova/);
    expect(() => planoDeBuild({ B2C_SKIP_DB_STEPS: "20991231000000_futura" }, ULTIMA)).toThrow(/não existe/);
  });
});
