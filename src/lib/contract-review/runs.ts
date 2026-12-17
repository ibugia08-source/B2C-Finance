import type { ContractFindingStatus, ContractReviewFinding, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { DECISION_NOTE_MIN, RULES_VERSION } from "./catalog";
import { ruleLimitations, runReviewRules, type RuleFinding } from "./rules";
import { loadReviewInput } from "./snapshot";
import { reviewFingerprint } from "./freshness";
import { reviewPolicyOf, type ReviewPolicy } from "./policy";

/**
 * EXECUÇÕES DE REVISÃO E DECISÕES HUMANAS (Etapa 5).
 *
 *  · regra determinística roda no próprio Finance (rápida, sem provedor) e
 *    grava um ContractReviewRun imutável com os hashes que viu;
 *  · agentes gravam o run pela fila (ai.ts → recordAgentRun);
 *  · decisão sobre achado é HUMANA, com justificativa e responsável, e não
 *    aprova o contrato. Achado não dispensável (integridade, erro verificável
 *    grave) só some corrigindo o documento.
 */

type Db = typeof prisma;
export type ReviewActor = { id: string | null; label: string; origin: "UI" | "JOB" | "API" };

export async function runDeterministicReview(versionId: string, actor: ReviewActor) {
  const loaded = await loadReviewInput(versionId);
  if (!loaded) return { ok: false as const, error: "Versão não encontrada." };
  const findings = runReviewRules(loaded.input);
  const limitations = ruleLimitations(loaded.input);
  const fingerprint = await reviewFingerprint(versionId);
  const run = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    // Decisões já tomadas sobre o MESMO achado nesta versão são herdadas.
    const anteriores = await tx.contractReviewFinding.findMany({
      where: { versionId, origin: "DETERMINISTIC", status: { not: "OPEN" } },
      orderBy: { createdAt: "desc" },
      select: { fingerprint: true, status: true, decisionNote: true, decidedById: true, decidedByLabel: true, decidedAt: true },
    });
    const decisao = new Map<string, (typeof anteriores)[number]>();
    for (const a of anteriores) if (!decisao.has(a.fingerprint)) decisao.set(a.fingerprint, a);

    const r = await tx.contractReviewRun.create({
      data: {
        ownerId: loaded.ownerId, caseId: loaded.caseId, versionId, kind: "DETERMINISTIC", profile: "deterministic",
        state: "COMPLETED", rulesVersion: RULES_VERSION, inputHash: loaded.inputHash, docxHash: loaded.docxHash, pdfHash: loaded.pdfHash, reviewFingerprint: fingerprint,
        coverage: loaded.input.paragraphs ? "FULL" : "PARTIAL",
        summary: resumo(findings), limitations, readyForHumanReview: !findings.some((f) => f.blocksHumanReview),
        createdById: actor.id,
      },
    });
    if (findings.length) {
      await tx.contractReviewFinding.createMany({
        data: findings.map((f) => {
          const d = decisao.get(f.fingerprint);
          const herda = d && (f.waivable || !["WAIVED", "DISMISSED"].includes(d.status));
          return {
            ...linhaDoAchado(f),
            ownerId: loaded.ownerId, caseId: loaded.caseId, versionId, runId: r.id, origin: "DETERMINISTIC", agent: null,
            ...(herda ? { status: d!.status, decisionNote: d!.decisionNote, decidedById: d!.decidedById, decidedByLabel: d!.decidedByLabel, decidedAt: d!.decidedAt } : {}),
          };
        }),
      });
    }
    await auditEvent(tx as any, "ContractReviewRun", r.id, "CREATE", {
      origin: actor.origin, actorId: actor.id, actorEmail: actor.label, correlationId: loaded.caseId,
      reason: `Revisão determinística ${RULES_VERSION}: ${findings.length} achado(s)`,
    });
    return r;
  });
  await settleAfterReview(loaded.caseId, versionId);
  return { ok: true as const, runId: run.id, findings: findings.length, blocking: findings.filter((f) => f.blocksHumanReview).length };
}

