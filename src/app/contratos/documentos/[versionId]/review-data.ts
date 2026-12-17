import { prisma } from "@/lib/prisma";
import { reviewReadiness } from "@/lib/contract-review/runs";
import { aiLimits } from "@/lib/contract-review/catalog";
import { descreverFetchStatus, researchConfig } from "@/lib/contract-review/legal-research";
import { caseSpend, type CaseSpend } from "@/lib/contract-review/spend";

/** Dados da aba de revisão de UMA versão (Etapa 5), já serializáveis para a tela. */

export type EvidenceView = { sourceId: string; sourceLabel: string; location: string; quote: string; verified: boolean };
export type LegalEvidenceView = { id: string; url: string; authority: string; retrievedAt: string; statement: string; quote: string; quoteFound: boolean; fetchStatus: string; fetchLabel: string; supportDecision: string | null; supportDecidedByLabel: string | null };
/** webSearchCalls: chamadas da ferramenta de busca do provedor (tarifa à parte, fora do custo estimado); null = não registrado. */
export type ResearchView = { id: string; state: string; question: string; limitation: string | null; createdAt: string; webSearchCalls: number | null; evidences: LegalEvidenceView[] };
export type FindingView = {
  id: string; origin: string; agent: string | null; code: string; severity: "BLOCKER" | "WARNING" | "INFO"; findingType: string; category: string;
  target: string; description: string; rationale: string | null; evidence: EvidenceView[]; impactB2C: string | null; impactClient: string | null;
  currentText: string | null; suggestedText: string | null; requiresHumanDecision: boolean; blocksHumanReview: boolean; waivable: boolean;
  status: string; decisionNote: string | null; decidedByLabel: string | null; decidedAt: string | null; research: ResearchView[];
};
export type RunView = {
  id: string; kind: string; profile: string; state: string; createdAt: string; model: string | null; promptVersion: string | null; rulesVersion: string | null;
  inputTokens: number | null; outputTokens: number | null; costMicros: number | null; latencyMs: number | null; coverage: string;
  summary: string | null; limitations: string[]; questions: string[]; failureCodes: string[]; findingIds: string[];
  /** Etapa 6: a execução viu o documento/fontes de agora? */
  fresh: boolean;
};
export type ChangeView = {
  id: string; agent: string; targetType: string; targetId: string; operation: string; beforeValue: string | null; afterValue: string | null;
  reason: string; materialImpact: string; applicable: boolean; notApplicableReason: string | null; state: string; decidedByLabel: string | null;
  decisionNote: string | null; appliedVersionId: string | null;
};
export type ReviewData = {
  readiness: Awaited<ReturnType<typeof reviewReadiness>>;
  runs: RunView[];
  findings: FindingView[];
  changes: ChangeView[];
  tasks: { id: string; kind: string; state: string; failureCode: string | null; updatedAt: string }[];
  /** webSearchCalls: total de chamadas da ferramenta de busca no dossiê (NÃO incluídas em knownMicros). */
  costs: CaseSpend & { webSearchCalls: number; webSearchUnknown: number };
  research: { configured: boolean; missing: string[] };
};

const strs = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);

