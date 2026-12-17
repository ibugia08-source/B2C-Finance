import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { getFile } from "@/lib/storage";
import { formatDateKey, isDateKey } from "@/lib/competence";
import { isDerivedVariable, isFixedVariable } from "@/lib/contracts/fields";
import { formatCents } from "@/lib/contracts/money";
import { adjustDueDate, computeEndDate, reviseTotal, validateCommercialTerms, type CommercialTerms } from "@/lib/contracts/terms";
import type { ClausePlan } from "@/lib/docx/blocks";
import type { TemplateVariable } from "@/lib/docx/template";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { unmaskLike, type TextOverride } from "@/lib/docx/paragraph-edit";
import { maskPersonalData } from "@/lib/contract-automation/privacy";
import { generateCaseDocument, partiesFromSnapshot, termsFromRows, type TermsExtras } from "@/lib/services/contract-generation";
import { DECISION_NOTE_MIN } from "./catalog";
import { clauseStatesOf, currentValuesOf, loadTaskBundle, neutraliza, type TaskBundle } from "./agent-context";
import { indexParagraphs, paragraphLocation } from "./rules";
import type { ReviewActor } from "./runs";
import { reviewPolicyOf } from "./policy";

/**
 * PROPOSTAS DE ALTERAÇÃO → NOVA VERSÃO (Etapas 5 e 6).
 *
 * Drafter/editor PROPÕEM. Aplica: uma pessoa na tela, ou o pedido explícito
 * de edição que a própria pessoa fez no chat (Etapa 6 — "sem confirmação
 * redundante"). Aplicar:
 *  · confere que a versão-base ainda é a vigente e que cada beforeValue ainda
 *    é o valor/texto atual (senão STALE/CONFLICT — nada de merge, nada sobre
 *    versão diferente);
 *  · NÃO inventa decisão ausente: mudar prazo sem dizer término e preço, ou
 *    mudar parcelas sem dizer valores e vencimentos, devolve PERGUNTAS;
 *  · gera uma NOVA versão pelo caminho normal (mesmas validações, nova
 *    renderização, novas revisões) — a versão-base e o PDF dela não mudam;
 *  · edição de texto por parágrafo vira `textOverrides` da nova versão,
 *    conferidas pelo texto anterior a cada geração.
 */

type Base = {
  bundle: TaskBundle;
  parties: ReturnType<typeof partiesFromSnapshot>;
  terms: CommercialTerms;
  freeValues: Record<string, string>;
  /** Textos fixos da versão do modelo (ex.: foro): edição de parágrafo não pode apagá-los nem trocá-los. */
  fixedTexts: { label: string; value: string }[];
  choices: Record<string, boolean>;
  overrides: TextOverride[];
  extras: TermsExtras;
  holidays: string[];
  paragraphs: Map<string, { text: string; masked: string; clause: string | null }>;
};

