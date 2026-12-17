import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { ClicksignError, csCancelDocument, csRequest, loadConnection, type ClicksignConn } from "./http";
import type { SendActor } from "./send";

// Durable reservation: an interrupted request is reconciled by GET, never repeated blindly.
const IN_FLIGHT = "CANCEL_REQUEST_IN_FLIGHT: confira o cancelamento na Clicksign antes de repetir.";
const UNCERTAIN = "CANCEL_REQUEST_UNCERTAIN: cancelamento não confirmado; confira na Clicksign. Não envie novamente.";
const ACTIVE = ["SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION", "PREPARING"] as const;
const TX = { timeout: 15_000, maxWait: 10_000 }; // short local writes; no provider calls under lock
const failure = (error: string) => ({ ok: false as const, error });

async function providerState(conn: ClicksignConn, envelopeId: string, documentId: string) {
  const [env, doc] = await Promise.all([
    csRequest(conn, "GET", `/api/v3/envelopes/${envelopeId}`),
    csRequest(conn, "GET", `/api/v3/envelopes/${envelopeId}/documents/${documentId}`),
  ]);
  const e = env.json.data, d = doc.json.data;
  if (env.unreadable || doc.unreadable || env.json.errors?.length || doc.json.errors?.length ||
      e?.id !== envelopeId || e?.type !== "envelopes" || d?.id !== documentId || d?.type !== "documents" ||
      !["draft", "running", "closed", "canceled"].includes(e?.attributes?.status) ||
      !["draft", "running", "closed", "canceled"].includes(d?.attributes?.status)) {
    throw new Error("CANCEL_LOOKUP_INCONCLUSIVE");
  }
  return { envelope: e.attributes.status as string, document: d.attributes.status as string };
}

