"use server";
import { prisma } from "@/lib/prisma";
import { requirePermission } from "@/lib/auth/viewer";
import { revalidateFinance } from "@/lib/revalidate";
import { z } from "zod";
import { parseBRL, parseDateBR } from "@/lib/format";
import { hojeCivilParaGravar } from "@/lib/civil-date";
import { auditEvent, auditUpdate, auditCtxDeUsuario, paraTrilha } from "@/lib/audit";

const SOURCE_TYPES = ["BANK_ACCOUNT", "PIX", "TRANSFER", "CASH"] as const;
const INCOME_TYPES = [
  "SALARY",
  "EARNINGS",
  "COMPANY_WITHDRAWAL",
  "SALE",
  "OTHER",
  // Legados (mantidos para compatibilidade com registros antigos)
  "CLIENT",
  "REIMBURSEMENT",
  "LOAN_RECEIVED",
] as const;
const STATUS = ["RECEIVED", "EXPECTED", "LATE", "CANCELED"] as const;

const Schema = z.object({
  id: z.string().optional(),
  description: z.string().min(1, "Descrição obrigatória"),
  amount: z.number().nonnegative(),
  receivedAt: z.date(),
  sourceType: z.enum(SOURCE_TYPES),
  incomeType: z.enum(INCOME_TYPES),
  status: z.enum(STATUS),
  accountId: z.string().nullable().optional(),
  personId: z.string().nullable().optional(),
  categoryId: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
  // ===== ERP de agência (opcionais) =====
  revenueType: z
    .enum(["MRR", "TCV", "ONE_TIME", "SETUP", "RECOVERY", "OTHER"])
    .nullable()
    .optional(),
  clientId: z.string().nullable().optional(),
  contractId: z.string().nullable().optional(),
  competenceMonth: z.number().int().min(1).max(12).nullable().optional(),
  competenceYear: z.number().int().min(2000).max(2100).nullable().optional(),
});

export async function saveIncome(formData: FormData) {
  const viewer = await requirePermission("receitas.editar");
  try {
  const receivedAt =
    parseDateBR(String(formData.get("receivedAt") || "")) ?? hojeCivilParaGravar();

  const parsed = Schema.parse({
    id: formData.get("id") || undefined,
    description: String(formData.get("description") || ""),
    amount: parseBRL(String(formData.get("amount") || "0")),
    receivedAt,
    sourceType: String(formData.get("sourceType") || "BANK_ACCOUNT"),
    incomeType: String(formData.get("incomeType") || "OTHER"),
    status: String(formData.get("status") || "RECEIVED"),
    accountId: (formData.get("accountId") as string) || null,
    personId: (formData.get("personId") as string) || null,
    categoryId: (formData.get("categoryId") as string) || null,
    notes: (formData.get("notes") as string) || null,
    revenueType: (formData.get("revenueType") as string) || null,
    clientId: (formData.get("clientId") as string) || null,
    contractId: (formData.get("contractId") as string) || null,
    ...(() => {
      // competência opcional (input month "YYYY-MM"); padrão = mês do recebimento
      const comp = String(formData.get("competence") || "");
      const [cy, cm] = comp.split("-").map(Number);
      return {
        competenceMonth: cm || receivedAt.getMonth() + 1,
        competenceYear: cy || receivedAt.getFullYear(),
      };
    })(),
  });

  const data = {
    description: parsed.description,
    amount: parsed.amount,
    receivedAt: parsed.receivedAt,
    sourceType: parsed.sourceType,
    incomeType: parsed.incomeType,
    status: parsed.status,
    accountId: parsed.accountId,
    personId: parsed.personId,
    categoryId: parsed.categoryId,
    notes: parsed.notes,
    revenueType: parsed.revenueType ?? null,
    clientId: parsed.clientId ?? null,
    contractId: parsed.contractId ?? null,
    competenceMonth: parsed.competenceMonth ?? null,
    competenceYear: parsed.competenceYear ?? null,
    // mantém compat com campos legados
    date: parsed.receivedAt,
    source: parsed.sourceType,
  };

  if (parsed.id) {
    // `update` por id não passa pelo escopo de dono (where único): lê antes
    // com findFirst — que o escopo filtra — e só então grava.
    const atual = await prisma.income.findFirst({
      where: { id: parsed.id },
      select: { id: true, billingId: true, paymentId: true },
    });
    if (!atual) return { ok: false as const, error: "Entrada não encontrada." };
    // Espelho de pagamento de cobrança: editar aqui descasaria o caixa do
    // pagamento (valor/data/competência). O caminho é estornar o pagamento.
    if (atual.billingId || atual.paymentId)
      return {
        ok: false as const,
        error:
          "Esta entrada é o espelho de um pagamento de cobrança e não pode ser editada aqui. Para corrigir, exclua o pagamento na Gestão do Mês e registre de novo.",
      };
    const antes = await prisma.income.findFirst({ where: { id: atual.id } });
    await prisma.income.update({ where: { id: atual.id }, data });
    // F3: edição de receita na trilha (só o que mudou).
    await auditUpdate(prisma as any, "Income", atual.id,
      paraTrilha(antes as any, Object.keys(data)), data,
      auditCtxDeUsuario(viewer, "Receita editada"));
  } else {
    const criada = await prisma.income.create({ data });
    await auditEvent(prisma as any, "Income", criada.id, "CREATE",
      auditCtxDeUsuario(viewer, `Receita lançada: ${data.description}`));
  }

  revalidateFinance();
  return { ok: true as const };
  } catch {
    // Zod/Prisma estourariam uma tela de erro genérica; o formulário mostra
    // a mensagem no lugar, como todos os outros dialogs.
    return { ok: false as const, error: "Não consegui salvar. Confira o valor e a data." };
  }
}

export async function deleteIncome(id: string) {
  const viewer = await requirePermission("receitas.excluir");
  // Linha inteira: é o retrato que vai para a trilha antes da exclusão.
  const income = await prisma.income.findFirst({ where: { id } });
  if (!income) return { ok: false as const, error: "Entrada não encontrada." };
  // Entrada de CONCILIAÇÃO (espelho de um pagamento de cobrança) não se
  // apaga por aqui: sumir com ela deixaria a cobrança "paga" com um caixa
  // que não existe. O caminho certo é excluir o PAGAMENTO — o estorno
  // remove o pagamento, esta entrada e reabre a cobrança, tudo junto.
  if (income.billingId || income.paymentId)
    return {
      ok: false as const,
      error:
        "Esta entrada é o espelho de um pagamento de cobrança. Exclua o pagamento na Gestão do Mês (a cobrança reabre e o caixa é ajustado junto).",
    };
  // A exclusão continua física (plano 4.6), mas agora deixa rastro: o
  // retrato da entrada vai para o AuditLog NA MESMA transação do delete —
  // ou os dois acontecem, ou nenhum.
  const { auditRetrato } = await import("@/lib/audit-retrato");
  await prisma.$transaction(async (tx) => {
    await auditRetrato(tx, "Income", id, "DELETE", { antes: income }, {
      origin: "UI",
      reason: "Entrada excluída pela tela de Receitas.",
      actorId: viewer.id,
      actorEmail: viewer.email,
    });
    await tx.income.delete({ where: { id } });
  });
  revalidateFinance();
  return { ok: true as const };
}

