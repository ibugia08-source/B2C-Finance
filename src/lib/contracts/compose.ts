import type { TemplateVariable } from "@/lib/docx/template";
import { canonicalValues, isDerivedVariable, isFixedVariable, pendingFixedConfig } from "./fields";
import { validateParties, type ContractParties, type PartyIssue } from "./parties";
import {
  DEFAULT_BUSINESS_CALENDAR,
  validateCommercialTerms,
  type BusinessCalendar,
  type CommercialTerms,
  type TermsIssue,
} from "./terms";

/**
 * COMPOSIÇÃO DO CONTRATO (Etapa 1): partes + ficha comercial + variáveis
 * livres → valores que entram no DOCX, mais tudo o que impede gerar.
 *
 * Variável mapeada nunca aceita valor digitado: o texto sai da MESMA ficha
 * que alimenta os metadados e o cronograma. Puro — usado no wizard (prévia)
 * e no servidor (decisão).
 */

export type ComposeIssue = (TermsIssue | PartyIssue) & { source: "terms" | "parties" | "template" };

export type ComposeResult = {
  values: Record<string, string>;
  issues: ComposeIssue[];
  /** Mensagens que BLOQUEIAM a geração. */
  blocking: string[];
};

export const MAX_FREE_VALUE_LENGTH = 2000;

export function composeContract(
  variables: TemplateVariable[],
  parties: ContractParties,
  terms: CommercialTerms,
  freeValues: Record<string, string>,
  calendar: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR
): ComposeResult {
  const issues: ComposeIssue[] = [
    ...validateCommercialTerms(terms, calendar).map((i) => ({ ...i, source: "terms" as const })),
    ...validateParties(parties).map((i) => ({ ...i, source: "parties" as const })),
  ];
  const { values: canon, conflicts } = canonicalValues(variables, parties, terms);
  for (const c of conflicts) {
    issues.push({ code: "TEMPLATE_FIELD_CONFLICT", severity: "BLOCKER", field: c.field, message: c.message, source: "template" });
  }

  const conflicted = new Set(conflicts.map((c) => c.rawName));
  const values: Record<string, string> = {};
  for (const v of variables) {
    // Texto fixo da versão do modelo vence qualquer valor de fora (ficha, Forms, cliente, parâmetro, IA).
    values[v.rawName] = isDerivedVariable(v)
      ? canon[v.rawName] ?? ""
      : isFixedVariable(v)
        ? String(v.fixedValue).trim().slice(0, MAX_FREE_VALUE_LENGTH)
        : String(freeValues[v.rawName] ?? "").slice(0, MAX_FREE_VALUE_LENGTH);
  }
  // Texto que é fixo POR MODELO (foro) e a versão não define: não vale digitar por contrato nem aceitar de
  // fora — a geração fica bloqueada até configurar o modelo (nada é preenchido sozinho).
  for (const v of variables.filter((x) => pendingFixedConfig(x))) {
    issues.push({
      code: "TEMPLATE_FIXED_TEXT_PENDING",
      severity: "BLOCKER",
      field: "variables",
      message: `${v.label}: é texto fixo do modelo e esta versão do modelo ainda não o define. Configure no modelo (novo rascunho a partir da publicada) e publique antes de gerar.`,
      source: "template",
    });
  }
  const pendentes = new Set(variables.filter((x) => pendingFixedConfig(x)).map((x) => x.rawName));
  const missing = variables.filter((v) => v.required && !conflicted.has(v.rawName) && !pendentes.has(v.rawName) && !values[v.rawName].trim());
  if (missing.length > 0) {
    issues.push({
      code: "REQUIRED_MISSING",
      severity: "BLOCKER",
      field: "variables",
      message: `Campos obrigatórios vazios: ${missing.map((v) => v.label).join(", ")}.`,
      source: "template",
    });
  }

  return {
    values,
    issues,
    blocking: issues.filter((i) => i.severity === "BLOCKER").map((i) => i.message),
  };
}
