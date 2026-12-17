import type { TemplateVariable } from "@/lib/docx/template";
import { formatDateKey } from "@/lib/competence";
import { formatDocument } from "./documents";
import { formatCentsPlain } from "./money";
import type { ContractParties } from "./parties";
import type { CommercialTerms } from "./terms";

/**
 * CATÁLOGO DE CAMPOS DOS MODELOS (Etapa 1).
 *
 * Cada variável `{{…}}` de um modelo aponta (ou não) para um campo canônico.
 * Três famílias, com regras diferentes:
 *  · EMPRESA (`client.*`) e REPRESENTANTE (`representative.*`) — cadastrais:
 *    mudam quando o cliente muda; podem vir do formulário público;
 *  · COMERCIAL (`contract.*`) — ficha comercial interna: preço, prazo,
 *    datas, parcelas. Nunca vêm do formulário público e o texto é DERIVADO
 *    da ficha (o mesmo dado alimenta documento, metadados e cronograma).
 */

export type FieldFamily = "company" | "representative" | "commercial";

export const FIELD_CATALOG: { value: string; label: string; family: FieldFamily }[] = [
  { value: "client.name", label: "Empresa · Nome fantasia", family: "company" },
  { value: "client.legalName", label: "Empresa · Razão social", family: "company" },
  { value: "client.document", label: "Empresa · CNPJ (ou CPF do contratante pessoa física)", family: "company" },
  { value: "client.email", label: "Empresa · E-mail", family: "company" },
  { value: "client.phone", label: "Empresa · Telefone", family: "company" },
  { value: "client.address", label: "Empresa · Endereço", family: "company" },
  { value: "client.postalCode", label: "Empresa · CEP", family: "company" },
  { value: "client.city", label: "Empresa · Cidade", family: "company" },
  { value: "client.state", label: "Empresa · UF", family: "company" },
  { value: "client.segment", label: "Empresa · Segmento", family: "company" },
  { value: "representative.name", label: "Representante · Nome", family: "representative" },
  { value: "representative.cpf", label: "Representante · CPF", family: "representative" },
  { value: "representative.email", label: "Representante · E-mail de assinatura", family: "representative" },
  { value: "representative.phone", label: "Representante · Telefone", family: "representative" },
  { value: "representative.role", label: "Representante · Qualidade/cargo", family: "representative" },
  { value: "contract.signatureDate", label: "Contrato · Data de assinatura", family: "commercial" },
  { value: "contract.startDate", label: "Contrato · Início da prestação", family: "commercial" },
  { value: "contract.endDate", label: "Contrato · Término da prestação", family: "commercial" },
  { value: "contract.duration", label: "Contrato · Prazo (texto: \"3 meses\")", family: "commercial" },
  { value: "contract.durationMonths", label: "Contrato · Prazo (meses)", family: "commercial" },
  { value: "contract.totalAmount", label: "Contrato · Preço total", family: "commercial" },
  { value: "contract.monthlyAmount", label: "Contrato · Mensalidade", family: "commercial" },
  { value: "contract.installmentCount", label: "Contrato · Quantidade de parcelas", family: "commercial" },
  { value: "contract.installmentAmount", label: "Contrato · Valor da parcela", family: "commercial" },
  { value: "contract.firstDueDate", label: "Contrato · 1º vencimento", family: "commercial" },
  { value: "contract.dueDay", label: "Contrato · Dia de vencimento", family: "commercial" },
];

const FAMILY = new Map(FIELD_CATALOG.map((f) => [f.value, f.family]));

/** Aliases antigos → campo atual (mapeamentos já gravados nos modelos). */
const FIELD_ALIASES: Record<string, string> = {
  "client.legalRepresentative": "representative.name",
};

const CPF_KEY_RE = /(^|_)cpf(_|$)/;
const CNPJ_KEY_RE = /(^|_)cnpj(_|$)/;
const SIGNATURE_KEY_RE = /assinatura/;

/**
 * Campo EFETIVO de uma variável, corrigindo os mapeamentos automáticos
 * antigos que já estão gravados nos modelos:
 *  · `{{CPF}}` → era `client.document` (CNPJ da empresa!) → CPF do representante;
 *  · `{{Data de assinatura}}` → era `contract.startDate` → data de assinatura;
 *  · `client.legalRepresentative` → `representative.name`.
 */
export function effectiveField(v: Pick<TemplateVariable, "key" | "clientField">): string | null {
  const f = v.clientField ? (FIELD_ALIASES[v.clientField] ?? v.clientField) : null;
  if (f === "client.document" && CPF_KEY_RE.test(v.key) && !CNPJ_KEY_RE.test(v.key)) return "representative.cpf";
  if (f === "contract.startDate" && SIGNATURE_KEY_RE.test(v.key)) return "contract.signatureDate";
  return f;
}

