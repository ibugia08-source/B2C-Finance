"use server";
import { contractDriveArchiveEnabled, driveDisabled } from "@/lib/contract-integrations/drive-policy";
import { revalidatePath } from "next/cache";
import { NO_PERMISSION, tryPermission } from "@/lib/auth/viewer";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { authorizeSignerCorrection, type CorrectionInput } from "@/lib/clicksign/signer-correction";
import { authorizeInitialInviteRequest, type InviteRecoveryRequest } from "@/lib/clicksign/invite-recovery";
import { advanceEnvelope, authorizationFailure, authorizeSend, cancelEnvelope, confirmCreateDidNotHappen, disconnectClicksign, prepareWebhookUrl, saveConnection, saveSignatureSettings, skipNotifyStep, verifyCreateEnvelope } from "@/lib/clicksign/send";
import { queueAutoArchive, retryCollect } from "@/lib/clicksign/events";
import { recordNoticeObservation, sendReminder } from "@/lib/clicksign/notices";
import type { SendPlan } from "@/lib/clicksign/plan";
import { resolveReconciliation } from "@/lib/contract-automation/attention";
import { recordCoverageReview } from "@/lib/contract-review/approval";
import { upgradeToCurrentTemplate } from "@/lib/contract-review/changes";

/**
 * Ações de tela da Etapa 7 (Clicksign) e das correções da Etapa 6.
 *  · conexão/padrões: `integracoes.gerenciar`;
 *  · autorizar envio e conciliar: `contratos.enviar` (sensível, nenhum papel padrão);
 *  · cancelar envelope: `contratos.cancelar_assinatura` (sensível);
 *  · revisão complementar, atualizar modelo, importar DOCX: `contratos.editar`.
 * Nenhuma ação devolve token ou segredo. Chat, agentes e n8n não chamam nada daqui.
 */

type R = { ok: true; [k: string]: unknown } | { ok: false; error: string; [k: string]: unknown };
const TELA = "/configuracoes/integracoes/clicksign";
const dossie = (caseId: string) => revalidatePath(`/contratos/dossies/${caseId}`);
const dono = (v: { id: string; workspaceOwnerId: string | null }) => v.workspaceOwnerId ?? v.id;

// ----- Conexão e padrões --------------------------------------------------

export async function saveClicksignConnectionAction(input: { environment: string; token: string; webhookSecret: string; accountKey?: string }): Promise<R> {
  const v = await tryPermission("integracoes.gerenciar");
  if (!v) return NO_PERMISSION;
  return conexaoSegura("conectar", async () => {
    const r = await saveConnection({ environment: String(input?.environment ?? ""), token: String(input?.token ?? ""), webhookSecret: String(input?.webhookSecret ?? ""), accountKey: input?.accountKey ?? null }, { id: v.id, label: v.email, origin: "UI", ownerId: dono(v) });
    if (r.ok) revalidatePath(TELA);
    return r;
  });
}

/**
 * Exceção na conexão (banco, cifragem, rede): o resultado é INCERTO — pode ter gravado ou não.
 * A tela recebe só uma orientação, nunca a mensagem do banco ou qualquer credencial; nada é repetido.
 */
async function conexaoSegura(acao: string, fn: () => Promise<R>): Promise<R> {
  try {
    return await fn();
  } catch (e) {
    const { safeErrorCode } = await import("@/lib/contract-automation/operations");
    console.error(`[clicksign/${acao}] resultado incerto (code=${safeErrorCode(e)})`);
    return { ok: false, uncertain: true, error: "Não foi possível confirmar o resultado agora. Atualize a página e confira a conexão antes de tentar de novo." };
  }
}

/** Passo 1: URL própria e estável do webhook, antes do segredo (que a Clicksign gera depois do cadastro). */
export async function prepareClicksignWebhookAction(environment: string): Promise<R> {
  const v = await tryPermission("integracoes.gerenciar");
  if (!v) return NO_PERMISSION;
  return conexaoSegura("preparar", async () => {
    const r = await prepareWebhookUrl(String(environment ?? ""), { id: v.id, label: v.email, origin: "UI", ownerId: dono(v) });
    if (r.ok) revalidatePath(TELA);
    return r;
  });
}

export async function disconnectClicksignAction(environment: string): Promise<R> {
  const v = await tryPermission("integracoes.gerenciar");
  if (!v) return NO_PERMISSION;
  return conexaoSegura("desconectar", async () => {
    const r = await disconnectClicksign(String(environment), { id: v.id, label: v.email, origin: "UI" });
    if (r.ok) revalidatePath(TELA);
    return r;
  });
}

