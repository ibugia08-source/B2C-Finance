import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HOMOLOG_ENV } from "./support/homolog-env";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, createMrrClient, type TestOwner } from "./support/db";

/**
 * ETAPA 9A — REGISTROS SINTÉTICOS (isTest) FORA DAS CONSULTAS DE PRODUÇÃO.
 * Banco local de testes; registros de teste criados direto (como a
 * conciliação sintética da homologação faria).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {}, unstable_cache: (fn: any) => fn }));

import { withTestRecords } from "@/lib/prisma";
import { mrrAtivo, tcvVendido, generateBillingsForContract } from "@/lib/services/contract-metrics";
import { getDelinquentClients } from "@/lib/services/billing-metrics";
import { settleBillingPayment } from "@/lib/services/payment-accounting";
import { ensureClientBillingForMonth } from "@/lib/services/receivables-cycle";
import { showTestRecords, effectiveEnv, syntheticRecordsAllowed } from "@/lib/env/environment";

let A: TestOwner;
let cliente: { id: string };
let real: { contract: string; billing: string; vencida: string };
let teste: { contract: string; billing: string; vencida: string };

beforeAll(async () => {
  A = await createOwner();
  cliente = await createMrrClient(A, { name: "Cliente com teste e real" });
  const mk = async (isTest: boolean, mes: number) =>
    runWithoutScope(async () => {
      const c = await prisma.contract.create({ data: { ownerId: A.id, clientId: cliente.id, title: isTest ? "Acordo [TESTE]" : "Acordo real", type: "TCV", status: "ACTIVE", recurrence: "NONE", totalValue: isTest ? 9000 : 3000, monthlyValue: 0, startDate: new Date("2026-10-01T00:00:00Z"), endDate: new Date("2026-12-31T00:00:00Z"), isTest } });
      const b = await prisma.billing.create({ data: { ownerId: A.id, clientId: cliente.id, contractId: c.id, description: isTest ? "TCV teste" : "TCV real", competenceMonth: mes, competenceYear: 2026, amount: isTest ? 9000 : 3000, dueDate: new Date(`2026-${String(mes).padStart(2, "0")}-15T00:00:00Z`), revenueType: "TCV", isTest } });
      const v = await prisma.billing.create({ data: { ownerId: A.id, clientId: cliente.id, contractId: c.id, description: isTest ? "Vencida teste" : "Vencida real", competenceMonth: 1, competenceYear: 2026, amount: isTest ? 700 : 100, dueDate: new Date("2026-01-10T00:00:00Z"), status: "OVERDUE", revenueType: "TCV", isTest } });
      return { contract: c.id, billing: b.id, vencida: v.id };
    });
  real = await mk(false, 10);
  teste = await mk(true, 11);
});
afterEach(() => {
  delete process.env.B2C_SHOW_TEST_RECORDS;
});
afterAll(async () => {
  await destroyOwner(A);
});

describe("consultas de produção excluem registros de teste", () => {
  it("listas, contagens e somas de cobranças e acordos", async () => {
    const ids = (await asOwner(A, async () => await prisma.billing.findMany({ where: { clientId: cliente.id }, select: { id: true } }))).map((b) => b.id).sort();
    expect(ids).toEqual([real.billing, real.vencida].sort());
    expect(await asOwner(A, async () => await prisma.contract.count({ where: { clientId: cliente.id } }))).toBe(1);
    const soma = await asOwner(A, async () => await prisma.billing.aggregate({ where: { clientId: cliente.id }, _sum: { amount: true } }));
    expect(Number(soma._sum.amount)).toBe(3100);
    expect(await asOwner(A, () => tcvVendido(new Date("2026-01-01"), new Date("2026-12-31"), cliente.id))).toBe(3000);
    expect(await asOwner(A, () => mrrAtivo(cliente.id))).toBe(0);
  });

  it("inadimplência (dashboard, /inadimplencia, API e relatório usam a mesma consulta)", async () => {
    const d = await asOwner(A, () => getDelinquentClients({ agora: new Date("2026-10-16T12:00:00Z") }));
    const meu = d.find((x) => x.clientId === cliente.id);
    expect(meu).toBeTruthy();
    // Em 16/10, tanto janeiro (100) quanto outubro (3000) estão vencidos.
    // Confere valores, sem procurar "700" em IDs aleatórios serializados.
    expect(meu!.totalOverdue).toBe(3100);
    expect(meu!.billingCount).toBe(2);
  });

  it("pagamentos e receitas ligados a cobrança/acordo de teste ficam de fora; excedente nunca cruza teste × real", async () => {
    const r = await asOwner(A, () => settleBillingPayment({ billingId: teste.billing, amount: 9500, paidAt: new Date("2026-10-16T12:00:00Z"), method: "PIX", accountId: null, notes: null }));
    expect((r as any).ok).toBe(true);
    // Excedente do pagamento de TESTE não quitou cobrança REAL.
    const realDepois = await runWithoutScope(async () => prisma.billing.findUniqueOrThrow({ where: { id: real.vencida } }));
    expect(Number(realDepois.paidTotal)).toBe(0);
    expect(await asOwner(A, async () => await prisma.payment.count({ where: { billing: { clientId: cliente.id } } }))).toBe(0);
    expect(await asOwner(A, async () => await prisma.income.count({ where: { clientId: cliente.id } }))).toBe(0);
    expect(await asOwner(A, async () => await prisma.paymentApplication.count({ where: { billing: { clientId: cliente.id } } }))).toBe(0);
    // Com withTestRecords (dossiê), o registro de teste aparece.
    expect(await asOwner(A, () => withTestRecords(async () => await prisma.payment.count({ where: { billing: { clientId: cliente.id } } })))).toBe(1);
    // Pagamento REAL segue contado normalmente.
    await asOwner(A, () => settleBillingPayment({ billingId: real.billing, amount: 3000, paidAt: new Date("2026-10-16T12:00:00Z"), method: "PIX", accountId: null, notes: null }));
    expect(await asOwner(A, async () => await prisma.payment.count({ where: { billing: { clientId: cliente.id } } }))).toBe(1);
  });

  it("homologação/local pode mostrar registros de teste (identificados); produção nunca", async () => {
    expect(effectiveEnv({ APP_ENV: "production", POSTGRES_PRISMA_URL: "postgres://x@db.exemplo.com/b2c" })).toBe("production");
    expect(showTestRecords({ APP_ENV: "production", B2C_SHOW_TEST_RECORDS: "1", POSTGRES_PRISMA_URL: "postgres://x@db.exemplo.com/b2c" })).toBe(false);
    // 9B.1: "homolog" no nome não autoriza; só a configuração explícita dos recursos.
    expect(showTestRecords({ APP_ENV: "staging", B2C_SHOW_TEST_RECORDS: "1", NODE_ENV: "production", POSTGRES_PRISMA_URL: "postgres://x@db-homolog.exemplo.com/b2c_homolog" })).toBe(false);
    expect(showTestRecords({ ...HOMOLOG_ENV, B2C_SHOW_TEST_RECORDS: "1" })).toBe(true);
    expect(syntheticRecordsAllowed({ NODE_ENV: "production", POSTGRES_PRISMA_URL: "postgres://x@127.0.0.1/db" })).toBe(false);
    process.env.B2C_SHOW_TEST_RECORDS = "1";
    expect(await asOwner(A, async () => await prisma.contract.count({ where: { clientId: cliente.id } }))).toBe(2);
  });

  it("checagem de duplicidade e geração de cobranças continuam vendo/respeitando a marca", async () => {
    // MRR de TESTE na competência: o ciclo mensal não tenta criar outra (índice único não distingue teste).
    await runWithoutScope(async () => prisma.billing.create({ data: { ownerId: A.id, clientId: cliente.id, description: "MRR teste 12/2026", competenceMonth: 12, competenceYear: 2026, amount: 1000, dueDate: new Date("2026-12-10T00:00:00Z"), revenueType: "MRR", isTest: true } }));
    await expect(asOwner(A, () => ensureClientBillingForMonth(cliente.id, 12, 2026))).resolves.toBeTruthy();
    // Gerar cobranças de acordo de teste herda a marca (antes quebrava na trava teste × real).
    const g = await asOwner(A, () => generateBillingsForContract(teste.contract));
    expect(g.created).toBeGreaterThanOrEqual(0);
    const geradas = await runWithoutScope(async () => prisma.billing.findMany({ where: { contractId: teste.contract } }));
    expect(geradas.every((b) => b.isTest)).toBe(true);
  });
});
