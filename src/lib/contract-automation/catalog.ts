import { AGENT_REGISTRY } from "./agent-assets.generated";

/**
 * CATÁLOGO DA AUTOMAÇÃO DE CONTRATOS (Etapa 2) — fonte única.
 * docs/contracts/03-CONTRATO-DE-INTEGRACAO.md.
 *
 * As listas abaixo são as MESMAS que os workflows n8n validam
 * (integrations/n8n/contracts) e que o banco confere (CHECK em
 * ContractAutomationTask). Um teste compara as três.
 */

export const PROTOCOL_VERSION = "1" as const;

export const AI_KINDS = [
  "extractor",
  "drafter",
  "commercial_reviewer",
  "risk_reviewer",
  "editor",
  "final_reviewer",
] as const;
export type AiKind = (typeof AI_KINDS)[number];

export const OPERATION_KINDS = [
  "forms_sync_page",
  "drive_ensure_folder",
  "document_render_submit",
  "document_render_collect",
  "drive_archive_artifact",
  "clicksign_create_envelope",
  "clicksign_add_document",
  "clicksign_add_signer",
  "clicksign_add_requirement",
  "clicksign_activate",
  "clicksign_notify",
  "clicksign_process_event",
  "clicksign_collect_artifacts",
  "finance_link_schedule",
  "legal_research",
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];

export type Channel = "AI" | "OPERATION";

export function isAiKind(k: string): k is AiKind {
  return (AI_KINDS as readonly string[]).includes(k);
}
export function isOperationKind(k: string): k is OperationKind {
  return (OPERATION_KINDS as readonly string[]).includes(k);
}

/** Operações que exigem autorização HUMANA de envio ainda válida. */
export function requiresHumanSendAuthorization(kind: string): boolean {
  return ["clicksign_create_envelope", "clicksign_add_document", "clicksign_add_signer", "clicksign_add_requirement", "clicksign_activate", "clicksign_notify"].includes(kind);
}

/** Faixa aceita para o lease pedido no claim (segundos). */
export const LEASE_SECONDS = { min: 60, max: 900 } as const;

/** Tentativas por tarefa e correções automáticas de saída inválida. */
export const DEFAULT_MAX_ATTEMPTS = 3;
export const MAX_AUTOMATIC_CORRECTIONS: number = AGENT_REGISTRY.maxAutomaticCorrectionsPerStage;

/** Recuo entre tentativas (segundos): 1 min, 5 min, 15 min… */
export function backoffSeconds(attempt: number): number {
  return [60, 300, 900, 1800][Math.min(Math.max(attempt - 1, 0), 3)];
}

// ---------------------------------------------------------------------------
// Modelos de IA — lista PERMITIDA administrada pelo backend.
// Precisa coincidir com a lista do nó "Validar contexto e modelo" do workflow.
// ---------------------------------------------------------------------------

export const ALLOWED_MODELS = ["gpt-6.1-sol", "gpt-6-astra"] as const;
export const PROMPT_VERSION: string = AGENT_REGISTRY.version;
export const MAX_SERIALIZED_REQUEST_CHARS: number = AGENT_REGISTRY.maxSerializedRequestCharacters;
export const MAX_OUTPUT_TOKENS: number = AGENT_REGISTRY.maxOutputTokens;

export type ModelChoice = { model: (typeof ALLOWED_MODELS)[number]; effort: "low" | "medium" | "high" };

/**
 * Modelo por perfil. Padrão do registro (gpt-6.1-sol/medium) para todos;
 * `CONTRACT_AI_MODEL_<PERFIL>` (ex.: CONTRACT_AI_MODEL_RISK_REVIEWER=gpt-6-astra)
 * troca por configuração, mas só para um modelo da lista permitida.
 */
/**
 * Prévia local SEM provedor (Etapa 6): com CONTRACT_AI_SIMULATED=1 fora de
 * produção, os pedidos levam o modelo "simulado-local" — o registro mostra
 * que NÃO houve modelo real. O workflow n8n recusa esse modelo.
 */
export const SIMULATED_MODEL = "simulado-local" as const;
export function simulatedAi(env: Record<string, string | undefined> = process.env): boolean {
  return env.CONTRACT_AI_SIMULATED === "1" && env.NODE_ENV !== "production";
}

