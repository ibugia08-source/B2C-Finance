"use server";
import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import {
  revalidatePayroll as revalidatePayrollDomain,
  revalidateFinance,
  revalidateAgency,
} from "@/lib/revalidate";
import { z } from "zod";
import { EmployeeType, PayrollItemKind, PayrollStatus } from "@prisma/client";
import { requirePermission, type Viewer } from "@/lib/auth/viewer";
import { parseBRL, parseDateBR, parseMonthParam, toNumber as n, clean } from "@/lib/format";
import {
  incorporarComissoesPendentes,
  pagarComplementoDaFolha,
  podeRemoverItem,
} from "@/lib/services/payroll-complement";
import type { ActionResult } from "./clients";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { chaveDiaCivil, hojeCivil, hojeCivilParaGravar } from "@/lib/civil-date";
import { auditEvent, auditUpdate, type AuditContext } from "@/lib/audit";
import {
  FORMAS_PAGAMENTO_FOLHA,
  formaPagamentoValida,
  rotuloDaFolha,
  salarioNaData,
  salarioVigente,
  valorComSinal,
} from "@/lib/folha-regras";

/** A folha virou PAID por outra chamada — aborta a transação do pagamento. */
class FolhaJaPaga extends Error {}

function revalidatePayroll() {
  revalidatePayrollDomain();
  // A folha gera despesas (Transaction) — mantém as telas financeiras em dia.
  revalidateFinance();
}

// ---------- Auditoria (todas as ações que mutam gravam AuditLog) ----------

/** Contexto da trilha: quem fez, de onde, e o id que amarra a operação. */
function ctxDe(v: Viewer, reason?: string | null): AuditContext {
  return {
    origin: "UI",
    actorId: v.id ?? null,
    actorEmail: v.email ?? null,
    correlationId: randomUUID(),
    reason: reason ?? null,
  };
}

// O helper de auditoria aceita o prisma ou o cliente da transação.
const trilha = (db: unknown) => db as Parameters<typeof auditEvent>[0];

const ROTULO_ITEM: Record<string, string> = {
  SALARY: "Salário",
  BONUS: "Bônus",
  COMMISSION: "Comissão",
  BENEFIT: "Benefício",
  REIMBURSEMENT: "Reembolso",
  DEDUCTION: "Desconto",
};

const brl = (v: number) => v.toFixed(2).replace(".", ",");

// ---------- Pagamento: data e forma informadas ----------

type OpcoesPagamento = {
  /** Data do pagamento ("AAAA-MM-DD", "DD/MM/AAAA" ou Date). Padrão: hoje (Bahia). */
  pagoEm?: string | Date | null;
  /** Forma de pagamento (Transaction.origin). Padrão: "pix" (comportamento antigo). */
  formaPagamento?: string | null;
};

/**
 * Lê data e forma do pagamento. A data é DATA CIVIL no formato de gravação
 * (meia-noite do processo, igual a parseDateBR/hojeCivilParaGravar) — nunca
 * o instante do clique. Data futura é recusada: "pago" é fato consumado.
 */
function lerPagamento(
  op: OpcoesPagamento | undefined
): { ok: true; pagoEm: Date; origin: string } | { ok: false; error: string } {
  let pagoEm: Date | null;
  if (op?.pagoEm == null || op.pagoEm === "") pagoEm = hojeCivilParaGravar();
  else if (op.pagoEm instanceof Date) pagoEm = isNaN(op.pagoEm.getTime()) ? null : op.pagoEm;
  else pagoEm = parseDateBR(String(op.pagoEm).trim());
  if (!pagoEm) return { ok: false, error: "Data de pagamento inválida." };
  if (chaveDiaCivil(pagoEm) > chaveDiaCivil(hojeCivil()))
    return { ok: false, error: "A data de pagamento não pode ser futura." };
  const origin = op?.formaPagamento?.trim() || "pix";
  if (!formaPagamentoValida(origin))
    return {
      ok: false,
      error: `Forma de pagamento inválida. Use: ${Object.values(FORMAS_PAGAMENTO_FOLHA).join(", ")}.`,
    };
  return { ok: true, pagoEm, origin };
}

const dataBR = (d: Date) =>
  `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}/${d.getUTCFullYear()}`;

// ---------- Colaboradores ----------

const EmployeeSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "Informe o nome."),
  role: z.string().trim().nullable(),
  type: z.nativeEnum(EmployeeType),
  baseSalary: z.number().nonnegative(),
  startedAt: z.date().nullable(),
  active: z.boolean().default(true),
  notes: z.string().trim().nullable(),
});

