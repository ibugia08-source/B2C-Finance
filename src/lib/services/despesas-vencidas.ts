import type { Prisma, Transaction } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { hojeCivil } from "@/lib/civil-date";
import { toNumber as n } from "@/lib/format";

/**
 * DESPESAS VENCIDAS — fonte ÚNICA (Reestruturação 2026-12, plano §4.4 e §4.1).
 *
 * Antes, cada tela tinha a sua: Contas a Pagar filtrava pelo mês selecionado
 * (e mostrava R$ 0 de vencidas), a Rotina e o Caixa olhavam todos os meses
 * (e mostravam 12 vencidas). Agora "Todas as vencidas" em /despesas, a linha
 * de vencidas do Caixa/Fluxo e o GET /api/v1/expenses/overdue leem DAQUI —
 * os números batem por construção.
 *
 * Regra:
 *  · despesa (`type = "despesa"`) em aberto (`pendente`/`devendo`), sem mês
 *    limite, com vencimento (ou, sem vencimento, a data) ANTES de hoje (dia
 *    civil da Bahia — `hojeCivil`);
 *  · paga e cancelada ficam de fora (cancelada é "não devo mais");
 *  · compra de cartão que já está numa FATURA (`invoiceId`) fica de fora: ela
 *    é paga pela fatura, e contá-la aqui somaria o mesmo gasto duas vezes
 *    (mesma partição do fluxo de caixa);
 *  · o valor é o SALDO: `amount − paidAmount` (pagamento parcial mantém a
 *    despesa pendente e só o que falta conta como dívida).
 */

export const STATUS_DESPESA_EM_ABERTO = ["pendente", "devendo"] as const;

const centavo = (v: number) => Math.round(v * 100) / 100;

/** Saldo em aberto de uma despesa (valor menos o já pago). Nunca negativo. */
export function saldoDaDespesa(t: { amount: unknown; paidAmount?: unknown }): number {
  return Math.max(0, centavo(n(t.amount) - n(t.paidAmount ?? 0)));
}

/** Vencimento efetivo: o vencimento, ou a data do lançamento na falta dele. */
export function vencimentoDaDespesa(t: { dueDate: Date | null; date: Date }): Date {
  return t.dueDate ?? t.date;
}

/** 1º dia do mês civil de `hoje` (00:00 UTC), para separar "meses anteriores". */
export function inicioDoMesCivil(hoje: Date): Date {
  return new Date(Date.UTC(hoje.getUTCFullYear(), hoje.getUTCMonth(), 1));
}

/** Filtro Prisma das vencidas — o mesmo em toda consulta que precise dele. */
export function whereDespesasVencidas(hoje: Date = hojeCivil()): Prisma.TransactionWhereInput {
  return {
    type: "despesa",
    status: { in: [...STATUS_DESPESA_EM_ABERTO] },
    invoiceId: null,
    OR: [{ dueDate: { lt: hoje } }, { dueDate: null, date: { lt: hoje } }],
  };
}

export type DespesaVencida = Transaction & {
  /** Saldo em aberto (valor − já pago). */
  saldo: number;
  /** Venceu antes do mês corrente. */
  mesAnterior: boolean;
};

export type ResumoDasVencidas = {
  /** Dia civil usado na apuração (00:00 UTC). */
  hoje: Date;
  quantidade: number;
  total: number;
  /** Vencidas ANTES do mês corrente. */
  mesesAnteriores: { quantidade: number; total: number };
  /** Vencidas dentro do mês corrente (antes de hoje). */
  doMes: { quantidade: number; total: number };
  /** Do vencimento mais antigo ao mais novo. */
  itens: DespesaVencida[];
};

/**
 * Todas as despesas vencidas e não pagas, de qualquer mês.
 * `hoje` é um INSTANTE; o dia civil é derivado dele (`hojeCivil`).
 */
export async function despesasVencidas(opts: { hoje?: Date } = {}): Promise<ResumoDasVencidas> {
  const hoje = hojeCivil(opts.hoje ?? new Date());
  const inicioDoMes = inicioDoMesCivil(hoje);
  const linhas = await prisma.transaction.findMany({
    where: whereDespesasVencidas(hoje),
    orderBy: [{ dueDate: "asc" }, { date: "asc" }, { id: "asc" }],
  });

  const itens: DespesaVencida[] = [];
  for (const t of linhas) {
    const saldo = saldoDaDespesa(t);
    if (saldo <= 0) continue;
    itens.push({ ...t, saldo, mesAnterior: vencimentoDaDespesa(t) < inicioDoMes });
  }

  const soma = (xs: DespesaVencida[]) => centavo(xs.reduce((s, x) => s + x.saldo, 0));
  const anteriores = itens.filter((i) => i.mesAnterior);
  const doMes = itens.filter((i) => !i.mesAnterior);
  return {
    hoje,
    quantidade: itens.length,
    total: soma(itens),
    mesesAnteriores: { quantidade: anteriores.length, total: soma(anteriores) },
    doMes: { quantidade: doMes.length, total: soma(doMes) },
    itens,
  };
}
