import type { ContractParties } from "./parties";

/**
 * RASCUNHO DO CADASTRO A PARTIR DA ENTRADA DO FORMS (25/10/2026) — só o que o respondente informou.
 * Nada é inventado: cidade/UF ausentes ficam vazias, o CPF do representante não vira documento da empresa,
 * e as condições comerciais (modalidade, valores, prazo, dia) começam VAZIAS — são escolha interna humana,
 * nunca deduzidas das respostas.
 */
export type IntakeClientDraft = {
  name: string;
  legalName: string;
  document: string;
  email: string;
  phone: string;
  address: string;
  city: string;
  state: string;
  legalRepresentative: string;
  modality: "" | "MRR" | "TCV";
  monthlyValue: string;
  totalContractValue: string;
  contractMonths: string;
  paymentDay: string;
  startedAt: string;
};

export function draftFromParties(p: ContractParties | null): IntakeClientDraft {
  const c = p?.company;
  const endereco = [c?.address?.trim(), c?.postalCode?.trim() ? `CEP ${c.postalCode.trim()}` : ""].filter(Boolean).join(" — ");
  return {
    name: (c?.tradeName || c?.legalName || "").trim(),
    legalName: (c?.legalName ?? "").trim(),
    document: (c?.documentNumber ?? "").replace(/\D/g, ""),
    email: (c?.email ?? "").trim(),
    phone: (c?.phone ?? "").trim(),
    address: endereco,
    city: (c?.city ?? "").trim(),
    state: (c?.state ?? "").trim().toUpperCase().slice(0, 2),
    legalRepresentative: (p?.representative?.name ?? "").trim(),
    modality: "",
    monthlyValue: "",
    totalContractValue: "",
    contractMonths: "",
    paymentDay: "",
    startedAt: "",
  };
}

/** Rascunho da tela → entrada da ação (números em reais; vazio = null). Não preenche nada que faltar. */
export function intakeInputFromDraft(caseId: string, d: IntakeClientDraft, opts: { confirmed: boolean; permitirNomeRepetido?: boolean }, parseMoney: (s: string) => number) {
  const n = (s: string) => (s.trim() ? s.trim() : null);
  const inteiro = (s: string) => (/^\d+$/.test(s.trim()) ? parseInt(s.trim(), 10) : null);
  const dinheiro = (s: string) => (s.trim() ? parseMoney(s) : null);
  return {
    caseId, confirmed: opts.confirmed, permitirNomeRepetido: !!opts.permitirNomeRepetido,
    name: d.name.trim(), legalName: n(d.legalName), document: n(d.document.replace(/\D/g, "")), email: n(d.email), phone: n(d.phone),
    address: n(d.address), city: n(d.city), state: n(d.state.toUpperCase()), legalRepresentative: n(d.legalRepresentative),
    modality: d.modality || null,
    monthlyValue: d.modality === "MRR" ? dinheiro(d.monthlyValue) : null,
    totalContractValue: d.modality === "TCV" ? dinheiro(d.totalContractValue) : null,
    contractMonths: inteiro(d.contractMonths),
    paymentDay: d.modality === "MRR" ? inteiro(d.paymentDay) : null,
    startedAt: /^\d{4}-\d{2}-\d{2}$/.test(d.startedAt) ? d.startedAt : null,
  };
}

/**
 * CADASTRO COMO FICOU GRAVADO (lido do banco depois da criação, ou o já vinculado numa repetição). É isto —
 * e não o rascunho da tela — que o assistente aplica ao contrato: numa repetição `alreadyLinked`, o que vale
 * é o cadastro existente, não o que estava digitado.
 */
export type IntakeCanonicalClient = {
  id: string;
  name: string;
  legalName: string | null;
  document: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  legalRepresentative: string | null;
  segment: string | null;
  modality: "MRR" | "TCV" | null;
  /** Reais. */
  monthlyValue: number | null;
  totalContractValue: number | null;
  contractMonths: number | null;
  paymentDay: number | null;
  /** "YYYY-MM-DD" ou null. */
  startedAt: string | null;
};

/**
 * Partes do contrato depois da revisão: os campos revisados no cadastro substituem os da entrada; o que a
 * revisão NÃO cobre fica como o respondente informou — CEP, segmento e todo o representante além do nome
 * (CPF, e-mail de assinatura, telefone, cargo). O e-mail do cadastro é o de CONTATO da empresa: nunca vira
 * e-mail de assinatura. Campo revisado deixado vazio não apaga o que o formulário trouxe (`kept` diz quais).
 */
