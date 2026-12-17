"use server";
import { createHash } from "crypto";
import { revalidatePath } from "next/cache";
import { tryPermission } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { enqueueTasks, onVersionCreated, type Db } from "@/lib/contract-automation/engine";
import { decideFinding, runDeterministicReview, type ReviewActor } from "@/lib/contract-review/runs";
import { rejectChangeSet } from "@/lib/contract-review/changes";
import { decideLegalSupport, requestLegalResearch } from "@/lib/contract-review/legal-research";
import { applyChangeSets as aplicar, restoreVersion } from "@/lib/contract-review/changes";
import { approvalFailure, approveVersion, revokeApprovalManually } from "@/lib/contract-review/approval";
import { addSource, replaceSource, setAcceptedProposal } from "@/lib/contract-review/sources";
import { hasPermission } from "@/lib/permissions";
import { reviewPolicyOf } from "@/lib/contract-review/policy";

/**
 * Ações de tela da revisão (Etapas 5 e 6) — decisões HUMANAS.
 * Etapa 6: decidir achado/proposta pede `contratos.revisar`; pedir agentes,
 * fontes e restaurar pedem `contratos.editar`; aprovar/revogar pede
 * `contratos.aprovar` (nenhuma conta de serviço, agente ou chat tem).
 * Nada aqui aprova, envia ou registra pagamento: decidir um achado não é
 * aprovar o contrato, e "pronto para revisão humana" não é "aprovado".
 * Pedidos aos agentes entram na MESMA fila da Etapa 2 (o n8n executa);
 * não existe aqui uma segunda chamada ao provedor de IA.
 */

type R = { ok: true; [k: string]: unknown } | { ok: false; error: string };

async function pessoa(perm: "contratos.editar" | "contratos.revisar" = "contratos.editar"): Promise<ReviewActor | null> {
  const v = await tryPermission(perm);
  return v ? { id: v.id, label: v.email, origin: "UI" } : null;
}
const tela2 = (caseId: string) => revalidatePath(`/contratos/dossies/${caseId}`);
const SEM = { ok: false as const, error: "Sem permissão para revisar contratos." };
const tela = (versionId: string) => {
  revalidatePath(`/contratos/documentos/${versionId}`);
  revalidatePath("/contratos");
};

async function versaoAtual(versionId: string) {
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { id: true, ownerId: true, caseId: true, status: true, templateVersionId: true, origin: true } });
  if (!v) return { erro: "Versão não encontrada." } as const;
  if (v.status === "SUPERSEDED") return { erro: "Versão substituída: use a versão atual." } as const;
  return { v } as const;
}

export async function runDeterministicReviewAction(versionId: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await runDeterministicReview(String(versionId), a);
  if (r.ok) tela(versionId);
  return r;
}

export async function decideFindingAction(findingId: string, status: string, note: string, versionId: string): Promise<R> {
  const a = await pessoa("contratos.revisar");
  if (!a) return SEM;
  const r = await decideFinding(String(findingId), { status: String(status), note: String(note ?? "") }, a);
  if (r.ok) tela(versionId);
  return r;
}

/** Revisores comercial e de risco para a versão (mesma chave da automação: nunca duplica). */
export async function requestAgentReviewAction(versionId: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const x = await versaoAtual(String(versionId));
  if ("erro" in x) return { ok: false, error: x.erro! };
  // Modelo aprovado (contract-review/policy): o modelo já foi revisado pelo usuário — revisores não rodam.
  if (reviewPolicyOf(x.v) === "MODELO_APROVADO") return { ok: false, error: "Este contrato vem de um modelo já revisado por você: a revisão comercial/jurídica automática não é executada. Use o chat para pedir alterações." };
  // Mesmo caminho do evento contract.version_created: enfileira E move DRAFT → IN_REVIEW na mesma
  // transação. Antes a tela só enfileirava; o evento pendente mudava o estado depois, no meio da
  // reserva do revisor, e o resultado voltava STALE/CONTEXT_CHANGED (homologação, 21/10/2026).
  const n = await prisma.$transaction((tx) => onVersionCreated(tx as unknown as Db, x.v.ownerId, x.v.caseId, x.v.id));
  tela(versionId);
  return { ok: true, enqueued: n };
}

export async function requestDrafterAction(versionId: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const x = await versaoAtual(String(versionId));
  if ("erro" in x) return { ok: false, error: x.erro! };
  const n = await enqueueTasks(prisma, [{ ownerId: x.v.ownerId, channel: "AI", kind: "drafter", caseId: x.v.caseId, versionId: x.v.id, businessKey: `drafter:${x.v.id}` }]);
  tela(versionId);
  return { ok: true, enqueued: n };
}

