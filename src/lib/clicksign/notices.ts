import { signatureProductionBlockers } from "./environment";
import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import type { Db } from "@/lib/contract-automation/engine";
import { ClicksignError, csRequest, loadConnection, type ClicksignEnv } from "./http";
import { readInviteAnswer } from "./invite-core";
import type { SendPlan } from "./plan";

/**
 * CONVITES, LEMBRETES E AVISOS DE CONCLUSÃO (complemento da Etapa 7).
 *
 * A documentação v3 não diz se ATIVAR o envelope já dispara o convite de
 * assinatura. Para não mandar convite em dobro nem deixar de mandar:
 *  · CLICKSIGN_INITIAL_INVITE="activation" → a ativação manda o convite
 *    (nenhuma notificação separada);
 *  · CLICKSIGN_INITIAL_INVITE="notify" → depois de ativar, UMA chamada a
 *    /notifications manda o convite;
 *  · sem valor → NÃO VERIFICADO: só no sandbox. A ativação NÃO registra
 *    convite (23/10/2026: o marcador antigo "ACTIVATION/UNVERIFIED" parecia
 *    prova de solicitação e não era) — o envelope fica em INVITE_PENDING e a
 *    solicitação inicial é pedida por uma pessoa (invite-recovery.ts), uma
 *    vez, pela fila. Produção não é habilitada com o comportamento não
 *    verificado (productionBlockers).
 * Cada aviso é registrado SEPARADAMENTE (convite inicial, lembrete, aviso de
 * conclusão), com a origem. Nenhum é marcado "entregue": a API não dá prova
 * de entrega. Só existe "aceito pelo provedor" e, opcionalmente, a
 * observação humana na caixa de teste — rotulada como tal.
 */

export type InviteMode = "ACTIVATION" | "NOTIFY" | "UNVERIFIED";
export function initialInviteMode(env: Record<string, string | undefined> = process.env): InviteMode {
  const v = (env.CLICKSIGN_INITIAL_INVITE ?? "").trim().toLowerCase();
  return v === "activation" ? "ACTIVATION" : v === "notify" ? "NOTIFY" : "UNVERIFIED";
}

/** Pendências técnicas; não representa aprovação humana de lançamento. */
export function productionBlockers(env: Record<string, string | undefined> = process.env): string[] {
  return signatureProductionBlockers(env);
}

export const NOTICE_KIND = { INITIAL_INVITE: "Convite inicial", REMINDER: "Lembrete", COMPLETION: "Aviso de conclusão" } as const;
export const NOTICE_ORIGIN = { ACTIVATION: "ativação do envelope", NOTIFY_ENDPOINT: "pedido de notificação", PROVIDER_AUTOMATIC: "automático do provedor" } as const;
export const NOTICE_STATUS = {
  PROVIDER_ACCEPTED: "aceito pelo provedor (sem prova de entrega)",
  UNVERIFIED: "não verificado",
  UNCERTAIN: "incerto (sem resposta)",
  FAILED: "recusado pelo provedor",
  NOT_SENT: "não enviado",
} as const;

type NoticeIn = { ownerId: string; envelopeId: string; kind: keyof typeof NOTICE_KIND; origin: keyof typeof NOTICE_ORIGIN; status: keyof typeof NOTICE_STATUS; recipient?: string | null; providerRef?: string | null; note?: string | null; requestedByLabel?: string | null };

export async function recordNotice(db: Db, n: NoticeIn) {
  await db.contractSignatureNotice.create({ data: { ...n, recipient: n.recipient ?? null, providerRef: n.providerRef ?? null, note: n.note?.slice(0, 500) ?? null, requestedByLabel: n.requestedByLabel ?? null } });
}

/**
 * Convite inicial pela ativação — SÓ no modo ACTIVATION (verificado). Único por envelope (índice parcial).
 * Nos modos NOTIFY e UNVERIFIED nada é registrado aqui: a solicitação é um pedido próprio (runNotify).
 */
