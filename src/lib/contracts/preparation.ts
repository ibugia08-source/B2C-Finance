import { z } from "zod";
import { formatCentsPlain, parseCents } from "./money";
import { partiesFromClient, type ContractParties } from "./parties";
import {
  buildSchedule,
  isContractDate,
  type BusinessDayRule,
  type CommercialTerms,
  type DurationUnit,
  type Modality,
  type RenewalPolicy,
  type ScheduleItem,
} from "./terms";

/**
 * PREPARAÇÃO DO CONTRATO ("Dados e modelo", 04/11/2026) — regras PURAS da tela simplificada, usadas pela tela e
 * pelos testes (o servidor continua validando tudo de novo na geração).
 *
 *  · a ficha comercial é do contrato: modalidade, valores, prazo e pagamento num lugar só;
 *  · MRR usual: mensalidade × meses (prazo em MESES) dá total e parcelas — nada a redigitar; TCV usual: total
 *    em parcela única. Prazo em dias, cronograma editado, ficha já gravada e qualquer combinação fora do usual
 *    ficam em "Personalizar pagamentos" (sem recálculo silencioso);
 *  · conferência: uma lista só (sem duplicatas), bloqueios separados de alertas, cada item aponta o campo.
 */

/** Campos da ficha como a tela os edita (strings). */
export type TermsForm = {
  modality: Modality;
  total: string;
  monthly: string;
  installmentCount: string;
  upfrontPayment: boolean;
  signatureDate: string;
  startDate: string;
  durationValue: string;
  durationUnit: DurationUnit;
  endDate: string;
  firstDueDate: string;
  dueDay: string;
  businessDayRule: BusinessDayRule;
  renewalPolicy: RenewalPolicy;
  renewalNoticeDays: string;
  paymentMethods: string;
};

export function formFromTerms(t: CommercialTerms | null, fallbackModality: string | null): TermsForm {
  const modality = (t?.modality ?? (fallbackModality as Modality | null) ?? "MRR") as Modality;
  return {
    modality,
    total: t ? formatCentsPlain(t.totalCents) : "",
    monthly: t?.monthlyCents != null ? formatCentsPlain(t.monthlyCents) : "",
    installmentCount: t ? String(t.installmentCount) : "",
    upfrontPayment: t?.upfrontPayment ?? false,
    signatureDate: t?.signatureDate ?? "",
    startDate: t?.startDate ?? "",
    durationValue: t ? String(t.durationValue) : "",
    durationUnit: t?.durationUnit ?? "MONTH",
    endDate: t?.endDate ?? "",
    firstDueDate: t?.schedule[0]?.originalDueDate ?? "",
    dueDay: t?.dueDay != null ? String(t.dueDay) : "",
    businessDayRule: t?.businessDayRule ?? "NONE",
    renewalPolicy: t?.renewalPolicy ?? "NONE",
    renewalNoticeDays: t?.renewalNoticeDays != null ? String(t.renewalNoticeDays) : "",
    paymentMethods: (t?.paymentMethods ?? []).join(", "),
  };
}

const int = (s: string): number | null => (/^\d+$/.test(s.trim()) ? parseInt(s.trim(), 10) : null);

/**
 * Ficha → termos de domínio (null = falta campo básico). Data com ano parcial ("0202-11-01" enquanto a pessoa
 * digita) ou fora do intervalo do contrato conta como não informada.
 */
export function termsFromForm(f: TermsForm, schedule: ScheduleItem[]): CommercialTerms | null {
  const totalCents = parseCents(f.total);
  const installmentCount = int(f.installmentCount);
  const durationValue = int(f.durationValue);
  if (totalCents == null || installmentCount == null || durationValue == null) return null;
  if (!isContractDate(f.startDate) || !isContractDate(f.endDate)) return null;
  return {
    modality: f.modality,
    totalCents,
    monthlyCents: f.modality === "MRR" ? parseCents(f.monthly) : null,
    installmentCount,
    upfrontPayment: f.modality === "TCV" && f.upfrontPayment,
    signatureDate: isContractDate(f.signatureDate) ? f.signatureDate : null,
    startDate: f.startDate,
    durationValue,
    durationUnit: f.durationUnit,
    endDate: f.endDate,
    dueDay: int(f.dueDay),
    businessDayRule: f.businessDayRule,
    renewalPolicy: f.renewalPolicy,
    renewalNoticeDays: int(f.renewalNoticeDays),
    paymentMethods: f.paymentMethods.split(",").map((s) => s.trim()).filter(Boolean),
    schedule,
  };
}

