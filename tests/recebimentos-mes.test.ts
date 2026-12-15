import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  prisma, runWithoutScope, createOwner, destroyOwner, createMrrClient, createBilling,
  asOwner, type TestOwner,
} from "./support/db";
import { settleBillingPayment } from "@/lib/services/payment-accounting";
import { getReceiptsSummary, getPeriodRevenue } from "@/lib/services/revenue-metrics";
import { getFinanceSummary } from "@/lib/services/finance-metrics";
import { cycleStatusOf } from "@/lib/services/receivables-cycle";
import { renegociar } from "@/lib/services/renegotiation";
import {
  calcularRecebimentosPeriodo, getRecebimentosMes, limitesDaCompetencia, totaisDaGestaoDoMes,
  type RecebimentosMes,
} from "@/lib/metrics/recebimentos-mes";
import { percentualFolha, folhaLiquida, folhaElegivel } from "@/lib/metrics/folha";
import { periodOfMonth } from "@/lib/period";

/**
 * FONTE ÚNICA DE RECEBIMENTOS (plano de reestruturação dez/2026, §4.1 e
 * §10 itens 1 e 2). Ano 2041: exclusivo desta suíte (o dono também é
 * próprio, então nada aqui enxerga dado de outro teste).
 *
 * Massa (competências de 2041):
 *  A  set: cobrança 1000 — paga 400 em 15/09 e 600 em 05/10 (PAID_OTHER_MONTH)
 *  C  ago: cobrança 500 — paga 800 em 16/09 (500 recuperação + 300 crédito)
 *  D  nov: cobrança 700 — paga em 20/09 (adiantamento)
 *  F  set: cobrança 200 — vence 10/09, aberta (inadimplente em 20/09)
 *  G  set: cobrança 300 — vence 28/09, aberta (ainda no prazo em 20/09)
 *  E  jul: cobrança 900 — renegociada em 2 parcelas (out/nov), 1ª paga em 12/10
 *  + Receita Extra manual 300 (competência set) e entrada avulsa 150 (12/09)
 *  + folha set APROVADA (1000 − 100 de desconto) e folha out em RASCUNHO (5000)
 */

vi.mock("@/lib/auth/viewer", () => {
  const v = { id: "teste", name: "Teste", email: "teste@b2c.local", role: "ADMIN", permissions: [], personId: null };
  return {
    requirePermission: async () => v,
    tryPermission: async () => v,
    getViewer: async () => v,
    NO_PERMISSION: { ok: false, error: "Sem permissão." },
    can: () => true,
  };
});
vi.mock("@/lib/revalidate", () => ({
  revalidateAgency: () => {}, revalidateFinance: () => {}, revalidateClients: () => {},
  revalidateCatalog: () => {}, revalidatePayroll: () => {},
}));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

const ANO = 2041;
const utc = (m: number, d: number) => new Date(Date.UTC(ANO, m - 1, d));
const HOJE = new Date("2041-09-20T15:00:00Z");

let owner: TestOwner;
const ids: Record<string, string> = {};

const pay = (billingId: string, amount: number, paidAt: Date) =>
  asOwner(owner, () =>
    settleBillingPayment({ billingId, amount, paidAt, method: "PIX", accountId: null, notes: null })
  );
const mes = (month: number, hoje: Date = HOJE) => {
  const { start, end } = limitesDaCompetencia({ year: ANO, month });
  return asOwner(owner, () => calcularRecebimentosPeriodo(start, end, { hoje }));
};

