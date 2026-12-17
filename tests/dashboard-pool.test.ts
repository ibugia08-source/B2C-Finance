import { describe, expect, it, vi } from "vitest";
import type { Period } from "@/lib/period";

// Uma fonte ocupa o pool com seu próprio lote de consultas. Simula a
// capacidade disponível sem depender da latência do banco ou de sleeps.
const capacity = vi.hoisted(() => ({ active: 0, peak: 0 }));
async function source<T>(value: T): Promise<T> {
  capacity.active++;
  capacity.peak = Math.max(capacity.peak, capacity.active);
  try {
    if (capacity.active > 1) throw new Error("P2024: fontes concorrentes esgotaram o pool");
    await new Promise<void>((resolve) => setImmediate(resolve));
    return value;
  } finally {
    capacity.active--;
  }
}

vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/owner-cache", () => ({ ownerCached: (_key: string, fn: unknown) => fn }));
vi.mock("@/lib/services/revenue-metrics", () => ({
  getPeriodRevenue: (start: Date) => source({
    total: start.getMonth() === 9 ? 100 : 50,
    avulso: 0, mrr: 100, tcv: 0, mrrClients: 1, tcvClients: 0,
  }),
  getReceiptsSummary: (start: Date) => source({
    totalRevenue: start.getMonth() === 9 ? 80 : 40,
    extraRevenueManual: start.getMonth() === 9 ? 5 : 2.5,
    extraRevenueAutomatic: 0, mrrReceived: 80, tcvReceived: 0,
    overdueOpenAmount: 0, advanceOutValue: 0, advanceInValue: 0,
  }),
}));
vi.mock("@/lib/services/finance-metrics", () => ({
  getFinanceSummary: (period: Period) => source({ despesas: period.start.getMonth() === 9 ? 20 : 10 }),
}));

import { getDashboardMainMetrics } from "@/lib/services/dashboard-main";

describe("Dashboard com capacidade limitada de conexões", () => {
  it("calcula mês e comparativo sem sobrepor os lotes internos das fontes", async () => {
    const result = await getDashboardMainMetrics({
      key: "mes", start: new Date(2026, 9, 1), end: new Date(2026, 10, 1), label: "Outubro",
      parcial: false, decorridoAte: null, preset: "this_month",
    });
    expect(capacity.peak).toBe(1);
    expect(capacity.active).toBe(0);
    expect(result.current).toMatchObject({ faturamentoTotal: 105, recebido: 80, despesas: 20, resultado: 60, emAberto: 25 });
    expect(result.previous).toMatchObject({ faturamentoTotal: 52.5, recebido: 40, despesas: 10, resultado: 30, emAberto: 12.5 });
    expect(result.deltas.resultado.pct).toBe(1);
    expect(result.previousHasData).toBe(true);
  });
});
