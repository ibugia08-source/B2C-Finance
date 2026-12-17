import { prisma } from "@/lib/prisma";
import { getValidDueDateForMonth } from "@/lib/financial/due-date";
import { toNumber as n } from "@/lib/format";
import { civilDateKeyOf } from "@/lib/competence";
import { monthlyCycles } from "@/lib/contracts/terms";

/**
 * Métricas contratuais da agência — separação explícita entre:
 *  - TCV (valor contratado total)         → Contract.totalValue
 *  - MRR ativo (recorrência mensal)       → Σ monthlyValue vigente
 *  - Receita reconhecida por competência  → Σ monthlyValue dos contratos
 *    vigentes NO MÊS (independe do caixa)
 *  - Caixa (recebido de fato)             → Payments/Income (módulo Cobranças)
 *
 * Exemplo canônico: contrato de R$ 5.100 por 3 meses →
 *  TCV 5.100 · reconhecida 1.700/mês · MRR equivalente 1.700 na vigência.
 */


/** Contratos considerados "vigentes" para MRR. */
const LIVE_STATUSES = ["ACTIVE", "RENEWAL"] as const;

/**
 * MRR ativo agora: Σ monthlyValue dos contratos vigentes hoje.
 *
 * ATENÇÃO — métrica CONTRATUAL, diferente do MRR de faturamento
 * (revenue-metrics.getPeriodRevenue, baseado em Client.monthlyValue e
 * cobranças). Os dois coexistem de propósito: este mede carteira de
 * contratos; o outro, faturamento por competência.
 */
export async function mrrAtivo(clientId?: string): Promise<number> {
  const today = new Date();
  const agg = await prisma.contract.aggregate({
    where: {
      ...(clientId ? { clientId } : {}),
      status: { in: LIVE_STATUSES as any },
      startDate: { lte: today },
      OR: [{ endDate: null }, { endDate: { gte: today } }],
    },
    _sum: { monthlyValue: true },
  });
  return n(agg._sum.monthlyValue);
}

/** TCV vendido no período (por data de início do contrato). */
export async function tcvVendido(start: Date, end: Date, clientId?: string): Promise<number> {
  const agg = await prisma.contract.aggregate({
    where: {
      ...(clientId ? { clientId } : {}),
      startDate: { gte: start, lt: end },
      status: { notIn: ["CANCELED"] },
    },
    _sum: { totalValue: true },
  });
  return n(agg._sum.totalValue);
}

/**
 * Receita reconhecida por competência no mês (ref):
 * Σ monthlyValue dos contratos cuja vigência cobre o mês.
 * (setupFee não entra — é reconhecido via cobrança SETUP.)
 */
export async function receitaReconhecidaMes(ref = new Date()): Promise<number> {
  const monthStart = new Date(ref.getFullYear(), ref.getMonth(), 1);
  const monthEnd = new Date(ref.getFullYear(), ref.getMonth() + 1, 1);
  const agg = await prisma.contract.aggregate({
    where: {
      status: { notIn: ["CANCELED", "PENDING"] },
      startDate: { lt: monthEnd },
      OR: [{ endDate: null }, { endDate: { gte: monthStart } }],
    },
    _sum: { monthlyValue: true },
  });
  return n(agg._sum.monthlyValue);
}

/** Contratos vencidos: passaram do fim/renovação sem encerrar. */
export function vencidosWhere(): any {
  const today = new Date();
  return {
    OR: [
      { status: "OVERDUE" },
      {
        status: { in: LIVE_STATUSES as any },
        OR: [
          { endDate: { not: null, lt: today } },
          { renewalDate: { not: null, lt: today } },
        ],
      },
    ],
  };
}

// ===================================================================
// Geração de cobranças a partir do contrato
// ===================================================================

