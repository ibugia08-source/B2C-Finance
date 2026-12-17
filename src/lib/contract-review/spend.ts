import { prisma } from "@/lib/prisma";
import { aiLimits, maxCallCostMicros, priceTable } from "./catalog";

/**
 * CONSUMO DE IA POR DOSSIÊ (Etapa 6) — estimado × conhecido.
 *
 *  · conhecido: custo calculado do `usage` devolvido pelo provedor, pela
 *    tabela de preços vigente (fonte e data na tabela);
 *  · reservado: teto estimado das chamadas em andamento (contexto entregue,
 *    resposta do chat em curso), contado contra o orçamento;
 *  · desconhecido: chamadas sem `usage` ou com modelo sem preço — mostradas
 *    como tal, nunca como zero.
 */

type Db = typeof prisma;

export type CaseSpend = { knownMicros: number; reservedMicros: number; unknownCalls: number; calls: number; budgetMicros: number; priceSource: string; priceDate: string };

export async function caseSpend(caseId: string, db: Db = prisma): Promise<CaseSpend> {
  const [runs, msgs, pesquisas, emVoo] = await Promise.all([
    db.contractReviewRun.findMany({ where: { caseId, kind: "AGENT" }, select: { costMicros: true } }),
    db.contractMessage.findMany({ where: { caseId, role: "ASSISTANT", streamStartedAt: { not: null } }, select: { costMicros: true, state: true, estimatedCostMicros: true } }),
    db.contractLegalResearch.findMany({ where: { caseId, provider: { not: null } }, select: { costMicros: true } }),
    db.contractAutomationTask.findMany({ where: { caseId, channel: "AI", state: "LEASED", contextIssuedAt: { not: null } }, select: { estimatedCostMicros: true } }),
  ]);
  let known = 0;
  let unknown = 0;
  for (const x of [...runs, ...pesquisas, ...msgs.filter((m) => m.state !== "STREAMING")]) {
    if (x.costMicros == null) unknown++;
    else known += x.costMicros;
  }
  const reserved = emVoo.reduce((a, t) => a + (t.estimatedCostMicros ?? 0), 0) + msgs.filter((m) => m.state === "STREAMING").reduce((a, m) => a + (m.estimatedCostMicros ?? 0), 0);
  const t = priceTable();
  return { knownMicros: known, reservedMicros: reserved, unknownCalls: unknown, calls: runs.length + msgs.length + pesquisas.length + emVoo.length, budgetMicros: Math.round(aiLimits().budgetUsdPerCase * 1_000_000), priceSource: t.fonte, priceDate: t.consultadoEm };
}

export type BudgetCheck = { ok: true; ceilingMicros: number } | { ok: false; code: "AI_PRICE_UNKNOWN" | "AI_BUDGET_EXCEEDED" | "AI_CALL_LIMIT"; message: string };

/** Pode fazer MAIS UMA chamada? Confere chamadas por dossiê e orçamento com o teto desta chamada. */
export async function checkCallBudget(caseId: string, model: string, requestChars: number, maxOutputTokens: number, db: Db = prisma): Promise<BudgetCheck> {
  const lim = aiLimits();
  const s = await caseSpend(caseId, db);
  if (s.calls >= lim.maxCallsPerCase) return { ok: false, code: "AI_CALL_LIMIT", message: `Limite de ${lim.maxCallsPerCase} chamadas de IA neste dossiê.` };
  const teto = maxCallCostMicros(model, requestChars, maxOutputTokens);
  if (teto === null) return { ok: false, code: "AI_PRICE_UNKNOWN", message: `Modelo ${model} sem preço na tabela: o orçamento não pode ser conferido.` };
  if (s.knownMicros + s.reservedMicros + teto > s.budgetMicros) return { ok: false, code: "AI_BUDGET_EXCEEDED", message: "Orçamento de IA do dossiê esgotado (estimativa). Uma pessoa decide se libera." };
  return { ok: true, ceilingMicros: teto };
}
