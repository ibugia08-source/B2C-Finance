import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import { enqueueTasks, type Db } from "@/lib/contract-automation/engine";
import { ClicksignError, loadConnection, type ClicksignEnv } from "./http";
import { recipientAllowed, sandboxRecipients } from "./plan";
import { authorizationFailure, checkAuthorization, csKey, type SendActor } from "./send";
import { isActivationMarker, deriveInviteSituation, type InviteSituation, type InviteRecoveryInput } from "./invite-core";
import { envelopeStatus, findSigners } from "./steps";

/**
 * SOLICITAÇÃO INICIAL PENDENTE — recuperação explícita, só no sandbox (23/10/2026).
 *
 * Incidente: no modo não verificado a ativação concluía o envio (DONE) e
 * gravava INITIAL_INVITE/ACTIVATION/UNVERIFIED sem chamar o provedor; o
 * passo de notificação pulava qualquer INITIAL_INVITE. Resultado: envelope
 * `running` sem solicitação explícita pelo Finance.
 *
 * A recuperação é um consentimento humano específico: "peça UMA vez a
 * solicitação inicial deste envelope". Ela NÃO chama o provedor para enviar:
 * grava a autorização na tarefa clicksign_notify (única por envelope) e a
 * fila executa com a operação durável (sem repetição cega; incerto →
 * conciliação). Sequência, como na correção do signatário:
 *  1. fora da transação: pessoa com permissão de envio, na tela, com nota;
 *     sandbox; conexão/conta do envio; autorização, aprovação, versão, PDF,
 *     plano e signatários (checkAuthorization); destinatários de teste; C47;
 *     envelope SENT/ativado, sem `notifiedAt`, sem assinatura; histórico SEM
 *     pedido aceito ou incerto (convite, lembrete, tarefa ou operação de
 *     notificação); ativação conciliada; na Clicksign: envelope `running` e
 *     cada signatário cadastrado uma vez com o ID gravado. Incerteza → nada
 *     é gravado;
 *  2. dentro: trava do dossiê e, DEPOIS, revalidação numa consulta; enfileira
 *     a tarefa com a autorização e audita.
 * `notifiedAt` nulo ou caixa de entrada vazia NÃO provam que nada saiu — por
 * isso qualquer indício de pedido anterior bloqueia e pede conciliação.
 */

export const INVITE_RECOVERY_TX = { timeout: 20_000, maxWait: 10_000 };

export type { InviteSituation } from "./invite-core";

type Envelope = Prisma.ContractSignatureEnvelopeGetPayload<{ include: { signers: true; authorization: true; notices: true } }>;

/** Situação da solicitação inicial a partir do registro, da tarefa e da operação (nunca só de `notifiedAt`). */
async function situacao(e: Envelope) {
  const convite = e.notices.find((n) => n.kind === "INITIAL_INVITE") ?? null;
  const lembretes = e.notices.filter((n) => n.kind === "REMINDER" && n.origin === "NOTIFY_ENDPOINT" && ["PROVIDER_ACCEPTED", "UNCERTAIN"].includes(n.status));
  const [tarefa, op, ativacao] = await Promise.all([
    prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_notify", businessKey: csKey.notify(e.id) }, select: { id: true, state: true, failureCode: true } }),
    prisma.contractProviderOperation.findFirst({ where: { operationType: "clicksign_notify", businessKey: csKey.notify(e.id) }, select: { state: true, checkpoint: true, lastErrorCode: true } }),
    prisma.contractProviderOperation.findFirst({ where: { operationType: "clicksign_activate", businessKey: csKey.activate(e.id) }, select: { state: true } }),
  ]);
  const s = deriveInviteSituation(e, tarefa, op);
  return { s, convite, lembretes, tarefa, op, ativacao };
}

const ROTULO: Record<InviteSituation, string> = {
  NOT_ACTIVATED: "envelope ainda não ativado",
  PENDING: "envelope ativado; solicitação inicial PENDENTE (nenhum pedido feito pelo Finance)",
  MARKER_ONLY: "envelope ativado; só há o marcador da ativação “não verificado” — NÃO é prova de solicitação (nenhum pedido feito pelo Finance)",
  QUEUED: "solicitação inicial autorizada, na fila",
  ACCEPTED: "solicitação inicial aceita pelo provedor (sem prova de entrega)",
  PARTIAL: "solicitação aceita só para parte dos signatários; os demais serão pedidos de novo, um a um",
  UNCERTAIN: "solicitação INCERTA (o pedido pode ter saído): conciliação, sem reenvio",
  FAILED: "solicitação recusada ou parada: confira o passo",
};