export function suggestedSchedule(f: TermsForm): ScheduleItem[] {
  const totalCents = parseCents(f.total);
  const count = int(f.installmentCount);
  if (totalCents == null || totalCents <= 0 || count == null || count < 1 || count > 120) return [];
  if (!isContractDate(f.firstDueDate)) return [];
  const service =
    isContractDate(f.startDate) && isContractDate(f.endDate) && f.endDate >= f.startDate
      ? { startDate: f.startDate, endDate: f.endDate, perInstallment: (f.modality === "MRR" ? "MONTH" : "WHOLE_TERM") as "MONTH" | "WHOLE_TERM" }
      : null;
  const dueDay = int(f.dueDay);
  return buildSchedule({
    totalCents,
    installmentCount: count,
    firstDueDate: f.firstDueDate,
    dueDay: dueDay != null && dueDay >= 1 && dueDay <= 31 ? dueDay : null,
    businessDayRule: f.businessDayRule,
    service,
  });
}

/**
 * Pagamento USUAL (não personalizado): o que a ficha deriva sozinha.
 *  · MRR com prazo em MESES: parcelas = meses; total = mensalidade × meses (centavos exatos);
 *  · MRR com prazo em DIAS: NÃO converte dias em meses — pede "Personalizar pagamentos" (`manualNeeded`);
 *  · TCV: total à vista em parcela única (antecipado), com o 1º vencimento informado;
 *  · Avulso (ONE_TIME) e Personalizado (CUSTOM): não têm regra usual — NÃO viram TCV; total e parcelas vêm de
 *    "Personalizar pagamentos" (`manualNeeded`), a modalidade é preservada.
 * Personalizado: a ficha vale como digitada (total, parcelas, cronograma), sem recálculo.
 */
export type PaymentPlan = { form: TermsForm; derived: ("total" | "installmentCount" | "upfrontPayment")[]; manualNeeded: string | null };

export function paymentPlan(f: TermsForm, personalized: boolean): PaymentPlan {
  if (personalized) return { form: f, derived: [], manualNeeded: null };
  if (f.modality === "MRR") {
    if (f.durationUnit !== "MONTH") {
      return { form: { ...f, total: "", installmentCount: "" }, derived: [], manualNeeded: "Prazo em dias não vira meses: informe total e parcelas em “Personalizar pagamentos”." };
    }
    const mensal = parseCents(f.monthly);
    const meses = int(f.durationValue);
    if (mensal == null || mensal <= 0 || meses == null || meses < 1) return { form: { ...f, total: "", installmentCount: "" }, derived: [], manualNeeded: null };
    return { form: { ...f, total: formatCentsPlain(mensal * meses), installmentCount: String(meses), upfrontPayment: false }, derived: ["total", "installmentCount"], manualNeeded: null };
  }
  if (f.modality !== "TCV") {
    return { form: { ...f, total: "", installmentCount: "", upfrontPayment: false }, derived: [], manualNeeded: "Esta modalidade não tem pagamento usual: informe total e parcelas em “Personalizar pagamentos”." };
  }
  return { form: { ...f, installmentCount: "1", upfrontPayment: true }, derived: ["installmentCount", "upfrontPayment"], manualNeeded: null };
}

/** Ficha gravada abre como está: personalizada quando não é exatamente o que a regra usual derivaria. */
export function savedTermsArePersonalized(t: CommercialTerms | null, f: TermsForm): boolean {
  if (!t) return false;
  const usual = paymentPlan(f, false);
  if (usual.manualNeeded || usual.derived.length === 0) return true;
  const derivado = termsFromForm(usual.form, suggestedSchedule(usual.form));
  if (!derivado) return true;
  return (
    derivado.totalCents !== t.totalCents ||
    derivado.installmentCount !== t.installmentCount ||
    derivado.upfrontPayment !== t.upfrontPayment ||
    JSON.stringify(derivado.schedule.map((s) => [s.originalDueDate, s.amountCents])) !== JSON.stringify(t.schedule.map((s) => [s.originalDueDate, s.amountCents]))
  );
}