export async function saveEmployee(formData: FormData): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const parsed = EmployeeSchema.parse({
      id: clean(formData.get("id")) ?? undefined,
      name: String(formData.get("name") ?? "").trim(),
      role: clean(formData.get("role")),
      type: (clean(formData.get("type")) ?? "PJ") as EmployeeType,
      baseSalary: parseBRL(String(formData.get("baseSalary") ?? "0")),
      startedAt: (() => {
        const raw = clean(formData.get("startedAt"));
        return raw == null ? null : parseDateBR(raw);
      })(),
      active: formData.get("active") !== "false",
      notes: clean(formData.get("notes")),
    });
    const { id, ...data } = parsed;
    if (id) {
      const existing = await prisma.employee.findUnique({ where: { id } });
      if (!existing) return { ok: false, error: "Colaborador não encontrado." };
      const endedAt = parsed.active ? null : existing.endedAt ?? new Date();
      await prisma.employee.update({
        where: { id },
        data: { ...data, endedAt },
      });
      const ctx = ctxDe(v);
      await auditUpdate(
        trilha(prisma),
        "Employee",
        id,
        {
          name: existing.name, role: existing.role, type: existing.type,
          baseSalary: n(existing.baseSalary), startedAt: existing.startedAt,
          active: existing.active, notes: existing.notes, endedAt: existing.endedAt,
        },
        { ...data, endedAt },
        ctx
      );
      // Com histórico de reajuste, o salário VIGENTE vem do histórico — mudar
      // só o cadastro não teria efeito na folha. Registra a mudança como uma
      // linha nova (vigência hoje), sem apagar nada.
      if (n(existing.baseSalary) !== data.baseSalary) {
        const temHistorico = await prisma.employeeSalaryHistory.count({ where: { employeeId: id } });
        if (temHistorico > 0) {
          const linha = await prisma.employeeSalaryHistory.create({
            data: {
              employeeId: id,
              baseSalary: data.baseSalary,
              validFrom: hojeCivil(),
              reason: "Alterado no cadastro do colaborador",
              createdBy: v.email ?? v.name ?? null,
            },
          });
          await auditEvent(trilha(prisma), "EmployeeSalaryHistory", linha.id, "CREATE", {
            ...ctx,
            reason: `Salário alterado no cadastro: ${brl(n(existing.baseSalary))} → ${brl(data.baseSalary)} (vigência hoje)`,
          });
        }
      }
      // Client.salesOwner é o TEXTO denormalizado do responsável (filtros e
      // relatórios leem por ele). Renomear o colaborador sem propagar deixava
      // a carteira com o nome antigo — e o filtro por responsável partido.
      if (existing.name !== data.name) {
        await prisma.client.updateMany({
          where: { salesOwnerId: id },
          data: { salesOwner: data.name },
        });
        revalidateAgency();
      }
    } else {
      const criado = await prisma.employee.create({ data });
      await auditEvent(trilha(prisma), "Employee", criado.id, "CREATE", ctxDe(v, `Colaborador cadastrado: ${data.name}`));
    }
    revalidatePayroll();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao salvar o colaborador." };
  }
}

export async function deleteEmployee(id: string): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const inUse = await prisma.payrollItem.count({ where: { employeeId: id } });
    if (inUse > 0) {
      return {
        ok: false,
        error: "Colaborador tem itens de folha. Desative-o em vez de excluir.",
      };
    }
    // Histórico de salário nunca some (FK Restrict): quem tem histórico é
    // desativado, não excluído.
    const comHistorico = await prisma.employeeSalaryHistory.count({ where: { employeeId: id } });
    if (comHistorico > 0) {
      return {
        ok: false,
        error: "Colaborador tem histórico de salário. Desative-o em vez de excluir.",
      };
    }
    const existing = await prisma.employee.findUnique({ where: { id } });
    // O FK (SetNull) limpa salesOwnerId, mas o TEXTO salesOwner ficaria com
    // o nome de alguém que não existe mais — limpa junto, na mesma transação.
    await prisma.$transaction([
      prisma.client.updateMany({
        where: { salesOwnerId: id },
        data: { salesOwner: null },
      }),
      prisma.employee.deleteMany({ where: { id } }),
    ]);
    await auditEvent(
      trilha(prisma),
      "Employee",
      id,
      "DELETE",
      ctxDe(v, `Colaborador excluído (sem itens de folha): ${existing?.name ?? id}`)
    );
    revalidatePayroll();
    revalidateAgency();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir o colaborador." };
  }
}

