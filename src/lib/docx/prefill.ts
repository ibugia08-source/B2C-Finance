import type { TemplateVariable } from "./template";
import { effectiveField, fieldFamily, partyFieldValue } from "@/lib/contracts/fields";
import { partiesFromClient, type PartySourceClient } from "@/lib/contracts/parties";

/**
 * Pré-preenchimento de variáveis de modelo de contrato — compartilhado entre
 * o wizard interno (/contratos/[id]/gerar) e o formulário público (/f/{token}).
 * Puro (sem servidor): usável em client components e em pages de servidor.
 *
 * Etapa 1 do módulo de contratos: só dados CADASTRAIS (empresa e
 * representante) são sugeridos a partir do cliente. Preço, prazo, datas e
 * vencimento NÃO vêm mais dos metadados do modelo nem de "hoje" — o modelo
 * fornece redação, não as condições do cliente; elas vêm da ficha comercial.
 * O CPF do representante nunca é preenchido com o documento da empresa.
 */

export type PrefillClient = PartySourceClient & {
  segment: string | null;
  paymentDay: number | null;
};

/** Valor sugerido (cadastral) para uma variável a partir do cliente. */
export function prefillValue(v: TemplateVariable, client: PrefillClient | null): string {
  const field = effectiveField(v);
  const fam = fieldFamily(field);
  if (!field || (fam !== "company" && fam !== "representative")) return "";
  return partyFieldValue(field, partiesFromClient(client)) ?? "";
}

/** Props de input adequadas ao tipo da variável (placeholder/teclado). */
export function variableInputProps(type: TemplateVariable["type"]) {
  switch (type) {
    case "date":
      return { placeholder: "dd/mm/aaaa", inputMode: "numeric" as const };
    case "money":
      return { placeholder: "0,00", inputMode: "decimal" as const };
    case "number":
      return { inputMode: "numeric" as const };
    case "email":
      return { type: "email", placeholder: "email@empresa.com" };
    case "phone":
      return { type: "tel", placeholder: "(71) 9…" };
    case "document":
      return { placeholder: "CNPJ/CPF" };
    default:
      return {};
  }
}