export async function saveSignatureSettingsAction(input: { providerSignerName: string; providerSignerEmail: string; providerSignerRole: string; defaultSubject: string; defaultMessage: string; defaultDeadlineDays: number; remindInterval: number | null }): Promise<R> {
  const v = await tryPermission("integracoes.gerenciar");
  if (!v) return NO_PERMISSION;
  const r = await saveSignatureSettings(input, { id: v.id, label: v.email, origin: "UI", ownerId: dono(v) });
  if (r.ok) revalidatePath(TELA);
  return r;
}

// ----- Envio ---------------------------------------------------------------

/** Autoriza o plano inteiro e já executa os passos (sem confirmação por passo). */
export async function authorizeSendAction(caseId: string, input: { versionId: string; expectedPdfSha256: string; plan: SendPlan }): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  let r: Awaited<ReturnType<typeof authorizeSend>>;
  try {
    r = await authorizeSend(String(caseId), { versionId: String(input?.versionId), expectedPdfSha256: String(input?.expectedPdfSha256 ?? ""), plan: input?.plan }, { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  } catch (e) {
    // Falha antes/fora do registro (leituras prévias, PDF, conexão): resultado incerto → conferir antes de repetir.
    r = authorizationFailure(e, { caseId: String(caseId), ms: 0 });
  }
  if (!r.ok) {
    dossie(caseId);
    return { ok: false, error: r.error, ...("code" in r ? { code: r.code } : {}), ...("signerErrors" in r ? { signerErrors: r.signerErrors } : {}) };
  }
  // Autorização GRAVADA. Os passos no Clicksign rodam depois do commit; se falharem aqui, NÃO há nova
  // autorização nem nova tentativa automática: a pessoa confere o que existe e retoma pela aba.
  try {
    const adv = await advanceEnvelope(r.envelopeId, { userId: v.id, email: v.email });
    dossie(caseId);
    return { ok: true, envelopeId: r.envelopeId, steps: adv.steps, ...(adv.ok ? {} : { warning: adv.error }) };
  } catch (e) {
    console.error(`[autorização de envio] passos após o registro não confirmados (code=${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "Error").slice(0, 40)}, envelopeId=${r.envelopeId})`);
    dossie(caseId);
    return {
      ok: false, code: "SEND_STEPS_UNCERTAIN", envelopeId: r.envelopeId,
      error: "A autorização de envio FOI registrada, mas não foi possível confirmar os passos no Clicksign. Atualize a página e confira na aba Assinatura o que já existe no provedor; retome por lá — não autorize de novo.",
    };
  }
}

/**
 * Retoma passos pendentes (ex.: depois de limite de requisições). A autorização é conferida em cada passo.
 * Passo parado por ERRO DE DADOS (ex.: nome recusado) não é refeito por aqui: repetir o mesmo pedido
 * receberia a mesma recusa — a tela explica e oferece "Corrigir cadastro" (22/10/2026).
 */
export async function resumeEnvelopeAction(caseId: string, envelopeId: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v || !hasPermission(v, "contratos.enviar")) return NO_PERMISSION;
  const id = String(envelopeId);
  const dados = () => prisma.contractAutomationTask.count({ where: { kind: { in: ["clicksign_create_envelope", "clicksign_add_document", "clicksign_add_signer", "clicksign_add_requirement", "clicksign_activate", "clicksign_notify"] }, businessKey: { contains: id }, state: "NEEDS_ATTENTION", failureClass: "DATA" } });
  const explicacao = "Retomar não resolve um erro de DADOS (a Clicksign recusaria o mesmo pedido de novo): corrija o cadastro indicado no passo parado.";
  try {
    await prisma.contractAutomationTask.updateMany({ where: { kind: { startsWith: "clicksign_" }, businessKey: { contains: id }, state: "RETRY_SCHEDULED" }, data: { availableAt: new Date() } });
    const adv = await advanceEnvelope(id, { userId: v.id, email: v.email });
    dossie(caseId);
    if (!adv.ok) return { ok: false, error: adv.error };
    const bloqueios = await dados();
    if (bloqueios && adv.steps === 0) return { ok: false, code: "DATA_FIX_REQUIRED", error: explicacao };
    return { ok: true, steps: adv.steps, ...(bloqueios ? { warning: explicacao } : {}) };
  } catch (e) {
    console.error(`[envio] retomada não confirmada (code=${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "Error").slice(0, 40)}, envelopeId=${id})`);
    dossie(caseId);
    return { ok: false, code: "RESUME_UNCERTAIN", error: "Não foi possível confirmar a retomada. O envelope continua existindo: atualize a página e confira os passos antes de tentar de novo." };
  }
}

