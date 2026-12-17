import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma, withTestRecords } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { centsToDecimal, formatCents } from "@/lib/contracts/money";
import { dateKeyToDate, dateToDateKey, formatDateKey, todayKey, toCompetence } from "@/lib/competence";
import type { Db } from "@/lib/contract-automation/engine";
import { contractFinanceEnabled, financeDisabled } from "./config";
import { syntheticRecordsAllowed } from "@/lib/env/environment";

/**
 * CONCILIAÇÃO DOSSIÊ ↔ FINANCEIRO (Etapa 8).
 *
 * Relação EXPLÍCITA entre dossiê, versão assinada, acordo financeiro
 * (`Contract`), cronograma (`ContractPaymentScheduleItem`) e cobranças
 * (`Billing`) — nunca por nome de cliente ou texto.
 *  · A assinatura (evento validado do provedor) ou uma declaração legada
 *    PREPARA a proposta: candidatos a acordo, parcelas já cadastradas e
 *    divergências. Nada é gravado no financeiro nesse momento.
 *  · Só uma PESSOA com `contratos.editar` + `recebimentos.gerar_cobranca`
 *    confirma (vincular acordo existente ou criar o necessário). Agentes,
 *    chat e credenciais do n8n não confirmam.
 *  · Cada parcela vira UMA obrigação permanente (`Billing.contractObligationKey`
 *    = "case:<id>:seq:<n>", única no banco para sempre): callback, retry,
 *    confirmação repetida ou nova versão documental não criam outra cobrança.
 *  · Assinatura não é pagamento: nada aqui registra recebimento. Cobrança já
 *    paga antes da assinatura é VINCULADA e preservada.
 *  · Competência fechada bloqueia criar cobrança nela (guarda de período).
 *  · Sandbox: só prévia; em banco local isolado, com CONTRACT_FINANCE_SANDBOX_MODE
 *    = "synthetic", cria registros SINTÉTICOS marcados `isTest` (imutável).
 */

export type Actor = { id: string | null; label: string; origin: "UI" | "API" | "JOB" | "CHAT" };
type Mod = "MRR" | "TCV" | "ONE_TIME" | "CUSTOM";

export function financeSandboxMode(env: Record<string, string | undefined> = process.env): "preview" | "synthetic" {
  // Sintético só fora de produção: banco LOCAL ou HOMOLOGAÇÃO coerente (APP_ENV=staging + banco "staging/homolog").
  const ok = env.CONTRACT_FINANCE_SANDBOX_MODE === "synthetic" && env.APP_ENV !== "production" && syntheticRecordsAllowed(env);
  return ok ? "synthetic" : "preview";
}

export const obligationKey = (caseId: string, sequence: number) => `case:${caseId}:seq:${sequence}`;
const cents = (d: unknown) => Math.round(Number(d ?? 0) * 100);
const competenceOfKey = (k: string) => k.slice(0, 7);

export type BillingView = { billingId: string; status: string; amountCents: number; paidTotalCents: number; dueDate: string; competence: string; contractId: string | null; description: string | null; revenueType: string; obligationKey: string | null };
export type ItemPlan = {
  sequence: number; amountCents: number; originalDueDate: string; adjustedDueDate: string; servicePeriodStart: string | null; servicePeriodEnd: string | null;
  competence: string; obligationKey: string;
  existing: BillingView | null;
  candidates: (BillingView & { divergences: string[] })[];
  suggested: { action: "KEEP" | "LINK" | "CREATE" | "CHOOSE"; billingId?: string };
  divergences: string[];
  blockers: string[];
};
export type ContractCandidate = { id: string; title: string; type: string; status: string; startDate: string; endDate: string | null; totalCents: number; monthlyCents: number; isTest: boolean; criteria: string[]; mismatches: string[]; current: boolean };
export type Proposal = {
  v: 1; caseId: string; versionId: string; versionNumber: number; termsId: string;
  source: "CLICKSIGN" | "LEGACY_DECLARATION"; environment: "production" | "sandbox" | "legacy"; envelopeId: string | null; isTest: boolean;
  clientId: string | null; clientName: string | null;
  terms: { modality: Mod; totalCents: number; monthlyCents: number | null; installmentCount: number; upfrontPayment: boolean; startDate: string; endDate: string; renewalPolicy: string; dueDay: number | null };
  currentFinancialContractId: string | null;
  contractCandidates: ContractCandidate[];
  recommended: { decision: "LINK_EXISTING" | "CREATE_NEW"; financialContractId: string | null };
  items: ItemPlan[];
  orphanObligations: BillingView[];
  blockers: string[];
  warnings: string[];
};

