import { prisma } from "@/lib/prisma";
import { deriveInviteSituation, readInviteCheckpoint } from "./invite-core";
import { csKey } from "./send";
import { deriveSendResult, type SendResult, type SendSnapshot } from "./send-result-core";

/**
 * Leitura do resultado do envio (04/11/2026): SÓ LEITURA, escopada pelo dono (extensão do Prisma).
 * Envelope de outro dossiê ou de outro dono → null (a rota responde 404). Nada é enfileirado,
 * retomado, reenviado ou conciliado aqui — isso continua nas ações explícitas da aba Assinatura.
 */
export async function loadSendResult(caseId: string, envelopeId: string, perm: { canViewPdf: boolean; canSend: boolean }): Promise<SendResult | null> {
  const e = await prisma.contractSignatureEnvelope.findFirst({
    where: { id: envelopeId, caseId },
    include: {
      signers: { orderBy: [{ groupOrder: "asc" }, { createdAt: "asc" }] },
      notices: { where: { kind: "INITIAL_INVITE" }, orderBy: { createdAt: "asc" }, select: { kind: true, origin: true, status: true, providerRef: true, observedAt: true } },
      // Correção AUDITADA aplicada (nome): a tela mostra o nome vigente; antes/depois continuam no histórico.
      signerCorrections: { where: { field: "name", appliedAt: { not: null }, revokedAt: null }, orderBy: { appliedAt: "asc" }, select: { signerId: true, afterValue: true } },
      case: { select: { title: true, client: { select: { name: true } } } },
    },
  });
  if (!e) return null;
  const [v, tasks, op] = await Promise.all([
    prisma.contractDocumentVersion.findFirst({ where: { id: e.versionId, caseId }, select: { id: true, versionNumber: true, templateVersion: { select: { template: { select: { name: true } } } } } }),
    prisma.contractAutomationTask.findMany({ where: { kind: { startsWith: "clicksign_" }, businessKey: { contains: e.id } }, orderBy: { createdAt: "asc" }, select: { kind: true, businessKey: true, state: true, failureClass: true, failureCode: true } }),
    prisma.contractProviderOperation.findFirst({ where: { operationType: "clicksign_notify", businessKey: csKey.notify(e.id) }, select: { state: true, checkpoint: true } }),
  ]);
  const notify = tasks.find((t) => t.kind === "clicksign_notify" && t.businessKey === csKey.notify(e.id)) ?? null;
  const corrigido = new Map(e.signerCorrections.map((c) => [c.signerId, c.afterValue])); // a última aplicada prevalece
  const aviso = e.notices[0] ?? null;
  const snapshot: SendSnapshot = {
    envelope: e,
    caseId, versionId: e.versionId, versionNumber: v?.versionNumber ?? 0, client: e.case.client?.name ?? null, caseTitle: e.case.title,
    template: v?.templateVersion?.template.name ?? null,
    signers: e.signers.map((x) => ({ ...x, correctedName: corrigido.get(x.id) ?? null })),
    invite: deriveInviteSituation(e, notify, op),
    inviteNotice: aviso ? { origin: aviso.origin, status: aviso.status } : null,
    inviteAccepted: readInviteCheckpoint(op?.checkpoint).accepted,
    notifyActive: !!notify && ["PENDING", "LEASED", "RETRY_SCHEDULED", "WAITING_EXTERNAL"].includes(notify.state),
    inviteObservedAt: e.notices.find((n) => n.observedAt)?.observedAt ?? null,
    tasks,
  };
  return deriveSendResult(snapshot, perm);
}