/**
 * Correção do cadastro de um signatário AINDA NÃO criado (novo consentimento humano) e retomada no MESMO
 * envelope. Ver lib/clicksign/signer-correction.ts. Nada é repetido automaticamente.
 */
export async function correctSignerAction(caseId: string, input: CorrectionInput): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  let r: Awaited<ReturnType<typeof authorizeSignerCorrection>>;
  try {
    r = await authorizeSignerCorrection(String(caseId), {
      envelopeId: String(input?.envelopeId), signerId: String(input?.signerId), expectedBeforeName: String(input?.expectedBeforeName ?? ""),
      expectedPlanHash: String(input?.expectedPlanHash ?? ""), newName: String(input?.newName ?? ""), consent: input?.consent === true, note: input?.note ? String(input.note) : null,
    }, { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  } catch (e) {
    r = authorizationFailure(e, { caseId: String(caseId), ms: 0 });
    r = { ...r, error: "Não foi possível confirmar se a correção foi registrada. Atualize a página e confira a aba Assinatura antes de tentar de novo." };
  }
  if (!r.ok) {
    dossie(caseId);
    return { ok: false, error: r.error, code: r.code, ...("problems" in r && r.problems ? { problems: r.problems } : {}) };
  }
  try {
    const adv = await advanceEnvelope(String(input.envelopeId), { userId: v.id, email: v.email });
    dossie(caseId);
    return { ok: true, correctionId: r.correctionId, steps: adv.steps, ...(adv.ok ? {} : { warning: adv.error }) };
  } catch (e) {
    console.error(`[envio] passos após a correção não confirmados (code=${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "Error").slice(0, 40)}, envelopeId=${String(input.envelopeId)})`);
    dossie(caseId);
    return { ok: false, code: "SEND_STEPS_UNCERTAIN", correctionId: r.correctionId, error: "A correção FOI registrada, mas não foi possível confirmar os passos na Clicksign. Atualize a página e confira a aba Assinatura; retome por lá — não corrija de novo." };
  }
}

/** Solicitação inicial pendente (só sandbox): registra o consentimento e executa o pedido pela fila. */
export async function requestInitialInviteAction(caseId: string, input: InviteRecoveryRequest): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  let r: Awaited<ReturnType<typeof authorizeInitialInviteRequest>>;
  try {
    r = await authorizeInitialInviteRequest(String(caseId), {
      envelopeId: String(input?.envelopeId), expectedPlanHash: String(input?.expectedPlanHash ?? ""), expectedExternalEnvelopeId: String(input?.expectedExternalEnvelopeId ?? ""),
      expectedMarkerNoticeId: input?.expectedMarkerNoticeId ? String(input.expectedMarkerNoticeId) : null, consent: input?.consent === true, note: String(input?.note ?? ""),
    }, { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  } catch (e) {
    r = { ...authorizationFailure(e, { caseId: String(caseId), ms: 0 }), error: "Não foi possível confirmar se o pedido foi registrado. Atualize a página e confira a aba Assinatura antes de tentar de novo." };
  }
  if (!r.ok) {
    dossie(caseId);
    return { ok: false, error: r.error, code: r.code };
  }
  try {
    const adv = await advanceEnvelope(String(input.envelopeId), { userId: v.id, email: v.email });
    dossie(caseId);
    return { ok: true, steps: adv.steps, lastState: adv.ok ? adv.lastState : null, ...(adv.ok ? {} : { warning: adv.error }) };
  } catch (e) {
    console.error(`[envio] solicitação inicial registrada, execução não confirmada (code=${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "Error").slice(0, 40)}, envelopeId=${String(input.envelopeId)})`);
    dossie(caseId);
    return { ok: false, code: "INVITE_STEP_UNCERTAIN", error: "O pedido FOI registrado, mas não foi possível confirmar a chamada à Clicksign. Atualize a página e confira a aba Assinatura — não peça de novo." };
  }
}

export async function verifyCreateEnvelopeAction(caseId: string, envelopeId: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await verifyCreateEnvelope(String(envelopeId), { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  if (r.ok && r.found === "ADOPTED") await advanceEnvelope(String(envelopeId), { userId: v.id, email: v.email });
  dossie(caseId);
  return r;
}

/** Conciliação humana de um passo do envio (só "não aconteceu" ou notificação conferida). */
export async function reconcileSendStepAction(caseId: string, taskId: string, outcome: "HAPPENED" | "DID_NOT_HAPPEN", reference: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v || !hasPermission(v, "contratos.enviar")) return NO_PERMISSION;
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: String(taskId), caseId: String(caseId), kind: { startsWith: "clicksign_" } } });
  if (!t) return { ok: false, error: "Passo não encontrado neste dossiê." };
  const r =
    t.kind === "clicksign_create_envelope" && outcome === "DID_NOT_HAPPEN"
      ? await confirmCreateDidNotHappen(/^cs_env:([a-z0-9]+)$/.exec(t.businessKey)?.[1] ?? "", String(reference ?? ""), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canSend: true })
      : await resolveReconciliation(t.id, { outcome, reference: String(reference ?? ""), note: String(note ?? "") }, { label: v.email, origin: "UI", actorId: v.id });
  if (r.ok && outcome === "DID_NOT_HAPPEN") {
    const id = /^cs_[a-z]+:([a-z0-9]+)/.exec(t.businessKey)?.[1];
    if (id) await advanceEnvelope(id, { userId: v.id, email: v.email });
  }
  dossie(caseId);
  return r;
}