/** Meses (1º dia) entre start e end, inclusivo por mês. Cap de segurança. */
function monthsBetween(start: Date, end: Date, cap = 36): { m: number; y: number }[] {
  const out: { m: number; y: number }[] = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  const last = new Date(end.getFullYear(), end.getMonth(), 1);
  while (cur <= last && out.length < cap) {
    out.push({ m: cur.getMonth() + 1, y: cur.getFullYear() });
    cur.setMonth(cur.getMonth() + 1);
  }
  return out;
}

/** Competências (mês de início + i) para cada ciclo da vigência. Cap de segurança. */
function cycleCompetences(start: Date, end: Date, cap = 36): { m: number; y: number }[] {
  const cycles = Math.min(cap, monthlyCycles(civilDateKeyOf(start), civilDateKeyOf(end)));
  const out: { m: number; y: number }[] = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  for (let i = 0; i < cycles; i++) {
    out.push({ m: cur.getMonth() + 1, y: cur.getFullYear() });
    cur.setMonth(cur.getMonth() + 1);
  }
  return out;
}

function dueDateFor(y: number, m: number, billingDay: number, notBefore: Date): Date {
  // Dia recorrente 1-31 ajustado ao último dia válido do mês (§8).
  const d = getValidDueDateForMonth(y, m, billingDay);
  return d < notBefore ? notBefore : d;
}

export type GenerateResult = { created: number; skipped: number };

/**
 * Gera as cobranças (Billing) que faltam para um contrato:
 *  - recorrente: uma por mês de competência, do início até endDate
 *    (ou até o mês atual, para contratos sem fim);
 *  - avulso/NONE: uma única cobrança do valor total;
 *  - setupFee: cobrança extra SETUP no primeiro mês.
 * Idempotente: competências que já têm cobrança são puladas.
 */
