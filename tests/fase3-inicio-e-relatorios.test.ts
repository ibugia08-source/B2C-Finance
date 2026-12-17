import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  asOwner, createBilling, createOwner, createMrrClient, destroyOwner, type TestOwner,
} from "./support/db";
import type { ReportQuery } from "@/lib/reports/query";

vi.mock("next/cache", async (orig) => ({
  ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {},
  unstable_cache: (fn: any) => fn,
}));

/**
 * FASE 3 — os relatórios no formato do Israel e o painel Início rodam contra
 * o banco local (só leitura) e batem com a fonte única. Competência de
 * mar/2036: exclusiva desta suíte.
 */

const MAR = {
  period: {
    key: "custom", start: new Date(2036, 2, 1), end: new Date(2036, 3, 1),
    label: "", parcial: false, decorridoAte: null, preset: "custom",
  },
} as ReportQuery;

let dono: TestOwner;

beforeAll(async () => {
  dono = await createOwner();
  const c = await createMrrClient(dono, { name: "Fase3 Cliente", monthlyValue: 700 });
  await createBilling(dono, c.id, { month: 3, year: 2036, amount: 700, dueDate: new Date(Date.UTC(2036, 2, 10)) });
});
afterAll(async () => {
  await destroyOwner(dono);
});

describe("relatórios do Israel", () => {
  it("recebimentos-mensal: uma linha por mês, esperado da fonte única", async () => {
    const { recebimentosMensalReport } = await import("@/lib/reports/definitions/listas-israel");
    const { calcularRecebimentosPeriodo } = await import("@/lib/metrics/recebimentos-mes");
    const [rows, fonte] = await asOwner(dono, async () =>
      Promise.all([
        recebimentosMensalReport.build(MAR),
        calcularRecebimentosPeriodo(MAR.period.start, MAR.period.end),
      ])
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].mesRotulo).toBe("março/2036");
    expect(rows[0].esperado).toBe(fonte.esperado);
    expect(rows[0].esperado).toBe(700);
    expect(rows[0].aindaAberto).toBe(fonte.aindaAberto);
  });

  it("pagou-falta-mes: cliente com saldo aparece em Falta com o prefixo", async () => {
    const { pagouFaltaReport } = await import("@/lib/reports/definitions/listas-israel");
    const rows = await asOwner(dono, async () => pagouFaltaReport.build(MAR));
    expect(rows).toEqual([
      expect.objectContaining({ situacao: "Falta", cliente: "MRR - Fase3 Cliente", saldo: 700 }),
    ]);
  });
});

describe("Início", () => {
  it("monta o painel sem gravar nada e com links para as listas", async () => {
    const { montarInicio } = await import("@/lib/services/inicio");
    const d = await asOwner(dono, async () => montarInicio());
    expect(d.competencia).toMatch(/^\d{4}-\d{2}$/);
    expect(d.folha.href).toContain("/folha?mes=");
    expect(Array.isArray(d.alertas.cadastro)).toBe(true);
    expect(d.recebimentos.legendas.recebidoNoMes).toBeTruthy();
  });
});
