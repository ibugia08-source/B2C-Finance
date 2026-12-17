import { describe, expect, it } from "vitest";
import { deriveReviewProgress } from "@/lib/contracts/review-progress";
import { stillMoving } from "@/lib/contracts/live-refresh";
const base = { renderConfigured: true, readiness: "BLOCKED", aiTasks: [], automationEnabled: true, documentState: "DRAFT", agentRuns: [] };
describe("leitura da versão anterior ao commit do PDF e do job depois do commit", () => {
  it.each(["MODELO_APROVADO", "LEGADO"] as const)("%s: sem hash + job SUCCEEDED mantém atualização ativa, sem inventar PDF/falha", (policy) => {
    const p = deriveReviewProgress({ ...base, policy, hasPdf: false, renderJob: { state: "SUCCEEDED", failureCode: null } });
    expect(p.steps.find((s) => s.key === "pdf")).toMatchObject({ state: "running", detail: expect.stringContaining("atualizando") });
    expect(p.problems.join()).not.toContain("Conversão falhou"); expect(p.complete).toBe(false); expect(stillMoving(p)).toBe(true);
    const next = deriveReviewProgress({ ...base, policy, hasPdf: true, renderJob: { state: "SUCCEEDED", failureCode: null } });
    expect(next.steps.find((s) => s.key === "pdf")?.state).toBe("done");
  });
  it("erro real continua problema; sem conversor não vira carregamento infinito", () => {
    const failed = deriveReviewProgress({ ...base, policy: "MODELO_APROVADO", hasPdf: false, renderJob: { state: "FAILED", failureCode: "ENGINE_ERROR" } });
    expect(failed.steps.find((s) => s.key === "pdf")?.state).toBe("problem"); expect(failed.problems.join()).toContain("ENGINE_ERROR");
    const missing = deriveReviewProgress({ ...base, policy: "MODELO_APROVADO", renderConfigured: false, hasPdf: false, renderJob: { state: "SUCCEEDED", failureCode: null } });
    expect(missing.steps.find((s) => s.key === "pdf")?.state).toBe("problem");
  });
  // 03/11/2026 (caso real): job UNKNOWN terminou depois; a tela parada em "problema" nunca reconsultava.
  it.each(["MODELO_APROVADO", "LEGADO"] as const)("%s: envio sem confirmação (UNKNOWN) segue em acompanhamento limitado, com o motivo explícito", (policy) => {
    const p = deriveReviewProgress({ ...base, policy, hasPdf: false, renderJob: { state: "UNKNOWN", failureCode: null } });
    const pdf = p.steps.find((s) => s.key === "pdf")!;
    expect(pdf.state).toBe("running");
    expect(pdf.detail).toContain("sem confirmação");
    expect(stillMoving({ steps: p.steps, complete: p.complete })).toBe(true);
  });
});
