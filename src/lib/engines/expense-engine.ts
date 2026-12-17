import { prisma } from "@/lib/prisma";
import { competenceOfCivil } from "@/lib/competence";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { post } from "@/lib/accounting/engine";
import { publish } from "@/lib/outbox";
import { currentWorkspaceId } from "@/lib/services/workspace";
import { toNumber as n } from "@/lib/format";
import { chaveDiaCivil, hojeCivil, hojeCivilParaGravar } from "@/lib/civil-date";
import { contextFromRequest } from "./context";
import { guardPeriod, guardPermission } from "./guards";
import type { EngineResult } from "./payment-engine";

/**
 * ExpenseEngine (F1.5 · ref. 03 §4.1).
 *
 * Mesmo pipeline do PaymentEngine, do lado das saídas.
 *
 * LIMITE DECLARADO: marcar uma despesa a prazo como PAGA deveria postar
 * PAYABLE_SETTLED no razão. Esse evento está na matriz de 01 §3.10 mas
 * ainda NÃO é implementado pelo motor contábil (a F0.8 implementou cinco
 * eventos; o resto é F3.1). O motor contábil RECUSA evento não
 * implementado em vez de improvisar um lançamento — que é o
 * comportamento certo —, então aqui a liquidação gera trilha e aviso, mas
 * não lançamento. Quando a F3.1 implementar o evento, basta trocar a
 * constante abaixo: o ponto de chamada já existe.
 */

const STATUS_PAGO = "pago";

/** Formas de pagamento aceitas (gravadas em `Transaction.origin`). */
export const FORMAS_DE_PAGAMENTO = ["cartao", "pix", "debito", "boleto", "dinheiro"] as const;
export type FormaDePagamento = (typeof FORMAS_DE_PAGAMENTO)[number];

export type SetStatusOptions = { reason?: string | null };

export type PagarDespesaOptions = {
  reason?: string | null;
  /** Data CIVIL do pagamento. Padrão: hoje (dia da Bahia). Não pode ser futura. */
  paidAt?: Date | null;
  /** Valor pago AGORA. Padrão: o saldo inteiro. Menor que o saldo = parcial. */
  paidAmount?: number | null;
  /** Forma de pagamento. Sem ela, a forma já gravada é mantida. */
  method?: FormaDePagamento | null;
};

export type ResultadoDoPagamento = {
  alreadyPaid: boolean;
  /** true quando o saldo zerou e a despesa passou a "pago". */
  quitada: boolean;
  /** Total pago acumulado. */
  paidAmount: number;
  /** O que ainda falta pagar. */
  saldo: number;
};

const centavo = (v: number) => Math.round(v * 100) / 100;

/**
 * PAGAR DESPESA (Reestruturação 2026-12, plano §4.4).
 *
 * Antes, "marcar como pago" só trocava o status: sem data, sem valor, sem
 * forma. Agora grava:
 *  · `paidAt`  — a data informada (padrão hoje, dia civil); data futura é recusada;
 *  · `paidAmount` — ACUMULADO: um segundo pagamento parcial soma ao primeiro.
 *    Enquanto não cobre o valor, a despesa continua PENDENTE e o saldo
 *    (valor − pago) é o que aparece como dívida;
 *  · `origin` — a forma informada; sem forma, a já gravada FICA (importação
 *    com pix/boleto não é mais sobrescrita).
 * Tudo com AuditLog campo a campo (o valor antigo fica na trilha).
 */
export async function pagarDespesa(
  id: string,
  opts: PagarDespesaOptions = {}
): Promise<EngineResult<ResultadoDoPagamento>> {
  const perm = await guardPermission("despesas.marcar_como_paga");
  if (!perm.ok) return perm;

  const despesa = await prisma.transaction.findUnique({
    where: { id },
    select: {
      id: true, date: true, status: true, amount: true, paidAmount: true, paidAt: true,
      origin: true, ownerId: true,
    },
  });
  if (!despesa) return { ok: false, error: "Despesa não encontrada." };
  const valor = centavo(n(despesa.amount));
  if (despesa.status === STATUS_PAGO) {
    return { ok: true, alreadyPaid: true, quitada: true, paidAmount: centavo(n(despesa.paidAmount ?? despesa.amount)), saldo: 0 };
  }
  if (despesa.status === "cancelado") return { ok: false, error: "Despesa cancelada não é paga." };

  const jaPago = centavo(n(despesa.paidAmount ?? 0));
  const saldoAntes = Math.max(0, centavo(valor - jaPago));
  const agora = opts.paidAmount == null ? saldoAntes : centavo(opts.paidAmount);
  if (!(agora > 0)) return { ok: false, error: "Informe um valor pago maior que zero." };
  if (agora > saldoAntes + 0.005) {
    return { ok: false, error: `O valor pago (${agora.toFixed(2)}) é maior que o saldo da despesa (${saldoAntes.toFixed(2)}).` };
  }
  const paidAt = opts.paidAt ?? hojeCivilParaGravar();
  if (isNaN(paidAt.getTime())) return { ok: false, error: "Data de pagamento inválida." };
  if (chaveDiaCivil(paidAt) > chaveDiaCivil(hojeCivil())) {
    return { ok: false, error: "A data de pagamento não pode ser futura." };
  }
  if (opts.method && !(FORMAS_DE_PAGAMENTO as readonly string[]).includes(opts.method)) {
    return { ok: false, error: "Forma de pagamento inválida." };
  }

  const pagoTotal = centavo(jaPago + agora);
  const quitada = pagoTotal >= valor - 0.005;

  // despesa.date é DATA CIVIL: competência pelas partes UTC (competenceOf,
  // de instante, jogava a despesa do dia 1º no mês anterior).
  const competencia = competenceOfCivil(despesa.date);
  const periodo = await guardPeriod("EXPENSE_PAID_CASH", competencia);
  if (!periodo.ok) return periodo;

  const ctx = await contextFromRequest({ reason: opts.reason });
  const workspaceId = await currentWorkspaceId();

  const depois: Record<string, unknown> = { paidAt, paidAmount: pagoTotal };
  if (quitada) depois.status = STATUS_PAGO;
  if (opts.method) depois.origin = opts.method;
  const antes = {
    status: despesa.status, paidAt: despesa.paidAt, paidAmount: despesa.paidAmount == null ? null : n(despesa.paidAmount),
    origin: despesa.origin,
  };

  await prisma.$transaction(async (tx) => {
    await tx.transaction.updateMany({ where: { id }, data: depois as any });
    await auditUpdate(tx as any, "Transaction", id, antes, depois, ctx);
    if (quitada) {
      await publish(tx as any, {
        workspaceId,
        eventType: "despesa.paga",
        // Evento de NEGÓCIO para integrações — não é do gateway de pagamento
        // (antes ia no canal `webhook`, que o worker entrega ao gateway).
        channel: "integracao",
        sourceType: "Transaction",
        sourceId: id,
        payload: { amount: valor, competence: competencia },
      });
    }
  });

  return {
    ok: true,
    alreadyPaid: false,
    quitada,
    paidAmount: pagoTotal,
    saldo: Math.max(0, centavo(valor - pagoTotal)),
  };
}

