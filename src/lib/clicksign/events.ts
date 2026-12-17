import { createHash, createHmac, randomUUID, timingSafeEqual } from "crypto";
import type { ContractEnvelopeState } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { contractFinanceEnabled, CONTRACT_FINANCE_TASK_KINDS } from "@/lib/contract-finance/config";
import { auditUpdate } from "@/lib/audit";
import { putFile } from "@/lib/storage";
import { enqueueTasks, type Db } from "@/lib/contract-automation/engine";
import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import { driveFileName } from "@/lib/contract-integrations/drive";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { ClicksignError, clicksignHttp, csRequest, DOWNLOAD_HOSTS, loadConnection, webhookSecretOf, type ClicksignEnv } from "./http";
import { CASE_SIGNATURE_STATE, csKey } from "./send";
import { recordCompletionNotices } from "./notices";

/**
 * WEBHOOKS E ESTADOS DA ASSINATURA (Etapa 7).
 *
 * Referências (16/10/2026): Introdução a webhooks, Cadastro de webhooks,
 * Melhores práticas, páginas de cada evento (sign, close, auto_close,
 * document_closed, refusal, cancel, deadline) e Exemplo de documento.
 *  · HMAC SHA256 do CORPO BRUTO com o segredo do webhook, cabeçalho
 *    `Content-Hmac: sha256=<hex>` — comparação em tempo constante;
 *  · resposta 2xx só DEPOIS de gravar na inbox; processamento assíncrono
 *    pela fila (mesma do n8n), tolerante a ordem e repetição;
 *  · dono = conexão (publicId da URL) + document.key já gravado pelo próprio Finance na mesma conexão
 *    e ambiente; metadata.b2c_envelope é opcional e, se vier, tem de bater — nunca um ownerId recebido;
 *  · "closed"/"document_closed" NÃO bastam: conclusão só com todos os
 *    signatários obrigatórios assinados;
 *  · nada de polling: consultas pontuais só disparadas por evento recebido.
 */

export const MAX_WEBHOOK_BYTES = 1024 * 1024;
const PROVIDER = "CLICKSIGN";

export function verifyHmac(secret: string, rawBody: string, header: string | null): boolean {
  const m = /^sha256=([a-f0-9]{64})$/i.exec((header ?? "").trim());
  if (!m) return false;
  const esperado = createHmac("sha256", secret).update(rawBody, "utf8").digest();
  const recebido = Buffer.from(m[1], "hex");
  return recebido.length === esperado.length && timingSafeEqual(recebido, esperado);
}

/** Só o necessário (ids/estados/datas) — nem o documento, nem links temporários, nem CPF. */
function minimo(ev: any) {
  const d = ev?.document ?? {};
  const doc = Array.isArray(d) ? d[0] ?? {} : d;
  const s = ev?.event?.data?.signer ?? null;
  return {
    name: String(ev?.event?.name ?? ""),
    occurredAt: typeof ev?.event?.occurred_at === "string" ? ev.event.occurred_at : null,
    accountKey: ev?.event?.data?.account?.key ?? doc?.account_key ?? null,
    documentKey: typeof doc?.key === "string" ? doc.key : null,
    documentStatus: typeof doc?.status === "string" ? doc.status : null,
    b2cEnvelope: typeof doc?.metadata?.b2c_envelope === "string" ? doc.metadata.b2c_envelope : null,
    signer: s ? { key: typeof s.key === "string" ? s.key : null, email: typeof s.email === "string" ? s.email.toLowerCase() : null } : null,
    reachedAt: typeof ev?.event?.data?.reached_at === "string" ? ev.event.data.reached_at : null,
  };
}
export type MinimalEvent = ReturnType<typeof minimo>;