/** O que bloqueia a recuperação (vazio = pode pedir). */
function bloqueios(e: Envelope, x: Awaited<ReturnType<typeof situacao>>): string[] {
  const b: string[] = [];
  if (e.environment !== "sandbox") b.push("A recuperação só existe no sandbox.");
  if (e.state !== "SENT" || !e.activatedAt || e.canceledAt || e.closedEventAt || e.completedAt) b.push("O envelope precisa estar ativado e em andamento (Enviado), sem cancelamento ou encerramento.");
  if (e.notifiedAt) b.push("O envelope já tem solicitação registrada.");
  if (e.signers.some((s) => s.state !== "PENDING" || s.signedAt || s.refusedAt)) b.push("Algum signatário já assinou ou recusou.");
  if (e.signers.some((s) => !s.externalSignerId || !s.qualificationRequirementId || !s.authRequirementId)) b.push("Há signatário sem cadastro ou requisitos no provedor.");
  if (!["PENDING", "MARKER_ONLY"].includes(x.s)) b.push(`Situação atual: ${ROTULO[x.s]}.`);
  if (x.lembretes.length) b.push("Há lembrete pedido ao provedor (aceito ou incerto): um pedido de notificação já pode ter saído — concilie antes.");
  if (x.tarefa || x.op) b.push("Já existe passo/operação de notificação para este envelope: concilie por ele, não por aqui.");
  if (x.ativacao && x.ativacao.state !== "SUCCEEDED") b.push("A ativação não está conciliada.");
  return b;
}

/** Leitura para a tela (sem chamada ao provedor). */
export async function initialInvitePreview(envelopeId: string) {
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { signers: { orderBy: { createdAt: "asc" } }, authorization: true, notices: true } });
  if (!e) return null;
  const x = await situacao(e);
  return {
    situation: x.s, label: ROTULO[x.s], planHash: e.authorization.planHash, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId,
    markerNoticeId: x.convite && isActivationMarker(x.convite) ? x.convite.id : null,
    markerObservation: x.convite?.observedAt ? { at: x.convite.observedAt.toISOString(), by: x.convite.observedByLabel, note: x.convite.observedNote } : null,
    recipients: e.signers.map((s) => s.email),
    blockers: bloqueios(e, x),
  };
}

export type InviteRecoveryRequest = { envelopeId: string; expectedPlanHash: string; expectedExternalEnvelopeId: string; expectedMarkerNoticeId: string | null; consent: boolean; note: string };
type Recusa = { ok: false; status: number; code: string; error: string };
const recusa = (status: number, code: string, error: string): Recusa => ({ ok: false, status, code, error });