export async function setExpenseStatus(
  id: string,
  status: string,
  opts: SetStatusOptions = {}
): Promise<EngineResult<{}>> {
  // Pagar passa pelo pagamento completo (data de hoje, saldo inteiro, forma
  // mantida): o mesmo gesto de antes, agora com a data gravada.
  if (status === STATUS_PAGO) {
    const r = await pagarDespesa(id, { reason: opts.reason });
    return r.ok ? { ok: true } : r;
  }

  const perm = await guardPermission("despesas.marcar_como_paga");
  if (!perm.ok) return perm;

  const despesa = await prisma.transaction.findUnique({
    where: { id },
    select: { id: true, date: true, status: true, paidAt: true, paidAmount: true },
  });
  if (!despesa) return { ok: false, error: "Despesa não encontrada." };
  if (despesa.status === status) return { ok: true };

  // despesa.date é DATA CIVIL: competência pelas partes UTC (competenceOf,
  // de instante, jogava a despesa do dia 1º no mês anterior).
  const competencia = competenceOfCivil(despesa.date);
  const periodo = await guardPeriod("EXPENSE_PAID_CASH", competencia);
  if (!periodo.ok) return periodo;

  const ctx = await contextFromRequest({ reason: opts.reason });

  // Desfazer um pagamento (pago → pendente) limpa data e valor pagos — os
  // valores antigos ficam na trilha (AuditLog), nada se perde.
  const depois: Record<string, unknown> = { status };
  if (despesa.status === STATUS_PAGO) {
    depois.paidAt = null;
    depois.paidAmount = null;
  }

  await prisma.$transaction(async (tx) => {
    await tx.transaction.updateMany({ where: { id }, data: depois as any });
    await auditUpdate(
      tx as any, "Transaction", id,
      {
        status: despesa.status, paidAt: despesa.paidAt,
        paidAmount: despesa.paidAmount == null ? null : n(despesa.paidAmount),
      },
      depois,
      ctx
    );
  });

  return { ok: true };
}

/**
 * Reconhece uma despesa recém-criada no razão.
 *
 * À vista (já paga) e a prazo são eventos DIFERENTES na matriz: o primeiro
 * mexe em caixa na hora, o segundo cria um passivo. Tratar os dois como
 * um só faria a DRE bater e o caixa não.
 */
export async function recognizeExpense(
  transactionId: string,
  opts: { alreadyPaid: boolean; reason?: string | null } = { alreadyPaid: false }
): Promise<EngineResult<{ posted: boolean }>> {
  const despesa = await prisma.transaction.findUnique({
    where: { id: transactionId },
    select: { id: true, date: true, amount: true, ownerId: true, categoryId: true },
  });
  if (!despesa) return { ok: false, error: "Despesa não encontrada." };

  // despesa.date é DATA CIVIL: competência pelas partes UTC (competenceOf,
  // de instante, jogava a despesa do dia 1º no mês anterior).
  const competencia = competenceOfCivil(despesa.date);
  const periodo = await guardPeriod("EXPENSE_RECOGNIZED_ON_CREDIT", competencia);
  if (!periodo.ok) return periodo;

  const ctx = await contextFromRequest({ reason: opts.reason });
  const workspaceId = await currentWorkspaceId();

  const r = await prisma.$transaction(async (tx) => {
    const contabil = await post(
      {
        eventType: opts.alreadyPaid ? "EXPENSE_PAID_CASH" : "EXPENSE_RECOGNIZED_ON_CREDIT",
        sourceType: "Transaction",
        sourceId: despesa.id,
        competence: competencia,
        amount: n(despesa.amount),
        postedAt: despesa.date,
        context: { workspaceId, ownerId: despesa.ownerId },
      },
      tx as any
    );
    if (!contabil.ok) throw new Error(contabil.error);
    await auditEvent(tx as any, "Transaction", despesa.id, "CREATE", ctx);
    return contabil;
  });

  return { ok: true, posted: r.posted };
}