/**
 * REGISTRAR REAJUSTE (plano §4.5): grava uma linha nova em
 * EmployeeSalaryHistory (valor, vigência, motivo) sem desativar/recriar o
 * colaborador. A geração da folha usa o salário VIGENTE na competência.
 *
 * `Employee.baseSalary` é o CACHE do valor atual: só muda quando a vigência
 * já começou (vigência <= hoje). Reajuste com vigência futura fica registrado
 * e passa a valer nas folhas daquela competência em diante; o cadastro mostra
 * o valor atual até lá. (Reajuste retroativo mais antigo que outro já
 * registrado não sobrescreve o cache: vale o mais recente já vigente.)
 *
 * Primeiro reajuste de quem ainda não tem histórico: antes, grava o valor
 * que estava no cadastro com vigência no início do colaborador (mesma regra
 * do backfill B1) — senão uma folha de competência anterior ao reajuste
 * passaria a usar o valor novo.
 *
 * Folhas já geradas NÃO são alteradas: se existir folha em aberto com a
 * linha de salário antiga numa competência coberta, a resposta avisa para
 * editar a linha.
 */
export async function registrarReajuste(formData: FormData): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const employeeId = String(formData.get("employeeId") ?? "");
    const novo = parseBRL(String(formData.get("baseSalary") ?? ""));
    const vigencia = parseDateBR(String(formData.get("validFrom") ?? "").trim());
    const motivo = clean(formData.get("reason"));
    if (!employeeId) return { ok: false, error: "Colaborador não informado." };
    if (!(novo > 0)) return { ok: false, error: "Informe o novo salário (maior que zero)." };
    if (!vigencia) return { ok: false, error: "Informe a data de vigência." };
    if (!motivo) return { ok: false, error: "Informe o motivo do reajuste." };

    const emp = await prisma.employee.findUnique({ where: { id: employeeId } });
    if (!emp) return { ok: false, error: "Colaborador não encontrado." };
    const historico = await prisma.employeeSalaryHistory.findMany({
      where: { employeeId },
      select: { baseSalary: true, validFrom: true, createdAt: true },
    });

    // Coluna DATE: grava o dia civil (UTC 00:00) — lido pelas partes UTC.
    const validFrom = new Date(Date.UTC(vigencia.getFullYear(), vigencia.getMonth(), vigencia.getDate()));
    const ctx = ctxDe(v, motivo);
    const criadas: { id: string; baseSalary: number; validFrom: Date; createdAt: Date }[] = [];

    if (historico.length === 0 && n(emp.baseSalary) > 0) {
      const inicio = emp.startedAt ?? emp.createdAt;
      const inicioCivil = new Date(Date.UTC(inicio.getUTCFullYear(), inicio.getUTCMonth(), inicio.getUTCDate()));
      if (chaveDiaCivil(inicioCivil) < chaveDiaCivil(validFrom)) {
        const anterior = await prisma.employeeSalaryHistory.create({
          data: {
            employeeId,
            baseSalary: emp.baseSalary,
            validFrom: inicioCivil,
            reason: "Valor do cadastro antes do primeiro reajuste registrado",
            createdBy: v.email ?? v.name ?? null,
          },
        });
        criadas.push({ id: anterior.id, baseSalary: n(anterior.baseSalary), validFrom: anterior.validFrom, createdAt: anterior.createdAt });
        await auditEvent(trilha(prisma), "EmployeeSalaryHistory", anterior.id, "CREATE", {
          ...ctx,
          reason: `Valor anterior preservado (${brl(n(emp.baseSalary))}) antes do primeiro reajuste`,
        });
      }
    }

    const linha = await prisma.employeeSalaryHistory.create({
      data: {
        employeeId,
        baseSalary: novo,
        validFrom,
        reason: motivo,
        createdBy: v.email ?? v.name ?? null,
      },
    });
    criadas.push({ id: linha.id, baseSalary: novo, validFrom: linha.validFrom, createdAt: linha.createdAt });
    await auditEvent(trilha(prisma), "EmployeeSalaryHistory", linha.id, "CREATE", {
      ...ctx,
      reason: `Reajuste: ${brl(n(emp.baseSalary))} → ${brl(novo)} a partir de ${dataBR(validFrom)}. Motivo: ${motivo}`,
    });

    // Cache do valor atual: o vigente HOJE pelo histórico completo.
    const atual = salarioNaData([...historico, ...criadas], hojeCivil());
    if (atual != null && atual !== n(emp.baseSalary)) {
      await prisma.employee.update({ where: { id: employeeId }, data: { baseSalary: atual } });
      await auditUpdate(
        trilha(prisma),
        "Employee",
        employeeId,
        { baseSalary: n(emp.baseSalary) },
        { baseSalary: atual },
        ctx
      );
    }

    // Folhas em aberto já geradas com a linha de salário antiga.
    const chaveVig = validFrom.getUTCFullYear() * 12 + validFrom.getUTCMonth();
    const abertas = await prisma.payrollItem.findMany({
      where: { employeeId, kind: "SALARY", payroll: { status: { not: "PAID" } } },
      select: { amount: true, payroll: { select: { month: true, year: true } } },
    });
    const afetadas = abertas
      .filter((i) => i.payroll.year * 12 + i.payroll.month - 1 >= chaveVig && n(i.amount) !== novo)
      .map((i) => rotuloDaFolha(i.payroll.month, i.payroll.year));

    revalidatePayroll();
    return {
      ok: true,
      ...(afetadas.length > 0
        ? {
            warning: `Reajuste registrado. A folha ${afetadas.join(", ")} (em aberto) já tem a linha de salário com o valor anterior — edite a linha se quiser aplicar o reajuste nela.`,
          }
        : {}),
    };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao registrar o reajuste." };
  }
}