function linhaDoAchado(f: RuleFinding) {
  return {
    code: f.code, severity: f.severity, findingType: f.findingType, category: f.category, target: f.target.slice(0, 200),
    clauseId: f.clauseId, description: f.description.slice(0, 2000), rationale: f.rationale?.slice(0, 2000) ?? null,
    evidence: f.evidence as unknown as Prisma.InputJsonValue, impactB2C: f.impactB2C, impactClient: f.impactClient,
    currentText: f.currentText?.slice(0, 2000) ?? null, suggestedText: f.suggestedText?.slice(0, 4000) ?? null,
    requiresHumanDecision: f.requiresHumanDecision, blocksHumanReview: f.blocksHumanReview, waivable: f.waivable, fingerprint: f.fingerprint,
  };
}

function resumo(f: RuleFinding[]): string {
  const n = (s: string) => f.filter((x) => x.severity === s).length;
  return `${n("BLOCKER")} bloqueio(s), ${n("WARNING")} alerta(s), ${n("INFO")} informativo(s). ${f.filter((x) => x.blocksHumanReview).length} impedem a revisão humana.`;
}

/** Revisão determinística em segundo plano (geração, PDF pronto): nunca derruba quem chamou. */
export async function runDeterministicReviewSafe(versionId: string, actor: ReviewActor): Promise<void> {
  try {
    await runDeterministicReview(versionId, actor);
  } catch {
    // A tela mostra "não executada" e oferece rodar de novo.
  }
}

// ---------------------------------------------------------------------------
// Prontidão para revisão humana (≠ aprovação)
// ---------------------------------------------------------------------------

export type Readiness = {
  state: "NOT_RUN" | "OUTDATED" | "BLOCKED" | "READY_FOR_HUMAN_REVIEW";
  deterministicRunId: string | null;
  blockingReview: number;
  /** Achados BLOCKER abertos/confirmados das revisões VIGENTES (decisão necessária antes de aprovar). */
  openBlockers: number;
  openFindings: number;
  /** Última execução de cada perfil, com atualidade (fingerprint) e cobertura. */
  agentRuns: { id: string; profile: string; state: string; createdAt: Date; fresh: boolean; coverage: string }[];
  /** Ids das execuções que contam para a versão corrente (regras + agentes vigentes e concluídos). */
  currentRunIds: string[];
  fingerprint: string | null;
  /** Só com `opts.withFindings`: todos os achados das execuções vigentes (a elegibilidade usa sem nova consulta). */
  currentFindings?: ContractReviewFinding[];
};

/**
 * Prontidão para revisão HUMANA (≠ elegibilidade para aprovar ≠ aprovado).
 * Só conta execução cuja impressão digital é a atual: fonte nova, PDF novo
 * ou proposta trocada deixam a revisão "desatualizada" até rodar de novo.
 */
export async function reviewReadiness(
  versionId: string,
  db: Db = prisma,
  /**
   * Aprovação (21/10/2026): impressão digital JÁ calculada na mesma transação (mesmas linhas de versão e
   * fontes) e achados devolvidos inteiros — menos idas ao banco dentro da transação do registro.
   */
  opts: { fingerprint?: string | null; withFindings?: boolean; policy?: ReviewPolicy } = {}
): Promise<Readiness> {
  // Modelo aprovado (contract-review/policy): integridade só das verificações determinísticas — achado de
  // agente (antigo ou manual) não deixa a versão BLOCKED. Os registros continuam como estão.
  const policy = opts.policy ?? (await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { templateVersionId: true, origin: true } }).then((x) => (x ? reviewPolicyOf(x) : "LEGADO")));
  const fingerprint = opts.fingerprint !== undefined ? opts.fingerprint : await reviewFingerprint(versionId, db);
  const det = await db.contractReviewRun.findFirst({ where: { versionId, kind: "DETERMINISTIC" }, orderBy: { createdAt: "desc" } });
  const agentes = await db.contractReviewRun.findMany({ where: { versionId, kind: "AGENT" }, orderBy: { createdAt: "desc" }, select: { id: true, profile: true, state: true, createdAt: true, reviewFingerprint: true, coverage: true } });
  const ultimoPorPerfil = new Map<string, (typeof agentes)[number]>();
  for (const a of agentes) if (!ultimoPorPerfil.has(a.profile)) ultimoPorPerfil.set(a.profile, a);
  const detFresh = !!det && !!fingerprint && det.reviewFingerprint === fingerprint;
  const agentRuns = [...ultimoPorPerfil.values()].map((a) => ({ id: a.id, profile: a.profile, state: a.state, createdAt: a.createdAt, fresh: !!fingerprint && a.reviewFingerprint === fingerprint, coverage: a.coverage }));
  const currentRunIds = [...(detFresh ? [det!.id] : []), ...agentRuns.filter((a) => a.fresh && a.state === "COMPLETED").map((a) => a.id)];
  const currentFindings = opts.withFindings
    ? currentRunIds.length ? await db.contractReviewFinding.findMany({ where: { runId: { in: currentRunIds } }, orderBy: { createdAt: "asc" } }) : []
    : undefined;
  const abertos = currentFindings
    ? currentFindings.filter((f) => f.status === "OPEN" || f.status === "CONFIRMED")
    : currentRunIds.length
      ? await db.contractReviewFinding.findMany({ where: { runId: { in: currentRunIds }, status: { in: ["OPEN", "CONFIRMED"] } }, select: { severity: true, blocksHumanReview: true, runId: true } })
      : [];
  const considerados = policy === "MODELO_APROVADO" ? abertos.filter((f) => !!det && f.runId === det.id) : abertos;
  const blockingReview = considerados.filter((f) => f.blocksHumanReview).length;
  const base = {
    deterministicRunId: det?.id ?? null,
    blockingReview,
    openBlockers: considerados.filter((f) => f.severity === "BLOCKER").length,
    openFindings: considerados.length,
    agentRuns,
    currentRunIds,
    fingerprint,
    ...(currentFindings ? { currentFindings } : {}),
  };
  if (!det) return { state: "NOT_RUN", ...base };
  if (!detFresh) return { state: "OUTDATED", ...base };
  return { state: blockingReview > 0 ? "BLOCKED" : "READY_FOR_HUMAN_REVIEW", ...base };
}