// ---------------------------------------------------------------------------------------------------------
// Conferência única
// ---------------------------------------------------------------------------------------------------------

/**
 * Campo da tela (id do elemento) que resolve cada pendência e o que abrir antes: `edit` (ficha em edição), `mais`
 * ("Mais campos" da ficha), `opcoes` ("Mais opções" das condições), `personalize` (pagamentos personalizados).
 */
export type ReviewTarget = { id: string; edit?: boolean; mais?: boolean; opcoes?: boolean; personalize?: boolean };
export type ReviewItem = { key: string; severity: "BLOCKER" | "WARNING"; message: string; target: ReviewTarget };

const CAMPOS: Record<string, ReviewTarget> = {
  "company.legalName": { id: "ct-company-legalName", edit: true },
  "company.tradeName": { id: "ct-company-tradeName", edit: true },
  "company.documentNumber": { id: "ct-company-documentNumber", edit: true },
  "representative.name": { id: "ct-rep-name", edit: true },
  "representative.cpf": { id: "ct-rep-cpf", edit: true },
  "representative.email": { id: "ct-rep-email", edit: true },
  monthlyCents: { id: "ct-monthly" },
  startDate: { id: "ct-start" },
  durationValue: { id: "ct-duration" },
  endDate: { id: "ct-duration" },
  signatureDate: { id: "ct-signature", opcoes: true },
  businessDayRule: { id: "ct-business-day", opcoes: true },
  paymentMethods: { id: "ct-payment-methods", opcoes: true },
  dueDay: { id: "ct-dueday", personalize: true },
  firstDueDate: { id: "ct-first-due" },
  renewalNoticeDays: { id: "ct-renewal-notice", opcoes: true },
  renewalPolicy: { id: "ct-renewal", opcoes: true },
  variables: { id: "ct-vars" },
  templatePending: { id: "ct-pendente-modelo" },
};
const MAIS_CAMPOS = new Set(["company.postalCode", "company.phone", "representative.phone", "representative.role"]);

/**
 * Variável DERIVADA do modelo → campo da ficha que a alimenta (a pendência "obrigatório vazio" leva até ele, não a
 * uma lista de variáveis que nem aparece). Sem campo na tela → null.
 */
const DA_FICHA: Record<string, string> = {
  "client.name": "company.tradeName", "client.legalName": "company.legalName", "client.document": "company.documentNumber",
  "client.email": "company.email", "client.phone": "company.phone", "client.address": "company.address", "client.postalCode": "company.postalCode",
  "client.city": "company.city", "client.state": "company.state",
  "contract.signatureDate": "signatureDate", "contract.startDate": "startDate", "contract.endDate": "endDate", "contract.duration": "durationValue",
  "contract.durationMonths": "durationValue", "contract.totalAmount": "totalCents", "contract.monthlyAmount": "monthlyCents",
  "contract.installmentCount": "installmentCount", "contract.installmentAmount": "totalCents", "contract.firstDueDate": "firstDueDate", "contract.dueDay": "dueDay",
};
export function fichaFieldOf(effective: string | null): string | null {
  if (!effective) return null;
  if (effective.startsWith("representative.")) return effective;
  return DA_FICHA[effective] ?? null;
}

