import { prisma } from "@/lib/prisma";
import type { Db } from "@/lib/contract-automation/engine";

/**
 * COBRANÇA DE CONTRATO ASSINADO (Etapa 9A).
 *
 * Uma cobrança com `contractObligationKey` é a parcela de um contrato
 * ASSINADO. Editar a cobrança não pode mudar, em silêncio, o que foi assinado.
 * Três tipos de mudança, separados:
 *
 *  1. CORREÇÃO DE CADASTRO — descrição, observações, cobrador, forma de
 *     cobrança, contato. Não mexe na condição assinada: segue liberada.
 *  2. AJUSTE OPERACIONAL — explícito, com motivo, permissão e auditoria, só em
 *     cobrança sem pagamento e competência aberta; o cronograma ASSINADO não
 *     muda (fica na parcela do dossiê):
 *       · prorrogação pontual do vencimento (`rescheduleBilling` com motivo);
 *       · desconto, multa, juros ou baixa como AJUSTE registrado
 *         (BillingAdjustment preserva o valor original);
 *       · realinhar a cobrança ao cronograma assinado (aba Financeiro).
 *  3. RENEGOCIAÇÃO CONTRATUAL / ADITIVO — mudar valor, competência, cliente ou
 *     acordo da obrigação. Só pelo processo próprio (renegociação existente;
 *     aditivo documental está no backlog). Nunca por edição da cobrança.
 *
 * O banco é a última tranca: gatilho recusa mudar valor, vencimento,
 * competência, cliente ou acordo de uma obrigação sem a marca de transação
 * `b2c.obligation_change` (ligada só pelos caminhos 2 acima).
 */

export const OBLIGATION_LOCKED_FIELDS = ["amount", "dueDate", "competenceMonth", "competenceYear", "clientId", "contractId"] as const;

export const OBLIGATION_EDIT_MESSAGE =
  "Esta cobrança é parcela de contrato ASSINADO. Valor, competência, cliente e acordo só mudam por renegociação ou aditivo; " +
  "o vencimento só por prorrogação com motivo; desconto/multa/juros só como ajuste registrado. Correções de cadastro (descrição, observações) continuam liberadas.";

function igual(a: unknown, b: unknown) {
  if (a instanceof Date || b instanceof Date) return new Date(a as any).getTime() === new Date(b as any).getTime();
  if (a == null || b == null) return a == b;
  if (typeof a === "object" || typeof b === "object") return Math.abs(Number(a) - Number(b)) < 0.005;
  return String(a) === String(b);
}

/** Mudança pedida toca a condição assinada? (null = pode seguir) */
export async function obligationEditProblem(billingId: string, changes: Record<string, unknown>): Promise<string | null> {
  const b = await prisma.billing.findUnique({ where: { id: billingId } });
  if (!b?.contractObligationKey) return null;
  const tocados = OBLIGATION_LOCKED_FIELDS.filter((f) => f in changes && !igual((b as any)[f], changes[f]));
  return tocados.length ? OBLIGATION_EDIT_MESSAGE : null;
}

/** Liga, só nesta transação, a marca que o gatilho exige para um ajuste explícito. */
export async function allowObligationChange(tx: Db) {
  await (tx as any).$executeRawUnsafe(`SELECT set_config('b2c.obligation_change', 'on', true)`);
}