export async function recordActivationInvite(db: Db, e: { id: string; ownerId: string }, mode: InviteMode) {
  if (mode !== "ACTIVATION") return;
  await db.contractSignatureNotice.createMany({
    data: [{
      ownerId: e.ownerId, envelopeId: e.id, kind: "INITIAL_INVITE", origin: "ACTIVATION", status: "PROVIDER_ACCEPTED",
      note: "Convite enviado pela ativação (comportamento verificado no sandbox).",
    }],
    skipDuplicates: true,
  });
}

/** Avisos de conclusão: o provedor manda (communicate_events.document_signed); sem prova de entrega. */
export async function recordCompletionNotices(db: Db, e: { id: string; ownerId: string }, emails: string[]) {
  await db.contractSignatureNotice.createMany({
    data: emails.map((r) => ({ ownerId: e.ownerId, envelopeId: e.id, kind: "COMPLETION", origin: "PROVIDER_AUTOMATIC", status: "UNVERIFIED", recipient: r, note: "Enviado pelo Clicksign ao concluir (document_signed por e-mail), conforme o plano. A API não confirma entrega." })),
  });
}

/** Lembrete manual (POST /notifications). Limite do provedor: 1 por minuto por endpoint. */
export async function sendReminder(envelopeId: string, actor: { id: string | null; label: string; origin: string; canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return { ok: false as const, error: "Lembrete é ação de uma pessoa com a permissão “Autorizar envio para assinatura”." };
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { authorization: true } });
  if (!e?.externalEnvelopeId) return { ok: false as const, error: "Envelope não encontrado no Clicksign." };
  if (!["SENT", "PARTIALLY_SIGNED"].includes(e.state)) return { ok: false as const, error: "Lembrete só para envelope enviado e ainda não concluído." };
  if (e.authorization.state !== "ACTIVE") return { ok: false as const, error: "A autorização de envio não está mais vigente (contrato alterado ou aprovação revogada): não lembre os signatários deste documento." };
  // Lembrete usa o MESMO endpoint da solicitação: sem convite inicial aceito, seria um convite inicial disfarçado.
  if (e.cancelRequestedAt) return { ok: false as const, error: "Cancelamento solicitado: lembretes estão bloqueados." };
  const convite = await prisma.contractSignatureNotice.findFirst({ where: { envelopeId, kind: "INITIAL_INVITE" } });
  if (convite?.status !== "PROVIDER_ACCEPTED") return { ok: false as const, error: "A solicitação inicial de assinatura ainda não foi aceita pelo Clicksign: lembrete não substitui o convite inicial. Use a solicitação inicial na etapa Assinatura." };
  const conn = await loadConnection(e.environment as ClicksignEnv);
  if (!conn || conn.id !== e.connectionId || conn.ownerId !== e.ownerId) return { ok: false as const, error: "A conexão Clicksign não corresponde à usada neste envelope." };
  const reservation = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${e.caseId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "ContractSignatureEnvelope" WHERE "id" = ${e.id} FOR UPDATE`;
    const current = await tx.contractSignatureEnvelope.findUniqueOrThrow({ where: { id: e.id }, include: { authorization: true, signers: true } });
    const approval = await tx.contractApproval.findFirst({ where: { id: current.authorization.approvalId, state: "ACTIVE", versionId: current.versionId } });
    if (!["SENT", "PARTIALLY_SIGNED"].includes(current.state) || current.cancelRequestedAt || current.authorization.state !== "ACTIVE" || !approval) return { error: "O contrato mudou ou a autorização não está mais vigente. Atualize antes de continuar." };
    const uncertain = await tx.contractSignatureNotice.findFirst({ where: { envelopeId, kind: "REMINDER", status: "UNCERTAIN" } });
    if (uncertain) return { error: "Existe um lembrete com resultado incerto. Confira na Clicksign e com os signatários; não repita o envio." };
    const last = await tx.contractSignatureNotice.findFirst({ where: { envelopeId, origin: "NOTIFY_ENDPOINT" }, orderBy: { createdAt: "desc" } });
    if (last && Date.now() - last.createdAt.getTime() < 60_000) return { error: "O Clicksign aceita uma notificação por minuto: aguarde." };
    if (!current.signers.length || current.signers.some((s) => !s.externalSignerId)) return { error: "Cadastro dos signatários incompleto. Confira antes de enviar lembrete." };
    const notice = await tx.contractSignatureNotice.create({ data: { ownerId: e.ownerId, envelopeId, kind: "REMINDER", origin: "NOTIFY_ENDPOINT", status: "UNCERTAIN", requestedByLabel: actor.label, note: "REMINDER_REQUEST_IN_FLIGHT" } });
    return { notice, signerIds: current.signers.map((s) => s.externalSignerId!), plan: current.authorization.plan as unknown as SendPlan };
  }, { timeout: 15_000, maxWait: 10_000 });
  if ("error" in reservation) return { ok: false as const, error: reservation.error! };
  let answered = false;
  try {
    const r = await csRequest(conn, "POST", `/api/v3/envelopes/${e.externalEnvelopeId}/notifications`, { data: { type: "notifications", attributes: { message: reservation.plan.message.slice(0, 2000) } } });
    answered = true;
    const answer = readInviteAnswer(r, reservation.signerIds);
    if (answer.kind !== "ALL") {
      await prisma.contractSignatureNotice.update({ where: { id: reservation.notice.id }, data: { note: answer.kind === "PARTIAL" ? "REMINDER_PARTIAL: confira os destinatários na Clicksign; não repita o pedido geral." : `REMINDER_INCOMPLETE:${answer.reason}` } });
      return { ok: false as const, error: "O pedido não foi confirmado para todos. Confira na Clicksign e com os signatários; não repita o envio." };
    }
    await prisma.$transaction(async (tx) => {
      await tx.contractSignatureNotice.update({ where: { id: reservation.notice.id }, data: { status: "PROVIDER_ACCEPTED", providerRef: answer.ref, note: null } });
      await auditEvent(tx as any, "ContractSignatureEnvelope", e.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId, reason: "CLICKSIGN_REMINDER_REQUESTED" });
    }, { timeout: 15_000, maxWait: 10_000 });
    return { ok: true as const };
  } catch (err) {
    const rejected = !answered && err instanceof ClicksignError && [400, 401, 403, 404, 422, 429].includes(err.status);
    await prisma.contractSignatureNotice.update({ where: { id: reservation.notice.id }, data: { status: rejected ? "FAILED" : "UNCERTAIN", note: err instanceof ClicksignError ? err.code : "REMINDER_OUTCOME_UNKNOWN" } });
    return { ok: false as const, error: rejected ? "A Clicksign recusou o lembrete. Confira a pendência antes de tentar novamente." : "O lembrete pode ou não ter saído. Confira na Clicksign e com os signatários; não repita o envio." };
  }
}

/** Observação HUMANA (caixa de teste do sandbox): registra, não vira prova do provedor. */
export async function recordNoticeObservation(noticeId: string, note: string, actor: { id: string | null; label: string; origin: string }) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Observação de uma pessoa na tela." };
  const nota = String(note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Descreva o que foi observado (mínimo 10 caracteres)." };
  const n = await prisma.contractSignatureNotice.findFirst({ where: { id: noticeId }, include: { envelope: { select: { environment: true } } } });
  if (!n) return { ok: false as const, error: "Aviso não encontrado." };
  if (n.envelope.environment !== "sandbox") return { ok: false as const, error: "Observação de recebimento só para caixas de teste do sandbox." };
  await prisma.contractSignatureNotice.update({ where: { id: n.id }, data: { observedAt: new Date(), observedByLabel: actor.label, observedNote: nota.slice(0, 500) } });
  return { ok: true as const };
}