export function reviewTargetFor(field: string | undefined, personalized: boolean, modality: Modality): ReviewTarget {
  const f = field ?? "";
  if (CAMPOS[f]) return CAMPOS[f];
  if (f.startsWith("var:")) return { id: `ct-var-${f.slice(4)}` };
  // Campo canônico do catálogo (conflitos do modelo vêm assim: "contract.signatureDate", "client.postalCode"…).
  if (f.startsWith("client.") || f.startsWith("contract.")) {
    const daFicha = fichaFieldOf(f);
    return daFicha ? reviewTargetFor(daFicha, personalized, modality) : { id: "ct-conferencia" };
  }
  if (f.startsWith("company.")) return { id: `ct-company-${f.slice(8)}`, edit: true, ...(MAIS_CAMPOS.has(f) ? { mais: true } : {}) };
  if (f.startsWith("representative.")) return { id: `ct-rep-${f.slice(15)}`, edit: true, ...(MAIS_CAMPOS.has(f) ? { mais: true } : {}) };
  // Total, parcelas e cronograma: no usual vêm de mensalidade/prazo (MRR) ou do total (TCV); no personalizado, do próprio campo.
  // Pagamento sem regra usual (MRR em dias, avulso, personalizado): abre "Personalizar" no preço total.
  if (f === "paymentManual") return { id: "ct-total", personalize: !personalized };
  if (f === "totalCents" || f === "total") {
    if (personalized || modality === "TCV") return { id: "ct-total" };
    return modality === "MRR" ? { id: "ct-monthly" } : { id: "ct-total", personalize: true };
  }
  if (f === "installmentCount" || f === "upfrontPayment") return personalized ? { id: "ct-installments" } : { id: modality === "MRR" ? "ct-duration" : "ct-total", personalize: false };
  if (f === "schedule" || f.startsWith("schedule")) return { id: personalized ? "ct-schedule" : "ct-first-due", personalize: false };
  return { id: "ct-conferencia" };
}

/** Lista única: mesmas mensagens viram um item; bloqueios primeiro. */
export function reviewItems(issues: { severity: "BLOCKER" | "WARNING"; message: string; code: string; field?: string }[], ctx: { personalized: boolean; modality: Modality }): ReviewItem[] {
  const vistos = new Map<string, ReviewItem>();
  for (const i of issues) {
    const key = `${i.severity}:${i.message}`;
    if (vistos.has(key)) continue;
    vistos.set(key, { key, severity: i.severity, message: i.message, target: reviewTargetFor(i.field, ctx.personalized, ctx.modality) });
  }
  const itens = [...vistos.values()];
  return [...itens.filter((x) => x.severity === "BLOCKER"), ...itens.filter((x) => x.severity === "WARNING")];
}

// ---------------------------------------------------------------------------------------------------------
// Rascunho da preparação (dados — o servidor guarda; nada de PII no navegador além da própria tela)
// ---------------------------------------------------------------------------------------------------------

export const DRAFT_MAX_BYTES = 60_000;
const texto = (max: number) => z.string().max(max);
const PartiesSchema = z.object({
  company: z.object({
    tradeName: texto(200), legalName: texto(200), documentNumber: texto(20), email: texto(200), phone: texto(40), address: texto(400),
    postalCode: texto(12), city: texto(120), state: texto(2), segment: texto(120).optional().default(""),
  }).passthrough(),
  representative: z.object({ name: texto(200), cpf: texto(14), email: texto(200), phone: texto(40), role: texto(120) }).passthrough(),
});
const ScheduleSchema = z.array(z.object({
  sequence: z.number().int().min(1).max(120), amountCents: z.number().int().min(0).max(10_000_000_000), originalDueDate: texto(10), adjustedDueDate: texto(10),
  servicePeriodStart: texto(10).nullable().optional(), servicePeriodEnd: texto(10).nullable().optional(),
}).passthrough()).max(120);
export const DraftDataSchema = z.object({
  v: z.literal(1),
  clientId: z.string().max(64).nullable(),
  skipClient: z.boolean(),
  parties: PartiesSchema,
  form: z.object({
    modality: z.enum(["MRR", "TCV", "ONE_TIME", "CUSTOM"]), total: texto(30), monthly: texto(30), installmentCount: texto(4), upfrontPayment: z.boolean(), signatureDate: texto(10),
    startDate: texto(10), durationValue: texto(6), durationUnit: z.enum(["MONTH", "DAY"]), endDate: texto(10), firstDueDate: texto(10), dueDay: texto(2),
    businessDayRule: z.enum(["NONE", "NEXT_BUSINESS_DAY", "PREVIOUS_BUSINESS_DAY"]), renewalPolicy: z.enum(["NONE", "EXPRESS", "AUTOMATIC"]), renewalNoticeDays: texto(4), paymentMethods: texto(200),
  }),
  personalized: z.boolean(),
  schedule: ScheduleSchema,
  values: z.record(texto(80), texto(2000)).refine((r) => Object.keys(r).length <= 200, "Campos demais."),
  clauseChoices: z.record(texto(80), z.boolean()).refine((r) => Object.keys(r).length <= 200, "Cláusulas demais."),
  name: texto(200),
  reason: texto(500),
});
export type DraftData = z.infer<typeof DraftDataSchema>;
/** Contexto em que o rascunho foi salvo: outro modelo/versão/cliente/versão do dossiê → não aplicar sem revisão. */
export type DraftContext = { templateVersionId: string | null; templateVersion: number | null; caseVersionNumber: number | null; clientId: string | null };

