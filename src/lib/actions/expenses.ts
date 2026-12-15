"use server";
import { requirePermission } from "@/lib/auth/viewer";
import { revalidateFinance } from "@/lib/revalidate";
import { parseBRL, parseDateBR, parseMonthParam, clean } from "@/lib/format";
import type { ActionResult } from "./clients";
import {
  EXPENSE_STATUS as STATUS, FORMAS_DE_PAGAMENTO, salvarDespesa, encerrarRecorrencia, cancelarDespesa,
  alterarVencimento, type ExpenseInput,
} from "@/lib/services/expense-service";
import { domainContextFor } from "@/lib/auth/domain-session";

/**
 * Despesas — cadastro SIMPLIFICADO (briefing PARTE 8):
 * nome, descrição, valor, vencimento, recorrência, status e tipo.
 * Tipo CARTÃO abre associação com o cartão + mês da fatura.
 *
 * Recorrência: as ocorrências futuras são MATERIALIZADAS na criação
 * (mesmo recurrenceGroupId), com horizonte de 12 meses — evita cron e
 * duplicidade (idempotente por grupo+mês). "Vencida" é derivada
 * (pendente com dueDate < hoje) — nunca reescrevemos o status no banco.
 *
 * Reestruturação 2026-12: nada aqui apaga linha. Encerrar recorrência e
 * excluir viram CANCELAMENTO com motivo e AuditLog (services/expense-service).
 */

type Forma = (typeof FORMAS_DE_PAGAMENTO)[number];

/** Campo do formulário: ausente = `undefined` (não mexe); vazio = `null`. */
function campo(formData: FormData, nome: string): string | null | undefined {
  return formData.has(nome) ? clean(formData.get(nome)) : undefined;
}

function forma(v: string | null | undefined): Forma | null | undefined {
  if (v === undefined) return undefined;
  if (!v) return null;
  return (FORMAS_DE_PAGAMENTO as readonly string[]).includes(v) ? (v as Forma) : null;
}

export async function saveExpense(formData: FormData): Promise<ActionResult> {
  const viewer = await requirePermission("despesas.editar");
  try {
    const dueRaw = clean(formData.get("dueDate"));
    const paidRaw = clean(formData.get("paidAt"));
    const invoiceRef = parseMonthParam(clean(formData.get("cardInvoiceRef"))); // "YYYY-MM"
    // Formulário → entrada tipada; regra em services/expense-service.
    const input: ExpenseInput = {
      id: clean(formData.get("id")) ?? undefined,
      description: String(formData.get("description") ?? "").trim(),
      notes: clean(formData.get("notes")),
      amount: parseBRL(String(formData.get("amount") ?? "0")),
      // Sem data, o schema recusa com "Informe o vencimento." (como antes).
      dueDate: (dueRaw ? parseDateBR(dueRaw) : null) as Date,
      recurrence: (clean(formData.get("recurrence")) ?? "NONE") as any,
      recurrenceInterval: (() => {
        const raw = clean(formData.get("recurrenceInterval"));
        return raw == null ? null : parseInt(raw, 10);
      })(),
      status: (clean(formData.get("status")) ?? "pendente") as any,
      expenseType: (clean(formData.get("expenseType")) ?? "OTHER") as any,
      // Campo ausente (ex.: sem categorias cadastradas) não apaga o que existe.
      categoryId: campo(formData, "categoryId"),
      cardId: clean(formData.get("cardId")),
      cardInvoiceMonth: invoiceRef?.month ?? null,
      cardInvoiceYear: invoiceRef?.year ?? null,
      scope: (clean(formData.get("scope")) ?? "one") as any,
      origin: forma(campo(formData, "origin")),
      supplier: campo(formData, "supplier"),
      paidAt: paidRaw ? parseDateBR(paidRaw) : undefined,
    };
    const r = await salvarDespesa(await domainContextFor(viewer), input);
    if (!r.ok) return r;
    revalidateFinance();
    return { ok: true };
  } catch (e: any) {
    const msg = e?.issues?.[0]?.message ?? e?.message ?? "Falha ao salvar a despesa.";
    return { ok: false, error: msg };
  }
}