export async function cancelEnvelope(envelopeId: string, note: string, actor: SendActor & { canCancel: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canCancel) return failure("Cancelar envelope exige a permissão “Cancelar envelope de assinatura”.");
  const nota = String(note ?? "").trim().slice(0, 500);
  if (nota.length < 10) return failure("Registre o motivo do cancelamento (mínimo 10 caracteres).");
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId } });
  if (!e) return failure("Envelope não encontrado.");
  if (!ACTIVE.some((s) => s === e.state)) return failure("Este envelope não está em andamento.");
  // A missing ID is not proof that creation did not happen. Reconcile the creation first.
  if (!e.externalEnvelopeId || !e.externalDocumentId) return failure("Confira a criação do envelope e do documento na Clicksign antes de cancelar. Nenhum pedido foi enviado.");
  const conn = await loadConnection(e.environment as "sandbox" | "production");
  if (!conn || conn.id !== e.connectionId || conn.ownerId !== e.ownerId) return failure("A conexão Clicksign não corresponde à usada neste envelope.");

  async function confirmed() {
    return prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${e!.caseId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "ContractSignatureEnvelope" WHERE "id" = ${e!.id} FOR UPDATE`;
      const current = await tx.contractSignatureEnvelope.findFirst({ where: { id: e!.id } });
      if (current?.state === "CANCELED") return { ok: true as const, external: true, confirmed: true };
      if (!current || !ACTIVE.some((s) => s === current.state)) return failure("O estado do envelope mudou. Atualize e confira antes de continuar.");
      await tx.contractSignatureEnvelope.update({ where: { id: current.id }, data: { state: "CANCELED", canceledAt: new Date(), attentionReason: null, cancelReason: nota, cancelRequestedByLabel: actor.label, cancelRequestedAt: current.cancelRequestedAt ?? new Date() } });
      const latest = await tx.contractSignatureEnvelope.findFirst({ where: { caseId: current.caseId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
      if (latest?.id === current.id) await tx.contractCase.updateMany({ where: { id: current.caseId, signatureState: { not: "FULLY_SIGNED" } }, data: { signatureState: "CANCELED" } });
      await tx.contractSendAuthorization.updateMany({ where: { id: current.authorizationId, state: "ACTIVE" }, data: { state: "CONSUMED" } });
      await auditUpdate(tx as any, "ContractSignatureEnvelope", current.id, { state: current.state }, { state: "CANCELED" }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: current.caseId, reason: `Cancelamento confirmado na Clicksign: ${nota.slice(0, 150)}` });
      return { ok: true as const, external: true, confirmed: true };
    }, TX);
  }

  let claimed = false;
  let patchCompleted = false;
  try {
    const before = await providerState(conn, e.externalEnvelopeId, e.externalDocumentId);
    if (before.envelope === "closed" || before.document === "closed") return failure("O documento já foi concluído na Clicksign. Ele será preservado; aguarde a atualização dos eventos.");
    if (before.envelope === "canceled" && before.document === "canceled") return await confirmed();
    if (before.document === "canceled") return failure("O documento já está cancelado, mas o envelope contém outra pendência. Confira na Clicksign; nenhum novo pedido foi enviado.");
    if (e.attentionReason?.startsWith("CANCEL_REQUEST_")) return failure(UNCERTAIN);
    claimed = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${e!.caseId} FOR UPDATE`;
      await tx.$queryRaw`SELECT "id" FROM "ContractSignatureEnvelope" WHERE "id" = ${e.id} FOR UPDATE`;
      const current = await tx.contractSignatureEnvelope.findFirst({ where: { id: e.id } });
      if (!current || !ACTIVE.some((s) => s === current.state) || current.attentionReason?.startsWith("CANCEL_REQUEST_")) return false;
      const executing = await tx.contractAutomationTask.findFirst({ where: { caseId: e.caseId, businessKey: { contains: e.id }, state: { in: ["LEASED", "NEEDS_RECONCILIATION"] } }, select: { id: true } });
      if (executing) return false;
      await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { cancelRequestedAt: new Date(), cancelRequestedByLabel: actor.label, cancelReason: nota, attentionReason: IN_FLIGHT } });
      await auditUpdate(tx as any, "ContractSignatureEnvelope", e.id, { cancelRequestedAt: current.cancelRequestedAt }, { cancelRequested: true }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId, reason: `Cancelamento solicitado: ${nota.slice(0, 150)}` });
      return true;
    }, TX);
    if (!claimed) return failure("Há uma operação em andamento ou uma alteração simultânea. Atualize e confira antes de repetir.");
    // Clicksign v3 cancels DOCUMENTS, not envelopes. An envelope closes when all its documents do.
    // https://developers.clicksign.com/reference/editar-documento
    await csCancelDocument(conn, e.externalEnvelopeId, e.externalDocumentId);
    patchCompleted = true;
    const after = await providerState(conn, e.externalEnvelopeId, e.externalDocumentId);
    if (after.envelope === "canceled" && after.document === "canceled") return await confirmed();
    await prisma.contractSignatureEnvelope.updateMany({ where: { id: e.id, attentionReason: IN_FLIGHT }, data: { attentionReason: UNCERTAIN } });
    return failure(UNCERTAIN);
  } catch (err) {
    // Only explicit rejection of the PATCH proves no effect. A later read/commit error does not.
    const rejected = !patchCompleted && err instanceof ClicksignError && [400, 401, 403, 404, 422, 429].includes(err.status);
    if (claimed) await prisma.contractSignatureEnvelope.updateMany({ where: { id: e.id, attentionReason: IN_FLIGHT }, data: { attentionReason: rejected ? "Cancelamento recusado pela Clicksign; confira o documento antes de tentar novamente." : UNCERTAIN } });
    return failure(claimed ? rejected ? "A Clicksign recusou o cancelamento. Confira o estado do documento e tente novamente após resolver a pendência." : UNCERTAIN : "Não foi possível conferir o documento na Clicksign. Nenhum pedido de cancelamento foi enviado.");
  }
}
