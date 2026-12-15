import { z } from "zod";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate, type AuditContext } from "@/lib/audit";
import { hojeCivil, hojeCivilParaGravar } from "@/lib/civil-date";
import { formatDateBR } from "@/lib/format";
import { type DomainContext, type DomainResult, domainActor, inDomain } from "@/lib/engines/domain";

/**
 * CADASTRO DE DESPESA — regra de domínio (extraída de actions/expenses.ts em
 * 27/09/2026): tipo, cartão + fatura, edição "só esta"/"esta e as próximas"
 * e materialização da recorrência (12 meses, mesmo recurrenceGroupId).
 * Pagar continua no motor (expense-engine.pagarDespesa, com guarda de
 * permissão e período). Não invalida cache: quem chama chama `revalidateFinance()`.
 *
 * Reestruturação 2026-12 (plano §4.4):
 *  · a forma de pagamento (`origin`) é a INFORMADA — o padrão por tipo só
 *    vale na criação sem forma; a edição mantém a existente (antes, toda
 *    edição gravava "debito" por cima de pix/boleto da importação);
 *  · fornecedor (`supplier`);
 *  · "esta e as próximas" propaga também categoria, fornecedor e forma;
 *  · NADA é apagado: encerrar recorrência e excluir viram CANCELAMENTO
 *    (`status = "cancelado"` + motivo nas observações), e as vencidas não
 *    pagas nunca somem por exclusão em grupo;
 *  · toda escrita grava AuditLog (criação, edição, vencimento, cancelamento).
 */

const EXPENSE_TYPES = [
  "FIXED", "VARIABLE", "CARD", "TAX", "PAYROLL", "TOOL", "ADS", "LOAN", "OTHER",
] as const;
const RECURRENCES = [
  "NONE", "MONTHLY", "QUARTERLY", "SEMIANNUAL", "ANNUAL", "CUSTOM",
] as const;
export const EXPENSE_STATUS = ["pendente", "pago", "cancelado"] as const;
const STATUS = EXPENSE_STATUS;
/** Formas de pagamento (gravadas em `origin`) — a mesma lista do motor. */
export const FORMAS_DE_PAGAMENTO = ["cartao", "pix", "debito", "boleto", "dinheiro"] as const;

export const ExpenseInputSchema = z.object({
  id: z.string().optional(),
  description: z.string().trim().min(1, "Informe o nome da despesa."),
  notes: z.string().trim().nullable(), // "descrição" detalhada
  amount: z.number().positive("Informe o valor da despesa."),
  dueDate: z.date({ invalid_type_error: "Informe o vencimento." }),
  recurrence: z.enum(RECURRENCES).default("NONE"),
  recurrenceInterval: z.number().int().min(1).max(24).nullable(), // CUSTOM (meses)
  status: z.enum(STATUS).default("pendente"),
  expenseType: z.enum(EXPENSE_TYPES).default("OTHER"),
  /** `null` limpa; `undefined` (campo ausente) mantém o que existe. */
  categoryId: z.string().nullable().optional(),
  // Tipo CARTÃO
  cardId: z.string().nullable(),
  cardInvoiceMonth: z.number().int().min(1).max(12).nullable(),
  cardInvoiceYear: z.number().int().min(1990).max(2100).nullable(),
  // Edição de recorrente: "one" (só esta) | "future" (esta e as próximas)
  scope: z.enum(["one", "future"]).default("one"),
  // ===== Reestruturação 2026-12 (todos opcionais: `undefined` = não mexe) =====
  /** Forma de pagamento (`origin`). Na criação, vazia = padrão pelo tipo. */
  origin: z.enum(FORMAS_DE_PAGAMENTO).nullable().optional(),
  /** Fornecedor (texto livre). `null` limpa; `undefined` mantém. */
  supplier: z.string().trim().max(200).nullable().optional(),
  /** Data do pagamento quando a despesa é salva como PAGA. Padrão: hoje. */
  paidAt: z.date().nullable().optional(),
});


/** Intervalo em meses de cada recorrência. */
function intervalOf(rec: (typeof RECURRENCES)[number], custom: number | null): number {
  switch (rec) {
    case "MONTHLY": return 1;
    case "QUARTERLY": return 3;
    case "SEMIANNUAL": return 6;
    case "ANNUAL": return 12;
    case "CUSTOM": return Math.max(1, custom ?? 1);
    default: return 0;
  }
}

function addMonths(d: Date, m: number): Date {
  const day = d.getDate();
  const out = new Date(d.getFullYear(), d.getMonth() + m, 1);
  const lastDay = new Date(out.getFullYear(), out.getMonth() + 1, 0).getDate();
  out.setDate(Math.min(day, lastDay));
  return out;
}