export function fieldFamily(field: string | null): FieldFamily | null {
  return field ? (FAMILY.get(field) ?? null) : null;
}

/** Variável cujo valor é DERIVADO (partes ou ficha), não digitado. */
export function isDerivedVariable(v: Pick<TemplateVariable, "key" | "clientField">): boolean {
  return fieldFamily(effectiveField(v)) != null;
}

/** Texto fixo da VERSÃO do modelo (não é pedido nem aceito de fora). */
export function isFixedVariable(v: Pick<TemplateVariable, "fixedValue">): boolean {
  return typeof v.fixedValue === "string" && v.fixedValue.trim().length > 0;
}

/** Limite do texto fixo (o mesmo dos valores livres). */
export const MAX_FIXED_VALUE_LENGTH = 2000;

/**
 * Variável que, pela regra do negócio, é FIXA POR MODELO e ainda não foi configurada como tal — hoje só o
 * foro ({{Foro}} em modelos antigos). Nunca é preenchida sozinha (sem cidade do cliente, último contrato ou
 * padrão global): a composição BLOQUEIA a geração e a tela aponta a configuração pendente no MODELO.
 * Modelo com o foro escrito no próprio texto não tem variável e não aparece aqui (o texto fica como está).
 */
const FIXA_POR_MODELO_RE = /(^|_)foro($|_)/;
export function pendingFixedConfig(v: Pick<TemplateVariable, "key" | "clientField" | "fixedValue">): boolean {
  return !isFixedVariable(v) && !isDerivedVariable(v) && FIXA_POR_MODELO_RE.test(v.key);
}

/** Variável sem mapeamento que parece comercial (preço, prazo, datas, escopo…). */
const COMMERCIAL_KEY_RE =
  /valor|preco|mensalidade|honorario|parcela|prazo|vigencia|duracao|meses|dias|renovacao|vencimento|inicio|termino|fim_do|desconto|multa|reajuste|escopo|servico|entregave|plataforma|verba|investimento|quantidade|pagamento|forma_de_pagamento|total/;

/**
 * Variável COMERCIAL? Mapeada para `contract.*`, ou livre com cara de
 * comercial (dinheiro, data, número, ou nome com termo comercial). Na
 * dúvida é comercial: o formulário público só pergunta o que é cadastral.
 */
export function isCommercialVariable(v: Pick<TemplateVariable, "key" | "clientField" | "type">): boolean {
  const field = effectiveField(v);
  const fam = fieldFamily(field);
  if (fam === "commercial") return true;
  if (fam === "company" || fam === "representative") return false;
  if (field && field.startsWith("contract.")) return true;
  if (v.type === "money" || v.type === "date" || v.type === "number") return true;
  return COMMERCIAL_KEY_RE.test(v.key);
}

/** Variável que o FORMULÁRIO PÚBLICO pode perguntar. */
export function isPublicFormVariable(v: Pick<TemplateVariable, "key" | "clientField" | "type">): boolean {
  return !isCommercialVariable(v);
}

/** Valor de um campo de EMPRESA/REPRESENTANTE. */
export function partyFieldValue(field: string, p: ContractParties): string | null {
  switch (field) {
    case "client.name": return p.company.tradeName || p.company.legalName;
    case "client.legalName": return p.company.legalName;
    case "client.document": return p.company.documentNumber ? formatDocument(p.company.documentNumber) : "";
    case "client.email": return p.company.email;
    case "client.phone": return p.company.phone;
    case "client.address": return p.company.address;
    case "client.postalCode": return p.company.postalCode;
    case "client.city": return p.company.city;
    case "client.state": return p.company.state;
    case "client.segment": return p.company.segment;
    case "representative.name": return p.representative.name;
    case "representative.cpf": return p.representative.cpf ? formatDocument(p.representative.cpf) : "";
    case "representative.email": return p.representative.email;
    case "representative.phone": return p.representative.phone;
    case "representative.role": return p.representative.role;
    default: return null;
  }
}

export type FieldConflict = { rawName: string; field: string; message: string };

function durationText(t: CommercialTerms): string {
  const n = t.durationValue;
  return t.durationUnit === "MONTH" ? `${n} ${n === 1 ? "mês" : "meses"}` : `${n} ${n === 1 ? "dia" : "dias"}`;
}