export async function authorizeInitialInviteRequest(caseId: string, input: InviteRecoveryRequest, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return recusa(403, "FORBIDDEN", "Pedir a solicitação inicial é ato de uma pessoa com a permissão “Autorizar envio para assinatura”, na tela.");
  if (input?.consent !== true) return recusa(422, "CONSENT_REQUIRED", "Marque a confirmação: pedir a solicitação inicial é um novo consentimento para este envelope.");
  const nota = String(input.note ?? "").trim();
  if (nota.length < 10) return recusa(422, "NOTE_REQUIRED", "Registre o que foi conferido (mínimo 10 caracteres).");

  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: String(input.envelopeId), caseId }, include: { signers: { orderBy: { createdAt: "asc" } }, authorization: true, notices: true } });
  if (!e) return recusa(404, "NOT_FOUND", "Envelope não encontrado.");
  if (e.authorization.planHash !== input.expectedPlanHash || e.externalEnvelopeId !== input.expectedExternalEnvelopeId) return recusa(409, "STALE_VIEW", "O envio mudou desde que a tela foi aberta. Atualize antes de pedir.");
  const x = await situacao(e);
  const marcadorId = x.convite && isActivationMarker(x.convite) ? x.convite.id : null;
  if (marcadorId !== (input.expectedMarkerNoticeId ?? null)) return recusa(409, "STALE_VIEW", "O registro do convite mudou desde que a tela foi aberta. Atualize.");
  const b = bloqueios(e, x);
  if (b.length) return recusa(409, "INVITE_RECOVERY_BLOCKED", b.join(" "));
  const ok = await checkAuthorization(e.id);
  if (!ok.ok) return recusa(422, ok.code, ok.message);
  const permitidos = sandboxRecipients();
  const fora = e.signers.filter((s) => !recipientAllowed(s.email, permitidos));
  if (fora.length) return recusa(422, "RECIPIENT_NOT_ALLOWED", `${fora.map((s) => s.email).join(", ")} não é endereço de teste configurado para o sandbox.`);
  const { automationEnabled, AUTOMATION_FLAG } = await import("@/lib/contract-automation/engine");
  const desligada = recusa(423, "AUTOMATION_DISABLED", "Automação de contratos desligada: nada é pedido ao provedor.");
  if (!(await automationEnabled(e.ownerId))) return desligada;

  // Conferência na Clicksign (só leitura). Qualquer incerteza → nada é gravado.
  const conn = await loadConnection(e.environment as ClicksignEnv);
  if (!conn || conn.id !== e.connectionId || conn.environment !== e.environment) return recusa(422, "CLICKSIGN_NOT_CONNECTED", "A conexão atual não é a que criou este envio (conta/ambiente): nada foi gravado.");
  const conferido: Record<string, unknown> = { checkedAt: new Date().toISOString() };
  try {
    const status = await envelopeStatus(conn, e.externalEnvelopeId!);
    if (status !== "running") return recusa(409, "PROVIDER_ENVELOPE_NOT_RUNNING", `Na Clicksign o envelope está "${status || "desconhecido"}", não em andamento (running): nada foi gravado.`);
    conferido.envelope = status;
    for (const s of e.signers) {
      const l = await findSigners(conn, e.externalEnvelopeId!, s.email);
      if (!l.ok) return recusa(503, "PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE", `A lista de signatários veio incompleta ou inesperada (${l.reason}): nada foi gravado.`);
      if (l.signers.length !== 1 || l.signers[0].id !== s.externalSignerId) return recusa(409, "PROVIDER_SIGNERS_MISMATCH", `Na Clicksign, ${s.email} não aparece exatamente uma vez com o cadastro gravado: concilie antes. Nada foi gravado.`);
    }
    conferido.signers = e.signers.length;
  } catch (err) {
    return recusa(503, "PROVIDER_CHECK_INCONCLUSIVE", `Não foi possível conferir o envelope na Clicksign agora (${err instanceof ClicksignError ? err.code : "CLICKSIGN_EXCEPTION"}): nada foi gravado.`);
  }

  const entrada: InviteRecoveryInput & { providerCheck: Record<string, unknown> } = {
    markerNoticeId: marcadorId, authorizedById: actor.id, authorizedByLabel: actor.label, authorizedAt: new Date().toISOString(),
    signerIds: e.signers.map((s) => s.externalSignerId!), note: nota.slice(0, 500), providerCheck: conferido,
  };
  const inicio = Date.now();
  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const [trava] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContractCase" WHERE "id" = ${e.caseId} AND "ownerId" = ${e.ownerId} FOR UPDATE`;
      if (!trava) return recusa(404, "NOT_FOUND", "Dossiê não encontrado.");
      const [r] = await tx.$queryRaw<{ aprovacao: string | null; autorizacao: string | null; planHash: string | null; envState: string | null; activatedAt: Date | null; notifiedAt: Date | null; canceledAt: Date | null; closedEventAt: Date | null; extEnv: string | null; convites: string[] | null; pedidos: number; tarefas: number; operacoes: number; automacao: boolean | null }[]>`
        SELECT
          (SELECT ap."state"::text FROM "ContractApproval" ap WHERE ap."id" = ${e.authorization.approvalId} AND ap."ownerId" = ${e.ownerId}) AS "aprovacao",
          a."state"::text AS "autorizacao", a."planHash",
          x."state"::text AS "envState", x."activatedAt", x."notifiedAt", x."canceledAt", x."closedEventAt", x."externalEnvelopeId" AS "extEnv",
          (SELECT array_agg(n."id" || ':' || n."origin" || ':' || n."status" || ':' || coalesce(n."providerRef", '')) FROM "ContractSignatureNotice" n WHERE n."envelopeId" = x."id" AND n."kind" = 'INITIAL_INVITE') AS "convites",
          (SELECT count(*)::int FROM "ContractSignatureNotice" n WHERE n."envelopeId" = x."id" AND n."kind" = 'REMINDER' AND n."status" IN ('PROVIDER_ACCEPTED', 'UNCERTAIN')) AS "pedidos",
          (SELECT count(*)::int FROM "ContractAutomationTask" t WHERE t."kind" = 'clicksign_notify' AND t."businessKey" = ${csKey.notify(e.id)}) AS "tarefas",
          (SELECT count(*)::int FROM "ContractProviderOperation" o WHERE o."operationType" = 'clicksign_notify' AND o."businessKey" = ${csKey.notify(e.id)}) AS "operacoes",
          (SELECT f."enabled" FROM "Workspace" w JOIN "FeatureFlag" f ON f."workspaceId" = w."id" AND f."key" = ${AUTOMATION_FLAG} WHERE w."ownerId" = ${e.ownerId}) AS "automacao"
        FROM "ContractSignatureEnvelope" x
        JOIN "ContractSendAuthorization" a ON a."id" = x."authorizationId"
        WHERE x."id" = ${e.id} AND x."ownerId" = ${e.ownerId}`;
      if (!r) return recusa(404, "NOT_FOUND", "Envelope não encontrado.");
      if (r.aprovacao !== "ACTIVE") return recusa(422, "APPROVAL_REVOKED", "A aprovação documental desta versão não está vigente.");
      if (r.autorizacao !== "ACTIVE" || r.planHash !== e.authorization.planHash) return recusa(422, "AUTHORIZATION_NOT_ACTIVE", "A autorização de envio original não está vigente.");
      if (r.automacao !== true) return desligada;
      if (r.envState !== "SENT" || !r.activatedAt || r.notifiedAt || r.canceledAt || r.closedEventAt || r.extEnv !== e.externalEnvelopeId) return recusa(409, "STALE_VIEW", "O envelope mudou enquanto o pedido era registrado. Atualize.");
      const esperado = marcadorId ? [`${marcadorId}:ACTIVATION:UNVERIFIED:`] : null;
      if (JSON.stringify(r.convites) !== JSON.stringify(esperado)) return recusa(409, "STALE_VIEW", "O registro do convite inicial mudou enquanto o pedido era registrado. Atualize.");
      if (r.pedidos > 0 || r.tarefas > 0 || r.operacoes > 0) return recusa(409, "INVITE_ALREADY_REQUESTED", "Já existe pedido de notificação para este envelope: nada foi gravado.");

      const n = await enqueueTasks(tx, [{ ownerId: e.ownerId, channel: "OPERATION", kind: "clicksign_notify", caseId: e.caseId, versionId: e.versionId, businessKey: csKey.notify(e.id), input: { initialInviteRecovery: entrada } as Prisma.InputJsonValue }]);
      if (n !== 1) throw Object.assign(new Error("tarefa de notificação já existe"), { code: "P2034" });
      await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { step: "NOTIFY", attentionReason: `Solicitação inicial autorizada por ${actor.label}: um único pedido de notificação, pela fila, no MESMO envelope. Aceite do provedor não prova entrega.` } });
      await auditEvent(tx as any, "ContractSignatureEnvelope", e.id, "CREATE", {
        origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId,
        reason: `CLICKSIGN_INITIAL_INVITE_RECOVERY_AUTHORIZED: envelope ${e.marker}; ${e.signers.map((s) => s.email).join(", ")}; ${marcadorId ? `marcador ${marcadorId} (sem chamada)` : "sem marcador"}; nota: ${nota.slice(0, 200)}`,
      });
      return { ok: true as const, envelopeId: e.id };
    }, INVITE_RECOVERY_TX);
  } catch (err) {
    const f = authorizationFailure(err, { caseId, ms: Date.now() - inicio });
    return { ...f, error: f.code === "SEND_AUTH_DB_TIMEOUT" ? "O banco demorou demais e o pedido NÃO foi registrado: nada foi enviado. Tente de novo." : f.code === "SEND_AUTH_CONFLICT" ? "Outro pedido para este envelope aconteceu ao mesmo tempo. Atualize e confira antes de tentar de novo." : "Não foi possível confirmar se o pedido foi registrado. Atualize a página e confira a aba Assinatura antes de tentar de novo." };
  }
}
