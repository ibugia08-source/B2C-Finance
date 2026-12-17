import { createHash } from "crypto";
import type { ContractAutomationTask, ContractReviewRunState, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import type { AgentOutput } from "@/lib/contract-automation/output";
import { AGENT_REGISTRY } from "@/lib/contract-automation/agent-assets.generated";
import { AGENT_FINDING_TYPE, estimateCostMicros, parseUsage } from "./catalog";
import { APPLICABLE_TERM_FIELDS, type BuiltContext, type TaskBundle } from "./agent-context";
import { impressaoDigital, reviewFingerprint } from "./freshness";

/**
 * EXECUÇÃO DE AGENTE → REGISTRO (Etapa 5).
 *
 * Toda resposta que volta pela fila vira um ContractReviewRun, inclusive as
 * que NÃO são revisão (recusa, incompleta, schema inválido, versão obsoleta):
 * fica o custo, o modelo, a versão do prompt e os CÓDIGOS do problema — nunca
 * o texto do modelo de uma saída rejeitada. Só saída aceita gera achados e
 * propostas. Agente nunca bloqueia a revisão humana nem aprova nada.
 */

type Db = typeof prisma;

const fp = (...xs: string[]) => createHash("sha256").update(xs.join("|")).digest("hex").slice(0, 32);

export function usageColumns(model: string | null, usageRaw: unknown, contextIssuedAt: Date | null, now: Date) {
  const u = parseUsage(usageRaw);
  return {
    inputTokens: u?.inputTokens ?? null,
    outputTokens: u?.outputTokens ?? null,
    reasoningTokens: u?.reasoningTokens ?? null,
    cachedTokens: u?.cachedTokens ?? null,
    costMicros: estimateCostMicros(model, u),
    latencyMs: contextIssuedAt ? Math.max(0, now.getTime() - contextIssuedAt.getTime()) : null,
  };
}

/** Pode o Finance aplicar esta proposta numa nova versão? */
export function changeApplicability(c: AgentOutput["changes"][number]): { applicable: boolean; reason: string | null } {
  if (c.targetType === "CLAUSE" || c.targetType === "PARAGRAPH") return { applicable: true, reason: null }; // bloco MANUAL ou texto de parágrafo (já validados)
  if (c.targetId.startsWith("variables.") || c.targetId.startsWith("company.") || c.targetId.startsWith("representative.")) return { applicable: true, reason: null };
  if ((APPLICABLE_TERM_FIELDS as readonly string[]).includes(c.targetId)) return { applicable: true, reason: null };
  return { applicable: false, reason: "Este campo mexe no cronograma: ajuste a ficha comercial e gere nova versão." };
}

export type PreviaDoRegistro = { docxHash: string | null; pdfHash: string | null; fingerprint: string | null };

/**
 * O que a revisão VIU (21/10/2026): hashes e impressão digital calculados do
 * MESMO pacote que gerou o contexto — sem nova leitura. Uma fonte ou proposta
 * que chegue depois não entra aqui; a execução nasce com esta impressão e a
 * prontidão a trata como desatualizada (nunca "atual" para o que não leu).
 */
export function snapshotDaRevisao(b: Pick<TaskBundle, "kase" | "version" | "sources">): PreviaDoRegistro | null {
  if (!b.version) return null;
  const v = b.version;
  return {
    docxHash: v.docxHash ?? null,
    pdfHash: v.pdfHash ?? null,
    fingerprint: impressaoDigital({ versionId: v.id, docxHash: v.docxHash ?? null, pdfHash: v.pdfHash ?? null, acceptedProposalSourceId: b.kase.acceptedProposalSourceId ?? null, fontes: b.sources }),
  };
}

/** Snapshot guardado na tarefa quando o contexto foi ENTREGUE (ai-context), para este contextHash. */
export type ContextoEmitido = PreviaDoRegistro & { contextHash: string };
export function contextoEmitido(result: unknown, contextHash: string | null): ContextoEmitido | null {
  const e = (result as { emitido?: ContextoEmitido } | null)?.emitido;
  return e && typeof e === "object" && !!contextHash && e.contextHash === contextHash ? e : null;
}

/**
 * Prévia do registro: o snapshot da ENTREGA do contexto (o que o modelo
 * recebeu). Tarefa entregue antes de 21/10/2026 (sem snapshot guardado): o
 * pacote da validação, cujo contexto acabou de ser conferido contra o
 * contextHash. Nenhuma leitura posterior das fontes.
 */
export async function previaDoRegistro(task: Pick<ContractAutomationTask, "result" | "contextHash">, bundle: Pick<TaskBundle, "kase" | "version" | "sources">): Promise<PreviaDoRegistro | null> {
  const e = contextoEmitido(task.result, task.contextHash);
  if (e) return { docxHash: e.docxHash, pdfHash: e.pdfHash, fingerprint: e.fingerprint };
  return snapshotDaRevisao(bundle);
}

export async function recordAgentRun(
  db: Db,
  p: {
    task: ContractAutomationTask;
    state: ContractReviewRunState;
    now: Date;
    contextHash: string | null;
    responseId: string | null;
    usage: unknown;
    output?: AgentOutput | null;
    built?: BuiltContext | null;
    failureCodes?: string[];
    /** Snapshot do que a revisão viu (previaDoRegistro): hashes e impressão digital sem nova leitura. */
    previa?: PreviaDoRegistro | null;
  }
): Promise<string | null> {
  const t = p.task;
  if (!t.caseId || !t.versionId) return null; // extração de fonte sem versão: registrada como evidência
  const v = p.previa ?? (await db.contractDocumentVersion.findFirst({ where: { id: t.versionId }, select: { docxHash: true, pdfHash: true } }));
  const o = p.output ?? null;
  const run = await db.contractReviewRun.create({
    data: {
      ownerId: t.ownerId, caseId: t.caseId, versionId: t.versionId, kind: "AGENT", profile: t.kind, taskId: t.id,
      state: p.state, promptVersion: t.promptVersion ?? AGENT_REGISTRY.version, schemaVersion: (AGENT_REGISTRY as any).schemaVersion ?? null,
      model: t.model, reasoningEffort: null, contextHash: p.contextHash, inputHash: p.contextHash ?? `task:${t.id}:${t.attempt}`,
      docxHash: v?.docxHash ?? null, pdfHash: v?.pdfHash ?? null, coverage: p.built?.coverage ?? "FULL",
      reviewFingerprint: p.previa ? p.previa.fingerprint : await reviewFingerprint(t.versionId, db),
      coverageGaps: (p.built?.gaps ?? []) as unknown as Prisma.InputJsonValue,
      summary: o ? o.summary.slice(0, 4000) : null,
      limitations: [...(p.built?.limitations ?? []), ...(o?.limitations ?? [])].slice(0, 40) as unknown as Prisma.InputJsonValue,
      questions: (o?.questions ?? []).slice(0, 20) as unknown as Prisma.InputJsonValue,
      // readyForHumanReview do modelo é só "pode mostrar"; nunca aprovação.
      readyForHumanReview: p.state === "COMPLETED" && !!o?.readyForHumanReview,
      failureCodes: (p.failureCodes ?? []).slice(0, 20) as unknown as Prisma.InputJsonValue,
      responseId: p.responseId,
      ...usageColumns(t.model, p.usage, t.contextIssuedAt, p.now),
    },
  });
  if (p.state !== "COMPLETED" || !o) return run.id;

  const rotulo = (id: string) => (id.startsWith("doc:") ? "Documento gerado" : id.startsWith("legal:") ? "Pesquisa jurídica" : id === t.versionId ? "Variáveis da versão" : "Fonte do dossiê");
  if (o.findings.length) {
    await db.contractReviewFinding.createMany({
      data: o.findings.map((f, i) => ({
        ownerId: t.ownerId, caseId: t.caseId!, versionId: t.versionId!, runId: run.id, origin: "AGENT", agent: t.kind,
        code: f.code.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 60) || "AGENT_FINDING",
        severity: f.severity, findingType: AGENT_FINDING_TYPE[f.findingType] ?? "WORDING_SUGGESTION", category: f.category,
        target: f.target.slice(0, 200), clauseId: f.target.startsWith("clause:") ? f.target.slice(7, 70) : null,
        description: f.description.slice(0, 2000), rationale: null,
        evidence: f.evidence.map((e) => ({ ...e, sourceLabel: rotulo(e.sourceId), verified: true })) as unknown as Prisma.InputJsonValue,
        impactB2C: f.impactB2C.slice(0, 1000), impactClient: f.impactClient.slice(0, 1000),
        currentText: f.currentText?.slice(0, 2000) ?? null, suggestedText: f.suggestedText?.slice(0, 4000) ?? null,
        requiresHumanDecision: f.requiresHumanDecision, blocksHumanReview: false, waivable: true,
        fingerprint: fp(t.kind, f.code, f.target, String(i)),
      })),
    });
  }
  if (o.changes.length) {
    await db.contractChangeSet.createMany({
      data: o.changes.map((c) => {
        const local = c.targetType === "PARAGRAPH" ? c.targetId.replace(/^paragraph:/, "") : null;
        const limite = local ? p.built?.nonEditable?.[local] : undefined;
        const a = limite
          ? { applicable: false, reason: `Edição de texto não suportada: ${limite}. Baixe o DOCX, edite no Word e importe como nova versão.` }
          : changeApplicability(c);
        return {
          ownerId: t.ownerId, caseId: t.caseId!, baseVersionId: t.versionId!, runId: run.id, agent: t.kind,
          targetType: c.targetType, targetId: c.targetId, operation: c.operation, beforeValue: c.beforeValue, afterValue: c.afterValue,
          reason: c.reason.slice(0, 2000), sourceIds: c.sourceIds as unknown as Prisma.InputJsonValue, materialImpact: c.materialImpact,
          applicable: a.applicable, notApplicableReason: a.reason,
        };
      }),
    });
  }
  return run.id;
}