// ---------- Folha (run mensal) ----------

/**
 * Garante a folha do mês: cria em DRAFT com um item SALARY por colaborador
 * ativo (idempotente — não duplica itens existentes). O valor do salário é
 * o VIGENTE na competência pelo histórico de reajustes; sem histórico, o
 * `baseSalary` atual (comportamento anterior).
 */
export async function ensurePayroll(
  month: number,
  year: number
): Promise<ActionResult & { runId?: string }> {
  const v = await requirePermission("folha.editar");
  try {
    let run = await prisma.payroll.findFirst({ where: { month, year } });
    const ctx = ctxDe(v);
    if (!run) {
      run = await prisma.payroll.create({ data: { month, year } });
      await auditEvent(trilha(prisma), "Payroll", run.id, "CREATE", {
        ...ctx,
        reason: `Folha ${rotuloDaFolha(month, year)} gerada (rascunho)`,
      });
    }
    const itensAntes = await prisma.payrollItem.count({ where: { payrollId: run.id } });
    let salarios = 0;
    if (run.status === "DRAFT") {
      const [employees, existing] = await Promise.all([
        prisma.employee.findMany({ where: { active: true } }),
        prisma.payrollItem.findMany({
          where: { payrollId: run.id, kind: "SALARY" },
          select: { employeeId: true },
        }),
      ]);
      const has = new Set(existing.map((e) => e.employeeId));
      const faltam = employees.filter((e) => !has.has(e.id));
      const historico = faltam.length
        ? await prisma.employeeSalaryHistory.findMany({
            where: { employeeId: { in: faltam.map((e) => e.id) } },
            select: { employeeId: true, baseSalary: true, validFrom: true, createdAt: true },
          })
        : [];
      const toCreate = faltam
        .map((e) => ({
          payrollId: run!.id,
          employeeId: e.id,
          kind: "SALARY" as PayrollItemKind,
          amount: salarioVigente(
            historico.filter((h) => h.employeeId === e.id),
            { month, year },
            e.baseSalary
          ),
          notes: "Salário base",
        }))
        .filter((i) => i.amount > 0);
      if (toCreate.length > 0) {
        await prisma.payrollItem.createMany({ data: toCreate });
        salarios = toCreate.length;
      }
    }

    // Comissões PENDENTES da competência entram na folha automaticamente —
    // INCLUSIVE com a folha já PAGA: aí o item nasce sem carimbo de
    // pagamento, ou seja, item A PAGAR (comissão fecha no mês seguinte, e a
    // despesa da folha original não muda de valor).
    const comissoes = await incorporarComissoesPendentes(run);
    if (salarios + comissoes > 0) {
      await auditUpdate(
        trilha(prisma),
        "Payroll",
        run.id,
        { itens: itensAntes },
        { itens: itensAntes + salarios + comissoes },
        {
          ...ctx,
          reason:
            `Atualizar folha ${rotuloDaFolha(month, year)}: ${salarios} salário(s) e ${comissoes} comissão(ões) incluídos` +
            (run.status === "PAID" ? " — folha já paga, entraram como itens a pagar" : ""),
        }
      );
    }
    revalidatePayroll();
    return { ok: true, runId: run.id };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao gerar a folha." };
  }
}

// ---------- Comissões ----------

const CommissionSchema = z.object({
  employeeId: z.string().min(1, "Selecione o colaborador."),
  amount: z.number().positive("Valor deve ser maior que zero."),
  month: z.number().int().min(1).max(12),
  year: z.number().int().min(2000).max(2100),
  clientId: z.string().nullable(),
  basisAmount: z.number().nullable(),
  rate: z.number().nullable(), // fração 0–1
  notes: z.string().trim().nullable(),
});