/** Rota pública: autentica, grava, responde. Processa depois (sem bloquear o ACK). */
export async function receiveClicksignWebhook(p: { publicId: string; rawBody: string; hmac: string | null; eventHeader: string | null }): Promise<{ status: number; body: Record<string, unknown>; process?: { ownerId: string; taskId: string } }> {
  if (!/^cs_[a-f0-9]{24}$/.test(p.publicId)) return { status: 404, body: { error: "not_found" } };
  if (Buffer.byteLength(p.rawBody, "utf8") > MAX_WEBHOOK_BYTES) return { status: 413, body: { error: "too_large" } };
  const { runWithOwner, runWithoutScope } = await import("@/lib/auth/owner-scope");
  const conn = await runWithoutScope(async () => prisma.contractIntegrationConnection.findFirst({ where: { publicId: p.publicId, provider: { startsWith: "CLICKSIGN_" } }, include: { secret: true } }));
  if (!conn || conn.state !== "ACTIVE" || !conn.secret?.webhookSecretCipher) return { status: 404, body: { error: "not_found" } };
  let segredo: string;
  try {
    segredo = webhookSecretOf(conn.id, conn.secret.webhookSecretCipher);
  } catch {
    return { status: 503, body: { error: "unavailable" } };
  }
  if (!verifyHmac(segredo, p.rawBody, p.hmac)) return { status: 401, body: { error: "invalid_signature" } };
  let ev: any;
  try {
    ev = JSON.parse(p.rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  const m = minimo(ev);
  if (!m.name || !/^[a-z_]{2,40}$/.test(m.name)) return { status: 400, body: { error: "invalid_event" } };
  if (conn.accountKey && m.accountKey && m.accountKey !== conn.accountKey) return { status: 200, body: { ok: true, ignored: "account_mismatch" } };
  const environment = conn.environment === "production" ? "production" : "sandbox";
  // Sem ID de evento na documentação: dedupe pelo hash do corpo bruto (reentrega idêntica).
  const externalEventId = `${conn.id}:${createHash("sha256").update(p.rawBody, "utf8").digest("hex")}`;
  const r = await runWithOwner(conn.ownerId, async () =>
    prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const criado = await tx.contractIntegrationInbox.createMany({
        data: [{ ownerId: conn.ownerId, provider: PROVIDER, environment, externalEventId, eventType: m.name, payloadHash: createHash("sha256").update(JSON.stringify(m)).digest("hex"), payload: m as any }],
        skipDuplicates: true,
      });
      const linha = (await tx.contractIntegrationInbox.findFirst({ where: { provider: PROVIDER, environment, externalEventId } }))!;
      if (criado.count === 0) return { duplicate: true, inboxId: linha.id, taskId: linha.taskId };
      await enqueueTasks(tx, [{ ownerId: conn.ownerId, channel: "OPERATION", kind: "clicksign_process_event", caseId: null, versionId: null, businessKey: csKey.event(linha.id) }]);
      const t = (await tx.contractAutomationTask.findFirst({ where: { kind: "clicksign_process_event", businessKey: csKey.event(linha.id) }, select: { id: true } }))!;
      await tx.contractIntegrationInbox.update({ where: { id: linha.id }, data: { taskId: t.id } });
      return { duplicate: false, inboxId: linha.id, taskId: t.id };
    })
  );
  return { status: 200, body: { ok: true, duplicate: r.duplicate }, process: r.duplicate || !r.taskId ? undefined : { ownerId: conn.ownerId, taskId: r.taskId } };
}

/**
 * Processa já (mesma fila/lease). Falhou ou perdeu a corrida → a fila/n8n retoma.
 * `chain: false` (webhook): só o evento — a coleta e o que mais a conclusão enfileirar ficam com a fila.
 */
export async function processEventNow(ownerId: string, taskId: string, opts: { chain?: boolean } = {}) {
  const { runWithOwner } = await import("@/lib/auth/owner-scope");
  const { claimSpecificTask } = await import("@/lib/contract-automation/engine");
  const { executeOperation } = await import("@/lib/contract-automation/operations");
  return runWithOwner(ownerId, async () => {
    let atual: string | null = taskId;
    for (let i = 0; i < 4 && atual; i++) {
      const t = await claimSpecificTask({ ownerId, taskId: atual, executionId: `cs-webhook-${randomUUID()}` });
      if (!t) return;
      await executeOperation({ taskId: t.id, leaseToken: t.leaseToken, actor: { label: "clicksign-webhook", origin: "JOB" } });
      if (opts.chain === false) return;
      // Conclusão pode ter enfileirado a coleta dos arquivos e (integração ligada) a PROPOSTA financeira: segue.
      const kinds = ["clicksign_collect_artifacts", ...(contractFinanceEnabled() ? CONTRACT_FINANCE_TASK_KINDS : [])];
      const prox: { id: string } | null = await prisma.contractAutomationTask.findFirst({ where: { kind: { in: kinds }, state: "PENDING" }, orderBy: { createdAt: "asc" }, select: { id: true } });
      atual = prox?.id ?? null;
    }
  });
}

// ---------------------------------------------------------------------------
// Estado derivado (independe da ordem de chegada)
// ---------------------------------------------------------------------------

type Flags = { activatedAt: Date | null; closedEventAt: Date | null; canceledAt: Date | null; refusedAt: Date | null; deadlineEventAt: Date | null; state: ContractEnvelopeState };
export function deriveState(e: Flags, signers: { required: boolean; state: string }[]): ContractEnvelopeState {
  const obrig = signers.filter((s) => s.required);
  const todos = obrig.length > 0 && obrig.every((s) => s.state === "SIGNED");
  const algum = signers.some((s) => s.state === "SIGNED");
  if (todos && e.closedEventAt) return "COMPLETED";
  if (e.canceledAt) return e.deadlineEventAt && !todos ? "EXPIRED" : "CANCELED";
  if (e.refusedAt || signers.some((s) => s.state === "REFUSED")) return "REFUSED";
  if (e.deadlineEventAt) return "EXPIRED";
  if (e.closedEventAt) return "NEEDS_ATTENTION"; // fechado sem todas as assinaturas confirmadas
  if (algum) return "PARTIALLY_SIGNED";
  if (e.activatedAt) return e.state === "NEEDS_ATTENTION" ? "NEEDS_ATTENTION" : "SENT";
  return e.state;
}