export function modelFor(kind: AiKind, env: Record<string, string | undefined> = process.env): ModelChoice {
  if (simulatedAi(env)) return { model: SIMULATED_MODEL as any, effort: "medium" };
  const pedido = env[`CONTRACT_AI_MODEL_${kind.toUpperCase()}`];
  if (pedido && (ALLOWED_MODELS as readonly string[]).includes(pedido)) {
    return {
      model: pedido as ModelChoice["model"],
      effort: pedido === AGENT_REGISTRY.advancedReviewModel ? (AGENT_REGISTRY.advancedReviewReasoning as ModelChoice["effort"]) : "medium",
    };
  }
  return {
    model: AGENT_REGISTRY.defaultModel as ModelChoice["model"],
    effort: AGENT_REGISTRY.defaultReasoning as ModelChoice["effort"],
  };
}

export function profileOf(kind: AiKind) {
  const p = AGENT_REGISTRY.profiles.find((x) => x.id === kind);
  if (!p) throw new Error(`Perfil sem registro: ${kind}`);
  return p;
}

/** Caminhos de campo que agentes podem citar/extrair/propor (Etapa 2). */
export const ALLOWED_FIELD_PATH =
  /^(company\.(tradeName|legalName|documentNumber|email|phone|address|postalCode|city|state|segment)|representative\.(name|cpf|email|phone|role)|terms\.(scope|modality|totalCents|monthlyCents|installmentCount|upfrontPayment|signatureDate|startDate|durationValue|durationUnit|endDate|dueDay|businessDayRule|renewalPolicy|renewalNoticeDays|paymentMethods)|variables\.[^\s]{1,120})$/;

/**
 * Conciliação HUMANA de efeito desconhecido (Etapa 3): quais `kind` aceitam
 * "aconteceu". Uma pessoa nunca fabrica envio/assinatura/aprovação nem um
 * efeito de domínio que o sistema não consegue conferir:
 *  · clicksign_* — envio e assinatura só com evidência do provedor (Etapa 7);
 *  · drive_* / forms_sync_page — o próprio adaptador confere no Google (ID
 *    pré-alocado, appProperties, deduplicação); "aconteceu" sem conferência
 *    criaria pasta/arquivo fantasma. A pessoa só pode pedir nova verificação;
 *  · document_render_* / finance_link_schedule — o domínio dessas operações
 *    chega nas Etapas 4 e 8;
 *  · legal_research — "aconteceu" sem evidência gravada seria pesquisa
 *    fantasma (Etapa 5).
 */
export function manualHappenedPolicy(kind: string): { allowed: true } | { allowed: false; reason: string } {
  // Notificação incerta: "aconteceu" à mão seria registrar entrega sem evidência.
  // Caminhos: "não aconteceu" (nova tentativa) ou encerrar o passo sem reenviar (skipNotifyStep).
  if (kind === "clicksign_notify") {
    return { allowed: false, reason: "Notificação sem resposta não vira \"entregue\" à mão. Confirme que não ocorreu (nova tentativa) ou encerre o passo sem reenviar." };
  }
  if (kind.startsWith("clicksign_")) {
    return { allowed: false, reason: "Envio e assinatura só são confirmados pelo provedor — nunca à mão. Use \"Verificar no Clicksign\"." };
  }
  if (kind.startsWith("drive_") || kind === "forms_sync_page") {
    return { allowed: false, reason: "O Finance confere no Google sozinho. Use \"Verificar e retomar\"." };
  }
  if (kind.startsWith("document_render_")) {
    return { allowed: false, reason: "O Finance confere no worker sozinho (mesmo jobId). Use \"Verificar e retomar\"." };
  }
  if (kind === "legal_research") {
    return { allowed: false, reason: "Pesquisa sem resultado registrado não vira \"aconteceu\": confirme que não ocorreu para pesquisar de novo." };
  }
  if (kind === "finance_link_schedule") {
    return { allowed: false, reason: "A proposta financeira é recalculada pelo Finance (sem efeito externo). Use \"Verificar e retomar\"; a confirmação é feita na aba Financeiro." };
  }
  return { allowed: true };
}

/** Referência e justificativa mínimas da conciliação humana. */
export const RECONCILIATION_MIN = { reference: 3, note: 10 } as const;