/**
 * Registra uma comissão atribuída a um colaborador na competência.
 * Valor direto OU base × percentual (o valor é derivado quando não informado).
 * Entra na folha automaticamente ao gerar/atualizar a folha do mês.
 */
export async function saveCommission(formData: FormData): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const comp = parseMonthParam(String(formData.get("competencia") ?? "")); // "YYYY-MM"
    if (!comp) return { ok: false, error: "Competência inválida — confira o mês/ano." };
    const { year: y, month: m } = comp;
    const basis = clean(formData.get("basisAmount"));
    const ratePct = clean(formData.get("rate")); // % (ex.: "10")
    const amountRaw = clean(formData.get("amount"));

    const basisAmount = basis ? parseBRL(basis) : null;
    const rate = ratePct ? parseBRL(ratePct) / 100 : null;
    const amount =
      amountRaw != null
        ? parseBRL(amountRaw)
        : basisAmount != null && rate != null
          ? Math.round(basisAmount * rate * 100) / 100
          : 0;

    const parsed = CommissionSchema.parse({
      employeeId: String(formData.get("employeeId") ?? ""),
      amount,
      month: m,
      year: y,
      clientId: clean(formData.get("clientId")),
      basisAmount,
      rate,
      notes: clean(formData.get("notes")),
    });
    const criada = await prisma.commission.create({ data: parsed });
    await auditEvent(trilha(prisma), "Commission", criada.id, "CREATE", {
      ...ctxDe(v),
      reason: `Comissão de ${brl(parsed.amount)} na competência ${rotuloDaFolha(m, y)}`,
    });
    revalidatePayroll();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao registrar a comissão." };
  }
}

/** Exclui comissão ainda não incluída na folha (PENDING). */
export async function deleteCommission(id: string): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const c = await prisma.commission.findUnique({ where: { id } });
    if (!c) return { ok: false, error: "Comissão não encontrada." };
    if (c.status !== "PENDING")
      return {
        ok: false,
        error: "Comissão já incluída na folha — remova o item da folha correspondente.",
      };
    await prisma.commission.deleteMany({ where: { id } });
    await auditEvent(trilha(prisma), "Commission", id, "DELETE", {
      ...ctxDe(v),
      reason: `Comissão pendente excluída: ${brl(n(c.amount))} (${rotuloDaFolha(c.month, c.year)})`,
    });
    revalidatePayroll();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir a comissão." };
  }
}

const ItemSchema = z.object({
  payrollId: z.string().min(1),
  employeeId: z.string().min(1, "Selecione o colaborador."),
  kind: z.nativeEnum(PayrollItemKind),
  amount: z.number().positive("Valor deve ser maior que zero."),
  notes: z.string().trim().nullable(),
});

/**
 * Adiciona item à folha. Em folha PAGA o item entra A PAGAR (sem carimbo) e
 * a despesa já lançada não muda — por isso exige confirmação EXPLÍCITA
 * (`confirmarFolhaPaga=sim` no formulário) e fica na trilha.
 */
export async function addPayrollItem(formData: FormData): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const parsed = ItemSchema.parse({
      payrollId: String(formData.get("payrollId") ?? ""),
      employeeId: String(formData.get("employeeId") ?? ""),
      kind: (clean(formData.get("kind")) ?? "BONUS") as PayrollItemKind,
      amount: parseBRL(String(formData.get("amount") ?? "0")),
      notes: clean(formData.get("notes")),
    });
    const run = await prisma.payroll.findUnique({ where: { id: parsed.payrollId } });
    if (!run) return { ok: false, error: "Folha não encontrada." };
    const pago = run.status === "PAID";
    if (pago && formData.get("confirmarFolhaPaga") !== "sim")
      return {
        ok: false,
        error:
          "Esta folha já foi paga. Confirme que o item entra como A PAGAR (pago depois em “Pagar itens pendentes”).",
      };
    const item = await prisma.payrollItem.create({ data: parsed });
    await auditEvent(trilha(prisma), "PayrollItem", item.id, "CREATE", {
      ...ctxDe(v),
      reason:
        `${ROTULO_ITEM[parsed.kind] ?? parsed.kind} de ${brl(parsed.amount)} na folha ${rotuloDaFolha(run.month, run.year)}` +
        (pago ? " — folha já paga: item a pagar (confirmado)" : ""),
    });
    revalidatePayroll();
    return {
      ok: true,
      ...(pago ? { warning: "Folha já paga: o item entrou como a pagar." } : {}),
    };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao adicionar o item." };
  }
}