// ---------------------------------------------------------------------------
// Decisão humana sobre um achado
// ---------------------------------------------------------------------------

const DECISOES: ContractFindingStatus[] = ["CONFIRMED", "WAIVED", "DISMISSED", "OPEN"];

export async function decideFinding(findingId: string, d: { status: string; note: string }, actor: ReviewActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Decisão sobre achado é de uma pessoa identificada na tela." };
  if (!DECISOES.includes(d.status as ContractFindingStatus)) return { ok: false as const, error: "Decisão inválida." };
  const note = String(d.note ?? "").trim();
  if (d.status !== "OPEN" && note.length < DECISION_NOTE_MIN) return { ok: false as const, error: `Registre a justificativa (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const f = await prisma.contractReviewFinding.findFirst({ where: { id: findingId }, include: { version: { select: { status: true } } } });
  if (!f) return { ok: false as const, error: "Achado não encontrado." };
  if (f.version.status === "SUPERSEDED") return { ok: false as const, error: "Versão substituída: decida na versão atual." };
  if (!f.waivable && (d.status === "WAIVED" || d.status === "DISMISSED")) {
    return { ok: false as const, error: "Este achado não pode ser dispensado: só deixa de valer corrigindo o documento (nova versão)." };
  }
  const status = d.status as ContractFindingStatus;
  await prisma.$transaction(async (tx) => {
    // Serializa com a aprovação (que trava o dossiê e relê os achados): decisão que chega durante o
    // registro espera o commit e então revoga a aprovação recém-gravada (revokeApprovals abaixo).
    await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${f.caseId} AND "ownerId" = ${f.ownerId} FOR UPDATE`;
    await tx.contractReviewFinding.update({
      where: { id: f.id },
      data: status === "OPEN"
        ? { status, decisionNote: null, decidedById: null, decidedByLabel: null, decidedAt: null }
        : { status, decisionNote: note.slice(0, 2000), decidedById: actor.id, decidedByLabel: actor.label, decidedAt: new Date() },
    });
    // Decisão mudou numa versão aprovada: a aprovação deixa de valer (Etapa 6).
    const { revokeApprovals } = await import("./approval");
    await revokeApprovals(tx as any, f.caseId, "DECISION_CHANGED", actor.label);
    await auditUpdate(tx as any, "ContractReviewFinding", f.id, { status: f.status }, { status }, {
      origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: f.caseId, reason: `Decisão sobre ${f.code}`,
    });
  });
  await settleAfterReview(f.caseId, f.versionId);
  return { ok: true as const };
}

/** Revisor final já concluído? Recalcula o estado do documento (nunca aprova). */
async function settleAfterReview(caseId: string, versionId: string) {
  const { settleDocumentState } = await import("@/lib/contract-automation/engine");
  await settleDocumentState(prisma as any, caseId, versionId);
}
