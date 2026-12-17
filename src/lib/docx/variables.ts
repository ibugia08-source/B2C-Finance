import { isValidCnpj, isValidCpf, onlyDigits } from "@/lib/contracts/documents";
import type { TemplateVariable } from "./template";

/**
 * VARIÁVEIS TIPADAS (Etapa 4) — validação dos valores LIVRES (as variáveis
 * mapeadas para a ficha já saem formatadas pela composição da Etapa 1).
 * Valor inválido bloqueia a geração definitiva, com a mensagem do campo.
 */

const DATE_BR = /^(\d{2})\/(\d{2})\/(\d{4})$/;
const MONEY_BR = /^(R\$\s?)?\d{1,3}(\.\d{3})*(,\d{2})?$|^(R\$\s?)?\d+(,\d{2})?$/;

export function validateVariableValue(v: Pick<TemplateVariable, "label" | "type" | "documentKind" | "options">, raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  switch (v.type) {
    case "date": {
      const m = DATE_BR.exec(value);
      if (!m) return `${v.label}: use dd/mm/aaaa.`;
      const d = new Date(Date.UTC(+m[3], +m[2] - 1, +m[1]));
      return d.getUTCDate() === +m[1] && d.getUTCMonth() === +m[2] - 1 ? null : `${v.label}: data inexistente.`;
    }
    case "money":
      return MONEY_BR.test(value) ? null : `${v.label}: valor em reais inválido (ex.: 1.300,00).`;
    case "number":
      return /^-?\d+([.,]\d+)?$/.test(value) ? null : `${v.label}: informe um número.`;
    case "percent":
      return /^\d{1,3}([.,]\d{1,4})?\s?%?$/.test(value) ? null : `${v.label}: percentual inválido (ex.: 10% ou 2,5%).`;
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value) ? null : `${v.label}: e-mail inválido.`;
    case "phone":
      return onlyDigits(value).length >= 10 && onlyDigits(value).length <= 13 ? null : `${v.label}: telefone inválido.`;
    case "postal_code":
      return onlyDigits(value).length === 8 ? null : `${v.label}: CEP deve ter 8 dígitos.`;
    case "document": {
      const kind = v.documentKind ?? "any";
      if (kind === "cpf") return isValidCpf(value) ? null : `${v.label}: CPF inválido.`;
      if (kind === "cnpj") return isValidCnpj(value) ? null : `${v.label}: CNPJ inválido.`;
      return isValidCpf(value) || isValidCnpj(value) ? null : `${v.label}: CPF/CNPJ inválido.`;
    }
    case "choice":
      return !v.options?.length || v.options.includes(value) ? null : `${v.label}: escolha uma das opções do modelo.`;
    default:
      return null;
  }
}
