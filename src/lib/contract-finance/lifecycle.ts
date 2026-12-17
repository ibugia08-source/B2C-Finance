import { prisma, withTestRecords } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { centsToDecimal, formatCents } from "@/lib/contracts/money";
import { addDays, dateKeyToDate, dateToDateKey, formatDateKey, toCompetence } from "@/lib/competence";
import { buildSchedule, computeEndDate, daysInMonth } from "@/lib/contracts/terms";
import type { CommercialTerms } from "@/lib/contracts/terms";
import type { Db } from "@/lib/contract-automation/engine";
import { contractFinanceEnabled, financeDisabled } from "./config";
import { obligationKey, type Actor } from "./reconciliation";

/**
 * PRESTAÇÃO, RENOVAÇÃO E AJUSTES (Etapa 8). Separados de propósito:
 *  · vigência da prestação ≠ ciclos ≠ parcelamento ≠ vencimentos ≠ renovação
 *    ≠ estado de pagamento;
 *  · encerrar a prestação NÃO apaga dívida, NÃO estorna, NÃO devolve: mostra o
 *    impacto e cada ajuste financeiro é decisão própria pelas regras atuais;
 *  · cancelar o envelope (Etapa 7) é outra coisa;
 *  · renovação automática NUNCA opera por existir um campo (autoRenew) —
 *    nesta etapa só há renovação EXPRESSA, com dossiê, aprovação, assinatura e
 *    conciliação próprios, vinculada ao ciclo anterior;
 *  · nada calcula multa, retenção ou reembolso.
 */

const cents = (d: unknown) => Math.round(Number(d ?? 0) * 100);

export function renewalPolicyStatus(policy: string) {
  if (policy === "AUTOMATIC") return { label: "Renovação automática prevista nos termos", operating: false, note: "O processo automático NÃO está implementado nesta etapa: nada renova sozinho. Use a renovação expressa (novo dossiê, aprovação e assinatura)." };
  if (policy === "EXPRESS") return { label: "Renovação expressa", operating: true, note: "Novo ciclo só por novo dossiê vinculado, com condições e autorização próprias." };
  return { label: "Sem renovação", operating: true, note: "Termina na data de término sem gerar novo ciclo nem cobrança." };
}

/** Impacto de encerrar a prestação em `endDate` (só leitura). */
async function serviceEndImpactImpl(caseId: string, endDate: string) {
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true, financialContractId: true, serviceState: true } });
  if (!k) return null;
  const billings = await prisma.billing.findMany({
    where: { OR: [{ contractObligationKey: { startsWith: `case:${caseId}:seq:` } }, ...(k.financialContractId ? [{ contractId: k.financialContractId }] : [])] },
    orderBy: { dueDate: "asc" },
  });
  const linhas = billings.map((b) => {
    const due = dateToDateKey(b.dueDate);
    const pago = cents(b.paidTotal);
    const aberto = !["PAID", "CANCELED"].includes(b.status);
    const posterior = due > endDate;
    let impacto: string;
    if (b.status === "CANCELED") impacto = "já cancelada (histórico preservado)";
    else if (b.status === "PAID") impacto = "paga — preservada (nenhum estorno automático)";
    else if (posterior && b.contractObligationKey) impacto = "vence depois do encerramento, mas está no cronograma contratado — continua devida salvo decisão explícita";
    else if (posterior) impacto = "vence depois do encerramento e não é obrigação do cronograma — candidata a cancelamento EXPLÍCITO";
    else impacto = pago > 0 ? "parcialmente paga — continua devida" : "continua devida";
    return { billingId: b.id, description: b.description, dueDate: due, competence: toCompetence(b.competenceYear, b.competenceMonth), status: b.status, amountCents: cents(b.amount), paidCents: pago, obligation: !!b.contractObligationKey, open: aberto, after: posterior, impact: impacto, cancelable: aberto && pago === 0 };
  });
  return {
    serviceState: k.serviceState,
    lines: linhas,
    totals: {
      paidCents: linhas.reduce((a, l) => a + l.paidCents, 0),
      openCents: linhas.filter((l) => l.open).reduce((a, l) => a + l.amountCents - l.paidCents, 0),
    },
    notice: "Encerrar a prestação não cancela cobranças, não estorna e não calcula multa, retenção ou reembolso. Cada ajuste é uma decisão separada no financeiro.",
  };
}

