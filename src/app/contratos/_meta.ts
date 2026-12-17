import { FIELD_CATALOG } from "@/lib/contracts/fields";

/**
 * Rótulos do módulo de contratos DOCUMENTAIS (modelos DOCX + gerados).
 * Os rótulos do acordo comercial/financeiro estão em src/app/acordos/_meta.ts.
 */

export const COMMERCIAL_TYPE_LABEL: Record<string, string> = {
  MRR: "MRR (recorrente)",
  TCV: "TCV (valor total)",
  ONE_TIME: "Avulso",
  CUSTOM: "Personalizado",
};

export const BILLING_MODEL_LABEL: Record<string, string> = {
  MONTHLY: "Mensal",
  UPFRONT: "À vista",
  INSTALLMENTS: "Parcelado",
  CUSTOM: "Personalizado",
};

export const DURATION_TYPE_LABEL: Record<string, string> = {
  MONTHLY: "Mensal",
  QUARTERLY: "Trimestral",
  SEMIANNUAL: "Semestral",
  ANNUAL: "Anual",
  CUSTOM: "Personalizado",
};

export const TEMPLATE_STATUS_LABEL: Record<string, string> = {
  DRAFT: "Rascunho",
  ACTIVE: "Ativo",
  ARCHIVED: "Arquivado",
};

export function templateStatusVariant(s: string): "success" | "secondary" | "outline" {
  if (s === "ACTIVE") return "success";
  if (s === "DRAFT") return "secondary";
  return "outline";
}

export const GENERATED_STATUS_LABEL: Record<string, string> = {
  GENERATED: "Gerado",
  SENT: "Enviado",
  SIGNED: "Assinado",
  CANCELED: "Cancelado",
  ARCHIVED: "Arquivado",
};

export function generatedStatusVariant(
  s: string
): "success" | "secondary" | "warning" | "destructive" | "outline" {
  if (s === "SIGNED") return "success";
  if (s === "SENT") return "warning";
  if (s === "CANCELED") return "destructive";
  if (s === "ARCHIVED") return "outline";
  return "secondary";
}

export const DOCUMENT_TYPE_LABEL: Record<string, string> = {
  CONTRACT: "Contrato",
  PROPOSAL: "Proposta",
  RECEIPT: "Comprovante",
  BRIEFING: "Briefing",
  LEGAL_DOCUMENT: "Documento jurídico",
  OTHER: "Outro",
};

/**
 * Opções de origem do pré-preenchimento (editor de variáveis) — catálogo
 * único em lib/contracts/fields: empresa, representante e ficha comercial
 * são famílias distintas.
 */
export const CLIENT_FIELD_OPTIONS: { value: string; label: string }[] = [
  { value: "", label: "— preencher manualmente —" },
  ...FIELD_CATALOG.map((f) => ({ value: f.value, label: f.label })),
];

export const NOTE_TYPE_LABEL: Record<string, string> = {
  observacao: "Observação",
  comercial: "Histórico comercial",
  negociacao: "Negociação",
  atendimento: "Atendimento",
  alerta: "Alerta interno",
};