export async function loadReviewData(versionId: string, caseId: string): Promise<ReviewData> {
  const readiness = await reviewReadiness(versionId);
  const runsAll = await prisma.contractReviewRun.findMany({ where: { versionId }, orderBy: { createdAt: "desc" }, take: 60, include: { findings: { select: { id: true } } } });
  // Última execução de cada perfil (o histórico continua guardado).
  // Só execuções VIGENTES contam (Etapa 6): revisão feita antes de fonte/PDF novo fica no histórico, marcada.
  const ids = readiness.currentRunIds;
  const findings = ids.length
    ? await prisma.contractReviewFinding.findMany({
        where: { runId: { in: ids } },
        orderBy: [{ blocksHumanReview: "desc" }, { severity: "asc" }, { createdAt: "asc" }],
        include: { legalResearch: { include: { evidences: { orderBy: { createdAt: "asc" } } }, orderBy: { createdAt: "desc" } } },
      })
    : [];
  const changes = await prisma.contractChangeSet.findMany({ where: { baseVersionId: versionId }, orderBy: { createdAt: "desc" }, take: 60 });
  // Chamadas da ferramenta de busca (registradas no checkpoint da operação da pesquisa).
  const pesquisasDoCaso = await prisma.contractLegalResearch.findMany({ where: { caseId, provider: { not: null } }, select: { id: true, taskId: true } });
  const taskIds = pesquisasDoCaso.map((x) => x.taskId).filter((x): x is string => !!x);
  const ops = taskIds.length ? await prisma.contractProviderOperation.findMany({ where: { taskId: { in: taskIds } }, select: { taskId: true, checkpoint: true } }) : [];
  const buscasPorTarefa = new Map<string, number>();
  for (const o of ops) {
    const n = (o.checkpoint as { webSearchCalls?: unknown } | null)?.webSearchCalls;
    if (typeof n === "number" && Number.isFinite(n)) buscasPorTarefa.set(o.taskId, n);
  }
  const buscasDe = (taskId: string | null) => (taskId && buscasPorTarefa.has(taskId) ? buscasPorTarefa.get(taskId)! : null);
  const webSearchCalls = pesquisasDoCaso.reduce((a, x) => a + (buscasDe(x.taskId) ?? 0), 0);
  const webSearchUnknown = pesquisasDoCaso.filter((x) => buscasDe(x.taskId) == null).length;
  const tasks = await prisma.contractAutomationTask.findMany({
    where: { versionId, channel: "AI" },
    orderBy: { updatedAt: "desc" },
    take: 20,
    select: { id: true, kind: true, state: true, failureCode: true, updatedAt: true },
  });
  const cfg = researchConfig();
  return {
    readiness,
    runs: runsAll.map((r) => ({
      id: r.id, kind: r.kind, profile: r.profile, state: r.state, createdAt: r.createdAt.toISOString(), model: r.model, promptVersion: r.promptVersion,
      rulesVersion: r.rulesVersion, inputTokens: r.inputTokens, outputTokens: r.outputTokens, costMicros: r.costMicros, latencyMs: r.latencyMs,
      coverage: r.coverage, summary: r.summary, limitations: strs(r.limitations), questions: strs(r.questions), failureCodes: strs(r.failureCodes),
      findingIds: r.findings.map((f) => f.id),
      fresh: !!readiness.fingerprint && r.reviewFingerprint === readiness.fingerprint,
    })),
    findings: findings.map((f) => ({
      id: f.id, origin: f.origin, agent: f.agent, code: f.code, severity: f.severity, findingType: f.findingType, category: f.category, target: f.target,
      description: f.description, rationale: f.rationale, evidence: (f.evidence as unknown as EvidenceView[]) ?? [], impactB2C: f.impactB2C, impactClient: f.impactClient,
      currentText: f.currentText, suggestedText: f.suggestedText, requiresHumanDecision: f.requiresHumanDecision, blocksHumanReview: f.blocksHumanReview,
      waivable: f.waivable, status: f.status, decisionNote: f.decisionNote, decidedByLabel: f.decidedByLabel, decidedAt: f.decidedAt?.toISOString() ?? null,
      research: f.legalResearch.map((r) => ({
        id: r.id, state: r.state, question: r.question, limitation: r.limitation, createdAt: r.createdAt.toISOString(), webSearchCalls: buscasDe(r.taskId),
        evidences: r.evidences.map((e) => ({ id: e.id, url: e.url, authority: e.authority, retrievedAt: e.retrievedAt.toISOString(), statement: e.statement, quote: e.quote, quoteFound: e.quoteFound, fetchStatus: e.fetchStatus, fetchLabel: descreverFetchStatus(e.fetchStatus), supportDecision: e.supportDecision, supportDecidedByLabel: e.supportDecidedByLabel })),
      })),
    })),
    changes: changes.map((c) => ({
      id: c.id, agent: c.agent, targetType: c.targetType, targetId: c.targetId, operation: c.operation, beforeValue: c.beforeValue, afterValue: c.afterValue,
      reason: c.reason, materialImpact: c.materialImpact, applicable: c.applicable, notApplicableReason: c.notApplicableReason, state: c.state,
      decidedByLabel: c.decidedByLabel, decisionNote: c.decisionNote, appliedVersionId: c.appliedVersionId,
    })),
    tasks: tasks.map((t) => ({ ...t, updatedAt: t.updatedAt.toISOString() })),
    costs: { ...(await caseSpend(caseId)), webSearchCalls, webSearchUnknown },
    research: { configured: cfg.ok, missing: cfg.ok ? [] : cfg.missing },
  };
}