/** Encerra a PRESTAÇÃO (ENDED = término; TERMINATED = rescisão). Não toca no financeiro. */
export async function endService(caseId: string, input: { kind: "ENDED" | "TERMINATED"; endDate: string; note: string }, actor: Actor & { canEdit: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canEdit) return { ok: false as const, error: "Encerrar a prestação é decisão de uma pessoa com “Editar contratos”." };
  const nota = String(input.note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Registre o motivo (mínimo 10 caracteres)." };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.endDate)) return { ok: false as const, error: "Data de encerramento inválida." };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado." };
  if (k.serviceState === "ENDED" || k.serviceState === "TERMINATED") return { ok: false as const, error: "A prestação já está encerrada." };
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractCase.update({ where: { id: k.id }, data: { serviceState: input.kind, serviceEndDate: dateKeyToDate(input.endDate), serviceEndedById: actor.id, closeReason: nota.slice(0, 500) } });
    await auditUpdate(tx as any, "ContractCase", k.id, { serviceState: k.serviceState }, { serviceState: input.kind, serviceEndDate: input.endDate }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: `SERVICE_${input.kind}: ${nota.slice(0, 150)}` });
  });
  return { ok: true as const };
}

/**
 * Cancelamento EXPLÍCITO de cobranças em aberto e sem pagamento, escolhidas
 * uma a uma, pelo motor financeiro existente (permissão, guarda de período,
 * motivo e auditoria). Paga nunca é cancelada.
 */
async function cancelOpenBillingsImpl(caseId: string, billingIds: string[], reason: string) {
  const motivo = String(reason ?? "").trim();
  if (motivo.length < 10) return { ok: false as const, error: "Informe o motivo (mínimo 10 caracteres).", results: [] };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { financialContractId: true } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado.", results: [] };
  const { cancelBilling } = await import("@/lib/engines/billing-engine");
  const results: { billingId: string; ok: boolean; error?: string }[] = [];
  for (const id of [...new Set(billingIds)]) {
    const b = await prisma.billing.findFirst({ where: { id }, select: { id: true, contractId: true, contractObligationKey: true } });
    const doDossie = !!b && ((!!k.financialContractId && b.contractId === k.financialContractId) || (b.contractObligationKey ?? "").startsWith(`case:${caseId}:seq:`));
    if (!doDossie) {
      results.push({ billingId: id, ok: false, error: "Cobrança não pertence a este dossiê." });
      continue;
    }
    const r = await cancelBilling(id, `Encerramento do contrato: ${motivo}`);
    results.push(r.ok ? { billingId: id, ok: true } : { billingId: id, ok: false, error: r.error });
  }
  return { ok: true as const, results };
}

/**
 * AJUSTE EXPLÍCITO de uma obrigação já vinculada quando uma nova versão
 * assinada mudou valor/vencimento. Só para cobrança em aberto, SEM pagamento,
 * em competência aberta. Paga/parcial → renegociação/aditivo pelo financeiro.
 */
async function adjustObligationImpl(caseId: string, sequence: number, note: string, actor: Actor & { canEditBilling: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canEditBilling) return { ok: false as const, error: "Ajuste de cobrança exige uma pessoa com “Editar recebimentos”." };
  const nota = String(note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Registre o motivo do ajuste (mínimo 10 caracteres)." };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: "SIGNED" }, orderBy: { versionNumber: "desc" }, include: { terms: { include: { schedule: true } } } });
  const item = v?.terms.schedule.find((s) => s.sequence === sequence);
  if (!v || !item) return { ok: false as const, error: "Parcela não encontrada na versão assinada." };
  const b = await prisma.billing.findFirst({ where: { contractObligationKey: obligationKey(caseId, sequence) } });
  if (!b) return { ok: false as const, error: "Esta parcela ainda não tem cobrança vinculada." };
  if (cents(b.paidTotal) > 0 || !["PENDING", "OVERDUE"].includes(b.status)) return { ok: false as const, error: "Cobrança com pagamento ou já encerrada: o ajuste é por renegociação/aditivo no financeiro, nunca por alteração direta." };
  const { assertPeriodAllows } = await import("@/lib/services/closing-period");
  const g = await assertPeriodAllows("BILLING_ADJUSTED", toCompetence(b.competenceYear, b.competenceMonth)).catch(() => ({ ok: true as const }));
  if (!g.ok) return { ok: false as const, error: `Competência fechada: ${g.error}` };
  const novo = { amount: centsToDecimal(item.amountCents), dueDate: item.adjustedDueDate };
  if (cents(b.amount) === item.amountCents && dateToDateKey(b.dueDate) === dateToDateKey(item.adjustedDueDate)) return { ok: false as const, error: "A cobrança já está igual à parcela assinada." };
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const { allowObligationChange } = await import("./billing-guard");
    await allowObligationChange(tx);
    await tx.billing.update({ where: { id: b.id }, data: novo });
    await auditUpdate(tx as any, "Billing", b.id, { amount: formatCents(cents(b.amount)), dueDate: dateToDateKey(b.dueDate) }, { amount: formatCents(item.amountCents), dueDate: dateToDateKey(item.adjustedDueDate) }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: caseId, reason: `OBLIGATION_ADJUSTED v${v.versionNumber} parcela ${sequence}: ${nota.slice(0, 150)}` });
  });
  return { ok: true as const };
}