export type ExpenseInput = z.input<typeof ExpenseInputSchema>;

/** Contexto da trilha a partir do contexto de domínio. */
function trilha(ctx: DomainContext, motivo?: string | null, correlationId?: string | null): AuditContext {
  const ator = domainActor(ctx);
  return {
    origin: ctx.principal.origin,
    reason: motivo ?? null,
    actorId: ator.id,
    actorEmail: ator.email,
    correlationId: correlationId ?? ctx.correlationId ?? null,
  };
}

/** Decimal do Prisma → número (senão a trilha grava "\"350\""). */
function plano(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(o).map(([k, v]) => [
      k,
      v && typeof v === "object" && "toNumber" in (v as object) ? Number(v) : v,
    ])
  );
}

/** Campos auditados de uma despesa (o que o cadastro pode mudar). */
const CAMPOS_AUDITADOS = [
  "description", "notes", "amount", "status", "date", "dueDate", "expenseType", "categoryId",
  "origin", "supplier", "paidAt", "paidAmount", "recurrence", "recurrenceInterval",
  "cardId", "cardInvoiceMonth", "cardInvoiceYear",
] as const;

function recorte(o: Record<string, unknown>, campos: readonly string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const c of campos) if (c in o) out[c] = o[c];
  return out;
}

/** Cria (sem `id`) ou edita (com `id`) uma despesa. Audita sempre. */
export async function salvarDespesa(
  ctx: DomainContext,
  input: ExpenseInput,
  opts: { motivo?: string | null } = {}
): Promise<DomainResult> {
  const parsed = ExpenseInputSchema.parse(input);
  return inDomain(ctx, async () => {
      const isCard = parsed.expenseType === "CARD";
      const base = {
        description: parsed.description,
        notes: parsed.notes,
        amount: parsed.amount,
        type: "despesa" as const,
        status: parsed.status,
        date: parsed.dueDate, // data de referência acompanha o vencimento
        dueDate: parsed.dueDate,
        expenseType: parsed.expenseType,
        categoryId: parsed.categoryId,
        recurrence: parsed.recurrence === "NONE" ? null : parsed.recurrence,
        recurrenceInterval:
          parsed.recurrence === "CUSTOM" ? parsed.recurrenceInterval ?? 1 : null,
        cardId: isCard ? parsed.cardId : null,
        cardInvoiceMonth: isCard ? parsed.cardInvoiceMonth : null,
        cardInvoiceYear: isCard ? parsed.cardInvoiceYear : null,
      };
      // `undefined` = não mexe (Prisma ignora a chave).
      const extras = {
        ...(parsed.origin ? { origin: parsed.origin } : {}),
        ...(parsed.supplier !== undefined ? { supplier: parsed.supplier || null } : {}),
      };
      const cid = ctx.correlationId ?? randomUUID();

      if (parsed.id) {
        // ===== Edição =====
        const existing = await prisma.transaction.findUnique({ where: { id: parsed.id } });
        if (!existing) return { ok: false, error: "Despesa não encontrada." };

        if (parsed.scope === "future" && existing.recurrenceGroupId) {
          // Esta e as próximas ocorrências do grupo (não pagas e não
          // canceladas). status/vencimento de cada ocorrência são preservados.
          const where = {
            recurrenceGroupId: existing.recurrenceGroupId,
            dueDate: { gte: existing.dueDate ?? existing.date },
            status: { notIn: ["pago", "cancelado"] },
          };
          const data = {
            description: base.description,
            notes: base.notes,
            amount: base.amount,
            expenseType: base.expenseType,
            cardId: base.cardId,
            ...(parsed.categoryId !== undefined ? { categoryId: parsed.categoryId } : {}),
            ...extras,
          };
          const afetadas = await prisma.transaction.findMany({ where });
          await prisma.$transaction(async (tx) => {
            // Uma única query em lote (antes: 1 updateMany POR ocorrência).
            await tx.transaction.updateMany({ where, data });
            for (const a of afetadas) {
              await auditUpdate(
                tx as any, "Transaction", a.id,
                plano(recorte(a as any, Object.keys(data))), plano(data),
                trilha(ctx, opts.motivo ?? "Edição de despesa (esta e as próximas)", cid)
              );
            }
          });
        } else {
          // Pagamento pelo cadastro: entrar em "pago" registra data e valor;
          // sair de "pago" limpa os dois (os antigos ficam na trilha).
          const pagamento: Record<string, unknown> = {};
          if (parsed.status === "pago" && existing.status !== "pago") {
            pagamento.paidAt = parsed.paidAt ?? existing.paidAt ?? hojeCivilParaGravar();
            pagamento.paidAmount = parsed.amount;
          } else if (parsed.status === "pago" && parsed.paidAt) {
            pagamento.paidAt = parsed.paidAt;
          } else if (parsed.status !== "pago" && existing.status === "pago") {
            pagamento.paidAt = null;
            pagamento.paidAmount = null;
          }
          const data = { ...base, ...extras, ...pagamento };
          await prisma.$transaction(async (tx) => {
            await tx.transaction.update({ where: { id: parsed.id }, data: data as any });
            await auditUpdate(
              tx as any, "Transaction", parsed.id!,
              plano(recorte(existing as any, CAMPOS_AUDITADOS)),
              plano(recorte(data, CAMPOS_AUDITADOS)),
              trilha(ctx, opts.motivo ?? "Edição de despesa", cid)
            );
          });
        }
      } else {
        // ===== Criação (+ materialização da recorrência) =====
        const interval = intervalOf(parsed.recurrence, parsed.recurrenceInterval);
        const criacao = {
          ...base,
          // Forma: a informada; sem ela, o padrão pelo tipo (só na criação).
          origin: parsed.origin ?? (isCard ? "cartao" : "debito"),
          supplier: parsed.supplier || null,
        };
        // A despesa e as ocorrências da recorrência nascem JUNTAS (transação):
        // antes, uma falha no meio deixava a série pela metade.
        return await prisma.$transaction(async (tx) => {
        const first = await tx.transaction.create({
          data: {
            ...criacao,
            belongsTo: "empresa",
            ...(parsed.status === "pago"
              ? { paidAt: parsed.paidAt ?? hojeCivilParaGravar(), paidAmount: parsed.amount }
              : {}),
          },
        });

        let ocorrencias = 0;
        if (interval > 0) {
          // Grupo = id da primeira ocorrência; horizonte de 12 meses.
          const occurrences: any[] = [];
          for (let m = interval; m < 12 + interval; m += interval) {
            if (m > 12) break;
            const due = addMonths(parsed.dueDate, m);
            occurrences.push({
              ...criacao,
              belongsTo: "empresa",
              status: "pendente", // futuras sempre nascem pendentes
              date: due,
              dueDate: due,
              recurrenceGroupId: first.id,
            });
          }
          await tx.transaction.update({
            where: { id: first.id },
            data: { recurrenceGroupId: first.id },
          });
          if (occurrences.length > 0) {
            await tx.transaction.createMany({ data: occurrences });
          }
          ocorrencias = occurrences.length;
        }
        await auditEvent(
          tx as any, "Transaction", first.id, "CREATE",
          trilha(
            ctx,
            opts.motivo ??
              (ocorrencias > 0
                ? `Despesa criada (+${ocorrencias} ocorrências da recorrência)`
                : "Despesa criada"),
            cid
          )
        );
        return { ok: true as const, id: first.id };
        });
      }
    return { ok: true, id: parsed.id };
  });
}