const PARTY_SET: Record<string, (p: ReturnType<typeof partiesFromSnapshot>, v: string) => void> = {
  "company.tradeName": (p, v) => (p.company.tradeName = v),
  "company.legalName": (p, v) => (p.company.legalName = v),
  "company.documentNumber": (p, v) => (p.company.documentNumber = v.replace(/\D/g, "")),
  "company.email": (p, v) => (p.company.email = v),
  "company.phone": (p, v) => (p.company.phone = v),
  "company.address": (p, v) => (p.company.address = v),
  "company.postalCode": (p, v) => (p.company.postalCode = v.replace(/\D/g, "")),
  "company.city": (p, v) => (p.company.city = v),
  "company.state": (p, v) => (p.company.state = v.toUpperCase().slice(0, 2)),
  "company.segment": (p, v) => (p.company.segment = v),
  "representative.name": (p, v) => (p.representative.name = v),
  "representative.cpf": (p, v) => (p.representative.cpf = v.replace(/\D/g, "")),
  "representative.email": (p, v) => (p.representative.email = v),
  "representative.phone": (p, v) => (p.representative.phone = v),
  "representative.role": (p, v) => (p.representative.role = v),
};

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export async function carregarBase(versionId: string, ownerId: string, caseId: string): Promise<Base> {
  const bundle = await loadTaskBundle({ ownerId, caseId, versionId });
  const v = bundle.version!;
  const vars = ((v.templateVersion?.variables ?? v.template?.variables ?? []) as unknown as TemplateVariable[]) ?? [];
  const livres = new Set(vars.filter((x) => !isDerivedVariable(x) && !isFixedVariable(x)).map((x) => x.rawName));
  const filled = (v.filledVariables ?? {}) as Record<string, string>;
  const paragraphs = new Map<string, { text: string; masked: string; clause: string | null }>();
  if (v.docxPath) {
    for (const p of indexParagraphs(partTexts(openDocx(await getFile(v.docxPath))))) {
      if (p.part === "word/document.xml") paragraphs.set(paragraphLocation(p), { text: p.text, masked: neutraliza(maskPersonalData(p.text)), clause: p.clause });
    }
  }
  return {
    bundle,
    parties: partiesFromSnapshot(v.clientParty),
    terms: termsFromRows(v.terms, v.terms.schedule),
    freeValues: Object.fromEntries(Object.entries(filled).filter(([k]) => livres.has(k))),
    // Modelo aprovado (contract-review/policy): ajuste literal pedido expressamente vale para ESTE contrato
    // (o modelo de origem não muda) — o texto fixo só fica protegido no fluxo legado.
    fixedTexts: reviewPolicyOf(v) === "LEGADO" ? vars.filter((x) => isFixedVariable(x)).map((x) => ({ label: x.label, value: String(x.fixedValue).trim() })) : [],
    choices: { ...((((v.clausePlan ?? {}) as ClausePlan).manualChoices) ?? {}) },
    overrides: ((v.textOverrides ?? []) as unknown as TextOverride[]) ?? [],
    extras: { scope: strs(v.terms.scope), exclusions: strs(v.terms.exclusions), dependencies: strs(v.terms.dependencies), negotiatedExceptions: strs(v.terms.negotiatedExceptions), mediaBudgetNote: v.terms.mediaBudgetNote, notes: v.terms.notes },
    holidays: strs(v.terms.holidayCalendar),
    paragraphs,
  };
}

export type ChangeLike = { targetType: string; targetId: string; operation: string; beforeValue: string | null; afterValue: string | null };

/**
 * Decisões que a mudança exige e que o pedido não trouxe. Nada é deduzido em
 * silêncio: o Finance pergunta (com a sugestão calculada, quando houver).
 */
export function missingDecisions(base: CommercialTerms, changes: ChangeLike[]): string[] {
  const alvo = new Map(changes.filter((c) => c.targetType === "FIELD").map((c) => [c.targetId, c.afterValue]));
  const q: string[] = [];
  const prazoMudou = alvo.has("terms.durationValue") || alvo.has("terms.durationUnit") || alvo.has("terms.startDate");
  if (prazoMudou && !alvo.has("terms.endDate")) {
    const dv = Number(alvo.get("terms.durationValue") ?? base.durationValue);
    const du = (alvo.get("terms.durationUnit") ?? base.durationUnit) as CommercialTerms["durationUnit"];
    const ini = String(alvo.get("terms.startDate") ?? base.startDate);
    let sugestao = "";
    try {
      if (Number.isInteger(dv) && dv > 0 && isDateKey(ini)) sugestao = ` (pelo novo prazo, seria ${formatDateKey(computeEndDate(ini, dv, du))})`;
    } catch {
      sugestao = "";
    }
    q.push(`Qual é a nova data de término?${sugestao}`);
  }
  if ((alvo.has("terms.durationValue") || alvo.has("terms.durationUnit")) && !alvo.has("terms.totalCents")) {
    q.push(`O preço total muda com o novo prazo? Hoje é ${formatCents(base.totalCents)}.`);
  }
  if (alvo.has("terms.installmentCount") && Number(alvo.get("terms.installmentCount")) !== 1) {
    q.push("Como ficam as parcelas: quantas, de quanto e com que vencimentos?");
  }
  if (alvo.has("terms.totalCents") && !alvo.has("terms.installmentCount")) {
    const total = Number(alvo.get("terms.totalCents"));
    const n = base.schedule.length || base.installmentCount;
    if (Number.isInteger(total) && n > 1 && total % n !== 0) q.push(`${formatCents(total)} não se divide igualmente em ${n} parcelas: como distribuir?`);
  }
  return q;
}

