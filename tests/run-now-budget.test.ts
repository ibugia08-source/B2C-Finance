import { describe, expect, it, vi } from "vitest";

/**
 * "Sincronizar agora"/"Retomar" roda as páginas da janela dentro de UMA
 * invocação da função (Vercel Pro com Fluid compute: 300 s). Depois do
 * orçamento nenhuma página nova é iniciada: as restantes ficam PENDING na fila
 * (sem gastar tentativa), e a tela mostra "Em andamento… use Retomar".
 */

const fila = vi.hoisted(() => ({ pendentes: [] as string[], executadas: [] as string[], relogio: 0, custoPorPaginaMs: 60_000 }));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    contractAutomationTask: {
      findFirst: async (a: { where: { id?: string } }) => {
        if (a.where.id) return { id: a.where.id, ownerId: "dono", businessKey: `forms_sync_page:fsw_${"a".repeat(24)}:0` };
        return fila.pendentes.length ? { id: fila.pendentes[0] } : null;
      },
    },
  },
}));
vi.mock("@/lib/contract-automation/engine", () => ({
  claimSpecificTask: async (p: { taskId: string }) => ({ id: p.taskId, leaseToken: "lease" }),
}));
vi.mock("@/lib/contract-automation/operations", () => ({
  executeOperation: async (p: { taskId: string }) => {
    fila.executadas.push(p.taskId);
    fila.pendentes = fila.pendentes.filter((x) => x !== p.taskId);
    fila.relogio += fila.custoPorPaginaMs; // uma página na pior latência medida
    return { taskState: "COMPLETED", caseId: null };
  },
}));

const { runOperationNow, RUN_NOW_BUDGET_MS } = await import("@/lib/contract-integrations/run-now");

describe("orçamento de execução por clique", () => {
  it("não começa página nova depois do orçamento; o resto fica na fila", async () => {
    fila.pendentes = ["p1", "p2", "p3", "p4", "p5"];
    fila.executadas = [];
    fila.relogio = 0;
    const r = await runOperationNow("p0", { userId: "u", email: "e@x" }, 20, { agora: () => fila.relogio });
    // 0 s → p0 (60 s) → p1 (120 s) → p2 (180 s ≥ 150 s): para.
    expect(r).toEqual({ ok: true, steps: 3, lastState: "COMPLETED" });
    expect(fila.executadas).toEqual(["p0", "p1", "p2"]);
    expect(fila.pendentes).toEqual(["p3", "p4", "p5"]);
    // Pior caso: começa uma página logo antes do orçamento e ainda cabe nos 300 s do host.
    expect(RUN_NOW_BUDGET_MS + fila.custoPorPaginaMs).toBeLessThan(300_000);
  });

  it("sem orçamento estourado, segue até acabar as páginas (ou maxSteps)", async () => {
    fila.pendentes = ["p1"];
    fila.executadas = [];
    fila.relogio = 0;
    fila.custoPorPaginaMs = 5_000;
    const r = await runOperationNow("p0", { userId: "u", email: "e@x" }, 20, { agora: () => fila.relogio });
    expect(r).toEqual({ ok: true, steps: 2, lastState: "COMPLETED" });
    expect(fila.pendentes).toEqual([]);
  });
});