beforeAll(async () => {
  owner = await createOwner();

  const A = await createMrrClient(owner, { name: "A parcial" });
  const C = await createMrrClient(owner, { name: "C pagou a mais" });
  const D = await createMrrClient(owner, { name: "D adiantou" });
  const F = await createMrrClient(owner, { name: "F vencida" });
  const G = await createMrrClient(owner, { name: "G no prazo" });
  const E = await createMrrClient(owner, { name: "E renegociou" });

  const bA = await createBilling(owner, A.id, { month: 9, year: ANO, amount: 1000, dueDate: utc(9, 10) });
  const bC = await createBilling(owner, C.id, { month: 8, year: ANO, amount: 500, dueDate: utc(8, 10) });
  const bD = await createBilling(owner, D.id, { month: 11, year: ANO, amount: 700, dueDate: utc(11, 10) });
  await createBilling(owner, F.id, { month: 9, year: ANO, amount: 200, dueDate: utc(9, 10) });
  await createBilling(owner, G.id, { month: 9, year: ANO, amount: 300, dueDate: utc(9, 28) });
  const bE = await createBilling(owner, E.id, { month: 7, year: ANO, amount: 900, dueDate: utc(7, 10) });
  Object.assign(ids, { A: A.id, E: E.id, bA: bA.id, bC: bC.id, bD: bD.id, bE: bE.id });

  expect((await pay(bA.id, 400, utc(9, 15))).ok).toBe(true);
  expect((await pay(bA.id, 600, utc(10, 5))).ok).toBe(true);
  const rC: any = await pay(bC.id, 800, utc(9, 16));
  expect(rC.ok).toBe(true);
  expect(rC.creditRemaining ?? rC.creditGenerated).toBe(300);
  expect((await pay(bD.id, 700, utc(9, 20))).ok).toBe(true);

  const acordo = await asOwner(owner, () =>
    renegociar({
      clientId: E.id, billingIds: [bE.id], parcelas: 2,
      primeiroVencimento: new Date(ANO, 9, 10),
    })
  );
  expect(acordo.ok).toBe(true);
  const parcelas = await asOwner(owner, async () =>
    prisma.billing.findMany({
      where: { settlementOfId: (acordo as any).agreementId },
      orderBy: { dueDate: "asc" },
    })
  );
  expect(parcelas).toHaveLength(2);
  ids.parcela1 = parcelas[0].id;
  expect((await pay(parcelas[0].id, 450, utc(10, 12))).ok).toBe(true);

  await asOwner(owner, async () => {
    await prisma.extraRevenue.create({
      data: {
        description: "Consultoria avulsa (manual)", amount: 300, origin: "MANUAL",
        type: "MANUAL_EXTRA_REVENUE", receivedAt: utc(9, 18), competenceMonth: 9, competenceYear: ANO,
      },
    });
    await prisma.income.create({
      data: { description: "Venda pontual sem cobrança", amount: 150, receivedAt: utc(9, 12), status: "RECEIVED" },
    });
    const emp = await prisma.employee.create({ data: { name: "Folha teste 2041", type: "PJ", baseSalary: 1000 } });
    const set = await prisma.payroll.create({ data: { month: 9, year: ANO, status: "APPROVED" } });
    await prisma.payrollItem.create({ data: { payrollId: set.id, employeeId: emp.id, kind: "SALARY", amount: 1000 } });
    await prisma.payrollItem.create({ data: { payrollId: set.id, employeeId: emp.id, kind: "DEDUCTION", amount: 100 } });
    const out = await prisma.payroll.create({ data: { month: 10, year: ANO, status: "DRAFT" } });
    await prisma.payrollItem.create({ data: { payrollId: out.id, employeeId: emp.id, kind: "SALARY", amount: 5000 } });
  });
}, 60_000);

afterAll(async () => {
  await runWithoutScope(async () => {
    await prisma.payrollItem.deleteMany({ where: { payroll: { ownerId: owner.id } } });
    await prisma.payroll.deleteMany({ where: { ownerId: owner.id } });
    await prisma.extraRevenue.deleteMany({ where: { ownerId: owner.id } });
    await prisma.income.deleteMany({ where: { ownerId: owner.id } });
    await prisma.billing.updateMany({
      where: { ownerId: owner.id },
      data: { settlementOfId: null, renegotiatedInId: null },
    });
    await prisma.renegotiationAgreement.deleteMany({ where: { ownerId: owner.id } });
  });
  await destroyOwner(owner);
});