/**
 * Encerra a recorrência: as ocorrências FUTURAS não pagas viram "cancelado"
 * (com motivo e AuditLog). Antes eram apagadas com deleteMany.
 */
export async function endRecurrence(groupId: string): Promise<ActionResult> {
  const viewer = await requirePermission("despesas.editar");
  try {
    const r = await encerrarRecorrencia(await domainContextFor(viewer), groupId);
    if (!r.ok) return r;
    revalidateFinance();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao encerrar a recorrência." };
  }
}

/**
 * "Excluir" despesa = CANCELAR (status "cancelado", motivo, AuditLog).
 * Em grupo, as vencidas não pagas são mantidas — dívida não some.
 */
export async function deleteExpense(
  id: string,
  scope: "one" | "group" = "one"
): Promise<ActionResult> {
  const viewer = await requirePermission("despesas.excluir");
  try {
    const r = await cancelarDespesa(await domainContextFor(viewer), id, scope);
    if (!r.ok) return r;
    revalidateFinance();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao cancelar a despesa." };
  }
}

/**
 * Altera o VENCIMENTO de uma despesa (Rotina diária → "Alterar vencimento").
 * Afeta apenas esta despesa/ocorrência — não existe recorrência encadeada no
 * modelo (cada ocorrência é uma Transaction própria), então nada é quebrado.
 * Grava AuditLog (valor antigo na trilha).
 */
export async function setExpenseDueDate(
  id: string,
  dueDateRaw: string
): Promise<ActionResult> {
  const viewer = await requirePermission("despesas.editar");
  try {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dueDateRaw ?? "").trim());
    if (!m) return { ok: false, error: "Informe uma data válida." };
    // Meio-dia local evita a data "voltar um dia" por fuso horário.
    const dueDate = new Date(+m[1], +m[2] - 1, +m[3], 12);
    if (isNaN(dueDate.getTime())) return { ok: false, error: "Data inválida." };

    const r = await alterarVencimento(await domainContextFor(viewer), id, dueDate);
    if (!r.ok) return r;
    revalidateFinance();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao alterar o vencimento." };
  }
}

export async function setExpenseStatus(
  id: string,
  status: (typeof STATUS)[number]
): Promise<ActionResult> {
  try {
    // 03 §4.1: a action não escreve o fato — o motor escreve, com a
    // permissão, a guarda de período, a trilha e o aviso no mesmo lugar.
    const { setExpenseStatus: viaEngine } = await import("@/lib/engines/expense-engine");
    const res = await viaEngine(id, status);
    if (!res.ok) return res;
    revalidateFinance();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao atualizar o status." };
  }
}

/**
 * Pagar despesa pelo diálogo: data do pagamento (padrão hoje), valor pago
 * (padrão o saldo; menor = parcial, a despesa continua pendente) e forma.
 */
export async function payExpense(formData: FormData): Promise<ActionResult & { saldo?: number; quitada?: boolean }> {
  try {
    const id = clean(formData.get("id"));
    if (!id) return { ok: false, error: "Despesa não informada." };
    const dataRaw = clean(formData.get("paidAt"));
    const paidAt = dataRaw ? parseDateBR(dataRaw) : null;
    if (dataRaw && !paidAt) return { ok: false, error: "Data de pagamento inválida." };
    const valorRaw = clean(formData.get("paidAmount"));
    const paidAmount = valorRaw ? parseBRL(valorRaw) : null;
    const method = forma(clean(formData.get("method"))) ?? null;
    const { pagarDespesa } = await import("@/lib/engines/expense-engine");
    const res = await pagarDespesa(id, { paidAt, paidAmount, method });
    if (!res.ok) return res;
    revalidateFinance();
    return { ok: true, saldo: res.saldo, quitada: res.quitada };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao registrar o pagamento." };
  }
}
