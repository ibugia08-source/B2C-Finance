/**
 * CATÁLOGO DA REVISÃO (Etapa 5) — fonte única de versões, rótulos, limites e
 * preços. docs/contracts/ETAPA-5-REVISAO-AGENTES.md.
 *
 * Duas perguntas diferentes, nunca misturadas:
 *  · "impede a revisão humana?" (`blocksHumanReview`) — só regras
 *    determinísticas de INTEGRIDADE do documento (sem PDF, hash divergente,
 *    variável sobrando, remissão quebrada no plano, versão substituída). Sem
 *    isso a pessoa não tem o que revisar;
 *  · "impede aprovar enquanto aberto?" (gravidade BLOCKER) — exige decisão
 *    humana registrada. A aprovação em si é da Etapa 7.
 * "Pronto para revisão humana" NÃO é aprovado.
 */

export const RULES_VERSION = "b2c-rules-1";

export const FINDING_TYPES = [
  "VERIFIABLE_ERROR",
  "SOURCE_DIVERGENCE",
  "MISSING_INFORMATION",
  "WORDING_SUGGESTION",
  "LEGAL_RISK",
] as const;
export type FindingType = (typeof FINDING_TYPES)[number];

export const FINDING_TYPE_LABEL: Record<FindingType, string> = {
  VERIFIABLE_ERROR: "Erro verificável",
  SOURCE_DIVERGENCE: "Divergência entre fontes",
  MISSING_INFORMATION: "Informação ausente",
  WORDING_SUGGESTION: "Sugestão de redação",
  LEGAL_RISK: "Risco jurídico — exige avaliação",
};

/** Tipo do schema dos agentes (snake_case) → enum do banco. */
export const AGENT_FINDING_TYPE: Record<string, FindingType> = {
  verifiable_error: "VERIFIABLE_ERROR",
  source_divergence: "SOURCE_DIVERGENCE",
  missing_information: "MISSING_INFORMATION",
  wording_suggestion: "WORDING_SUGGESTION",
  legal_risk: "LEGAL_RISK",
};

export type Severity = "BLOCKER" | "WARNING" | "INFO";
export const SEVERITY_LABEL: Record<Severity, string> = {
  BLOCKER: "Bloqueia aprovação",
  WARNING: "Atenção",
  INFO: "Informativo",
};

export const FINDING_STATUS_LABEL: Record<string, string> = {
  OPEN: "Aberto",
  CONFIRMED: "Procede — corrigir",
  WAIVED: "Mantido como está",
  DISMISSED: "Não procede",
  RESOLVED: "Corrigido em versão posterior",
};

/** Mínimo do registro humano de uma decisão. */
export const DECISION_NOTE_MIN = 10;

// ---------------------------------------------------------------------------
// Custos e limites da IA — configuráveis por ambiente, com teto seguro.
// ---------------------------------------------------------------------------

export type PriceTable = {
  fonte: string;
  consultadoEm: string;
  /** US$ por milhão de tokens. */
  modelos: Record<string, { input: number; cachedInput: number; output: number }>;
};

/**
 * Tabela de preços usada nas ESTIMATIVAS (Etapa 6: com fonte e data).
 * Atualize aqui ou por CONTRACT_AI_PRICES_JSON (mesmo formato) sem mudar código.
 * Modelo sem preço → custo DESCONHECIDO (nunca zero) e chamada bloqueada pelo
 * orçamento, que não consegue ser conferido.
 */
export const DEFAULT_PRICE_TABLE: PriceTable = {
  fonte: "developers.openai.com/api/docs/models/gpt-6.1-sol e /gpt-6-astra (preço de tabela, Responses API)",
  consultadoEm: "2026-10-15",
  modelos: {
    "gpt-6.1-sol": { input: 2, cachedInput: 0.1, output: 10 },
    "gpt-6-astra": { input: 10, cachedInput: 1, output: 50 },
  },
};

export function priceTable(env: Record<string, string | undefined> = process.env): PriceTable {
  const t = tabela(env);
  // Prévia local simulada: não há provedor, logo não há custo (rotulado "simulado" na tela).
  if (env.CONTRACT_AI_SIMULATED === "1" && env.NODE_ENV !== "production") return { ...t, modelos: { ...t.modelos, "simulado-local": { input: 0, cachedInput: 0, output: 0 } } };
  return t;
}

function tabela(env: Record<string, string | undefined>): PriceTable {
  const raw = env.CONTRACT_AI_PRICES_JSON?.trim();
  if (!raw) return DEFAULT_PRICE_TABLE;
  try {
    const t = JSON.parse(raw) as PriceTable;
    const ok = typeof t.fonte === "string" && typeof t.consultadoEm === "string" && t.modelos && Object.values(t.modelos).every((m) => [m.input, m.cachedInput, m.output].every((x) => typeof x === "number" && x >= 0));
    return ok ? t : DEFAULT_PRICE_TABLE;
  } catch {
    return DEFAULT_PRICE_TABLE;
  }
}

