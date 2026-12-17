import { prisma } from "@/lib/prisma";
import { auditTransition, type Actor, type Db } from "./engine";
import { manualHappenedPolicy, RECONCILIATION_MIN } from "./catalog";

/**
 * FILA DE ATENÇÃO (Etapa 2): tarefas que a automação não resolve sozinha.
 *  · NEEDS_ATTENTION — tentativas esgotadas, saída inválida, operação ainda
 *    não implementada, autorização humana ausente;
 *  · NEEDS_RECONCILIATION — não se sabe se o efeito externo aconteceu.
 * Só pessoas (UI com permissão) decidem aqui; a credencial do n8n não.
 */

export async function listAttentionTasks(take = 50) {
  return prisma.contractAutomationTask.findMany({
    where: { state: { in: ["NEEDS_ATTENTION", "NEEDS_RECONCILIATION"] } },
    orderBy: { updatedAt: "desc" },
    take,
    select: {
      id: true, kind: true, channel: true, state: true, attempt: true, maxAttempts: true,
      failureClass: true, failureCode: true, updatedAt: true, caseId: true, versionId: true,
      case: { select: { title: true } },
    },
  });
}

/** Nova tentativa para NEEDS_ATTENTION (ganha uma tentativa a mais). */
export async function retryAttentionTask(id: string, actor: Actor, now: Date = new Date()) {
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const t = await tx.contractAutomationTask.findFirst({ where: { id } });
    if (!t) return { ok: false as const, error: "Tarefa não encontrada." };
    if (t.state !== "NEEDS_ATTENTION") return { ok: false as const, error: "Só tarefas em atenção podem ser repetidas." };
    if (t.channel === "AI" && t.versionId) {
      const v = await tx.contractDocumentVersion.findFirst({ where: { id: t.versionId }, select: { status: true, case: { select: { signatureState: true } } } });
      if (!v || v.status === "SUPERSEDED" || v.status === "SIGNED" || (t.kind === "editor" && v.case.signatureState !== "NOT_SENT")) return { ok: false as const, error: "Esta tentativa pertence a uma versão anterior ou protegida. Ela não pode editar o contrato atual; abra a prévia do contrato." };
    }
    if (t.kind === "forms_sync_page") {
      const windowId = /^forms_sync_page:(fsw_[a-f0-9]{24}):\d+$/.exec(t.businessKey)?.[1];
      const w = windowId ? await tx.contractFormSyncWindow.findFirst({ where: { id: windowId }, select: { state: true, formConnection: { select: { connection: { select: { state: true } } } } } }) : null;
      if (w && !["ACTIVE", "INSUFFICIENT_SCOPE"].includes(w.formConnection.connection.state)) return { ok: false as const, error: "Reconecte a conta Google antes de retomar esta sincronização. As respostas já gravadas serão preservadas." };
      if (w && w.state !== "OPEN") return { ok: false as const, error: "Esta janela já foi encerrada. Sincronize o formulário a partir do cursor salvo, na configuração Google." };
    }
    if (t.failureClass === "NOT_IMPLEMENTED" || t.failureClass === "APPROVAL_REQUIRED") {
      return { ok: false as const, error: "Esta operação depende de etapa ainda não disponível — repetir não resolve." };
    }
    await tx.contractAutomationTask.updateMany({
      where: { id, state: "NEEDS_ATTENTION" },
      data: { state: "RETRY_SCHEDULED", availableAt: now, maxAttempts: Math.min(10, Math.max(t.maxAttempts, t.attempt + 1)) },
    });
    await auditTransition(tx, t, "RETRY_SCHEDULED", actor, "MANUAL_RETRY");
    return { ok: true as const };
  });
}

export type ReconciliationDecision = {
  outcome: "HAPPENED" | "DID_NOT_HAPPEN";
  /** O que a pessoa conferiu no provedor: id, link ou protocolo (≥ 3 caracteres). */
  reference: string;
  /** Por que decidiu assim (≥ 10 caracteres). */
  note: string;
};

/**
 * Conciliação HUMANA de efeito externo desconhecido:
 *  · HAPPENED — confirmado no provedor: operação SUCCEEDED, tarefa concluída;
 *  · DID_NOT_HAPPEN — confirmado que não ocorreu: operação FAILED, nova tentativa.
 *
 * Exige referência + justificativa e uma PESSOA identificada (origem UI com
 * actorId). Grava os três na operação (CHECK no banco) e na auditoria.
 * Nunca mexe em estado de documento, assinatura ou aprovação do dossiê, e
 * recusa "aconteceu" para kinds cujo efeito a pessoa não pode atestar
 * (manualHappenedPolicy: envio/assinatura, Drive/Forms conferidos pelo
 * próprio adaptador, etapas futuras).
 */
export async function resolveReconciliation(id: string, d: ReconciliationDecision, actor: Actor, now: Date = new Date()) {
  if (d.outcome !== "HAPPENED" && d.outcome !== "DID_NOT_HAPPEN") return { ok: false as const, error: "Decisão inválida." };
  const reference = (d.reference ?? "").trim().slice(0, 300);
  const note = (d.note ?? "").trim().slice(0, 1000);
  if (reference.length < RECONCILIATION_MIN.reference) {
    return { ok: false as const, error: "Informe a referência conferida no provedor (id, link ou protocolo)." };
  }
  if (note.length < RECONCILIATION_MIN.note) return { ok: false as const, error: "Explique a decisão (mínimo 10 caracteres)." };
  if (actor.origin !== "UI" || !actor.actorId) return { ok: false as const, error: "Conciliação exige uma pessoa identificada." };

  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const t = await tx.contractAutomationTask.findFirst({ where: { id } });
    if (!t) return { ok: false as const, error: "Tarefa não encontrada." };
    if (t.state !== "NEEDS_RECONCILIATION") return { ok: false as const, error: "Tarefa não está em conciliação." };
    if (t.channel !== "OPERATION") return { ok: false as const, error: "Só operações externas são conciliadas." };
    if (d.outcome === "HAPPENED") {
      const pol = manualHappenedPolicy(t.kind);
      if (!pol.allowed) return { ok: false as const, error: pol.reason };
    }
    const ops = await tx.contractProviderOperation.updateMany({
      where: { taskId: id, state: { in: ["UNKNOWN", "IN_FLIGHT"] } },
      data: {
        state: d.outcome === "HAPPENED" ? "SUCCEEDED" : "FAILED",
        lastErrorCode: `RECONCILED_${d.outcome}`,
        reconciliationOutcome: d.outcome,
        reconciliationReference: reference,
        reconciliationNote: note,
        reconciledById: actor.actorId,
        reconciledByLabel: actor.label,
        reconciledAt: now,
      },
    });
    // "Aconteceu" sem operação pendente seria inventar um efeito.
    if (d.outcome === "HAPPENED" && ops.count === 0) {
      return { ok: false as const, error: "Não há operação externa pendente para confirmar." };
    }
    const para = d.outcome === "HAPPENED" ? ("COMPLETED" as const) : ("RETRY_SCHEDULED" as const);
    await tx.contractAutomationTask.updateMany({
      where: { id, state: "NEEDS_RECONCILIATION" },
      data:
        para === "COMPLETED"
          ? { state: para, completedAt: now }
          : { state: para, availableAt: now, maxAttempts: Math.min(10, Math.max(t.maxAttempts, t.attempt + 1)) },
    });
    // Auditoria: só códigos e a referência (que a pessoa digitou para isso); a justificativa fica na operação.
    await auditTransition(tx, t, para, actor, `RECONCILED_${d.outcome}`);
    return { ok: true as const };
  });
}