/**
 * EDITAR LINHA DA FOLHA (plano §4.5).
 *
 *  - Item NÃO pago (sem `settledAt`): edição livre de valor e observação;
 *    grava `updatedAt` (a coluna não é automática).
 *  - Item JÁ pago: exige MOTIVO. O item e a despesa lançada NÃO mudam
 *    (dinheiro pago não é reescrito); a diferença vira uma linha
 *    "Ajuste de <item>" na MESMA folha, a pagar — positiva com o mesmo tipo
 *    do item, ou Desconto se negativa. A observação pode ser corrigida.
 *
 * Formulário: id, amount, notes, reason.
 */
export async function updatePayrollItem(formData: FormData): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const id = String(formData.get("id") ?? "");
    const rawAmount = clean(formData.get("amount"));
    const notes = clean(formData.get("notes"));
    const motivo = clean(formData.get("reason"));
    const item = await prisma.payrollItem.findUnique({
      where: { id },
      include: { payroll: { select: { id: true, month: true, year: true, status: true } } },
    });
    if (!item) return { ok: false, error: "Item não encontrado." };
    const antigo = n(item.amount);
    const novo = rawAmount == null ? antigo : parseBRL(rawAmount);
    if (!Number.isFinite(novo) || novo < 0) return { ok: false, error: "Valor inválido." };
    const ctx = ctxDe(v, motivo);
    const agora = new Date();

    if (item.settledAt == null) {
      if (!(novo > 0))
        return { ok: false, error: "Valor deve ser maior que zero (para tirar o item, use Remover)." };
      await prisma.payrollItem.update({
        where: { id },
        data: { amount: novo, notes, updatedAt: agora },
      });
      await auditUpdate(
        trilha(prisma),
        "PayrollItem",
        id,
        { amount: antigo, notes: item.notes },
        { amount: novo, notes },
        ctx
      );
      revalidatePayroll();
      return { ok: true };
    }

    // Item já pago.
    if (!motivo)
      return { ok: false, error: "Este item já foi pago: informe o motivo da correção." };
    const sinal = item.kind === "DEDUCTION" ? -1 : 1;
    const diferenca = Math.round((novo - antigo) * sinal * 100) / 100;
    const rotulo = ROTULO_ITEM[item.kind] ?? item.kind;
    const descricaoItem = `${rotulo}${item.notes ? ` (${item.notes})` : ""}`;

    const ajusteId = await prisma.$transaction(async (tx) => {
      let ajusteId: string | null = null;
      if (diferenca !== 0) {
        const ajuste = await tx.payrollItem.create({
          data: {
            payrollId: item.payrollId,
            employeeId: item.employeeId,
            // Positiva: mesmo tipo do item (desconto reduzido vira Bônus);
            // negativa: Desconto.
            kind: (diferenca > 0
              ? item.kind === "DEDUCTION" ? "BONUS" : item.kind
              : "DEDUCTION") as PayrollItemKind,
            amount: Math.abs(diferenca),
            notes: `Ajuste de ${descricaoItem} — ${motivo}`,
            // settledAt nulo: a pagar.
          },
        });
        ajusteId = ajuste.id;
      }
      if ((notes ?? null) !== (item.notes ?? null)) {
        await tx.payrollItem.update({ where: { id }, data: { notes, updatedAt: agora } });
      }
      // Trilha: valor antigo → valor corrigido, com o motivo. O item em si
      // mantém o valor pago; o registro diz onde a diferença foi parar.
      await auditUpdate(
        trilha(tx),
        "PayrollItem",
        id,
        { amount: antigo, notes: item.notes },
        { amount: novo, notes },
        {
          ...ctx,
          reason:
            `${motivo} — item já pago; despesa lançada não alterada` +
            (ajusteId ? `; diferença de ${brl(diferenca)} lançada como ajuste a pagar (${ajusteId})` : ""),
        }
      );
      if (ajusteId) {
        await auditEvent(trilha(tx), "PayrollItem", ajusteId, "CREATE", {
          ...ctx,
          reason: `Ajuste de ${descricaoItem}: ${brl(diferenca)} a pagar. Motivo: ${motivo}`,
        });
      }
      return ajusteId;
    });
    revalidatePayroll();
    return {
      ok: true,
      ...(ajusteId
        ? { warning: "Item já pago: a diferença entrou como ajuste a pagar na mesma folha." }
        : {}),
    };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao editar o item." };
  }
}

/**
 * Remove item ainda não pago. Item de COMISSÃO devolve a Commission
 * correspondente para PENDING ("Aguardando folha").
 *
 * Como o item não guarda o id da comissão, a correspondência é: mesma
 * competência, mesmo colaborador, status APPROVED (incluída e não paga),
 * preferindo o mesmo valor; sem valor igual, só se houver UMA candidata.
 * Sem correspondência segura (ex.: comissão digitada direto como item),
 * nenhuma comissão é alterada.
 */