/** Compatibilidade (Etapa 5): preços da tabela vigente. */
export const MODEL_PRICES_USD_PER_MTOK = DEFAULT_PRICE_TABLE.modelos;

function num(env: Record<string, string | undefined>, k: string, def: number, min: number, max: number): number {
  const v = Number(env[k]);
  return Number.isFinite(v) && v >= min && v <= max ? v : def;
}

export type AiLimits = {
  /** Orçamento estimado por dossiê (USD) — agentes, chat e pesquisas. */
  budgetUsdPerCase: number;
  /** Chamadas ao provedor por dossiê (agentes com contexto entregue + respostas do chat + pesquisas). */
  maxCallsPerCase: number;
  /** Execuções de agente por versão (todas as tentativas e perfis). */
  maxAgentRunsPerVersion: number;
  /** Tarefas de IA reservadas ao mesmo tempo por dono. */
  maxConcurrentAiTasks: number;
  /** Respostas do chat em andamento ao mesmo tempo por dossiê. */
  maxConcurrentChatStreams: number;
  /** Pesquisas jurídicas por dossiê. */
  maxLegalResearchPerCase: number;
  /** Caracteres por fonte no contexto (acima: trecho inicial + limitação explícita). */
  maxSourceChars: number;
  /** Tamanho máximo do pedido serializado (caracteres). */
  maxRequestChars: number;
  /** Tokens de saída por chamada de agente (o workflow aceita 1.000–16.000). */
  maxOutputTokens: number;
  /** Tokens de saída por resposta do chat. */
  chatMaxOutputTokens: number;
};

export function aiLimits(env: Record<string, string | undefined> = process.env): AiLimits {
  return {
    budgetUsdPerCase: num(env, "CONTRACT_AI_BUDGET_USD_PER_CASE", 5, 0, 200),
    maxCallsPerCase: Math.floor(num(env, "CONTRACT_AI_MAX_CALLS_PER_CASE", 40, 1, 500)),
    maxAgentRunsPerVersion: Math.floor(num(env, "CONTRACT_AI_MAX_RUNS_PER_VERSION", 12, 1, 50)),
    maxConcurrentAiTasks: Math.floor(num(env, "CONTRACT_AI_MAX_CONCURRENCY", 2, 1, 10)),
    maxConcurrentChatStreams: Math.floor(num(env, "CONTRACT_CHAT_MAX_CONCURRENCY", 1, 1, 5)),
    maxLegalResearchPerCase: Math.floor(num(env, "CONTRACT_LEGAL_RESEARCH_MAX_PER_CASE", 5, 0, 30)),
    maxSourceChars: Math.floor(num(env, "CONTRACT_AI_MAX_SOURCE_CHARS", 40_000, 2_000, 60_000)),
    maxRequestChars: Math.floor(num(env, "CONTRACT_AI_MAX_REQUEST_CHARS", 200_000, 20_000, 200_000)),
    maxOutputTokens: Math.floor(num(env, "CONTRACT_AI_MAX_OUTPUT_TOKENS", 10_000, 1_000, 16_000)),
    chatMaxOutputTokens: Math.floor(num(env, "CONTRACT_CHAT_MAX_OUTPUT_TOKENS", 1_500, 200, 4_000)),
  };
}

export type TokenUsage = { inputTokens: number | null; outputTokens: number | null; reasoningTokens: number | null; cachedTokens: number | null };

/** Custo em micro-dólares a partir do `usage`. Sem preço do modelo ou sem uso → null (desconhecido, não zero). */
export function estimateCostMicros(model: string | null | undefined, u: TokenUsage | null, env: Record<string, string | undefined> = process.env): number | null {
  const p = model ? priceTable(env).modelos[model] : undefined;
  if (!p || !u) return null;
  const cached = u.cachedTokens ?? 0;
  const naoCache = Math.max(0, (u.inputTokens ?? 0) - cached);
  // USD por milhão de tokens = micro-dólares por token.
  return Math.round(naoCache * p.input + cached * p.cachedInput + (u.outputTokens ?? 0) * p.output);
}

/** Teto do custo de UMA chamada (entrada estimada por caracteres + saída máxima). Sem preço → null. */
export function maxCallCostMicros(model: string, requestChars: number, maxOutputTokens: number, env: Record<string, string | undefined> = process.env): number | null {
  const p = priceTable(env).modelos[model];
  if (!p) return null;
  const entrada = Math.ceil(requestChars / 3); // conservador para português + JSON
  return Math.round(entrada * p.input + maxOutputTokens * p.output);
}

/** Lê o `usage` da Responses API sem confiar no formato (campos ausentes = null). */
export function parseUsage(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, any>;
  const int = (v: unknown) => (Number.isInteger(v) && (v as number) >= 0 && (v as number) < 50_000_000 ? (v as number) : null);
  const r = {
    inputTokens: int(u.input_tokens),
    outputTokens: int(u.output_tokens),
    reasoningTokens: int(u.output_tokens_details?.reasoning_tokens),
    cachedTokens: int(u.input_tokens_details?.cached_tokens),
  };
  return Object.values(r).some((v) => v !== null) ? r : null;
}