/** `holidays`: calendário de feriados DESTA ficha (base.holidays) — o ajuste de dia útil nunca o descarta. */
function aplicarTermo(t: CommercialTerms, campo: string, valor: string | null, extras: TermsExtras, holidays: string[] = []): CommercialTerms | string {
  const cal = { holidays };
  const v = (valor ?? "").trim();
  switch (campo) {
    case "terms.totalCents":
      if (!/^\d+$/.test(v)) return "Total deve ser em centavos inteiros.";
      return reviseTotal(t, Number(v));
    case "terms.signatureDate":
      if (v && !isDateKey(v)) return "Data de assinatura inválida (AAAA-MM-DD).";
      return { ...t, signatureDate: v || null };
    case "terms.startDate":
      if (!isDateKey(v)) return "Início inválido (AAAA-MM-DD).";
      return { ...t, startDate: v };
    case "terms.endDate":
      if (!isDateKey(v)) return "Término inválido (AAAA-MM-DD).";
      return { ...t, endDate: v };
    case "terms.durationValue":
      if (!/^\d{1,3}$/.test(v) || Number(v) < 1) return "Prazo em número inteiro positivo.";
      return { ...t, durationValue: Number(v) };
    case "terms.durationUnit":
      if (v !== "MONTH" && v !== "DAY") return "Unidade do prazo: MONTH ou DAY.";
      return { ...t, durationUnit: v };
    case "terms.installmentCount": {
      // Só o caso sem decisão a inventar: parcela única do total, no 1º vencimento atual.
      if (v !== "1") return "Mudança de quantidade de parcelas precisa de valores e vencimentos explícitos.";
      const s0 = t.schedule[0];
      if (!s0) return "Cronograma vazio.";
      return { ...t, installmentCount: 1, monthlyCents: t.modality === "MRR" ? t.totalCents : t.monthlyCents, schedule: [{ ...s0, sequence: 1, amountCents: t.totalCents, adjustedDueDate: adjustDueDate(s0.originalDueDate, t.businessDayRule, cal), servicePeriodStart: t.startDate, servicePeriodEnd: t.endDate }] };
    }
    case "terms.renewalPolicy":
      if (!["NONE", "EXPRESS", "AUTOMATIC"].includes(v)) return "Política de renovação inválida.";
      return { ...t, renewalPolicy: v as CommercialTerms["renewalPolicy"], renewalNoticeDays: v === "NONE" ? null : t.renewalNoticeDays };
    case "terms.renewalNoticeDays":
      if (v && !/^\d{1,3}$/.test(v)) return "Aviso prévio em dias inteiros.";
      return { ...t, renewalNoticeDays: v ? Number(v) : null };
    case "terms.dueDay": {
      // "Vencimento para dia 10": o dia dos vencimentos muda e cada parcela vai para esse dia NO MESMO mês
      // (último dia, se o mês for menor), com o ajuste de dia útil da ficha. Valores e quantidade não mudam.
      if (!/^\d{1,2}$/.test(v) || Number(v) < 1 || Number(v) > 31) return "Dia de vencimento entre 1 e 31.";
      const dia = Number(v);
      const schedule = t.schedule.map((s) => {
        const [y, m] = s.originalDueDate.split("-").map(Number);
        const ultimo = new Date(Date.UTC(y, m, 0)).getUTCDate();
        const originalDueDate = `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(Math.min(dia, ultimo)).padStart(2, "0")}`;
        return { ...s, originalDueDate, adjustedDueDate: adjustDueDate(originalDueDate, t.businessDayRule, cal) };
      });
      return { ...t, dueDay: dia, schedule };
    }
    case "terms.paymentMethods":
      return { ...t, paymentMethods: v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 10) };
    case "terms.scope":
      extras.scope = v.split(",").map((x) => x.trim()).filter(Boolean).slice(0, 30);
      return t;
    default:
      return "Campo não aplicável automaticamente.";
  }
}