export async function deletePayrollItem(id: string, motivo?: string | null): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const item = await prisma.payrollItem.findUnique({
      where: { id },
      include: { payroll: { select: { status: true, month: true, year: true } } },
    });
    if (!item) return { ok: false, error: "Item não encontrado." };
    const regra = podeRemoverItem(item.payroll.status, item);
    if (!regra.ok) return regra;
    // Item pago também em folha não paga (não deveria existir) fica protegido.
    if (item.settledAt != null)
      return { ok: false, error: "Este item já foi pago — dinheiro pago não é reescrito. Edite a linha para corrigir." };

    let comissaoId: string | null = null;
    if (item.kind === "COMMISSION") {
      const candidatas = await prisma.commission.findMany({
        where: {
          employeeId: item.employeeId,
          month: item.payroll.month,
          year: item.payroll.year,
          status: "APPROVED",
        },
        orderBy: { createdAt: "asc" },
        select: { id: true, amount: true },
      });
      const mesma = candidatas.find((c) => n(c.amount) === n(item.amount));
      comissaoId = mesma?.id ?? (candidatas.length === 1 ? candidatas[0].id : null);
    }

    const ctx = ctxDe(
      v,
      motivo?.trim() ||
        `Item removido da folha ${rotuloDaFolha(item.payroll.month, item.payroll.year)}: ${ROTULO_ITEM[item.kind] ?? item.kind} de ${brl(n(item.amount))}${item.notes ? ` (${item.notes})` : ""}`
    );
    await prisma.$transaction(async (tx) => {
      await tx.payrollItem.deleteMany({ where: { id } });
      await auditEvent(trilha(tx), "PayrollItem", id, "DELETE", ctx);
      if (comissaoId) {
        await tx.commission.updateMany({
          where: { id: comissaoId, status: "APPROVED" },
          data: { status: "PENDING" },
        });
        await auditUpdate(
          trilha(tx),
          "Commission",
          comissaoId,
          { status: "APPROVED" },
          { status: "PENDING" },
          { ...ctx, reason: `Item de comissão removido da folha (${id}); comissão volta a aguardar folha` }
        );
      }
    });
    revalidatePayroll();
    return {
      ok: true,
      ...(comissaoId
        ? { warning: "A comissão voltou para “Aguardando folha”. Para não entrar de novo ao atualizar a folha, exclua-a na lista de comissões." }
        : {}),
    };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao remover o item." };
  }
}

/**
 * Avança o status da folha. Ao marcar como PAGA, cria a DESPESA
 * correspondente (expenseType=PAYROLL, status pago) — é assim que a folha
 * entra no resultado sem contagem dupla.
 *
 * `opcoes.pagoEm` (padrão: hoje, dia da Bahia) vale para Payroll.paidAt,
 * PayrollItem.settledAt, Commission.paidAt e a despesa (date e paidAt);
 * `opcoes.formaPagamento` (padrão "pix") vai para Transaction.origin. A
 * despesa fica vinculada à folha (Transaction.payrollId).
 */