/** Valor de um campo COMERCIAL, derivado da ficha (ou conflito). */
export function commercialFieldValue(field: string, t: CommercialTerms): { value: string } | { conflict: string } | null {
  const amounts = t.schedule.map((s) => s.amountCents);
  switch (field) {
    case "contract.signatureDate":
      return t.signatureDate ? { value: formatDateKey(t.signatureDate) } : { conflict: "O modelo tem data de assinatura, mas a ficha não informa." };
    case "contract.startDate": return { value: formatDateKey(t.startDate) };
    case "contract.endDate": return { value: formatDateKey(t.endDate) };
    case "contract.duration": return { value: durationText(t) };
    case "contract.durationMonths":
      return t.durationUnit === "MONTH"
        ? { value: String(t.durationValue) }
        : { conflict: "O modelo pede o prazo em meses, mas o prazo da ficha está em dias." };
    case "contract.totalAmount": return { value: formatCentsPlain(t.totalCents) };
    case "contract.monthlyAmount":
      return t.monthlyCents != null
        ? { value: formatCentsPlain(t.monthlyCents) }
        : { conflict: "O modelo tem mensalidade, mas a ficha não tem mensalidade (TCV/parcelas desiguais)." };
    case "contract.installmentCount": return { value: String(t.installmentCount) };
    case "contract.installmentAmount":
      return amounts.length > 0 && amounts.every((a) => a === amounts[0])
        ? { value: formatCentsPlain(amounts[0]) }
        : { conflict: "O modelo tem um único valor de parcela, mas as parcelas da ficha são diferentes." };
    case "contract.firstDueDate":
      return t.schedule[0] ? { value: formatDateKey(t.schedule[0].originalDueDate) } : { conflict: "Cronograma vazio." };
    case "contract.dueDay":
      return t.schedule[0] ? { value: String(t.dueDay ?? +t.schedule[0].originalDueDate.slice(8, 10)) } : { conflict: "Cronograma vazio." };
    default: return null;
  }
}

/**
 * Valores das variáveis MAPEADAS, derivados das partes e da ficha. O texto do
 * contrato sai destes valores — não do que veio digitado no navegador.
 */
export function canonicalValues(
  variables: TemplateVariable[],
  parties: ContractParties,
  terms: CommercialTerms | null
): { values: Record<string, string>; conflicts: FieldConflict[] } {
  const values: Record<string, string> = {};
  const conflicts: FieldConflict[] = [];
  for (const v of variables) {
    const field = effectiveField(v);
    if (!field) continue;
    const fam = fieldFamily(field);
    if (fam === "company" || fam === "representative") {
      values[v.rawName] = partyFieldValue(field, parties) ?? "";
    } else if (fam === "commercial") {
      if (!terms) {
        conflicts.push({ rawName: v.rawName, field, message: "Ficha comercial ausente." });
        continue;
      }
      const r = commercialFieldValue(field, terms);
      if (r && "value" in r) values[v.rawName] = r.value;
      else if (r) conflicts.push({ rawName: v.rawName, field, message: `${v.label}: ${r.conflict}` });
    }
  }
  return { values, conflicts };
}

/**
 * TROCA DE CLIENTE (C06): nada do cliente anterior sobrevive. Variáveis
 * mapeadas são recalculadas das partes NOVAS; variáveis livres cadastrais são
 * apagadas; só as livres COMERCIAIS (independentes do cliente) ficam.
 */
export function valuesAfterClientChange(
  variables: TemplateVariable[],
  previous: Record<string, string>
): Record<string, string> {
  const next: Record<string, string> = {};
  for (const v of variables) {
    if (isDerivedVariable(v)) continue; // derivadas: não se guarda valor digitado
    if (isCommercialVariable(v) && previous[v.rawName] != null) next[v.rawName] = previous[v.rawName];
  }
  return next;
}

/** Grava um valor cadastral (vindo do formulário) no campo da parte. */
export function applyPartyField(p: ContractParties, field: string, value: string): boolean {
  const v = value.trim();
  const digits = v.replace(/\D/g, "");
  switch (field) {
    case "client.name": p.company.tradeName = v; return true;
    case "client.legalName": p.company.legalName = v; return true;
    case "client.document": p.company.documentNumber = digits; return true;
    case "client.email": p.company.email = v; return true;
    case "client.phone": p.company.phone = v; return true;
    case "client.address": p.company.address = v; return true;
    case "client.postalCode": p.company.postalCode = digits; return true;
    case "client.city": p.company.city = v; return true;
    case "client.state": p.company.state = v.toUpperCase().slice(0, 2); return true;
    case "client.segment": p.company.segment = v; return true;
    case "representative.name": p.representative.name = v; return true;
    case "representative.cpf": p.representative.cpf = digits; return true;
    case "representative.email": p.representative.email = v; return true;
    case "representative.phone": p.representative.phone = v; return true;
    case "representative.role": p.representative.role = v; return true;
    default: return false;
  }
}