export function draftStaleReasons(saved: DraftContext, now: DraftContext): string[] {
  const r: string[] = [];
  // Identidade da versão publicada (id), não só o número: dois modelos podem estar ambos na v1.
  if ((saved.templateVersionId ?? null) !== (now.templateVersionId ?? null)) r.push(`o modelo mudou de versão publicada (rascunho na v${saved.templateVersion ?? "?"}, agora v${now.templateVersion ?? "?"})`);
  if ((saved.caseVersionNumber ?? null) !== (now.caseVersionNumber ?? null)) r.push("o contrato ganhou uma versão nova depois do rascunho");
  if (now.clientId && saved.clientId && saved.clientId !== now.clientId) r.push("o contrato agora está vinculado a outro cliente");
  if (now.clientId && !saved.clientId) r.push("o contrato foi vinculado a um cliente depois do rascunho");
  return r;
}

// ---------------------------------------------------------------------------------------------------------
// Ficha × cadastro
// ---------------------------------------------------------------------------------------------------------

export type ClientRecordLike = { name: string; legalName: string | null; document: string | null; email: string | null; phone: string | null; address: string | null; city: string | null; state: string | null; legalRepresentative: string | null };
/** Campos do cadastro que a ficha do contrato pode corrigir (e-mail = CONTATO da empresa, nunca o de assinatura). */
export const CLIENT_FIELDS = ["name", "legalName", "document", "email", "phone", "address", "city", "state", "legalRepresentative"] as const;
export type ClientField = (typeof CLIENT_FIELDS)[number];
export const CLIENT_FIELD_LABEL: Record<ClientField, string> = {
  name: "Nome fantasia", legalName: "Razão social", document: "CNPJ/CPF", email: "E-mail de contato da empresa", phone: "Telefone da empresa",
  address: "Endereço", city: "Cidade", state: "UF", legalRepresentative: "Representante legal",
};

/**
 * O cadastro guarda o CEP JUNTO do endereço ("Rua X, 10 — CEP 40000000", como a criação pela ficha grava); a ficha
 * tem os dois separados. Comparar, atualizar e trazer do cadastro usam a MESMA composição: o CEP nunca se perde.
 */
const CEP_NO_FIM = /\s*[—–-]\s*CEP\s*(\d{5})-?(\d{3})\s*$/i;
export function composeAddress(address: string, postalCode: string): string {
  const cep = postalCode.replace(/\D/g, "");
  return [address.trim(), cep ? `CEP ${cep}` : ""].filter(Boolean).join(" — ");
}
export function splitAddress(stored: string): { address: string; postalCode: string } {
  const m = CEP_NO_FIM.exec(stored);
  return m ? { address: stored.slice(0, m.index).trim(), postalCode: `${m[1]}${m[2]}` } : { address: stored.trim(), postalCode: "" };
}

/**
 * Ficha da PREPARAÇÃO a partir do cadastro: a mesma de `partiesFromClient`, com o CEP guardado no fim do endereço
 * separado no campo CEP (a variável {{CEP}} sai preenchida e corrigir o CEP não duplica). Só esta tela usa;
 * contratos, snapshots e versões existentes não são reescritos.
 */
export function partiesFromClientForSheet(c: Parameters<typeof partiesFromClient>[0]): ContractParties {
  const p = partiesFromClient(c);
  const s = splitAddress(p.company.address);
  if (s.postalCode) {
    p.company.address = s.address;
    p.company.postalCode = s.postalCode;
  }
  return p;
}

