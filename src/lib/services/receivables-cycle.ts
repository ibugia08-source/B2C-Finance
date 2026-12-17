import { prisma } from "@/lib/prisma";
import { getValidDueDateForMonth } from "@/lib/financial/due-date";
import { toNumber as n } from "@/lib/format";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import { chaveDiaCivil, hojeCivil } from "@/lib/civil-date";
import { MONEY_EPSILON } from "@/lib/billing-status";

/**
 * CICLO MENSAL DE RECEBIMENTOS — a "planilha mensal inteligente".
 *
 * Mês selecionado → lista de clientes que devem pagar naquele mês →
 * status de pagamento de cada um.
 *
 * Entram automaticamente no mês:
 *  - clientes ATIVOS de modalidade MRR (gera a mensalidade que faltar);
 *  - clientes TCV/avulsos com cobrança já criada para o mês (adesão,
 *    renovação, setup — criadas pelo cadastro/renovação, nunca rateadas);
 *  - cobranças adicionadas manualmente ao mês.
 * NÃO entram: Perdidos/Pausados/Inativos, removidos do mês (cobrança
 * cancelada — a geração NÃO recria) e TCV fora do mês de adesão/renovação.
 */


/*
 * Quem fatura no mês = ATIVO na competência pela linha do tempo de status
 * (REVENUE_ACTIVE_STATUSES no encerramento do mês; hoje, no mês em curso).
 */

/**
 * Garante as mensalidades MRR do mês (idempotente):
 * cria a cobrança que faltar para cada cliente MRR ativo com valor mensal.
 * Qualquer cobrança MRR já existente na competência — inclusive CANCELADA
 * (= removida do mês) — bloqueia a recriação.
 */
// Throttle em memória por (dono, competência): o ensure é idempotente e só
// gera algo novo quando entra cliente MRR ou vira o mês — não precisa rodar
// a CADA carga de /cobrancas. Mutações de agência chamam
// bustBillingCycleThrottle() (via revalidateAgency), então cliente novo
// aparece imediatamente. Reinicia em cold start — inofensivo.
const ENSURE_TTL_MS = 60 * 60 * 1000;
const lastEnsuredAt = new Map<string, number>();

export function bustBillingCycleThrottle() {
  lastEnsuredAt.clear();
}

export async function ensureMonthlyBillings(
  month: number,
  year: number
): Promise<{ created: number }> {
  const throttleKey = `${(await resolveOwnerId()) ?? "__anon__"}:${year}-${month}`;
  if (Date.now() - (lastEnsuredAt.get(throttleKey) ?? 0) < ENSURE_TTL_MS) {
    return { created: 0 };
  }
  lastEnsuredAt.set(throttleKey, Date.now());

  const monthEnd = new Date(year, month, 1);
  const today = hojeCivil();

  const [candidatos, existing] = await Promise.all([
    prisma.client.findMany({
      where: {
        modality: "MRR",
        monthlyValue: { gt: 0 },
      },
      select: {
        id: true,
        name: true,
        paymentDay: true,
        monthlyValue: true,
        startedAt: true,
        createdAt: true,
      },
    }),
    prisma.billing.findMany({
      where: {
        isTest: undefined, // duplicidade: o índice único não distingue teste (Etapa 9A)
        revenueType: "MRR",
        competenceMonth: month,
        competenceYear: year,
      },
      select: { clientId: true },
    }),
  ]);

  // Quem fatura NESTA competência é decidido pela linha do tempo de status
  // (encerramento do mês; hoje, no mês em curso) — não pelo status de hoje:
  // abrir o mês passado não gera mensalidade para quem só entrou depois nem
  // deixa de gerar para quem saiu depois (26/09/2026).
  const { getActiveClientsForCompetence } = await import("@/lib/clients/status-history");
  const { toCompetence } = await import("@/lib/competence");
  const ativos = await getActiveClientsForCompetence(toCompetence(year, month), {
    clientIds: candidatos.map((c) => c.id),
  });
  const clients = candidatos.filter((c) => ativos.has(c.id));

  const has = new Set(existing.map((b) => b.clientId));
  const rows: any[] = [];
  for (const c of clients) {
    if (has.has(c.id)) continue;
    // Só a partir do mês de entrada do cliente na carteira.
    const entered = c.startedAt ?? c.createdAt;
    if (entered && entered >= monthEnd) continue;
    const dueDate = getValidDueDateForMonth(year, month, c.paymentDay);
    rows.push({
      clientId: c.id,
      description: `Mensalidade ${String(month).padStart(2, "0")}/${year} — ${c.name}`,
      competenceMonth: month,
      competenceYear: year,
      amount: n(c.monthlyValue),
      dueDate,
      revenueType: "MRR",
      status: dueDate < today ? "OVERDUE" : "PENDING",
    });
  }

  // skipDuplicates: o throttle é por instância (serverless pode rodar duas
  // lambdas frias ao mesmo tempo) — sem isto, a corrida estouraria o índice
  // único parcial de MRR e derrubaria a renderização da página do mês.
  if (rows.length > 0)
    await prisma.billing.createMany({ data: rows, skipDuplicates: true });
  return { created: rows.length };
}