export async function cancelEnvelopeAction(caseId: string, envelopeId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await cancelEnvelope(String(envelopeId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canCancel: hasPermission(v, "contratos.cancelar_assinatura") });
  dossie(caseId);
  return r;
}

export async function retryCollectAction(caseId: string, envelopeId: string): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await retryCollect(String(envelopeId));
  if (r.ok) {
    const { runOperationNow } = await import("@/lib/contract-integrations/run-now");
    const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_collect_artifacts", businessKey: { startsWith: `cs_collect:${envelopeId}:` }, state: "PENDING" }, orderBy: { createdAt: "desc" } });
    if (t) await runOperationNow(t.id, { userId: v.id, email: v.email }, 1);
  }
  dossie(caseId);
  return r;
}

export async function sendReminderAction(caseId: string, envelopeId: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await sendReminder(String(envelopeId), { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  dossie(caseId);
  return r;
}

export async function skipNotifyStepAction(caseId: string, envelopeId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await skipNotifyStep(String(envelopeId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canSend: hasPermission(v, "contratos.enviar") });
  dossie(caseId);
  return r;
}

export async function observeNoticeAction(caseId: string, noticeId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.visualizar");
  if (!v || !hasPermission(v, "contratos.enviar")) return NO_PERMISSION;
  const r = await recordNoticeObservation(String(noticeId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI" });
  dossie(caseId);
  return r;
}

/** Recuperação manual do arquivamento: confere de novo a pasta e executa já os uploads pendentes. */
export async function archiveSignedAction(caseId: string, envelopeId: string): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const r = await queueAutoArchive(String(envelopeId));
  if (r.pending) {
    dossie(caseId);
    return { ok: false, error: r.pending };
  }
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: String(envelopeId) }, select: { signedArtifactId: true, evidenceArtifactId: true } });
  const ids = [e?.signedArtifactId, e?.evidenceArtifactId].filter(Boolean) as string[];
  const { runOperationNow } = await import("@/lib/contract-integrations/run-now");
  const tarefas = await prisma.contractAutomationTask.findMany({ where: { kind: "drive_archive_artifact", businessKey: { in: ids.map((i) => `drive_archive:${i}`) }, state: { in: ["PENDING", "RETRY_SCHEDULED"] } } });
  for (const t of tarefas) await runOperationNow(t.id, { userId: v.id, email: v.email }, 1);
  dossie(caseId);
  return { ok: true, queued: r.queued, ran: tarefas.length };
}

// ----- Correções da Etapa 6 ------------------------------------------------

export async function recordCoverageReviewAction(caseId: string, runId: string, sourceId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.revisar");
  if (!v) return NO_PERMISSION;
  const r = await recordCoverageReview(String(runId), String(sourceId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI" });
  dossie(caseId);
  return r;
}

export async function upgradeTemplateAction(caseId: string, note: string, expectedCurrentVersionId: string): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await upgradeToCurrentTemplate(String(caseId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI" }, String(expectedCurrentVersionId));
  dossie(caseId);
  return r.ok ? r : { ok: false, error: r.error };
}

export async function importDocxAction(caseId: string, form: FormData): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const f = form.get("file");
  const esperado = String(form.get("expectedCurrentVersionId") ?? "");
  if (!(f instanceof File)) return { ok: false, error: "Escolha o arquivo .docx editado." };
  const { importUploadedDocx } = await import("@/lib/contract-integrations/version-documents");
  const r = await importUploadedDocx(String(caseId), Buffer.from(await f.arrayBuffer()), f.name, esperado, { userId: v.id, email: v.email });
  dossie(caseId);
  return r.ok ? { ...r, ok: true } : { ok: false, error: r.error };
}