export function clientValuesFromParties(p: ContractParties): Record<ClientField, string> {
  return {
    name: p.company.tradeName.trim(), legalName: p.company.legalName.trim(), document: p.company.documentNumber.replace(/\D/g, ""),
    email: p.company.email.trim(), phone: p.company.phone.trim(), address: composeAddress(p.company.address, p.company.postalCode), city: p.company.city.trim(),
    state: p.company.state.trim().toUpperCase(), legalRepresentative: p.representative.name.trim(),
  };
}
const norm = (f: ClientField, v: string | null | undefined) => {
  const s = (v ?? "").trim();
  return f === "document" ? s.replace(/\D/g, "") : f === "state" ? s.toUpperCase() : f === "email" ? s.toLowerCase() : s.replace(/\s+/g, " ");
};

/**
 * Diferenças PARA FORA (ficha → cadastro): campo vazio na ficha não "apaga" o cadastro (não entra); só campos
 * preenchidos e diferentes viram proposta de atualização.
 */
export function clientDiff(c: ClientRecordLike, p: ContractParties): { field: ClientField; label: string; cadastro: string; contrato: string }[] {
  const ficha = clientValuesFromParties(p);
  return CLIENT_FIELDS.filter((f) => ficha[f] && norm(f, ficha[f]) !== norm(f, c[f])).map((f) => ({ field: f, label: CLIENT_FIELD_LABEL[f], cadastro: (c[f] ?? "").trim(), contrato: ficha[f] }));
}

/**
 * Diferenças PARA DENTRO (cadastro → ficha), ao vincular ou conferir as fontes: tudo o que o cadastro TEM e a ficha
 * não tem ou tem diferente — inclusive lacunas da ficha, que assim se preenchem sem redigitar.
 */
export function clientDiffInbound(c: ClientRecordLike, p: ContractParties): { field: ClientField; label: string; cadastro: string; contrato: string }[] {
  const ficha = clientValuesFromParties(p);
  return CLIENT_FIELDS.filter((f) => norm(f, c[f]) && norm(f, ficha[f]) !== norm(f, c[f])).map((f) => ({ field: f, label: CLIENT_FIELD_LABEL[f], cadastro: (c[f] ?? "").trim(), contrato: ficha[f] }));
}

/** Ficha com UM campo trazido do cadastro (endereço separa o CEP guardado junto; documento só dígitos). */
export function partiesWithClientValue(p: ContractParties, f: ClientField, v: string): ContractParties {
  const n = structuredClone(p);
  if (f === "name") n.company.tradeName = v;
  else if (f === "legalName") n.company.legalName = v;
  else if (f === "document") n.company.documentNumber = v.replace(/\D/g, "");
  else if (f === "email") n.company.email = v;
  else if (f === "phone") n.company.phone = v;
  else if (f === "address") {
    const s = splitAddress(v);
    n.company.address = s.address;
    if (s.postalCode) n.company.postalCode = s.postalCode;
  } else if (f === "city") n.company.city = v;
  else if (f === "state") n.company.state = v.toUpperCase().slice(0, 2);
  else if (f === "legalRepresentative") n.representative.name = v;
  return n;
}

/** Entrada da criação de cliente a partir da MESMA ficha (sem comercial: ele é do contrato). Sem caso = manual. */
export function intakeInputFromParties(caseId: string, p: ContractParties, opts: { confirmed: boolean; permitirNomeRepetido?: boolean }) {
  const { caseId: _sem, ...resto } = sheetClientInput(p, opts);
  return { caseId, ...resto };
}
export function sheetClientInput(p: ContractParties, opts: { confirmed: boolean; permitirNomeRepetido?: boolean }) {
  const v = clientValuesFromParties(p);
  const n = (s: string) => (s ? s : null);
  return {
    caseId: undefined as string | undefined, confirmed: opts.confirmed, permitirNomeRepetido: !!opts.permitirNomeRepetido,
    name: v.name || v.legalName, legalName: n(v.legalName), document: n(v.document), email: n(v.email), phone: n(v.phone), address: n(v.address),
    city: n(v.city), state: n(v.state), legalRepresentative: n(v.legalRepresentative),
    modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null, paymentDay: null, startedAt: null,
  };
}