// ===================================================================
// Materialização pontual (gesto da planilha na carteira)
// ===================================================================

/**
 * Garante a cobrança de UM cliente numa competência (mesmas regras do
 * "Incluir cliente no mês"): valor/vencimento/descrição saem do CADASTRO
 * (MRR → mensalidade, TCV → valor do contrato). Se o cliente foi removido
 * do mês (marcador CANCELED), restaura em vez de duplicar. Usado pelo
 * clique PAGO/DEVENDO na coluna "Pagamento (mês)" da carteira quando o mês
 * ainda não tem cobrança — preencher a célula É o registro.
 */
export async function ensureClientBillingForMonth(
  clientId: string,
  month: number,
  year: number,
  byEmail?: string
): Promise<
  | { ok: true; billingId: string; created: boolean }
  | { ok: false; error: string }
> {
  const client = await prisma.client.findFirst({
    where: { id: clientId },
    select: {
      id: true,
      name: true,
      modality: true,
      monthlyValue: true,
      totalContractValue: true,
      paymentDay: true,
    },
  });
  if (!client) return { ok: false, error: "Cliente não encontrado." };

  const revenueType = client.modality === "TCV" ? "TCV" : "MRR";
  const amount =
    revenueType === "TCV" ? n(client.totalContractValue) : n(client.monthlyValue);
  if (!Number.isFinite(amount) || amount <= 0)
    return {
      ok: false,
      error:
        revenueType === "TCV"
          ? "Defina o valor do contrato (TCV) no cadastro do cliente antes."
          : "Defina o valor mensal no cadastro do cliente antes.",
    };

  // Cobrança viva na competência? Reusa.
  const existing = await prisma.billing.findFirst({
    where: {
      isTest: undefined, // duplicidade: o índice único não distingue teste (Etapa 9A)
      clientId: client.id,
      competenceMonth: month,
      competenceYear: year,
      revenueType,
      status: { not: "CANCELED" },
    },
    select: { id: true },
  });
  if (existing) return { ok: true, billingId: existing.id, created: false };

  const dueDate = getValidDueDateForMonth(year, month, client.paymentDay);
  const today = hojeCivil();
  const openStatus = dueDate < today ? "OVERDUE" : "PENDING";
  const compLabel = `${String(month).padStart(2, "0")}/${year}`;
  const description =
    revenueType === "TCV"
      ? `Contrato ${compLabel} — ${client.name}`
      : `Mensalidade ${compLabel} — ${client.name}`;

  // Removido do mês? Restaura o marcador em vez de duplicar.
  const canceledMarker = await prisma.billing.findFirst({
    where: {
      isTest: undefined, // duplicidade: o índice único não distingue teste (Etapa 9A)
      clientId: client.id,
      competenceMonth: month,
      competenceYear: year,
      revenueType,
      status: "CANCELED",
      // Parcela cancelada de contrato assinado não vira mensalidade do ciclo.
      contractObligationKey: null,
    },
    select: { id: true },
  });

  let billingId: string;
  if (canceledMarker) {
    // Marcador com dinheiro aplicado (legado: cancelada com parcial) volta
    // como PARTIAL/PAID — reabrir como PENDING esconderia o que já entrou.
    const marker = await prisma.billing.findUnique({
      where: { id: canceledMarker.id },
      select: { paidTotal: true },
    });
    const pago = n(marker?.paidTotal);
    const restoredStatus =
      pago >= amount - MONEY_EPSILON && pago > MONEY_EPSILON
        ? "PAID"
        : pago > MONEY_EPSILON
          ? "PARTIAL"
          : openStatus;
    await prisma.billing.update({
      where: { id: canceledMarker.id },
      data: {
        amount,
        dueDate,
        description,
        status: restoredStatus,
        canceledAt: null,
        canceledBy: null,
        cancelReason: null,
      },
    });
    billingId = canceledMarker.id;
  } else {
    const created = await prisma.billing.create({
      data: {
        clientId: client.id,
        description,
        competenceMonth: month,
        competenceYear: year,
        amount,
        dueDate,
        revenueType,
        status: openStatus,
      },
    });
    billingId = created.id;
  }

  await prisma.collectionHistory.create({
    data: {
      billingId,
      clientId: client.id,
      status: "NOT_CONTACTED",
      message: `${canceledMarker ? "Recolocado" : "Incluído"} no mês ${compLabel} pela coluna Pagamento (mês) da carteira${byEmail ? ` por ${byEmail}` : ""}.`,
    },
  });
  return { ok: true, billingId, created: true };
}