describe("setembro: parcial no mês + quitação em outubro + receita extra", () => {
  let set: RecebimentosMes;
  beforeAll(async () => {
    set = await mes(9);
  });

  it("a parte paga em setembro conta em 'referente' e em 'recebido no mês'", () => {
    expect(set.referenteDetalhe.pagoDentroDoMes).toBe(400);
    expect(set.referenteDetalhe.pagoDepois).toBe(600);
    expect(set.recebidoReferenteAoMes).toBe(1000);
    expect(set.ponte.referentePagoNoMes).toBe(400);
  });

  it("a linha continua PAID_OTHER_MONTH e mesmo assim os 400 de setembro contam", async () => {
    const b = await asOwner(owner, async () => prisma.billing.findUniqueOrThrow({ where: { id: ids.bA } }));
    expect(cycleStatusOf(b).status).toBe("PAID_OTHER_MONTH");
    expect(totaisDaGestaoDoMes(set).referentePagoNoMes).toBe(400);
  });

  it("receita extra e avulsa aparecem SÓ em outros recebimentos", () => {
    expect(set.outrosRecebimentos).toEqual({ receitaExtraManual: 300, avulsas: 150, total: 450 });
    // recebidoNoMes não tem nada de extra: 400 (A) + 500 (C) + 700 (D).
    expect(set.recebidoNoMes).toBe(1600);
    expect(set.recebidoReferenteAoMes).toBe(1000);
    expect(set.totalGeral).toBe(2050);
  });

  it("a ponte fecha: recebido no mês = referente pago no mês + recuperação + adiantamentos", () => {
    expect(set.recuperacaoInadimplentes).toBe(500);
    expect(set.adiantamentos).toBe(700);
    expect(set.ponte.fecha).toBe(true);
    expect(set.ponte.referentePagoNoMes + set.recuperacaoInadimplentes + set.adiantamentos).toBe(set.recebidoNoMes);
    expect(set.totalGeral).toBe(set.recebidoNoMes + set.outrosRecebimentos.total);
  });

  it("pagamento a maior vai para crédito e NÃO para recuperação", async () => {
    expect(set.excedenteCredito).toBe(300);
    expect(set.recuperacaoInadimplentes).toBe(500); // não 800
    // A fonte antiga do "Recuperado" de /inadimplencia (Income RECOVERY) leva
    // o valor cheio do pagamento — era ela que inflava a recuperação.
    const income = await asOwner(owner, async () =>
      prisma.income.aggregate({
        where: { revenueType: "RECOVERY", status: "RECEIVED", receivedAt: { gte: new Date(ANO, 8, 1), lt: new Date(ANO, 9, 1) } },
        _sum: { amount: true },
      })
    );
    expect(Number(income._sum.amount)).toBe(800);
  });

  it("esperado, inadimplentes e ainda aberto da competência", () => {
    expect(set.esperado).toBe(1500); // A 1000 + F 200 + G 300
    expect(set.inadimplentes).toBe(200);
    expect(set.aindaAberto).toBe(300);
    const t = totaisDaGestaoDoMes(set);
    expect(t.aReceber).toBe(500);
    expect(t.atrasado).toBe(200);
  });

  it("tem legenda dizendo o que inclui e o que não inclui", () => {
    expect(set.legendas.recebidoNoMes).toMatch(/inclui parciais; não inclui receita extra/);
    expect(set.legendas.recebidoReferenteAoMes).toMatch(/inclui parciais; não inclui receita extra/);
    expect(set.legendas.totalGeral).toMatch(/inclui receita extra/);
  });
});

describe("outubro: o resto vira recuperação (e a parcela de acordo também)", () => {
  it("os 600 de A e a parcela do acordo entram como recuperação", async () => {
    const out = await mes(10, new Date("2041-10-20T15:00:00Z"));
    expect(out.recebidoNoMes).toBe(1050);
    expect(out.recuperacaoInadimplentes).toBe(1050);
    expect(out.recuperacaoAcordos).toBe(450);
    expect(out.ponte.referentePagoNoMes).toBe(0);
    expect(out.adiantamentos).toBe(0);
    expect(out.ponte.fecha).toBe(true);
  });
});