// ===========================================================================
// Cancelamento (no lugar da exclusão física) e vencimento
// ===========================================================================

export type ResultadoDoCancelamento = DomainResult<{
  /** Quantas despesas passaram a "cancelado". */
  canceladas: number;
  /** Vencidas não pagas do grupo que foram MANTIDAS (nunca somem). */
  vencidasMantidas: number;
}>;

/** Nota de cancelamento acrescentada às observações (nunca substitui). */
function notaDeCancelamento(motivo: string, notas: string | null): string {
  const linha = `[Cancelada em ${formatDateBR(hojeCivil())}: ${motivo}]`;
  return notas?.trim() ? `${notas.trim()}\n${linha}` : linha;
}

async function cancelarLinhas(
  ctx: DomainContext,
  linhas: { id: string; status: string; notes: string | null }[],
  motivo: string
): Promise<number> {
  if (linhas.length === 0) return 0;
  const cid = ctx.correlationId ?? randomUUID();
  let total = 0;
  await prisma.$transaction(async (tx) => {
    for (const l of linhas) {
      const notes = notaDeCancelamento(motivo, l.notes);
      // updateMany com o status de antes: se alguém pagou no meio, não cancela.
      const r = await tx.transaction.updateMany({
        where: { id: l.id, status: l.status },
        data: { status: "cancelado", notes },
      });
      if (r.count === 0) continue;
      total += r.count;
      await auditUpdate(
        tx as any, "Transaction", l.id,
        { status: l.status, notes: l.notes },
        { status: "cancelado", notes },
        trilha(ctx, motivo, cid)
      );
    }
  });
  return total;
}