/** Pedido de ajuste ao editor: texto da PESSOA, guardado como entrada confiável da tarefa. */
export async function requestEditorAction(versionId: string, request: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const pedido = String(request ?? "").trim();
  if (pedido.length < 5 || pedido.length > 2000) return { ok: false, error: "Descreva o ajuste (5 a 2.000 caracteres)." };
  const x = await versaoAtual(String(versionId));
  if ("erro" in x) return { ok: false, error: x.erro! };
  const h = createHash("sha256").update(pedido).digest("hex").slice(0, 16);
  const n = await enqueueTasks(prisma, [{
    ownerId: x.v.ownerId, channel: "AI", kind: "editor", caseId: x.v.caseId, versionId: x.v.id, businessKey: `editor:${x.v.id}:${h}`,
    input: { request: pedido, requestedById: a.id, requestedByLabel: a.label },
  }]);
  tela(versionId);
  return { ok: true, enqueued: n };
}

export async function applyChangeSetsAction(ids: string[], note: string, versionId: string): Promise<R> {
  const a = await pessoa("contratos.revisar");
  if (!a) return SEM;
  const r = await aplicar(Array.isArray(ids) ? ids.map(String) : [], String(note ?? ""), a);
  tela(versionId);
  // Decisão ausente: as perguntas aparecem na tela (nada é inventado nem aplicado).
  return r.ok ? r : { ok: false, error: r.questions?.length ? `${r.error} ${r.questions.join(" ")}` : r.error };
}

export async function rejectChangeSetAction(id: string, note: string, versionId: string): Promise<R> {
  const a = await pessoa("contratos.revisar");
  if (!a) return SEM;
  const r = await rejectChangeSet(String(id), String(note ?? ""), a);
  if (r.ok) tela(versionId);
  return r;
}

export async function requestLegalResearchAction(findingId: string, versionId: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await requestLegalResearch(String(findingId), a);
  if (r.ok) tela(versionId);
  return r;
}

export async function decideLegalSupportAction(evidenceId: string, decision: string, versionId: string): Promise<R> {
  const a = await pessoa("contratos.revisar");
  if (!a) return SEM;
  const r = await decideLegalSupport(String(evidenceId), decision as "SUPPORTS" | "DOES_NOT_SUPPORT", a);
  if (r.ok) tela(versionId);
  return r;
}

// ---------------------------------------------------------------------------
// Etapa 6 — dossiê: fontes, restauração e aprovação
// ---------------------------------------------------------------------------

export async function addSourceAction(caseId: string, input: { type: string; label: string; text: string; accepted?: boolean }): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await addSource(String(caseId), { type: String(input?.type), label: String(input?.label ?? ""), text: String(input?.text ?? "") }, a, { accepted: !!input?.accepted });
  if (r.ok) tela2(caseId);
  return r;
}

export async function replaceSourceAction(caseId: string, sourceId: string, input: { type: string; label: string; text: string }, reason: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await replaceSource(String(sourceId), { type: String(input?.type), label: String(input?.label ?? ""), text: String(input?.text ?? "") }, String(reason ?? ""), a);
  if (r.ok) tela2(caseId);
  return r;
}

export async function setAcceptedProposalAction(caseId: string, sourceId: string | null): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await setAcceptedProposal(String(caseId), sourceId ? String(sourceId) : null, a);
  if (r.ok) tela2(caseId);
  return r;
}

export async function restoreVersionAction(caseId: string, fromVersionId: string, expectedCurrentVersionId: string, note: string): Promise<R> {
  const a = await pessoa();
  if (!a) return SEM;
  const r = await restoreVersion(String(fromVersionId), String(note ?? ""), a, String(expectedCurrentVersionId));
  tela2(caseId);
  return r.ok ? r : { ok: false, error: r.error, ...(r.code ? { code: r.code } : {}) };
}

/** Aprovação documental: pessoa com `contratos.aprovar`; o servidor confere tudo de novo ao gravar. */
export async function approveVersionAction(caseId: string, input: { versionId: string; expectedPdfSha256: string; expectedFingerprint: string; partialCoverageAck: string[]; note?: string }): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return SEM;
  const versionId = String(input?.versionId);
  let r: Awaited<ReturnType<typeof approveVersion>>;
  try {
    r = await approveVersion(
      { versionId, expectedPdfSha256: String(input?.expectedPdfSha256 ?? ""), expectedFingerprint: String(input?.expectedFingerprint ?? ""), partialCoverageAck: Array.isArray(input?.partialCoverageAck) ? input.partialCoverageAck.map(String) : [], note: input?.note ?? null },
      { id: v.id, label: v.email, origin: "UI", canApprove: hasPermission(v, "contratos.aprovar") }
    );
  } catch (e) {
    // Falha fora do registro (leitura prévia, PDF, conexão): mensagem na aba Aprovação, nunca a tela de erro.
    r = approvalFailure(e, { versionId, ms: 0 });
  }
  tela2(caseId);
  return r.ok ? r : { ok: false, error: r.error, ...("code" in r ? { code: r.code } : {}), ...("reasons" in r ? { reasons: r.reasons } : {}) };
}

export async function revokeApprovalAction(caseId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return SEM;
  const r = await revokeApprovalManually(String(caseId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canApprove: hasPermission(v, "contratos.aprovar") });
  if (r.ok) tela2(caseId);
  return r;
}