describe("adiantamento", () => {
  it("pago em setembro para novembro: adiantamento em set, 'pago antes' em nov", async () => {
    const nov = await mes(11, new Date("2041-11-20T15:00:00Z"));
    expect(nov.referenteDetalhe.pagoAntes).toBe(700);
    expect(nov.recebidoReferenteAoMes).toBe(700);
    expect(nov.recebidoNoMes).toBe(0);
    expect(nov.esperado).toBe(700); // a 2ª parcela do acordo NÃO entra
  });
});

describe("renegociação", () => {
  it("RENEGOTIATED tem estado próprio, fora de A receber/Atrasado", async () => {
    const b = await asOwner(owner, async () => prisma.billing.findUniqueOrThrow({ where: { id: ids.bE } }));
    expect(b.status).toBe("RENEGOTIATED");
    expect(cycleStatusOf(b, new Date("2041-10-20T15:00:00Z"))).toEqual({ status: "RENEGOTIATED", daysLate: 0 });
    const jul = await mes(7, new Date("2041-10-20T15:00:00Z"));
    expect(jul.esperado).toBe(0);
    expect(jul.inadimplentes).toBe(0);
    expect(jul.aindaAberto).toBe(0);
    expect(totaisDaGestaoDoMes(jul).aReceber).toBe(0);
  });

  it("parcelas SETTLEMENT_ONLY nascem como recuperação e ficam fora do esperado e do faturamento", async () => {
    const p = await asOwner(owner, async () => prisma.billing.findUniqueOrThrow({ where: { id: ids.parcela1 } }));
    expect(p.recognitionMode).toBe("SETTLEMENT_ONLY");
    expect(p.revenueType).toBe("RECOVERY");
    const out = await mes(10, new Date("2041-10-20T15:00:00Z"));
    expect(out.esperado).toBe(0);
    expect(out.parcelasAcordo.valor).toBe(450);
    const { start, end } = limitesDaCompetencia({ year: ANO, month: 10 });
    const receita = await asOwner(owner, () => getPeriodRevenue(start, end, { clientId: ids.E }));
    expect(receita.avulso).toBe(0);
    expect(receita.tcv).toBe(0);
    const resumo = await asOwner(owner, () => getReceiptsSummary(start, end));
    expect(resumo.expectedTotal).toBe(0);
  });
});