export function partiesWithReviewedClient(p: ContractParties, c: IntakeCanonicalClient): { parties: ContractParties; kept: string[] } {
  const kept: string[] = [];
  const cep = p.company.postalCode.trim();
  const endereco = (c.address ?? "").trim();
  // O rascunho juntou "endereço — CEP n"; o CEP continua no campo próprio das partes.
  const semCep = cep && endereco.endsWith(` — CEP ${cep}`) ? endereco.slice(0, -` — CEP ${cep}`.length).trim() : endereco;
  const usa = (rotulo: string, revisado: string | null | undefined, atual: string) => {
    const v = (revisado ?? "").trim();
    if (v) return v;
    if (atual.trim()) kept.push(rotulo);
    return atual;
  };
  const company = {
    ...p.company,
    tradeName: usa("Nome fantasia", c.name, p.company.tradeName),
    legalName: usa("Razão social", c.legalName, p.company.legalName),
    documentNumber: usa("CNPJ/CPF", (c.document ?? "").replace(/\D/g, ""), p.company.documentNumber),
    email: usa("E-mail da empresa", c.email, p.company.email),
    phone: usa("Telefone da empresa", c.phone, p.company.phone),
    address: usa("Endereço", semCep, p.company.address),
    city: usa("Cidade", c.city, p.company.city),
    state: usa("UF", c.state, p.company.state),
  };
  const representative = { ...p.representative, name: usa("Representante", c.legalRepresentative, p.representative.name) };
  return { parties: { company, representative }, kept };
}

/** Campos da ficha comercial que o cadastro pode propor (strings, como o formulário os edita). */
export type CommercialFormLike = { modality: string; monthly: string; total: string; durationValue: string; durationUnit: string; dueDay: string; startDate: string };

export type CommercialProposal<F extends CommercialFormLike> = {
  key: "modality" | "monthly" | "total" | "duration" | "dueDay" | "startDate";
  label: string;
  current: string;
  proposed: string;
  patch: Partial<F>;
};

const reaisParaTexto = (v: number) => {
  const cents = Math.round(v * 100);
  return `${Math.floor(cents / 100).toLocaleString("pt-BR")},${String(cents % 100).padStart(2, "0")}`;
};
const dataBR = (k: string) => (/^\d{4}-\d{2}-\d{2}$/.test(k) ? `${k.slice(8, 10)}/${k.slice(5, 7)}/${k.slice(0, 4)}` : k);

/**
 * O que o cadastro revisado propõe para as Condições comerciais. `apply` = campos ainda vazios/não mexidos
 * (preenchidos direto); `decide` = campos que a ficha já tem com valor DIFERENTE — nunca trocados em
 * silêncio: a pessoa escolhe. A data de entrada do cadastro é sempre decisão (não é, por si, o início da
 * prestação). Parcelas/cronograma não são tocados aqui.
 */
export function commercialFromClient<F extends CommercialFormLike>(form: F, c: IntakeCanonicalClient, untouched: (k: keyof CommercialFormLike) => boolean): { apply: Partial<F>; decide: CommercialProposal<F>[] } {
  const apply: Partial<F> = {};
  const decide: CommercialProposal<F>[] = [];
  const propor = (key: CommercialProposal<F>["key"], label: string, campos: (keyof CommercialFormLike)[], patch: Partial<F>, current: string, proposed: string, sempreDecidir = false) => {
    const iguais = campos.every((k) => (patch as any)[k] === undefined || String((form as any)[k]) === String((patch as any)[k]));
    if (iguais) return;
    if (!sempreDecidir && campos.every((k) => untouched(k) || String((form as any)[k]).trim() === "")) Object.assign(apply, patch);
    else decide.push({ key, label, current: current || "—", proposed, patch });
  };
  if (c.modality) propor("modality", "Modalidade", ["modality"], { modality: c.modality } as Partial<F>, form.modality, c.modality);
  if (c.modality === "MRR" && c.monthlyValue != null) propor("monthly", "Mensalidade (R$)", ["monthly"], { monthly: reaisParaTexto(c.monthlyValue) } as Partial<F>, form.monthly, reaisParaTexto(c.monthlyValue));
  if (c.modality === "TCV" && c.totalContractValue != null) propor("total", "Preço total (R$)", ["total"], { total: reaisParaTexto(c.totalContractValue) } as Partial<F>, form.total, reaisParaTexto(c.totalContractValue));
  if (c.contractMonths != null) {
    const atual = form.durationValue ? `${form.durationValue} ${form.durationUnit === "DAY" ? "dia(s)" : "mês(es)"}` : "";
    propor("duration", "Prazo", ["durationValue", "durationUnit"], { durationValue: String(c.contractMonths), durationUnit: "MONTH" } as Partial<F>, atual, `${c.contractMonths} mês(es)`);
  }
  if (c.modality === "MRR" && c.paymentDay != null) propor("dueDay", "Dia dos vencimentos", ["dueDay"], { dueDay: String(c.paymentDay) } as Partial<F>, form.dueDay, String(c.paymentDay));
  if (c.startedAt) propor("startDate", "Início da prestação (data de entrada do cadastro)", ["startDate"], { startDate: c.startedAt } as Partial<F>, dataBR(form.startDate), dataBR(c.startedAt), true);
  return { apply, decide };
}