// ===================================================================
// Status da linha no ciclo (derivado — interface simples)
// ===================================================================

export type CycleStatus =
  | "UPCOMING" // A vencer
  | "PAID" // Pago no prazo
  | "PAID_LATE" // Pago com atraso (dentro do mês)
  | "PAID_OTHER_MONTH" // Recebido em outro mês (virou Receita Extra)
  | "OVERDUE" // Vencido (passou do vencimento e não pagou — automático)
  | "DELINQUENT" // Inadimplente (marcação manual na lista)
  | "PARTIAL" // Parcialmente pago (interno)
  | "REMOVED" // Removido do mês (cancelada)
  | "RENEGOTIATED"; // Renegociada: saldo migrou para um acordo (fora de A receber/Atrasado)

export const CYCLE_STATUS_LABEL: Record<CycleStatus, string> = {
  UPCOMING: "A vencer",
  PAID: "Pago",
  PAID_LATE: "Pago com atraso",
  PAID_OTHER_MONTH: "Recebido em outro mês",
  OVERDUE: "Vencido",
  DELINQUENT: "Inadimplente",
  PARTIAL: "Parcial",
  REMOVED: "Removido do mês",
  RENEGOTIATED: "Renegociada",
};

export type CycleRow = {
  billing: {
    id: string;
    status: string;
    isLate: boolean;
    paidInDifferentMonth: boolean;
    dueDate: Date;
    paidAt: Date | null;
    /** collectionStatus ESCALATED = marcado manualmente como Inadimplente */
    collectionStatus?: string | null;
  };
};

/** Deriva o status simples do ciclo + dias de atraso de uma cobrança. */
export function cycleStatusOf(
  b: CycleRow["billing"],
  today: Date = new Date()
): { status: CycleStatus; daysLate: number } {
  // Dias CIVIS: hoje = dia da Bahia; vencimento/pagamento pelo dia UTC. Sem
  // isto, depois das 21h (servidor em UTC) o que vence hoje virava vencido.
  const t = hojeCivil(today).getTime();
  const due = chaveDiaCivil(b.dueDate);
  const msDay = 86_400_000;
  if (b.status === "CANCELED") return { status: "REMOVED", daysLate: 0 };
  // Renegociada é estado PRÓPRIO: a dívida mudou para as parcelas do acordo.
  // Tratá-la como vencida/a vencer cobrava o mesmo saldo duas vezes e inflava
  // "A receber", "Atrasado" e "Vencidos" (plano de reestruturação §1.1).
  if (b.status === "RENEGOTIATED") return { status: "RENEGOTIATED", daysLate: 0 };
  if (b.status === "PAID") {
    const paid = b.paidAt ? chaveDiaCivil(b.paidAt) : null;
    const daysLate =
      paid !== null && paid > due ? Math.max(1, Math.round((paid - due) / msDay)) : 0;
    if (b.paidInDifferentMonth) return { status: "PAID_OTHER_MONTH", daysLate };
    if (b.isLate) return { status: "PAID_LATE", daysLate };
    return { status: "PAID", daysLate: 0 };
  }
  const daysLate = due < t ? Math.max(1, Math.floor((t - due) / msDay)) : 0;
  // Inadimplente = decisão manual (vale mesmo antes do vencimento).
  if (b.collectionStatus === "ESCALATED") return { status: "DELINQUENT", daysLate };
  if (daysLate > 0) return { status: "OVERDUE", daysLate };
  if (b.status === "PARTIAL") return { status: "PARTIAL", daysLate: 0 };
  return { status: "UPCOMING", daysLate: 0 };
}
