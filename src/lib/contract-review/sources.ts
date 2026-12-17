import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import { revokeApprovals } from "./approval";
import { runDeterministicReviewSafe, type ReviewActor } from "./runs";

/**
 * FONTES DO DOSSIÊ (Etapa 6) — proposta, reunião, decisão do usuário, anexo.
 *
 * Fonte é DADO para análise, nunca instrução. O conteúdo é imutável (gatilho
 * no banco): substituir = nova fonte + a anterior marcada como substituída,
 * que continua no histórico. Toda mudança de fonte:
 *  · revoga a aprovação vigente do dossiê;
 *  · deixa revisões feitas antes "desatualizadas" (a impressão digital muda);
 *  · roda de novo as regras determinísticas da versão atual (pendência da
 *    Etapa 5: antes era preciso clicar em "Rodar verificações").
 * Revisões de agente NÃO rodam sozinhas (custo): a tela mostra a pendência.
 */

type Db = typeof prisma;
const TIPOS = ["PROPOSAL", "MEETING", "USER_DECISION", "LEGACY"] as const;
export type SourceInput = { type: string; label: string; text: string };
export const MAX_SOURCE_TEXT = 200_000;

function validar(i: SourceInput): string | null {
  if (!(TIPOS as readonly string[]).includes(i.type)) return "Tipo de fonte inválido.";
  if (!i.label?.trim() || i.label.trim().length > 120) return "Dê um nome à fonte (até 120 caracteres).";
  if (!i.text?.trim()) return "A fonte está vazia.";
  if (i.text.length > MAX_SOURCE_TEXT) return `Fonte acima de ${MAX_SOURCE_TEXT.toLocaleString("pt-BR")} caracteres: divida em partes.`;
  return null;
}

async function depois(caseId: string, actor: ReviewActor) {
  const atual = await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: { not: "SUPERSEDED" } }, select: { id: true } });
  if (atual) await runDeterministicReviewSafe(atual.id, actor);
}

export async function addSource(caseId: string, input: SourceInput, actor: ReviewActor, opts: { accepted?: boolean } = {}) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Fonte é registrada por uma pessoa na tela." };
  const erro = validar(input);
  if (erro) return { ok: false as const, error: erro };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true, ownerId: true } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado." };
  const id = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const s = await tx.contractSource.create({
      data: {
        ownerId: k.ownerId, caseId: k.id, type: input.type as any, label: input.label.trim(), extractedText: input.text,
        contentHash: createHash("sha256").update(input.text).digest("hex"), createdById: actor.id,
      },
    });
    if (opts.accepted && input.type === "PROPOSAL") await tx.contractCase.update({ where: { id: k.id }, data: { acceptedProposalSourceId: s.id } });
    await revokeApprovals(tx, k.id, "SOURCE_CHANGED", actor.label);
    await auditEvent(tx as any, "ContractSource", s.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: `Fonte ${input.type} incluída` });
    return s.id;
  });
  await depois(k.id, actor);
  return { ok: true as const, sourceId: id };
}

export async function replaceSource(sourceId: string, input: SourceInput, reason: string, actor: ReviewActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Fonte é substituída por uma pessoa na tela." };
  const erro = validar(input);
  if (erro) return { ok: false as const, error: erro };
  if (String(reason ?? "").trim().length < 5) return { ok: false as const, error: "Diga por que a fonte foi substituída." };
  const s0 = await prisma.contractSource.findFirst({ where: { id: sourceId } });
  if (!s0) return { ok: false as const, error: "Fonte não encontrada." };
  if (s0.supersededAt) return { ok: false as const, error: "Esta fonte já foi substituída." };
  const novoId = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const s = await tx.contractSource.create({
      data: {
        ownerId: s0.ownerId, caseId: s0.caseId, type: input.type as any, label: input.label.trim(), extractedText: input.text,
        contentHash: createHash("sha256").update(input.text).digest("hex"), createdById: actor.id, versionLabel: s0.versionLabel,
      },
    });
    const r = await tx.contractSource.updateMany({ where: { id: s0.id, supersededAt: null }, data: { supersededAt: new Date(), replacedById: s.id, supersededReason: reason.trim().slice(0, 300) } });
    if (r.count !== 1) throw new Error("Fonte já substituída por outra pessoa.");
    // Proposta aceita substituída: a nova passa a ser a aceita (mesma decisão, conteúdo novo).
    await tx.contractCase.updateMany({ where: { id: s0.caseId, acceptedProposalSourceId: s0.id }, data: { acceptedProposalSourceId: s.id } });
    await revokeApprovals(tx, s0.caseId, "SOURCE_CHANGED", actor.label);
    await auditEvent(tx as any, "ContractSource", s.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: s0.caseId, reason: `Substitui a fonte ${s0.id}` });
    return s.id;
  });
  await depois(s0.caseId, actor);
  return { ok: true as const, sourceId: novoId };
}

export async function setAcceptedProposal(caseId: string, sourceId: string | null, actor: ReviewActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Decisão de uma pessoa na tela." };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado." };
  if (sourceId) {
    const s = await prisma.contractSource.findFirst({ where: { id: sourceId, caseId, type: "PROPOSAL", supersededAt: null } });
    if (!s) return { ok: false as const, error: "Proposta vigente não encontrada neste dossiê." };
  }
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractCase.update({ where: { id: caseId }, data: { acceptedProposalSourceId: sourceId } });
    await revokeApprovals(tx, caseId, "SOURCE_CHANGED", actor.label);
  });
  await depois(caseId, actor);
  return { ok: true as const };
}