describe("PARIDADE: card/motor, /cobrancas, relatório e API devolvem o mesmo número", () => {
  it("setembro, em todas as superfícies", async () => {
    const { start, end } = limitesDaCompetencia({ year: ANO, month: 9 });
    const fonte = await asOwner(owner, () => getRecebimentosMes({ year: ANO, month: 9 }));
    const card = await asOwner(owner, () => getReceiptsSummary(start, end));

    // Card do Dashboard (getReceiptsSummary.totalRevenue = "Recebido").
    expect(card.totalRevenue).toBe(fonte.totalGeral);
    expect(card.expectedTotal).toBe(fonte.esperado);
    expect(card.paidDifferentMonthValue).toBe(fonte.recuperacaoInadimplentes);
    expect(card.extraRevenueManual).toBe(fonte.outrosRecebimentos.total);

    // Motor de métricas (Dashboard, comparativo, fotografia).
    const { computePeriodMetrics } = await import("@/lib/metrics/engine");
    const m = await asOwner(owner, () => computePeriodMetrics(periodOfMonth(ANO, 9)));
    expect(m.recebido_caixa.value).toBe(fonte.totalGeral);
    expect(m.recebido_competencia.value).toBe(fonte.totalGeral); // legado, mesmo valor
    expect(m.recebido_no_mes.value).toBe(fonte.recebidoNoMes);
    expect(m.recebido_referente_mes.value).toBe(fonte.recebidoReferenteAoMes);
    expect(m.recuperacao.value).toBe(fonte.recuperacaoInadimplentes);
    expect(m.adiantamentos.value).toBe(fonte.adiantamentos);
    expect(m.outros_recebimentos.value).toBe(fonte.outrosRecebimentos.total);
    expect(m.esperado_competencia.value).toBe(fonte.esperado);

    // /cobrancas (cálculo extraído da página).
    const t = totaisDaGestaoDoMes(fonte);
    expect(t.recebido).toBe(fonte.recebidoNoMes);
    expect(t.totalGeral).toBe(card.totalRevenue);

    // Relatório (tela, CSV e PDF usam o mesmo build).
    const { buildRecebimentos } = await import("@/lib/reports/definitions/recebimentos");
    const linhas = await asOwner(owner, () => buildRecebimentos({ period: periodOfMonth(ANO, 9) }));
    const soma = (k: string) => Math.round(linhas.reduce((s, r) => s + Number(r[k] ?? 0), 0) * 100) / 100;
    expect(soma("valor")).toBe(fonte.recebidoNoMes);
    expect(soma("receitaExtra")).toBe(fonte.outrosRecebimentos.receitaExtraManual);
    expect(soma("avulsa")).toBe(fonte.outrosRecebimentos.avulsas);
    expect(soma("total")).toBe(fonte.totalGeral);

    // API v1 (dashboard/summary e reports/monthly).
    const api = await import("@/lib/api/v1/insights");
    const ind = await asOwner(owner, () => api.indicadoresDaCompetencia("2041-09" as any));
    expect(ind.metrics.recebido_caixa.value).toBe(fonte.totalGeral);
    expect(ind.metrics.recebido_no_mes.value).toBe(fonte.recebidoNoMes);
    const rec = await asOwner(owner, () => api.recebimentosDaCompetenciaApi("2041-09" as any));
    expect(rec.grandTotal).toBe(fonte.totalGeral);
    expect(rec.receivedInMonth).toBe(fonte.recebidoNoMes);
    expect(rec.receivedForCompetence).toBe(fonte.recebidoReferenteAoMes);
    expect(rec.bridge.fecha).toBe(true);
  }, 60_000);
});

describe("% da folha — definição única", () => {
  it("regras puras: rascunho fora, desconto negativo, denominador zero → null", () => {
    expect(folhaElegivel("DRAFT")).toBe(false);
    expect(folhaElegivel("APPROVED")).toBe(true);
    expect(folhaElegivel("PAID")).toBe(true);
    expect(folhaLiquida([{ kind: "SALARY", amount: 1000 }, { kind: "DEDUCTION", amount: 100 }])).toBe(900);
    expect(percentualFolha(900, 0)).toBeNull();
    expect(percentualFolha(900, 3000)).toBeCloseTo(0.3, 6);
  });

  it("motor, Gestão do Mês e Histórico Anual dão o mesmo % (rascunho excluído, desconto negativo)", async () => {
    const periodo = periodOfMonth(ANO, 9);
    const fin = await asOwner(owner, () => getFinanceSummary(periodo));
    expect(fin.folhaPeriodo).toBe(900);
    const finOut = await asOwner(owner, () => getFinanceSummary(periodOfMonth(ANO, 10)));
    expect(finOut.folhaPeriodo).toBe(0); // folha de outubro está em rascunho

    const { computePeriodMetrics, percentualFolhaDoPeriodo } = await import("@/lib/metrics/engine");
    const m = await asOwner(owner, () => computePeriodMetrics(periodo));
    const leve = await asOwner(owner, () => percentualFolhaDoPeriodo(periodo));
    expect(leve.folha).toBe(900);
    expect(leve.value).not.toBeNull();
    expect(m.percentual_folha.value).toBeCloseTo(leve.value!, 10);
    expect(leve.value).toBeCloseTo(900 / leve.faturamento, 10);

    const { getAnnualPanel } = await import("@/lib/services/annual-panel");
    const anual = await asOwner(owner, () => getAnnualPanel(ANO));
    expect(anual.folha[8]).toBe(900);
    expect(anual.folha[9]).toBe(0); // rascunho não entra
    expect(anual.percentualFolha[8]).toBeCloseTo(900 / anual.esperado[8], 10);
    expect(anual.esperado[8]).toBeCloseTo(leve.faturamento, 6);
  }, 60_000);
});