export async function setPayrollStatus(
  runId: string,
  status: string,
  opcoes?: OpcoesPagamento
): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  try {
    const s = z.nativeEnum(PayrollStatus).parse(status);
    const run = await prisma.payroll.findUnique({
      where: { id: runId },
      include: { items: true },
    });
    if (!run) return { ok: false, error: "Folha não encontrada." };
    if (run.status === "PAID" && s !== "PAID")
      return { ok: false, error: "Folha paga não pode voltar de status." };

    if (s === "PAID" && run.status !== "PAID") {
      const total = run.items.reduce((sum, i) => sum + valorComSinal(i), 0);
      if (total <= 0) return { ok: false, error: "Folha sem itens (total zero)." };
      const pag = lerPagamento(opcoes);
      if (!pag.ok) return pag;
      const paidAt = pag.pagoEm;
      const ctx = ctxDe(v);
      // IDEMPOTENTE (auditoria 25/09/2026): duplo clique em "Pagar" criava
      // DUAS despesas PAYROLL. A virada para PAID é condicional (status ainda
      // não PAID) e vem PRIMEIRO na transação; quem chega depois vê count 0
      // e aborta sem criar despesa.
      const pagou = await prisma
        .$transaction(async (tx) => {
          // runWithoutScope só no updateMany: a extensão injeta ownerId no
          // where e folha legada sem dono nunca casaria. A posse já foi
          // validada no findUnique (escopado) acima.
          const virada = await runWithoutScope(async () =>
            tx.payroll.updateMany({
              where: { id: runId, status: { not: "PAID" } },
              data: { status: s, paidAt },
            })
          );
          if (virada.count === 0) throw new FolhaJaPaga();
          const despesa = await tx.transaction.create({
            data: {
              // Data CIVIL informada (padrão: hoje na Bahia) — não o clique.
              date: paidAt,
              paidAt,
              description: `Folha de pagamento ${rotuloDaFolha(run.month, run.year)}`,
              amount: total,
              type: "despesa",
              origin: pag.origin,
              status: "pago",
              belongsTo: "empresa",
              expenseType: "PAYROLL",
              payrollId: run.id,
              hash: null,
            },
            select: { id: true },
          });
          // Todos os itens presentes foram cobertos por ESTA despesa — o
          // carimbo é o que separa o pago do item a pagar futuro.
          await tx.payrollItem.updateMany({
            where: { payrollId: runId, settledAt: null },
            data: { settledAt: paidAt },
          });
          // comissões da competência quitadas junto com a folha
          await tx.commission.updateMany({
            where: { month: run.month, year: run.year, status: "APPROVED" },
            data: { status: "PAID", paidAt },
          });
          await auditUpdate(
            trilha(tx),
            "Payroll",
            runId,
            { status: run.status, paidAt: run.paidAt },
            { status: s, paidAt },
            {
              ...ctx,
              reason: `Folha ${rotuloDaFolha(run.month, run.year)} paga em ${dataBR(paidAt)} (${FORMAS_PAGAMENTO_FOLHA[pag.origin]}); despesa ${despesa.id} de ${brl(total)}`,
            }
          );
          return true;
        })
        .catch((e) => {
          if (e instanceof FolhaJaPaga) return false;
          throw e;
        });
      if (!pagou)
        return { ok: false, error: "Esta folha já foi paga (pagamento registrado ao mesmo tempo)." };
    } else {
      await prisma.payroll.update({ where: { id: runId }, data: { status: s } });
      await auditUpdate(trilha(prisma), "Payroll", runId, { status: run.status }, { status: s }, ctxDe(v));
    }
    revalidatePayroll();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao atualizar a folha." };
  }
}

/**
 * Fluxo combinado da GESTÃO DO MÊS: gera a folha da competência (se ainda
 * não existir), aprova e marca como PAGA num gesto só — o clique "pagar
 * folha" da planilha. Reusa ensurePayroll e setPayrollStatus (que cria a
 * despesa PAYROLL, quita as comissões e grava a trilha), sem regra nova.
 */
export async function generateApproveAndPayPayroll(
  month: number,
  year: number,
  opcoes?: OpcoesPagamento
): Promise<ActionResult> {
  await requirePermission("folha.editar");
  try {
    const ensured = await ensurePayroll(month, year);
    if (!ensured.ok) return ensured;
    const run = await prisma.payroll.findFirst({ where: { month, year } });
    if (!run) return { ok: false, error: "Folha não encontrada após gerar." };
    if (run.status === "PAID") return { ok: true, warning: "Folha já estava paga." };

    if (run.status === "DRAFT") {
      const approved = await setPayrollStatus(run.id, "APPROVED");
      if (!approved.ok) return approved;
    }
    const paid = await setPayrollStatus(run.id, "PAID", opcoes);
    if (!paid.ok) return paid;

    revalidatePayroll();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao pagar a folha do mês." };
  }
}

/**
 * "PAGAR ITENS PENDENTES" de uma folha já paga (nome antigo: complemento):
 * os itens lançados depois do pagamento (comissões que fecham no mês
 * seguinte, bônus, ajustes) viram uma NOVA despesa PAYROLL na data e forma
 * informadas, vinculada à folha — a despesa original nunca muda de valor.
 */
export async function payPayrollComplement(
  runId: string,
  opcoes?: OpcoesPagamento
): Promise<ActionResult> {
  const v = await requirePermission("folha.editar");
  const pag = lerPagamento(opcoes);
  if (!pag.ok) return pag;
  const r = await pagarComplementoDaFolha(runId, { pagoEm: pag.pagoEm, origin: pag.origin });
  if (!r.ok) return r;
  await auditEvent(trilha(prisma), "Transaction", r.transactionId, "CREATE", {
    ...ctxDe(v),
    reason: `Itens pendentes da folha (${runId}) pagos em ${dataBR(pag.pagoEm)} (${FORMAS_PAGAMENTO_FOLHA[pag.origin]}): ${r.itens} item(ns), ${brl(r.total)}`,
  });
  revalidatePayroll();
  return { ok: true };
}