export async function generateBillingsForContract(
  contractId: string
): Promise<GenerateResult> {
  const contract = await prisma.contract.findUnique({
    where: { id: contractId },
    select: {
      id: true,
      clientId: true,
      title: true,
      type: true,
      recurrence: true,
      monthlyValue: true,
      totalValue: true,
      setupFee: true,
      startDate: true,
      endDate: true,
      billingDay: true,
      status: true,
      isTest: true,
    },
  });
  if (!contract) return { created: 0, skipped: 0 };

  const today = new Date();
  const revenueType =
    contract.type === "TCV"
      ? "TCV"
      : contract.type === "ONE_TIME"
        ? "ONE_TIME"
        : contract.type === "SETUP"
          ? "SETUP"
          : "MRR";

  // DEDUPE EM DUAS CAMADAS (auditoria 2026-08-13):
  //  - MRR: por CLIENTE — as mensalidades do ciclo (ensureMonthlyBillings)
  //    nascem SEM contractId e o dedupe antigo por contractId não as
  //    enxergava ("Gerar cobranças" duplicava a base inteira). Invariante:
  //    UMA mensalidade viva por (cliente, competência) — reforçada também
  //    pelo índice único parcial no banco. CANCELED conta como existente de
  //    propósito (removido do mês não é recriado, mesma regra do ciclo).
  //  - TCV/ONE_TIME/SETUP: por CONTRATO (comportamento original) — esses
  //    tipos PODEM legitimamente repetir na mesma competência (segunda venda
  //    TCV, setup de outro contrato, upsell); dedupe por cliente aqui
  //    engoliria receita real em silêncio.
  const existing = await prisma.billing.findMany({
    where: { isTest: undefined, clientId: contract.clientId },
    select: {
      competenceMonth: true,
      competenceYear: true,
      revenueType: true,
      contractId: true,
    },
  });
  const key = (b: { competenceYear: number; competenceMonth: number; revenueType: string }) =>
    `${b.competenceYear}-${b.competenceMonth}-${b.revenueType}`;
  const clientMrr = new Set(
    existing.filter((b) => b.revenueType === "MRR").map(key)
  );
  const contractHas = new Set(
    existing.filter((b) => b.contractId === contract.id).map(key)
  );
  const has = {
    has: (k: string) =>
      contractHas.has(k) || (k.endsWith("-MRR") && clientMrr.has(k)),
    size: contractHas.size,
  };

  const toCreate: any[] = [];
  const startM = contract.startDate;
  const first = { m: startM.getMonth() + 1, y: startM.getFullYear() };

  // TCV é SEMPRE cobrança única (valor cheio no mês da venda) — nunca rateado,
  // mesmo que um contrato antigo tenha ficado com recurrence != NONE.
  const oneShot =
    contract.recurrence === "NONE" ||
    contract.type === "TCV" ||
    contract.type === "ONE_TIME" ||
    contract.type === "SETUP";

  if (oneShot) {
    const amount = n(contract.totalValue) || n(contract.monthlyValue);
    if (amount > 0 && !has.has(`${first.y}-${first.m}-${revenueType}`)) {
      toCreate.push({
        clientId: contract.clientId,
        contractId: contract.id,
        description: `${contract.title} — ${String(first.m).padStart(2, "0")}/${first.y}`,
        competenceMonth: first.m,
        competenceYear: first.y,
        amount,
        dueDate: dueDateFor(first.y, first.m, contract.billingDay, contract.startDate),
        revenueType,
      });
    }
  } else {
    // Com fim: uma competência por CICLO da vigência, a partir do mês de
    // início (15/10 → 14/01 = 3 ciclos = out, nov, dez — nunca janeiro extra).
    // Sem fim: até o mês atual, como antes. Cobranças já existentes seguem
    // intocadas (dedupe abaixo); isto só decide o que FALTA criar.
    const months = contract.endDate
      ? cycleCompetences(contract.startDate, contract.endDate)
      : monthsBetween(contract.startDate, today);
    const monthly = n(contract.monthlyValue);
    if (monthly > 0) {
      for (const { m, y } of months) {
        if (has.has(`${y}-${m}-${revenueType}`)) continue;
        toCreate.push({
          clientId: contract.clientId,
          contractId: contract.id,
          description: `${contract.title} — ${String(m).padStart(2, "0")}/${y}`,
          competenceMonth: m,
          competenceYear: y,
          amount: monthly,
          dueDate: dueDateFor(y, m, contract.billingDay, contract.startDate),
          revenueType,
        });
      }
    }
  }

  // Setup: cobrança extra no primeiro mês.
  if (n(contract.setupFee) > 0 && !has.has(`${first.y}-${first.m}-SETUP`)) {
    toCreate.push({
      clientId: contract.clientId,
      contractId: contract.id,
      description: `${contract.title} — setup`,
      competenceMonth: first.m,
      competenceYear: first.y,
      amount: n(contract.setupFee),
      dueDate: dueDateFor(first.y, first.m, contract.billingDay, contract.startDate),
      revenueType: "SETUP",
    });
  }

  // Vencidas no passado nascem OVERDUE (histórico honesto).
  // Etapa 9A: cobrança herda a marca de teste do acordo (o banco exige coerência).
  const rows = toCreate.map((b) => ({
    isTest: contract.isTest,
    ...b,
    status: b.dueDate < today ? "OVERDUE" : "PENDING",
  }));

  // skipDuplicates: corrida com o ciclo/outra instância degrada em no-op
  // (ON CONFLICT DO NOTHING cobre o índice único parcial de MRR).
  if (rows.length > 0)
    await prisma.billing.createMany({ data: rows, skipDuplicates: true });
  return { created: rows.length, skipped: has.size };
}

/**
 * Gera as cobranças do mês corrente para os contratos vigentes — pela MESMA
 * seleção da prévia de "Gerar cobranças do mês" (services/billing-generation):
 * status do cliente na competência pela linha do tempo, modalidade × tipo do
 * contrato, entrada do cliente. Meses PASSADOS ausentes não são criados aqui
 * (só pela prévia, marcados um a um). `skipped` = contratos/itens ignorados.
 */
export async function generateBillingsForAllActive(): Promise<GenerateResult> {
  const { executarGeracaoDeCobrancas } = await import("@/lib/services/billing-generation");
  const r = await executarGeracaoDeCobrancas();
  return { created: r.criadas, skipped: r.ignorados.length };
}