const FINAIS: ContractEnvelopeState[] = ["COMPLETED", "REFUSED", "EXPIRED", "CANCELED"];

/**
 * Prazo LOCAL das transações de evento, coleta e arquivamento (24/10/2026): até ~12 idas ao banco
 * (trava, releitura, versão, envelope, dossiê, autorização, avisos, fila, inbox, auditoria); a ~0,41–0,46 s
 * por ida na homologação (RUNBOOK, 20/10/2026) isso passa dos 5 s padrão. Só estas transações.
 */
export const EVENT_TX = { timeout: 15_000, maxWait: 10_000 };

export async function runProcessEvent(ctx: OperationContext): Promise<OperationOutcome> {
  const inboxId = /^cs_evt:(.+)$/.exec(ctx.task.businessKey)?.[1];
  const linha = inboxId ? await prisma.contractIntegrationInbox.findFirst({ where: { id: inboxId } }) : null;
  if (!linha) return { type: "FAILED", failureClass: "DATA", code: "INBOX_NOT_FOUND" };
  if (linha.state === "PROCESSED" || linha.state === "IGNORED") return { type: "SUCCEEDED", externalId: linha.id };
  const m = linha.payload as unknown as MinimalEvent;
  const ignora = async (code: string) => {
    await prisma.contractIntegrationInbox.update({ where: { id: linha.id }, data: { state: "IGNORED", errorCode: code, processedAt: new Date() } });
    return { type: "SUCCEEDED" as const, externalId: linha.id, checkpoint: { ignored: code } };
  };
  if (!m.documentKey) return ignora("NOT_A_FINANCE_DOCUMENT");
  // Vínculo pelo documento que o PRÓPRIO Finance gravou (01/11/2026: o `cancel` real veio sem metadata).
  // Mesmo dono, mesma conexão (a que autenticou o HMAC, prefixo do externalEventId) e mesmo ambiente da
  // inbox — nunca um ownerId recebido nem um ID novo do evento.
  const connectionId = linha.externalEventId.split(":")[0];
  const doDocumento = await prisma.contractSignatureEnvelope.findMany({
    where: { ownerId: linha.ownerId, connectionId, environment: linha.environment, externalDocumentId: m.documentKey },
    include: { signers: true },
    take: 2,
  });
  if (doDocumento.length > 1) return ignora("DOCUMENT_KEY_AMBIGUOUS");
  const e = doDocumento[0] ?? null;
  // Metadata, se veio, tem de bater com o documento gravado.
  if (e && m.b2cEnvelope && m.b2cEnvelope !== e.id) return ignora("METADATA_MISMATCH");
  if (!e) {
    if (!m.b2cEnvelope) return ignora("NOT_A_FINANCE_DOCUMENT");
    const pelaMetadata = await prisma.contractSignatureEnvelope.findFirst({
      where: { id: m.b2cEnvelope, ownerId: linha.ownerId, connectionId, environment: linha.environment },
      include: { signers: true },
    });
    if (!pelaMetadata) return ignora("ENVELOPE_NOT_FOUND");
    if (!pelaMetadata.externalDocumentId) {
      // Upload confirmado antes de o Finance gravar o ID: espera o checkpoint (sem adotar o ID do evento).
      return m.name === "upload" ? ignora("UPLOAD_ACK") : { type: "FAILED", failureClass: "TRANSIENT", code: "DOCUMENT_ID_NOT_RECORDED_YET" };
    }
    return ignora("DOCUMENT_MISMATCH");
  }
  const quando = m.occurredAt ? new Date(m.occurredAt) : linha.receivedAt;

  const signerDe = () => {
    if (!m.signer) return null;
    return e.signers.find((s) => (m.signer!.key && s.externalSignerId === m.signer!.key) || (m.signer!.email && s.email === m.signer!.email)) ?? null;
  };
  const dados: Record<string, unknown> = {};
  switch (m.name) {
    case "sign": {
      const s = signerDe();
      if (!s) return ignora("SIGNER_NOT_IN_ENVELOPE");
      if (s.state !== "SIGNED") await prisma.contractSignatureSigner.updateMany({ where: { id: s.id, state: { not: "SIGNED" } }, data: { state: "SIGNED", signedAt: quando } });
      break;
    }
    case "refusal": {
      const s = signerDe();
      if (s && s.state === "PENDING") await prisma.contractSignatureSigner.updateMany({ where: { id: s.id, state: "PENDING" }, data: { state: "REFUSED", refusedAt: quando } });
      if (!e.refusedAt) dados.refusedAt = quando;
      break;
    }
    case "close":
    case "auto_close":
    case "document_closed":
      if (!e.closedEventAt) dados.closedEventAt = quando;
      break;
    case "cancel":
      if (!e.canceledAt) dados.canceledAt = quando;
      break;
    case "deadline":
      if (!e.deadlineEventAt) dados.deadlineEventAt = m.reachedAt ? new Date(m.reachedAt) : quando;
      break;
    default:
      return ignora(`EVENT_NOT_TRACKED:${m.name}`.slice(0, 80));
  }

  // Fechamento sem todas as assinaturas registradas: UMA consulta pontual
  // (disparada por este evento, não polling) aos eventos "sign" do documento.
  let signers = await prisma.contractSignatureSigner.findMany({ where: { envelopeId: e.id } });
  const fechou = m.name === "close" || m.name === "auto_close" || m.name === "document_closed";
  if (fechou && signers.some((s) => s.required && s.state !== "SIGNED")) {
    const conn = await loadConnection(e.environment as ClicksignEnv);
    if (conn) {
      try {
        const r = await csRequest(conn, "GET", `/api/v3/envelopes/${e.externalEnvelopeId}/documents/${e.externalDocumentId}/events?filter[name]=sign`);
        for (const x of Array.isArray(r.json.data) ? r.json.data : []) {
          const email = String(x?.attributes?.data?.signer?.email ?? x?.attributes?.data?.user?.email ?? "").toLowerCase();
          const s = signers.find((y) => y.email === email && y.state !== "SIGNED");
          if (s && x?.attributes?.name === "sign") {
            await prisma.contractSignatureSigner.updateMany({ where: { id: s.id, state: { not: "SIGNED" } }, data: { state: "SIGNED", signedAt: x?.attributes?.created ? new Date(x.attributes.created) : quando } });
          }
        }
        signers = await prisma.contractSignatureSigner.findMany({ where: { envelopeId: e.id } });
      } catch (err) {
        if (err instanceof ClicksignError && (err.cls === "RATE_LIMIT" || err.cls === "UNAVAILABLE" || err.cls === "AMBIGUOUS")) {
          if (Object.keys(dados).length) await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: dados });
          return { type: "FAILED", failureClass: "TRANSIENT", code: err.code };
        }
      }
    }
  }

  // Decisão SOB TRAVA (24/10/2026): eventos sign/auto_close/document_closed chegam em segundos e podem ser
  // processados ao mesmo tempo; decidir com o estado lido antes da trava fazia duas "conclusões" (avisos de
  // conclusão em dobro). Agora: trava a linha do envelope, relê envelope e signatários e decide uma vez.
  const novo = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    // Mesma ordem da autorização de envio: dossiê antes do envelope.
    await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${e.caseId} FOR UPDATE`;
    await tx.$queryRaw`SELECT "id" FROM "ContractSignatureEnvelope" WHERE "id" = ${e.id} FOR UPDATE`;
    const atual = await tx.contractSignatureEnvelope.findUniqueOrThrow({ where: { id: e.id } });
    const sigs = await tx.contractSignatureSigner.findMany({ where: { envelopeId: e.id } });
    // Só preenche o que ainda está vazio (o primeiro evento de cada tipo vale; repetição não sobrescreve).
    const campos = Object.fromEntries(Object.entries(dados).filter(([k]) => (atual as Record<string, unknown>)[k] == null));
    const atualizado = { ...atual, ...campos } as typeof atual;
    const estado = FINAIS.includes(atual.state) && atual.state !== "CANCELED" ? atual.state : deriveState(atualizado, sigs);
    const concluiu = estado === "COMPLETED" && atual.state !== "COMPLETED";
    let attention: string | undefined =
      estado === "NEEDS_ATTENTION" && atualizado.closedEventAt
        ? "O Clicksign informou fechamento, mas nem todos os signatários obrigatórios constam como assinados. A assinatura NÃO foi considerada concluída — confira no Clicksign."
        : undefined;
    if (concluiu) {
      // Versão vira ASSINADA só se ainda for a aprovada (editada depois do envio: fica como está, com alerta).
      const v = await tx.contractDocumentVersion.updateMany({ where: { id: atual.versionId, status: "APPROVED" }, data: { status: "SIGNED" } });
      if (v.count === 0) attention = "Assinatura concluída no Clicksign para uma versão que não é mais a vigente no Finance (o contrato foi alterado depois do envio). Revise.";
      // Etapa 8: prepara (só prepara) a conciliação com o financeiro. Repetição do evento = mesma chave.
      // Integração ADIADA (contract-finance/config): desligada, nada é enfileirado nem preparado.
      else if (contractFinanceEnabled()) await enqueueTasks(tx, [{ ownerId: atual.ownerId, channel: "OPERATION", kind: "finance_link_schedule", caseId: atual.caseId, versionId: atual.versionId, businessKey: `fin_prop:${atual.versionId}` }]);
    }
    // Uma escrita no envelope (antes eram duas na conclusão).
    await tx.contractSignatureEnvelope.update({
      where: { id: e.id },
      data: {
        ...campos, state: estado,
        ...(concluiu && !atual.completedAt ? { completedAt: new Date(), attentionReason: null, archiveState: "DOWNLOAD_PENDING" } : {}),
        ...(attention ? { attentionReason: attention } : {}),
      },
    });
    const vigente = await tx.contractSignatureEnvelope.findFirst({ where: { caseId: atual.caseId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
    // O evento antigo continua no histórico, mas não altera o resumo de um envio posterior.
    if (vigente?.id === atual.id) await tx.contractCase.updateMany({ where: { id: atual.caseId }, data: { signatureState: CASE_SIGNATURE_STATE[estado] } });
    if (FINAIS.includes(estado)) await tx.contractSendAuthorization.updateMany({ where: { id: atual.authorizationId, state: "ACTIVE" }, data: { state: "CONSUMED" } });
    if (concluiu) {
      await recordCompletionNotices(tx, atual, sigs.map((x) => x.email));
      await enqueueTasks(tx, [{ ownerId: atual.ownerId, channel: "OPERATION", kind: "clicksign_collect_artifacts", caseId: atual.caseId, versionId: null, businessKey: csKey.collect(atual.id, 1) }]);
    }
    await tx.contractIntegrationInbox.update({ where: { id: linha.id }, data: { state: "PROCESSED", processedAt: new Date(), errorCode: null } });
    if (estado !== atual.state) {
      await auditUpdate(tx as any, "ContractSignatureEnvelope", e.id, { state: atual.state }, { state: estado }, { origin: "JOB", actorEmail: "clicksign-webhook", correlationId: atual.caseId, reason: `CLICKSIGN_EVENT:${m.name}` });
    }
    return estado;
  }, EVENT_TX);
  return { type: "SUCCEEDED", externalId: linha.id, checkpoint: { state: novo } };
}

// ---------------------------------------------------------------------------
// Coleta do PDF assinado e do pacote de evidências
// ---------------------------------------------------------------------------

export const MAX_SIGNED_BYTES = 30 * 1024 * 1024;

/** Download de link pré-assinado: só HTTPS, só host do ambiente, sem redirecionamento, com limite e tipo. */
export async function downloadSigned(env: ClicksignEnv, url: string, kind: "pdf" | "zip"): Promise<Buffer> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new ClicksignError("VALIDATION", 0, "DOWNLOAD_URL_INVALID", "Link de download inválido.");
  }
  if (u.protocol !== "https:" || !DOWNLOAD_HOSTS[env].includes(u.hostname) || u.port || u.username || u.password) {
    throw new ClicksignError("VALIDATION", 0, "DOWNLOAD_HOST_NOT_ALLOWED", `Origem do arquivo não permitida (${u.hostname}).`);
  }
  let res: Response;
  try {
    res = await clicksignHttp()(u.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(60_000) });
  } catch {
    throw new ClicksignError("UNAVAILABLE", 0, "DOWNLOAD_NETWORK", "Falha de rede ao baixar o arquivo.");
  }
  if (res.status >= 300 && res.status < 400) throw new ClicksignError("VALIDATION", res.status, "DOWNLOAD_REDIRECT", "O link de download redirecionou — recusado.");
  if (res.status === 403) throw new ClicksignError("UNAVAILABLE", 403, "DOWNLOAD_LINK_EXPIRED", "Link expirado: nova consulta ao documento.");
  if (!res.ok || !res.body) throw new ClicksignError("UNAVAILABLE", res.status, "DOWNLOAD_HTTP", `Download falhou (HTTP ${res.status}).`);
  const declarado = Number(res.headers.get("content-length"));
  if (Number.isFinite(declarado) && declarado > MAX_SIGNED_BYTES) throw new ClicksignError("VALIDATION", 0, "DOWNLOAD_TOO_LARGE", "Arquivo maior que o limite.");
  const partes: Buffer[] = [];
  let total = 0;
  const reader = res.body.getReader();
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_SIGNED_BYTES) {
      await reader.cancel();
      throw new ClicksignError("VALIDATION", 0, "DOWNLOAD_TOO_LARGE", "Arquivo maior que o limite.");
    }
    partes.push(Buffer.from(value));
  }
  const buf = Buffer.concat(partes);
  const magia = kind === "pdf" ? buf.subarray(0, 5).toString("latin1") === "%PDF-" : buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  if (!magia) throw new ClicksignError("VALIDATION", 0, "DOWNLOAD_TYPE_MISMATCH", kind === "pdf" ? "O arquivo assinado não é um PDF." : "O pacote de evidências não é um ZIP.");
  return buf;
}

const SHA = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/**
 * Coleta do PDF assinado, do pacote (ZIP) e do log de eventos — retomável POR ETAPA (24/10/2026):
 *  1. Storage privado: baixa e grava SÓ o que ainda não tem registro (PDF, ZIP, log); o que já foi
 *     guardado não é baixado nem regravado. Ter os três IDs NÃO encerra a coleta:
 *  2. etapa do Drive: com o envelope ainda em STORED_PRIVATE (o enfileiramento não terminou — ex.:
 *     exceção entre o commit do Storage e `queueAutoArchive`), a retomada faz só esta etapa, que é
 *     idempotente (só pede arquivo NOT_REQUESTED/ERROR; tarefa única por artefato).
 * Falta de conexão/pasta continua pendência explícita (DRIVE_PENDING), não erro da coleta.
 */
export async function runCollectArtifacts(ctx: OperationContext): Promise<OperationOutcome> {
  const envelopeId = /^cs_collect:([a-z0-9]+):\d+$/.exec(ctx.task.businessKey)?.[1];
  const e = envelopeId ? await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { case: { select: { clientId: true, client: { select: { name: true } } } } } }) : null;
  if (!e) return { type: "FAILED", failureClass: "DATA", code: "ENVELOPE_NOT_FOUND" };
  if (e.state !== "COMPLETED") return { type: "FAILED", failureClass: "PERMANENT", code: "ENVELOPE_NOT_COMPLETED" };
  if (e.signedArtifactId && e.evidenceArtifactId && e.eventsLogArtifactId) {
    // Storage completo. A etapa do Drive pode não ter acontecido: retoma só ela.
    if (e.archiveState === "STORED_PRIVATE") await queueAutoArchive(e.id);
    return { type: "SUCCEEDED", externalId: e.signedArtifactId, checkpoint: { storage: "complete", driveStep: !contractDriveArchiveEnabled() ? "disabled" : e.archiveState === "STORED_PRIVATE" ? "resumed" : "already_done" } };
  }
  const pendencia = async (code: string, msg: string, transitorio: boolean): Promise<OperationOutcome> => {
    // A assinatura confirmada continua valendo: só o arquivo fica pendente (o que já foi guardado continua).
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DOWNLOAD_ERROR", archiveError: msg.slice(0, 300) } });
    return { type: "FAILED", failureClass: transitorio ? "TRANSIENT" : "PERMANENT", code };
  };
  const conn = await loadConnection(e.environment as ClicksignEnv);
  if (!conn) return pendencia("CLICKSIGN_NOT_CONNECTED", "Clicksign desconectado: reconecte e use “Baixar de novo”.", false);
  let det;
  try {
    det = await csRequest(conn, "GET", `/api/v3/envelopes/${e.externalEnvelopeId}/documents/${e.externalDocumentId}`);
  } catch (err) {
    const c = err instanceof ClicksignError ? err : null;
    return pendencia(c?.code ?? "DETAILS_FAILED", c?.message ?? "Falha ao consultar o documento.", !c || c.cls !== "AUTH");
  }
  // Vínculo com o envelope/documento do Finance: o ID devolvido é o gravado.
  if (String(det.json.data?.id ?? "") !== e.externalDocumentId) return pendencia("DOCUMENT_LINK_MISMATCH", "O documento devolvido não é o deste envelope.", false);
  const files = det.json.data?.links?.files ?? {};
  const env = e.environment as ClicksignEnv;
  let signed: Buffer | null = null;
  let zip: Buffer | null = null;
  try {
    if (!e.signedArtifactId) {
      if (typeof files.signed !== "string") return pendencia("SIGNED_NOT_READY", "O PDF assinado ainda não está disponível no Clicksign.", true);
      signed = await downloadSigned(env, files.signed, "pdf");
    }
    if (!e.evidenceArtifactId && typeof files.ziped === "string") zip = await downloadSigned(env, files.ziped, "zip");
  } catch (err) {
    const c = err instanceof ClicksignError ? err : null;
    return pendencia(c?.code ?? "DOWNLOAD_FAILED", c?.message ?? "Falha no download.", c?.cls === "UNAVAILABLE");
  }
  const shaAssinado = signed ? SHA(signed) : null;
  const cliente = (e.case.client?.name ?? "CLIENTE").toLocaleUpperCase("pt-BR");
  const hoje = new Date().toISOString().slice(0, 10);
  const prov = (tipo: string) => ({
    source: "clicksign", environment: e.environment, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, envelopeId: e.id,
    versionId: e.versionId, kind: tipo, originalPdfSha256: e.sentPdfSha256, completedAt: e.completedAt?.toISOString() ?? null, downloadedAt: new Date().toISOString(),
    // O PDF assinado tem a página de log/carimbos: hash DIFERENTE do original é o esperado.
    differsFromOriginal: tipo === "signed" ? shaAssinado !== e.sentPdfSha256 : null,
  });
  const base = `contract-artifacts/${e.ownerId}/signed/${e.id}`;
  // Log de eventos do documento (evidência disponibilizada pela API): JSON guardado só no armazenamento privado.
  let log: Buffer | null = null;
  if (!e.eventsLogArtifactId) {
    try {
      const ev = await csRequest(conn, "GET", `/api/v3/envelopes/${e.externalEnvelopeId}/documents/${e.externalDocumentId}/events`);
      log = Buffer.from(JSON.stringify({ source: "clicksign:v3:document-events", externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, fetchedAt: new Date().toISOString(), data: Array.isArray(ev.json.data) ? ev.json.data : [] }, null, 1));
    } catch {
      log = null;
    }
  }
  if (signed) await putFile(`${base}-assinado.pdf`, signed, "application/pdf");
  if (zip) await putFile(`${base}-evidencias.zip`, zip, "application/zip");
  if (log) await putFile(`${base}-eventos.json`, log, "application/json");
  const r = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const s = signed
      ? await tx.contractArtifact.upsert({
          where: { ownerId_storagePath: { ownerId: e.ownerId, storagePath: `${base}-assinado.pdf` } },
          create: { ownerId: e.ownerId, caseId: e.caseId, versionId: e.versionId, clientId: e.case.clientId, role: "SIGNED", format: "PDF", fileName: driveFileName(`CONTRATO ASSINADO - ${cliente} - ${hoje}.pdf`), mimeType: "application/pdf", sizeBytes: signed.length, sha256: shaAssinado!, storagePath: `${base}-assinado.pdf`, provenance: prov("signed") },
          update: {},
        })
      : null;
    const z = zip
      ? await tx.contractArtifact.upsert({
          where: { ownerId_storagePath: { ownerId: e.ownerId, storagePath: `${base}-evidencias.zip` } },
          create: { ownerId: e.ownerId, caseId: e.caseId, versionId: e.versionId, clientId: e.case.clientId, role: "EVIDENCE", format: "BINARY", fileName: driveFileName(`CONTRATO ASSINADO - ${cliente} - ${hoje} - pacote Clicksign.zip`), mimeType: "application/zip", sizeBytes: zip.length, sha256: SHA(zip), storagePath: `${base}-evidencias.zip`, provenance: prov("ziped") },
          update: {},
        })
      : null;
    const l = log
      ? await tx.contractArtifact.upsert({
          where: { ownerId_storagePath: { ownerId: e.ownerId, storagePath: `${base}-eventos.json` } },
          create: { ownerId: e.ownerId, caseId: e.caseId, versionId: e.versionId, clientId: e.case.clientId, role: "EVIDENCE", format: "JSON", visibility: "PRIVATE_ONLY", fileName: driveFileName(`EVENTOS CLICKSIGN - ${cliente} - ${hoje}.json`), mimeType: "application/json", sizeBytes: log.length, sha256: SHA(log), storagePath: `${base}-eventos.json`, provenance: prov("document_events") },
          update: {},
        })
      : null;
    const ids = { signedArtifactId: e.signedArtifactId ?? s!.id, evidenceArtifactId: e.evidenceArtifactId ?? z?.id ?? null, eventsLogArtifactId: e.eventsLogArtifactId ?? l?.id ?? null };
    const faltas = [!ids.evidenceArtifactId && "pacote de evidências (zip) não disponibilizado", !ids.eventsLogArtifactId && "log de eventos não obtido (tente “Baixar de novo”)"].filter(Boolean);
    // STORED_PRIVATE marca "Storage feito, etapa do Drive a fazer" (a retomada usa isso).
    await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { ...ids, archiveState: "STORED_PRIVATE", archiveError: faltas.length ? `Guardado o PDF assinado; ${faltas.join("; ")}.` : null } });
    return ids.signedArtifactId;
  }, EVENT_TX);
  // Depois do armazenamento privado: arquivamento automático na pasta já vinculada e validada.
  await queueAutoArchive(e.id);
  return { type: "SUCCEEDED", externalId: r, checkpoint: { signedSha256: shaAssinado, originalSha256: e.sentPdfSha256 } };
}

/** "Baixar de novo" (pendência de arquivo): nova tarefa de coleta, sem tocar na assinatura. */
export async function retryCollect(envelopeId: string) {
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId } });
  if (!e || e.state !== "COMPLETED") return { ok: false as const, error: "Só envelope concluído tem arquivos a baixar." };
  if (e.signedArtifactId && e.evidenceArtifactId && e.eventsLogArtifactId) return { ok: false as const, error: "Arquivos já guardados." };
  const n = (await prisma.contractAutomationTask.count({ where: { kind: "clicksign_collect_artifacts", businessKey: { startsWith: `cs_collect:${e.id}:` } } })) + 1;
  await enqueueTasks(prisma as unknown as Db, [{ ownerId: e.ownerId, channel: "OPERATION", kind: "clicksign_collect_artifacts", caseId: e.caseId, versionId: null, businessKey: csKey.collect(e.id, n) }]);
  await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DOWNLOAD_PENDING" } });
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Arquivamento automático no Drive (complemento da Etapa 7)
// ---------------------------------------------------------------------------

/**
 * Depois de guardar no armazenamento privado, pede o arquivamento na pasta do
 * cliente JÁ VINCULADA e validada (estado ACTIVE). Nunca escolhe pasta
 * homônima, nunca cria pasta, nunca manda assinatura de sandbox para a raiz
 * de PRODUÇÃO. Falta de cliente, pasta, conexão Google ou raiz vira pendência
 * explícita (e o botão manual continua). Falha no Drive não desfaz a
 * assinatura nem apaga o arquivo privado: o próprio adaptador do Drive só lê.
 */
export async function queueAutoArchive(envelopeId: string): Promise<{ queued: number; pending: string | null; disabled?: true }> {
  // Drive DESLIGADO (drive-policy): nada é enfileirado nem regravado; o envelope fica como está (STORED_PRIVATE).
  if (!contractDriveArchiveEnabled()) return { queued: 0, pending: null, disabled: true };
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { case: { select: { clientId: true } } } });
  if (!e || e.state !== "COMPLETED" || !e.signedArtifactId) return { queued: 0, pending: "Envelope sem arquivo assinado guardado." };
  if (e.archiveState === "DRIVE_SYNCED") return { queued: 0, pending: null };
  const pendencia = async (motivo: string) => {
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DRIVE_PENDING", archiveError: motivo.slice(0, 300) } });
    return { queued: 0, pending: motivo };
  };
  if (!e.case.clientId) return pendencia("Dossiê sem cliente vinculado: vincule o cliente e a pasta e use “Arquivar no Drive”.");
  const { connectionStatus } = await import("@/lib/google/connection");
  const g = await connectionStatus();
  if (!g.configured) return pendencia("Integração Google não configurada neste ambiente.");
  if (g.state !== "ACTIVE" || !g.features.drive) return pendencia("Google sem conexão ativa com permissão de Drive: reconecte em Integrações → Google.");
  const raiz = await prisma.contractDriveRoot.findFirst({});
  if (!raiz) return pendencia("Pasta raiz do Drive não configurada.");
  if (e.environment === "sandbox" && raiz.environment !== "HOMOLOGATION") return pendencia("Assinatura de SANDBOX não é arquivada no acervo de PRODUÇÃO (use uma raiz de homologação).");
  const pasta = await prisma.clientDriveFolder.findFirst({ where: { clientId: e.case.clientId } });
  if (!pasta) return pendencia("Cliente sem pasta do Drive vinculada: vincule a pasta (Contratos → Pastas) e use “Arquivar no Drive”.");
  if (pasta.state === "NEEDS_CHOICE") return pendencia("Há pastas homônimas para este cliente: escolha a pasta correta (o Finance não escolhe sozinho).");
  if (pasta.state !== "ACTIVE" || !pasta.folderId) return pendencia(`Pasta do cliente ainda não validada (${pasta.state}).`);
  if (pasta.rootFolderId !== raiz.folderId) return pendencia("A pasta do cliente não está sob a raiz configurada.");
  const ids = [e.signedArtifactId, e.evidenceArtifactId].filter(Boolean) as string[];
  const arts = await prisma.contractArtifact.findMany({ where: { id: { in: ids }, visibility: "CLIENT_FOLDER", archiveState: { in: ["NOT_REQUESTED", "ERROR"] } } });
  const { archiveBusinessKey } = await import("@/lib/contract-integrations/drive");
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    for (const a of arts) {
      const r = await tx.contractArtifact.updateMany({ where: { id: a.id, archiveState: { in: ["NOT_REQUESTED", "ERROR"] } }, data: { archiveState: "PENDING", driveFolderId: pasta.folderId, permissionsAckHash: null, archiveRequestedById: null, lastErrorCode: null } });
      if (r.count) await enqueueTasks(tx, [{ ownerId: a.ownerId, channel: "OPERATION", kind: "drive_archive_artifact", caseId: a.caseId, versionId: null, businessKey: archiveBusinessKey(a.id) }]);
    }
    // Estado DERIVADO dos arquivos (na fila, já no Drive ou com falha) — nunca "na fila" fixo (24/10/2026).
    const { refreshEnvelopeArchiveState } = await import("./archive-state");
    await refreshEnvelopeArchiveState(e.id, tx);
  }, EVENT_TX);
  return { queued: arts.length, pending: null };
}