type Montado = { parties: Base["parties"]; terms: CommercialTerms; freeValues: Record<string, string>; choices: Record<string, boolean>; overrides: TextOverride[]; extras: TermsExtras };

/** Aplica as mudanças sobre os dados da versão-base (em memória). */
function montar(base: Base, changes: ChangeLike[]): { ok: true; data: Montado } | { ok: false; error: string; stale?: boolean; questions?: string[] } {
  const atuais = currentValuesOf(base.bundle);
  const clausulas = clauseStatesOf(base.bundle);
  const parties = structuredClone(base.parties);
  let terms = structuredClone(base.terms);
  const freeValues = { ...base.freeValues };
  const choices = { ...base.choices };
  const overrides = base.overrides.map((o) => ({ ...o }));
  const extras: TermsExtras = structuredClone(base.extras);
  const alvos = new Set<string>();
  // Ordem: prazo/datas antes do total, para o cronograma ser recalculado sobre o prazo novo.
  const ordem = (c: ChangeLike) => (c.targetId === "terms.installmentCount" ? 3 : c.targetId === "terms.totalCents" ? 2 : 1);
  for (const c of [...changes].sort((a, b) => ordem(a) - ordem(b))) {
    if (alvos.has(c.targetId)) return { ok: false, error: `Duas propostas para o mesmo alvo (${c.targetId}): escolha uma.` };
    alvos.add(c.targetId);
    if (c.targetType === "PARAGRAPH") {
      const local = c.targetId.replace(/^paragraph:/, "");
      const p = base.paragraphs.get(local);
      if (!p || p.masked !== (c.beforeValue ?? null)) return { ok: false, stale: true, error: `O texto de ${local} mudou desde a proposta.` };
      const depois = c.operation === "remove" ? "" : unmaskLike(p.text, c.afterValue ?? "", maskPersonalData);
      if (depois === null) return { ok: false, error: `Edição de ${local} mexe em dado pessoal mascarado.` };
      // Legado: texto fixo do modelo (ex.: foro) não sai nem muda por edição de parágrafo. Modelo aprovado: lista vazia.
      const conta = (t: string, alvo: string) => t.split(alvo).length - 1;
      const fixo = base.fixedTexts.find((f) => f.value && conta(depois, f.value) < conta(p.text, f.value));
      if (fixo) return { ok: false, error: `Edição de ${local} apagaria ou trocaria o texto fixo do modelo (${fixo.label}). Ele só muda numa nova versão do modelo.` };
      const anterior = overrides.findIndex((o) => o.location === local);
      if (anterior >= 0) overrides[anterior] = { ...overrides[anterior], after: depois };
      else overrides.push({ location: local, clause: p.clause, before: p.text, after: depois });
      continue;
    }
    const atual = c.targetType === "CLAUSE" ? clausulas[c.targetId.replace(/^clause:/, "")]?.state ?? undefined : atuais[c.targetId];
    if (atual === undefined || (c.beforeValue ?? null) !== (atual ?? null)) return { ok: false, stale: true, error: `O valor atual de ${c.targetId} mudou desde a proposta.` };
    if (c.targetType === "CLAUSE") {
      choices[c.targetId.replace(/^clause:/, "")] = c.operation === "add";
    } else if (c.targetId.startsWith("variables.")) {
      const raw = c.targetId.slice(10);
      if (!(raw in base.freeValues) && !(raw in freeValues)) return { ok: false, error: `Variável ${raw} vem da ficha ou é texto fixo do modelo: não muda por aqui.` };
      freeValues[raw] = c.afterValue ?? "";
    } else if (PARTY_SET[c.targetId]) {
      PARTY_SET[c.targetId](parties, c.afterValue ?? "");
    } else {
      const r = aplicarTermo(terms, c.targetId, c.afterValue, extras, base.holidays);
      if (typeof r === "string") return { ok: false, error: `${c.targetId}: ${r}` };
      terms = r;
    }
  }
  const perguntas = missingDecisions(base.terms, changes);
  if (perguntas.length) return { ok: false, error: "Faltam decisões para aplicar sem inventar.", questions: perguntas };
  const bloqueios = validateCommercialTerms(terms, { holidays: base.holidays }).filter((i) => i.severity === "BLOCKER");
  if (bloqueios.length) return { ok: false, error: "A ficha resultante fica incoerente.", questions: bloqueios.map((i) => i.message) };
  return { ok: true, data: { parties, terms, freeValues, choices, overrides, extras } };
}

