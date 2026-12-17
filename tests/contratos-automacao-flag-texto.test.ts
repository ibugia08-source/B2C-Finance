import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * O texto do painel da flag `contract_automation` descreve o que o CÓDIGO faz. Se alguém passar a consultar
 * `automationEnabled` em outro lugar (ou mudar o tick), este teste falha e o texto precisa ser revisto junto.
 */

function arquivos(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? arquivos(p) : /\.(ts|tsx)$/.test(n) ? [p] : [];
  });
}

const painel = readFileSync("src/app/configuracoes/integracoes/google/automation-flag-panel.tsx", "utf8");

describe("texto do painel da automação dos contratos", () => {
  it("os consumidores de automationEnabled são exatamente os descritos no painel", () => {
    const usam = arquivos("src")
      .filter((f) => /automationEnabled\(/.test(readFileSync(f, "utf8")))
      .map((f) => f.replace(/\\/g, "/"))
      .sort();
    expect(usam).toEqual([
      "src/lib/clicksign/invite-recovery.ts",
      "src/lib/clicksign/send.ts",
      "src/lib/clicksign/signer-correction.ts",
      "src/lib/clicksign/steps.ts",
      "src/lib/contract-automation/engine.ts",
      "src/lib/contract-render/advance.ts",
      "src/lib/contracts/review-progress.ts",
    ]);
  });

  it("no tick, a flag só controla tarefas novas (outbox e Forms); recuperação, render e arquivamento rodam sem ela", () => {
    const engine = readFileSync("src/lib/contract-automation/engine.ts", "utf8");
    const tick = engine.slice(engine.indexOf("export async function tick("), engine.indexOf("export async function claimSpecificTask("));
    expect(tick).toMatch(/enabled \? \(await dispatchOutbox\(ownerId, now\)\) \+ \(await tickForms\(ownerId, now\)\) : 0/);
    for (const sempre of ["recoverExpiredLeases", "tickRender", "refreshStaleArchiveStates"]) expect(tick).toContain(sempre);
  });

  it("descreve bloqueios e o que continua, sem prometer parada total", () => {
    for (const trecho of ["novos envios para assinatura", "corrigir signatário", "recuperar convite", "conversão de documento", "não é uma parada total", "prazos vencidos são recuperados", "travas próprias"]) {
      expect(painel).toContain(trecho);
    }
    for (const proibido of ["emergência", "despacha os fatos", "para tudo"]) expect(painel).not.toContain(proibido);
  });
});