function revenueTypeOf(m: Mod) {
  return m === "MRR" ? "MRR" : m === "TCV" ? "TCV" : m === "ONE_TIME" ? "ONE_TIME" : "OTHER";
}
function billingKindOf(m: Mod) {
  return m === "MRR" ? "MRR" : m === "TCV" ? "TCV" : "ONE_TIME";
}
/** Competência da parcela: MRR = mês do período de serviço (se houver); demais = mês do vencimento original. */
export function itemCompetence(m: Mod, it: { originalDueDate: string; servicePeriodStart: string | null }) {
  return competenceOfKey(m === "MRR" && it.servicePeriodStart ? it.servicePeriodStart : it.originalDueDate);
}

function canonico(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonico).join(",")}]`;
  if (x && typeof x === "object") return `{${Object.keys(x as object).sort().map((k) => `${JSON.stringify(k)}:${canonico((x as any)[k])}`).join(",")}}`;
  return JSON.stringify(x ?? null);
}
export const proposalHashOf = (p: Proposal) => createHash("sha256").update(canonico(p)).digest("hex");

function view(b: any): BillingView {
  return {
    billingId: b.id, status: b.status, amountCents: cents(b.amount), paidTotalCents: cents(b.paidTotal), dueDate: dateToDateKey(b.dueDate),
    competence: toCompetence(b.competenceYear, b.competenceMonth), contractId: b.contractId, description: b.description, revenueType: b.revenueType, obligationKey: b.contractObligationKey ?? null,
  };
}

/** De onde vem a assinatura desta versão (evidência do provedor ou declaração legada). */
async function origemDaAssinatura(db: Db, versionId: string) {
  const env = await db.contractSignatureEnvelope.findFirst({ where: { versionId, state: "COMPLETED" }, orderBy: { completedAt: "desc" }, select: { id: true, environment: true } });
  if (env) return { source: "CLICKSIGN" as const, environment: (env.environment === "production" ? "production" : "sandbox") as "production" | "sandbox", envelopeId: env.id };
  const v = await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { generatedContract: { select: { status: true } } } });
  if (v?.generatedContract?.status === "SIGNED") return { source: "LEGACY_DECLARATION" as const, environment: "legacy" as const, envelopeId: null };
  return null;
}

/**
 * PROPOSTA de conciliação (sem efeito). Determinística: mesma situação → mesmo
 * hash — a confirmação compara o hash e recusa (409) se algo mudou no meio.
 */
async function buildProposalImpl(versionId: string, db: Db = prisma, now: Date = new Date()): Promise<Proposal | null> {
  const v = await db.contractDocumentVersion.findFirst({
    where: { id: versionId },
    include: { case: { include: { client: { select: { id: true, name: true } } } }, terms: { include: { schedule: { orderBy: { sequence: "asc" } } } } },
  });
  if (!v) return null;
  const k = v.case;
  const t = v.terms;
  const blockers: string[] = [];
  const warnings: string[] = [];
  const origem = await origemDaAssinatura(db, v.id);
  if (!origem) blockers.push("Versão sem assinatura concluída (evidência do provedor) nem declaração legada: nada a conciliar.");
  const environment = origem?.environment ?? "production";
  const sandbox = environment === "sandbox";
  const isTest = sandbox;
  if (sandbox && financeSandboxMode() !== "synthetic") blockers.push("Assinatura de SANDBOX: só prévia. Nada é gravado no financeiro (registros sintéticos só em banco local isolado).");
  if (origem?.source === "LEGACY_DECLARATION") warnings.push("Assinatura por DECLARAÇÃO LEGADA (status manual antigo, sem evidência do provedor). Continua identificada assim.");
  if (v.status === "SUPERSEDED") blockers.push("Versão substituída.");
  if (!k.clientId) blockers.push("Dossiê sem cliente vinculado: vincule o cliente antes de conciliar com o financeiro.");
  const mod = t.modality as Mod;

  // Acordos candidatos: o já vinculado ao dossiê, ou os do MESMO cliente (id), mesmo tipo de registro (teste/real).
  const contratos = k.clientId
    ? await db.contract.findMany({
        where: k.financialContractId ? { id: k.financialContractId } : { clientId: k.clientId, status: { not: "CANCELED" }, isTest },
        orderBy: { startDate: "desc" },
        take: 20,
      })
    : [];
  const contractCandidates: ContractCandidate[] = contratos.map((c) => {
    const criteria: string[] = [];
    const mismatches: string[] = [];
    if (c.clientId === k.clientId) criteria.push("mesmo cliente (vínculo por id)");
    else mismatches.push("cliente diferente");
    if (k.financialContractId === c.id) criteria.push("já vinculado a este dossiê");
    if (c.type === mod) criteria.push(`mesma modalidade (${mod})`);
    else mismatches.push(`modalidade ${c.type} ≠ ${mod}`);
    const ini = dateToDateKey(c.startDate);
    const fim = c.endDate ? dateToDateKey(c.endDate) : null;
    const tIni = dateToDateKey(t.startDate);
    const tFim = dateToDateKey(t.endDate);
    if (ini <= tFim && (!fim || fim >= tIni)) criteria.push("período sobrepõe a prestação");
    else mismatches.push(`período ${formatDateKey(ini)}–${fim ? formatDateKey(fim) : "sem fim"} não sobrepõe ${formatDateKey(tIni)}–${formatDateKey(tFim)}`);
    if (cents(c.totalValue) === t.totalCents) criteria.push("mesmo total");
    else mismatches.push(`total ${formatCents(cents(c.totalValue))} ≠ ${formatCents(t.totalCents)}`);
    if (mod === "MRR") {
      if (cents(c.monthlyValue) === (t.monthlyCents ?? -1)) criteria.push("mesma mensalidade");
      else mismatches.push(`mensalidade ${formatCents(cents(c.monthlyValue))} ≠ ${formatCents(t.monthlyCents ?? 0)}`);
    }
    if (c.isTest !== isTest) mismatches.push(c.isTest ? "acordo de TESTE" : "acordo REAL");
    return { id: c.id, title: c.title, type: c.type, status: c.status, startDate: ini, endDate: fim, totalCents: cents(c.totalValue), monthlyCents: cents(c.monthlyValue), isTest: c.isTest, criteria, mismatches, current: k.financialContractId === c.id };
  });
  if (k.financialContractId && contratos[0]?.isTest !== undefined && contratos[0].isTest !== isTest) blockers.push("O acordo vinculado não é do mesmo tipo (teste × real) desta assinatura.");
  const exato = contractCandidates.find((c) => c.current) ?? (contractCandidates.length === 1 && contractCandidates[0].mismatches.length === 0 ? contractCandidates[0] : null);
  const recommended = exato ? { decision: "LINK_EXISTING" as const, financialContractId: exato.id } : { decision: "CREATE_NEW" as const, financialContractId: null };
  if (contractCandidates.length > 1 && !k.financialContractId) warnings.push(`${contractCandidates.length} acordos do cliente podem corresponder: escolha qual vincular ou crie um novo.`);

  // Obrigações já existentes deste dossiê (qualquer versão, qualquer status).
  const minhas = await db.billing.findMany({ where: { contractObligationKey: { startsWith: `case:${k.id}:seq:` } } });
  const porChave = new Map(minhas.map((b) => [b.contractObligationKey!, b]));
  const ids = new Set(contratos.map((c) => c.id));
  const items: ItemPlan[] = [];
  for (const s of t.schedule) {
    const it = { originalDueDate: dateToDateKey(s.originalDueDate), adjustedDueDate: dateToDateKey(s.adjustedDueDate), servicePeriodStart: s.servicePeriodStart ? dateToDateKey(s.servicePeriodStart) : null, servicePeriodEnd: s.servicePeriodEnd ? dateToDateKey(s.servicePeriodEnd) : null };
    const comp = itemCompetence(mod, it);
    const key = obligationKey(k.id, s.sequence);
    const plan: ItemPlan = { sequence: s.sequence, amountCents: s.amountCents, ...it, competence: comp, obligationKey: key, existing: null, candidates: [], suggested: { action: "CREATE" }, divergences: [], blockers: [] };
    const ja = porChave.get(key);
    if (ja) {
      plan.existing = view(ja);
      plan.suggested = { action: "KEEP", billingId: ja.id };
      if (cents(ja.amount) !== s.amountCents) plan.divergences.push(`Cobrança já vinculada vale ${formatCents(cents(ja.amount))}; esta versão diz ${formatCents(s.amountCents)}. Não é alterada sozinha: exige ajuste explícito.`);
      if (dateToDateKey(ja.dueDate) !== it.adjustedDueDate) plan.divergences.push(`Vencimento já vinculado ${formatDateKey(dateToDateKey(ja.dueDate))}; esta versão diz ${formatDateKey(it.adjustedDueDate)}. Exige ajuste explícito.`);
      if (ja.status === "CANCELED") plan.divergences.push("A cobrança desta obrigação está CANCELADA: não é recriada (a obrigação é permanente).");
    } else if (k.clientId) {
      const [ano, mes] = comp.split("-").map(Number);
      const mesmas = await db.billing.findMany({
        where: { clientId: k.clientId, competenceYear: ano, competenceMonth: mes, status: { not: "CANCELED" }, isTest, revenueType: revenueTypeOf(mod) as any },
        include: { contractScheduleItem: { select: { id: true } } },
      });
      for (const b of mesmas) {
        if (b.contractObligationKey || b.contractScheduleItem) {
          if (mod === "MRR") plan.blockers.push(`A competência ${comp} já tem mensalidade de outra obrigação contratual (${b.description ?? b.id}).`);
          continue;
        }
        if (b.contractId && !ids.has(b.contractId)) {
          if (mod === "MRR") plan.blockers.push(`A competência ${comp} já tem mensalidade de OUTRO acordo (${b.contractId}). Decida no financeiro antes de conciliar.`);
          continue;
        }
        const d: string[] = [];
        if (cents(b.amount) !== s.amountCents) d.push(`valor ${formatCents(cents(b.amount))} ≠ parcela ${formatCents(s.amountCents)}`);
        if (dateToDateKey(b.dueDate) !== it.adjustedDueDate) d.push(`vencimento ${formatDateKey(dateToDateKey(b.dueDate))} ≠ ${formatDateKey(it.adjustedDueDate)}`);
        if (b.status === "PAID" || b.status === "PARTIAL") d.push(`já ${b.status === "PAID" ? "paga" : "parcialmente paga"} (${formatCents(cents(b.paidTotal))}) — pagamento preservado`);
        plan.candidates.push({ ...view(b), divergences: d });
      }
      if (plan.candidates.length === 1) plan.suggested = { action: "LINK", billingId: plan.candidates[0].billingId };
      else if (plan.candidates.length > 1) {
        plan.suggested = { action: "CHOOSE" };
        plan.blockers.push(`Parcela ${s.sequence}: ${plan.candidates.length} cobranças possíveis na competência ${comp} — escolha qual vincular (ou criar nova).`);
      }
      if (plan.suggested.action === "CREATE" || plan.suggested.action === "CHOOSE") {
        const { assertPeriodAllows } = await import("@/lib/services/closing-period");
        const g = await assertPeriodAllows("REVENUE_RECOGNIZED", comp).catch(() => ({ ok: true as const }));
        if (!g.ok) plan.blockers.push(`Competência ${comp} fechada: não se cria cobrança nela. ${g.error}`);
      }
    }
    if (it.originalDueDate > dateToDateKey(t.endDate)) plan.divergences.push("Vence depois do término da prestação — previsto no cronograma explícito (mantido).");
    items.push(plan);
  }
  const orphanObligations = minhas.filter((b) => !t.schedule.some((s) => obligationKey(k.id, s.sequence) === b.contractObligationKey)).map(view);
  if (orphanObligations.length) warnings.push(`${orphanObligations.length} cobrança(s) de obrigação anterior sem parcela nesta versão: não são canceladas sozinhas (ajuste explícito no financeiro).`);
  if (todayKey(now) > dateToDateKey(t.endDate)) warnings.push("A prestação já terminou: conciliação de contrato encerrado.");
  return {
    v: 1, caseId: k.id, versionId: v.id, versionNumber: v.versionNumber, termsId: t.id,
    source: origem?.source ?? "CLICKSIGN", environment, envelopeId: origem?.envelopeId ?? null, isTest,
    clientId: k.clientId, clientName: k.client?.name ?? null,
    terms: { modality: mod, totalCents: t.totalCents, monthlyCents: t.monthlyCents, installmentCount: t.installmentCount, upfrontPayment: t.upfrontPayment, startDate: dateToDateKey(t.startDate), endDate: dateToDateKey(t.endDate), renewalPolicy: t.renewalPolicy, dueDay: t.dueDay },
    currentFinancialContractId: k.financialContractId,
    contractCandidates, recommended, items, orphanObligations,
    blockers: [...new Set([...blockers, ...items.flatMap((i) => i.blockers.filter((b) => !/escolha qual vincular/.test(b)))])],
    warnings,
  };
}

/** Grava/atualiza a proposta (idempotente por versão). Chamado pela fila ao concluir a assinatura. */
async function refreshProposalImpl(versionId: string) {
  const p = await buildProposal(versionId);
  if (!p) return { ok: false as const, error: "Versão não encontrada." };
  const hash = proposalHashOf(p);
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { ownerId: true } });
  const conf = await prisma.contractFinancialReconciliation.findFirst({ where: { versionId, state: "CONFIRMED" } });
  if (conf) return { ok: true as const, id: conf.id, state: "CONFIRMED" as const };
  const aberta = await prisma.contractFinancialReconciliation.findFirst({ where: { versionId, state: "PROPOSED" } });
  const data = { proposal: p as unknown as Prisma.InputJsonValue, proposalHash: hash, source: p.source, environment: p.environment, envelopeId: p.envelopeId, isTest: p.isTest, termsId: p.termsId };
  if (aberta) {
    if (aberta.proposalHash !== hash) await prisma.contractFinancialReconciliation.update({ where: { id: aberta.id }, data });
    return { ok: true as const, id: aberta.id, state: "PROPOSED" as const };
  }
  try {
    const r = await prisma.contractFinancialReconciliation.create({ data: { ownerId: v!.ownerId, caseId: p.caseId, versionId, ...data } });
    return { ok: true as const, id: r.id, state: "PROPOSED" as const };
  } catch {
    // Outro worker criou ao mesmo tempo (índice parcial): usa a dele.
    const r = await prisma.contractFinancialReconciliation.findFirst({ where: { versionId, state: { in: ["PROPOSED", "CONFIRMED"] } } });
    return r ? { ok: true as const, id: r.id, state: r.state as "PROPOSED" | "CONFIRMED" } : { ok: false as const, error: "Conflito ao gravar a proposta." };
  }
}

export type ConfirmInput = {
  decision: "LINK_EXISTING" | "CREATE_NEW";
  financialContractId?: string | null;
  /** Por parcela: id da cobrança a vincular ou "CREATE". Ausente = sugestão da proposta. */
  choices?: Record<string, string>;
  expectedProposalHash: string;
  /** Divergências mostradas (valores/datas de obrigações já vinculadas): ficam como estão, tratadas por ajuste explícito. */
  acknowledgeDivergences?: boolean;
  note?: string | null;
};

export class ReconcileError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

/**
 * CONFIRMAÇÃO HUMANA. Transação com o dossiê travado: recalcula a proposta e
 * exige o MESMO hash que a pessoa viu (senão 409). Cria só o necessário.
 * Nunca registra pagamento, nunca altera valor/status de cobrança existente.
 */
async function confirmReconciliationImpl(reconciliationId: string, input: ConfirmInput, actor: Actor & { canEdit: boolean; canBill: boolean }) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, status: 403, error: "Conciliação financeira é confirmada por uma pessoa na tela." };
  if (!actor.canEdit || !actor.canBill) return { ok: false as const, status: 403, error: "Exige as permissões “Editar contratos” e “Gerar cobrança”." };
  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const r0 = await tx.contractFinancialReconciliation.findFirst({ where: { id: reconciliationId } });
      if (!r0) throw new ReconcileError(404, "Conciliação não encontrada.");
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${r0.caseId} AND "ownerId" = ${r0.ownerId} FOR UPDATE`;
      const r = (await tx.contractFinancialReconciliation.findFirst({ where: { id: reconciliationId } }))!;
      if (r.state !== "PROPOSED") throw new ReconcileError(409, r.state === "CONFIRMED" ? "Esta conciliação já foi confirmada." : "Esta proposta foi substituída.");
      const p = await buildProposal(r.versionId, tx);
      if (!p) throw new ReconcileError(404, "Versão não encontrada.");
      if (proposalHashOf(p) !== input.expectedProposalHash) throw new ReconcileError(409, "A situação no financeiro mudou desde a prévia (cobranças, acordos ou versão). Revise a nova prévia.");
      if (p.blockers.length) throw new ReconcileError(422, p.blockers.join(" "));
      if (p.items.some((i) => i.divergences.some((d) => /exige ajuste explícito/.test(d))) && !input.acknowledgeDivergences) {
        throw new ReconcileError(422, "Há divergências com cobranças já vinculadas: confirme que elas ficam como estão (ajuste explícito depois).");
      }
      const k = (await tx.contractCase.findFirst({ where: { id: r.caseId } }))!;
      // 1) Acordo financeiro.
      let contractId: string;
      if (input.decision === "LINK_EXISTING") {
        const c = p.contractCandidates.find((x) => x.id === input.financialContractId);
        if (!c) throw new ReconcileError(422, "Escolha um dos acordos candidatos (mesmo cliente) para vincular.");
        if (c.isTest !== p.isTest) throw new ReconcileError(422, "Acordo de teste e assinatura real (ou o contrário) não se misturam.");
        contractId = c.id;
      } else {
        if (k.financialContractId) throw new ReconcileError(422, "O dossiê já tem acordo financeiro vinculado: vincule-o em vez de criar outro.");
        const anterior = k.renewalOfCaseId ? await tx.contractCase.findFirst({ where: { id: k.renewalOfCaseId }, select: { financialContractId: true } }) : null;
        const t = p.terms;
        const c = await tx.contract.create({
          data: {
            ownerId: k.ownerId, clientId: k.clientId!, title: `${k.title}${p.isTest ? " [TESTE]" : ""}`.slice(0, 200), type: t.modality as any, status: "ACTIVE",
            recurrence: t.modality === "MRR" ? "MONTHLY" : "NONE", monthlyValue: t.modality === "MRR" ? centsToDecimal(t.monthlyCents ?? 0) : 0, totalValue: centsToDecimal(t.totalCents),
            startDate: dateKeyToDate(t.startDate), endDate: dateKeyToDate(t.endDate), billingDay: t.dueDay ?? Number(p.items[0]?.originalDueDate.slice(8, 10) ?? 5),
            // Renovação automática NUNCA vem de flag: só de processo implementado (não há nesta etapa).
            autoRenew: false, isTest: p.isTest, renewalOfContractId: anterior?.financialContractId ?? null,
            notes: `Criado na conciliação do dossiê (v${p.versionNumber} ${p.source === "CLICKSIGN" ? `assinada no Clicksign ${p.environment}` : "com declaração legada"}).`,
          },
        });
        await auditEvent(tx as any, "Contract", c.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "CONTRACT_CREATED_FROM_DOSSIER" });
        contractId = c.id;
      }
      if (k.financialContractId && k.financialContractId !== contractId) throw new ReconcileError(422, "O dossiê já está vinculado a outro acordo financeiro.");
      if (!k.financialContractId) {
        await tx.contractCase.update({ where: { id: k.id }, data: { financialContractId: contractId } });
        await auditUpdate(tx as any, "ContractCase", k.id, { financialContractId: null }, { financialContractId: contractId }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "FINANCIAL_CONTRACT_LINKED" });
      }
      // 2) Parcelas → cobranças.
      const result: { sequence: number; billingId: string; action: "KEPT" | "LINKED" | "CREATED" }[] = [];
      const titulo = (await tx.contract.findFirst({ where: { id: contractId }, select: { title: true } }))!.title;
      for (const it of p.items) {
        const escolha = input.choices?.[String(it.sequence)] ?? (it.suggested.action === "CHOOSE" ? undefined : it.suggested.billingId ?? "CREATE");
        let billingId: string;
        let action: "KEPT" | "LINKED" | "CREATED";
        if (it.existing) {
          billingId = it.existing.billingId;
          action = "KEPT";
        } else if (escolha && escolha !== "CREATE") {
          const cand = it.candidates.find((c) => c.billingId === escolha);
          if (!cand) throw new ReconcileError(422, `Parcela ${it.sequence}: a cobrança escolhida não é candidata.`);
          if (cand.contractId && cand.contractId !== contractId) throw new ReconcileError(422, `Parcela ${it.sequence}: a cobrança pertence a outro acordo.`);
          const u = await tx.billing.updateMany({ where: { id: cand.billingId, contractObligationKey: null, isTest: p.isTest }, data: { contractObligationKey: it.obligationKey, contractId } });
          if (u.count !== 1) throw new ReconcileError(409, `Parcela ${it.sequence}: a cobrança mudou ou já foi vinculada por outra pessoa.`);
          await auditUpdate(tx as any, "Billing", cand.billingId, { contractObligationKey: null, contractId: cand.contractId }, { contractObligationKey: it.obligationKey, contractId }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "BILLING_LINKED_TO_SCHEDULE" });
          billingId = cand.billingId;
          action = "LINKED";
        } else if (escolha === "CREATE") {
          const [ano, mes] = it.competence.split("-").map(Number);
          const b = await tx.billing.create({
            data: {
              ownerId: k.ownerId, clientId: k.clientId!, contractId, description: `${titulo} — parcela ${it.sequence}/${p.items.length}`.slice(0, 250),
              competenceMonth: mes, competenceYear: ano, amount: centsToDecimal(it.amountCents), dueDate: dateKeyToDate(it.adjustedDueDate),
              revenueType: revenueTypeOf(p.terms.modality) as any, billingKind: billingKindOf(p.terms.modality) as any, recognitionMode: "REVENUE",
              installmentGroupId: `case:${k.id}`, installmentNumber: it.sequence, contractObligationKey: it.obligationKey, isTest: p.isTest,
            },
          });
          await auditEvent(tx as any, "Billing", b.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "BILLING_CREATED_FROM_SCHEDULE" });
          billingId = b.id;
          action = "CREATED";
        } else {
          throw new ReconcileError(422, `Parcela ${it.sequence}: escolha a cobrança a vincular ou “criar nova”.`);
        }
        // Parcela ↔ cobrança (1:1): a parcela da versão anterior solta o vínculo; a obrigação continua a mesma.
        const item = await tx.contractPaymentScheduleItem.findFirst({ where: { termsId: p.termsId, sequence: it.sequence } });
        await tx.contractPaymentScheduleItem.updateMany({ where: { billingId, NOT: { id: item!.id } }, data: { billingId: null } });
        await tx.contractPaymentScheduleItem.update({ where: { id: item!.id }, data: { billingId } });
        result.push({ sequence: it.sequence, billingId, action });
      }
      await tx.contractFinancialReconciliation.updateMany({ where: { caseId: k.id, state: "CONFIRMED", NOT: { id: r.id } }, data: { state: "SUPERSEDED" } });
      await tx.contractFinancialReconciliation.update({
        where: { id: r.id },
        data: { state: "CONFIRMED", decision: input.decision, financialContractId: contractId, proposal: p as unknown as Prisma.InputJsonValue, proposalHash: input.expectedProposalHash, result: result as unknown as Prisma.InputJsonValue, confirmedById: actor.id, confirmedByLabel: actor.label, confirmedAt: new Date(), note: input.note?.trim().slice(0, 1000) || null },
      });
      await auditEvent(tx as any, "ContractFinancialReconciliation", r.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: `FINANCE_RECONCILED:${input.decision}:${result.map((x) => x.action[0]).join("")}` });
      return { ok: true as const, financialContractId: contractId, result };
    });
  } catch (e) {
    if (e instanceof ReconcileError) return { ok: false as const, status: e.status, error: e.message };
    if ((e as any)?.code === "P2002" || /contractObligationKey|unique/i.test(String((e as any)?.message))) return { ok: false as const, status: 409, error: "Outra confirmação gravou estas obrigações ao mesmo tempo: nada foi duplicado. Atualize a tela." };
    throw e;
  }
}

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const buildProposal: typeof buildProposalImpl = (...a) => withTestRecords(() => buildProposalImpl(...a));

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const refreshProposal: typeof refreshProposalImpl = async (...a) =>
  contractFinanceEnabled() ? withTestRecords(() => refreshProposalImpl(...a)) : financeDisabled(); // integração adiada: nada é gravado

/** Vê os registros de teste do próprio dossiê (Etapa 9A). */
export const confirmReconciliation: typeof confirmReconciliationImpl = async (...a) =>
  contractFinanceEnabled() ? withTestRecords(() => confirmReconciliationImpl(...a)) : { ...financeDisabled(), status: 403 };