export async function rejectChangeSet(id: string, note: string, actor: ReviewActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Decisão de uma pessoa identificada na tela." };
  const nota = String(note ?? "").trim();
  if (nota.length < DECISION_NOTE_MIN) return { ok: false as const, error: `Registre o motivo (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const c = await prisma.contractChangeSet.findFirst({ where: { id } });
  if (!c) return { ok: false as const, error: "Proposta não encontrada." };
  if (c.state !== "PROPOSED") return { ok: false as const, error: "Proposta já decidida ou obsoleta." };
  await prisma.$transaction(async (tx) => {
    await tx.contractChangeSet.update({ where: { id }, data: { state: "REJECTED", decisionNote: nota.slice(0, 2000), decidedById: actor.id, decidedByLabel: actor.label, decidedAt: new Date() } });
    await auditUpdate(tx as any, "ContractChangeSet", id, { state: "PROPOSED" }, { state: "REJECTED" }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: c.caseId });
  });
  return { ok: true as const };
}

export type ApplyResult =
  | { ok: true; versionId: string; versionNumber: number }
  | { ok: false; error: string; code?: "CONFLICT" | "STALE" | "NEEDS_INPUT"; questions?: string[]; currentVersionId?: string | null };

/**
 * Aplica as propostas escolhidas (mesma versão-base) numa ÚNICA nova versão.
 * `actor.origin`: "UI" (pessoa decidindo na tela) ou "CHAT" (pedido explícito
 * de edição da mesma pessoa, registrado em `chat.messageId`).
 */
export async function applyChangeSets(ids: string[], note: string, actor: ReviewActor | (Omit<ReviewActor, "origin"> & { origin: "CHAT" }), chat?: { messageId: string }): Promise<ApplyResult> {
  if (!actor.id || (actor.origin !== "UI" && !(actor.origin === "CHAT" && chat?.messageId))) {
    return { ok: false, error: "Só uma pessoa identificada aplica alterações (na tela ou pelo próprio pedido no chat)." };
  }
  const nota = String(note ?? "").trim();
  if (nota.length < DECISION_NOTE_MIN) return { ok: false, error: `Registre o motivo (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const unicos = [...new Set(ids)].slice(0, 30);
  const cs = await prisma.contractChangeSet.findMany({ where: { id: { in: unicos } } });
  if (cs.length !== unicos.length || !cs.length) return { ok: false, error: "Proposta não encontrada." };
  const baseId = cs[0].baseVersionId;
  if (cs.some((c) => c.baseVersionId !== baseId)) return { ok: false, error: "Escolha propostas da mesma versão." };
  if (cs.some((c) => c.state !== "PROPOSED")) return { ok: false, error: "Há proposta já decidida ou obsoleta na seleção." };
  const naoAplicaveis = cs.filter((c) => !c.applicable);
  if (naoAplicaveis.length) return { ok: false, error: `Proposta não aplicável automaticamente: ${naoAplicaveis.map((c) => c.notApplicableReason ?? c.targetId).join("; ")}` };

  const kase = await prisma.contractCase.findFirst({ where: { id: cs[0].caseId }, select: { id: true, ownerId: true, templateId: true, clientId: true, title: true } });
  if (!kase?.templateId) return { ok: false, error: "Dossiê sem modelo." };
  const base = await carregarBase(baseId, kase.ownerId, kase.id);
  const marcarObsoletas = async (motivo: string, code: "CONFLICT" | "STALE") => {
    await prisma.contractChangeSet.updateMany({ where: { id: { in: unicos }, state: "PROPOSED" }, data: { state: "STALE" } });
    const atual = await prisma.contractDocumentVersion.findFirst({ where: { caseId: kase.id, status: { not: "SUPERSEDED" } }, select: { id: true } });
    return { ok: false as const, code, error: motivo, currentVersionId: atual?.id ?? null };
  };
  if (base.bundle.version!.status === "SUPERSEDED") return marcarObsoletas("A versão-base foi substituída: as propostas ficaram obsoletas. Atualize o contexto.", "CONFLICT");

  const m = montar(base, cs);
  if (!m.ok) {
    if (m.stale) return marcarObsoletas(m.error, "STALE");
    if (m.questions) return { ok: false, code: "NEEDS_INPUT", error: m.error, questions: m.questions };
    return { ok: false, error: m.error };
  }

  const template = await prisma.contractTemplate.findFirst({ where: { id: kase.templateId } });
  if (!template) return { ok: false, error: "Modelo não encontrado." };
  const r = await generateCaseDocument({
    template, name: kase.title, clientId: kase.clientId, parties: m.data.parties, terms: m.data.terms, freeValues: m.data.freeValues, caseId: kase.id,
    clauseChoices: m.data.choices, textOverrides: m.data.overrides, termsExtras: m.data.extras, expectedCurrentVersionId: baseId,
    origin: actor.origin === "CHAT" ? "CHAT_EDIT" : "PROPOSAL",
    actor: { id: actor.id, email: actor.label },
    reason: actor.origin === "CHAT" ? `Pedido no chat: ${nota.slice(0, 200)}` : `Propostas de ${[...new Set(cs.map((c) => c.agent))].join("/")} aplicadas: ${nota.slice(0, 200)}`,
    calendar: { holidays: base.holidays },
  });
  if (!r.ok) {
    if (r.code === "CONFLICT") return marcarObsoletas(r.error, "CONFLICT");
    return { ok: false, error: r.error };
  }
  await prisma.$transaction(async (tx) => {
    const agora = new Date();
    await tx.contractChangeSet.updateMany({
      where: { id: { in: unicos }, state: "PROPOSED" },
      data: { state: "APPLIED", appliedVersionId: r.versionId, decisionNote: nota.slice(0, 2000), decidedById: actor.id, decidedByLabel: actor.origin === "CHAT" ? `${actor.label} (pedido no chat)` : actor.label, decidedAt: agora },
    });
    // As demais propostas da versão-base não se aplicam mais à nova versão.
    await tx.contractChangeSet.updateMany({ where: { baseVersionId: baseId, state: "PROPOSED" }, data: { state: "STALE" } });
    for (const id of unicos) {
      await auditUpdate(tx as any, "ContractChangeSet", id, { state: "PROPOSED" }, { state: "APPLIED", appliedVersionId: r.versionId }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: kase.id, reason: chat ? `CHAT:${chat.messageId}` : null });
    }
  });
  return { ok: true, versionId: r.versionId, versionNumber: r.versionNumber };
}

/**
 * Restaura FIELMENTE uma versão anterior como NOVA versão candidata (Etapa 7,
 * correção da 6): mesmo snapshot (partes, ficha, variáveis, cláusulas, edições
 * de texto) E a MESMA versão do modelo — nunca troca em silêncio pela
 * publicada hoje. O texto gerado tem de bater com o original; se faltar
 * artefato (modelo, arquivo, DOCX íntegro) a restauração é bloqueada com o
 * motivo. As versões anteriores e os PDFs delas não mudam.
 */
export async function restoreVersion(fromVersionId: string, note: string, actor: ReviewActor, expectedCurrentVersionId: string): Promise<ApplyResult> {
  if (actor.origin !== "UI" || !actor.id) return { ok: false, error: "Restauração é decisão de uma pessoa na tela." };
  const nota = String(note ?? "").trim();
  if (nota.length < DECISION_NOTE_MIN) return { ok: false, error: `Registre o motivo (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: fromVersionId }, select: { id: true, caseId: true, ownerId: true, versionNumber: true, status: true, templateId: true, templateVersionId: true, origin: true } });
  if (!v) return { ok: false, error: "Versão não encontrada." };
  if (v.status === "SIGNED") return { ok: false, error: "Versão assinada não é restaurada: correção posterior é aditivo." };
  if (!v.templateVersionId || !v.templateId) return { ok: false, error: `A v${v.versionNumber} é anterior à biblioteca versionada de modelos: não há como reproduzi-la fielmente. Baixe o DOCX dela e importe como nova versão, se for o caso.` };
  if (v.origin === "EXTERNAL_EDIT") return { ok: false, error: `A v${v.versionNumber} veio de edição externa: o texto não sai do modelo. Importe o DOCX dela como nova versão.` };
  const kase = await prisma.contractCase.findFirst({ where: { id: v.caseId }, select: { id: true, clientId: true, title: true } });
  if (!kase) return { ok: false, error: "Dossiê não encontrado." };
  const template = await prisma.contractTemplate.findFirst({ where: { id: v.templateId } });
  if (!template) return { ok: false, error: "O modelo usado na versão original não existe mais: restauração fiel impossível." };
  const base = await carregarBase(v.id, v.ownerId, v.caseId);
  const r = await generateCaseDocument({
    template, name: kase.title, clientId: kase.clientId, parties: base.parties, terms: base.terms, freeValues: base.freeValues, caseId: kase.id,
    clauseChoices: base.choices, textOverrides: base.overrides, termsExtras: base.extras, expectedCurrentVersionId, origin: "RESTORE",
    templateVersionId: v.templateVersionId, fidelityToVersionId: v.id,
    actor: { id: actor.id, email: actor.label }, reason: `Restaura fielmente a v${v.versionNumber} (mesmo modelo): ${nota.slice(0, 200)}`, calendar: { holidays: base.holidays },
  });
  if (!r.ok) return r.code === "CONFLICT" ? { ok: false, code: "CONFLICT", error: r.error, currentVersionId: r.currentVersionId } : { ok: false, error: r.error };
  return { ok: true, versionId: r.versionId, versionNumber: r.versionNumber };
}

/**
 * "Atualizar para o modelo atual" — ação SEPARADA da restauração: mesma ficha
 * e mesmas escolhas da versão atual, gerada com a versão PUBLICADA do modelo.
 * Vira nova versão candidata, com comparação (aba Versões) e nova revisão.
 */
export async function upgradeToCurrentTemplate(caseId: string, note: string, actor: ReviewActor, expectedCurrentVersionId: string): Promise<ApplyResult> {
  if (actor.origin !== "UI" || !actor.id) return { ok: false, error: "Decisão de uma pessoa na tela." };
  const nota = String(note ?? "").trim();
  if (nota.length < DECISION_NOTE_MIN) return { ok: false, error: `Registre o motivo (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: { not: "SUPERSEDED" } }, select: { id: true, ownerId: true, templateId: true, templateVersionId: true, status: true } });
  if (!v?.templateId) return { ok: false, error: "Dossiê sem versão gerada por modelo." };
  if (v.status === "SIGNED") return { ok: false, error: "Contrato assinado não é regenerado." };
  const template = await prisma.contractTemplate.findFirst({ where: { id: v.templateId } });
  if (!template) return { ok: false, error: "Modelo não encontrado." };
  const pub = await prisma.contractTemplateVersion.findFirst({ where: { templateId: template.id, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { id: true } });
  if (!pub) return { ok: false, error: "O modelo não tem versão publicada." };
  if (pub.id === v.templateVersionId) return { ok: false, error: "A versão atual já usa o modelo publicado." };
  const kase = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true, clientId: true, title: true } });
  const base = await carregarBase(v.id, v.ownerId, caseId);
  const r = await generateCaseDocument({
    template, name: kase!.title, clientId: kase!.clientId, parties: base.parties, terms: base.terms, freeValues: base.freeValues, caseId,
    clauseChoices: base.choices, textOverrides: base.overrides, termsExtras: base.extras, expectedCurrentVersionId, origin: "TEMPLATE_UPGRADE",
    actor: { id: actor.id, email: actor.label }, reason: `Atualizada para o modelo publicado: ${nota.slice(0, 200)}`, calendar: { holidays: base.holidays },
  });
  if (!r.ok) return r.code === "CONFLICT" ? { ok: false, code: "CONFLICT", error: r.error, currentVersionId: r.currentVersionId } : { ok: false, error: r.error };
  return { ok: true, versionId: r.versionId, versionNumber: r.versionNumber };
}