/**
 * ENCERRAR RECORRÊNCIA: as ocorrências FUTURAS (vencimento depois de hoje)
 * não pagas viram "cancelado", com motivo e AuditLog. Antes era
 * `deleteMany`. Ocorrência com pagamento parcial não é cancelada (tem
 * dinheiro já pago); vencida não paga também não (continua devida).
 */
export async function encerrarRecorrencia(
  ctx: DomainContext,
  groupId: string,
  motivo = "Recorrência encerrada"
): Promise<ResultadoDoCancelamento> {
  return inDomain(ctx, async () => {
    const hoje = hojeCivil();
    const grupo = await prisma.transaction.findMany({
      where: { recurrenceGroupId: groupId, type: "despesa" },
      select: { id: true, status: true, notes: true, dueDate: true, date: true, paidAmount: true },
    });
    if (grupo.length === 0) return { ok: false, error: "Recorrência não encontrada." };
    const abertas = grupo.filter((t) => t.status === "pendente" || t.status === "devendo");
    const vence = (t: { dueDate: Date | null; date: Date }) => t.dueDate ?? t.date;
    // "Depois de hoje" pelo DIA civil (vencimento de hoje ainda não é futuro).
    const amanha = new Date(hoje.getTime() + 86_400_000);
    const futuras = abertas.filter((t) => vence(t) >= amanha && !t.paidAmount);
    const vencidasMantidas = abertas.filter((t) => vence(t) < hoje).length;
    const canceladas = await cancelarLinhas(ctx, futuras, motivo);
    return { ok: true, canceladas, vencidasMantidas };
  });
}

/**
 * CANCELAR DESPESA ("Excluir" da tela). `one`: só esta (qualquer status que
 * não seja já cancelado). `group`: as ocorrências do grupo que ainda vão
 * vencer (hoje em diante) e não foram pagas — as VENCIDAS não pagas ficam
 * (dívida não some por exclusão em grupo) e as pagas também.
 */
export async function cancelarDespesa(
  ctx: DomainContext,
  id: string,
  scope: "one" | "group" = "one",
  motivo?: string | null
): Promise<ResultadoDoCancelamento> {
  return inDomain(ctx, async () => {
    const existing = await prisma.transaction.findFirst({
      where: { id },
      select: { id: true, status: true, notes: true, recurrenceGroupId: true },
    });
    if (!existing) return { ok: false, error: "Despesa não encontrada." };

    if (scope === "group" && existing.recurrenceGroupId) {
      const hoje = hojeCivil();
      const grupo = await prisma.transaction.findMany({
        where: { recurrenceGroupId: existing.recurrenceGroupId, type: "despesa" },
        select: { id: true, status: true, notes: true, dueDate: true, date: true, paidAmount: true },
      });
      const abertas = grupo.filter((t) => t.status === "pendente" || t.status === "devendo");
      const vence = (t: { dueDate: Date | null; date: Date }) => t.dueDate ?? t.date;
      const alvo = abertas.filter((t) => vence(t) >= hoje && !t.paidAmount);
      const vencidasMantidas = abertas.filter((t) => vence(t) < hoje).length;
      const canceladas = await cancelarLinhas(
        ctx, alvo, motivo?.trim() || "Excluída da recorrência (todas as não pagas a vencer)"
      );
      return { ok: true, canceladas, vencidasMantidas };
    }

    if (existing.status === "cancelado") return { ok: true, canceladas: 0, vencidasMantidas: 0 };
    const canceladas = await cancelarLinhas(ctx, [existing], motivo?.trim() || "Excluída pela tela");
    return { ok: true, canceladas, vencidasMantidas: 0 };
  });
}

/**
 * ALTERAR VENCIMENTO (Rotina → "Alterar vencimento"), com AuditLog. Só esta
 * ocorrência. A data de referência (`date`) NÃO muda: ela define o mês da
 * despesa, e o filtro do mês é decisão pendente (plano §11).
 */
export async function alterarVencimento(
  ctx: DomainContext,
  id: string,
  dueDate: Date
): Promise<DomainResult> {
  return inDomain(ctx, async () => {
    const atual = await prisma.transaction.findFirst({ where: { id }, select: { id: true, dueDate: true } });
    if (!atual) return { ok: false, error: "Despesa não encontrada." };
    await prisma.$transaction(async (tx) => {
      await tx.transaction.updateMany({ where: { id }, data: { dueDate } });
      await auditUpdate(
        tx as any, "Transaction", id, { dueDate: atual.dueDate }, { dueDate },
        trilha(ctx, "Vencimento alterado")
      );
    });
    return { ok: true, id };
  });
}