/** Desloca um dia civil em meses (mesmo dia, limitado ao fim do mês). */
function shiftMonths(day: string, months: number) {
  const [y, m, d] = day.split("-").map(Number);
  const t = y * 12 + (m - 1) + months;
  const ny = Math.floor(t / 12);
  const nm = (t % 12) + 1;
  return `${ny}-${String(nm).padStart(2, "0")}-${String(Math.min(d, daysInMonth(ny, nm))).padStart(2, "0")}`;
}

/** Ficha do NOVO ciclo: mesma duração e preço, começando no dia seguinte ao término. Editável no novo dossiê. */
export function nextCycleTerms(t: CommercialTerms): CommercialTerms {
  const start = addDays(t.endDate, 1);
  const end = computeEndDate(start, t.durationValue, t.durationUnit);
  const shift = (k: string) => (t.durationUnit === "MONTH" ? shiftMonths(k, t.durationValue) : addDays(k, t.durationValue));
  const firstDue = t.schedule[0] ? shift(t.schedule[0].originalDueDate) : start;
  const schedule = buildSchedule({ totalCents: t.totalCents, installmentCount: t.installmentCount, firstDueDate: firstDue, dueDay: t.dueDay, businessDayRule: t.businessDayRule, service: t.modality === "MRR" ? { startDate: start, endDate: end, perInstallment: "MONTH" } : null });
  return { ...t, signatureDate: null, startDate: start, endDate: end, schedule };
}

/**
 * RENOVAÇÃO EXPRESSA: cria um NOVO dossiê vinculado ao anterior (renewalOfCaseId),
 * com a ficha do próximo ciclo como ponto de partida. Ele passa por revisão,
 * aprovação, assinatura e conciliação próprias; o acordo financeiro novo nasce
 * vinculado ao anterior (renewalOfContractId) na conciliação. Nada é cobrado,
 * enviado ou renovado aqui.
 */
export async function startExpressRenewal(caseId: string, note: string, actor: Actor & { canEdit: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canEdit) return { ok: false as const, error: "Renovação expressa é decisão de uma pessoa com “Editar contratos”." };
  const nota = String(note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Registre o motivo/condições da renovação (mínimo 10 caracteres)." };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, include: { renewalCases: { select: { id: true, documentState: true } } } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado." };
  if (k.renewalCases.some((r) => r.documentState !== "CANCELED")) return { ok: false as const, error: "Já existe uma renovação em andamento para este contrato." };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: "SIGNED" }, orderBy: { versionNumber: "desc" }, select: { id: true, templateId: true } });
  if (!v) return { ok: false as const, error: "Só contrato ASSINADO (com evidência do provedor) pode ser renovado por este fluxo." };
  if (!v.templateId) return { ok: false as const, error: "A versão assinada não tem modelo de origem: crie o novo dossiê manualmente." };
  const template = await prisma.contractTemplate.findFirst({ where: { id: v.templateId } });
  if (!template) return { ok: false as const, error: "Modelo não encontrado." };
  const { carregarBase } = await import("@/lib/contract-review/changes");
  const base = await carregarBase(v.id, k.ownerId, caseId);
  const terms = nextCycleTerms(base.terms);
  const { generateCaseDocument } = await import("@/lib/services/contract-generation");
  const r = await generateCaseDocument({
    template, name: `${k.title} — renovação ${formatDateKey(terms.startDate)}`.slice(0, 200), clientId: k.clientId, parties: base.parties, terms, freeValues: base.freeValues,
    caseId: null, clauseChoices: base.choices, termsExtras: base.extras, actor: { id: actor.id, email: actor.label }, reason: `Renovação expressa de ${k.title}: ${nota.slice(0, 200)}`,
  });
  if (!r.ok) return { ok: false as const, error: r.error };
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractCase.update({ where: { id: r.caseId }, data: { renewalOfCaseId: k.id } });
    await auditUpdate(tx as any, "ContractCase", r.caseId, { renewalOfCaseId: null }, { renewalOfCaseId: k.id }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "EXPRESS_RENEWAL_STARTED" });
  });
  return { ok: true as const, caseId: r.caseId, versionId: r.versionId };
}

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const serviceEndImpact: typeof serviceEndImpactImpl = (...a) => withTestRecords(() => serviceEndImpactImpl(...a));

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const cancelOpenBillings: typeof cancelOpenBillingsImpl = async (...a) =>
  contractFinanceEnabled() ? withTestRecords(() => cancelOpenBillingsImpl(...a)) : { ...financeDisabled(), results: [] }; // integração adiada

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const adjustObligation: typeof adjustObligationImpl = async (...a) =>
  contractFinanceEnabled() ? withTestRecords(() => adjustObligationImpl(...a)) : financeDisabled(); // integração adiada
