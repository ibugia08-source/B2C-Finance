import { prisma } from "@/lib/prisma";
import { enqueueTasks, type Db } from "@/lib/contract-automation/engine";
import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import { frozenPdf } from "@/lib/contract-render/finance";
import { ClicksignError, csRequest, loadConnection, type ClicksignConn, type ClicksignEnv } from "./http";
import { csKey } from "./send";
import type { SendPlan } from "./plan";
import { auditUpdate } from "@/lib/audit";
import { initialInviteMode, recordActivationInvite, recordNotice } from "./notices";
import { isActivationMarker, readInviteAnswer, readInviteCheckpoint, readRecoveryInput } from "./invite-core";
import { correcaoDoSignatario } from "./signer-correction-core";
import { signerNameProblems } from "./signer-name";

/**
 * PASSOS DO ENVIO (Etapa 7) — um passo externo curto por tarefa da fila.
 *
 * Guia de criação v3 (consulta 16/10/2026): envelope → documento →
 * signatários → requisitos (qualificação + autenticação) → ativação →
 * notificação. Cada passo:
 *  · grava o ID do provedor e enfileira o próximo NA MESMA transação
 *    (checkpoint antes de seguir; IDs são write-once no banco);
 *  · quando dá para conferir, procura antes de criar (documento pelo nome de
 *    arquivo com a marca, signatário pelo e-mail, ativação pelo status) —
 *    "confira se ele já existe antes de criar de novo" (Integração resiliente);
 *  · criar envelope e notificar NÃO são repetidos às cegas: efeito incerto
 *    vai para conciliação (verificação no Clicksign ou decisão humana).
 * A autorização humana é conferida ANTES de cada passo (operations.ts).
 */

export const SEND_STEP_KINDS = ["clicksign_create_envelope", "clicksign_add_document", "clicksign_add_signer", "clicksign_add_requirement", "clicksign_activate", "clicksign_notify"] as const;
export function isSendStep(kind: string): boolean {
  return (SEND_STEP_KINDS as readonly string[]).includes(kind);
}

/** cs_xxx:<envelopeId>[:...] → envelopeId */
export function envelopeIdOf(businessKey: string): string | null {
  const m = /^cs_(env|doc|signer|req|activate|notify|collect):([a-z0-9]{20,40})(?::|$)/.exec(businessKey);
  return m?.[2] ?? null;
}

type Ctx = Awaited<ReturnType<typeof carregar>>;

async function carregar(ctx: OperationContext) {
  const envelopeId = envelopeIdOf(ctx.task.businessKey);
  if (!envelopeId) return null;
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { signers: { orderBy: { createdAt: "asc" } }, authorization: true, case: { select: { title: true } } } });
  if (!e) return null;
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: e.versionId }, select: { versionNumber: true } });
  return { e, plan: e.authorization.plan as unknown as SendPlan, versionNumber: v?.versionNumber ?? 0 };
}

export function envelopeName(title: string, versionNumber: number, marker: string) {
  const sufixo = ` · v${versionNumber} [${marker}]`;
  return `Contrato ${title}`.replace(/\s+/g, " ").slice(0, 180 - sufixo.length) + sufixo;
}
export function documentFilename(versionNumber: number, marker: string) {
  return `contrato-v${versionNumber}-${marker}.pdf`;
}

function falhaDe(err: unknown): OperationOutcome {
  if (!(err instanceof ClicksignError)) return { type: "AMBIGUOUS", code: "CLICKSIGN_EXCEPTION" };
  switch (err.cls) {
    case "AMBIGUOUS":
      return { type: "AMBIGUOUS", code: err.code };
    case "RATE_LIMIT":
    case "UNAVAILABLE":
      return { type: "FAILED", failureClass: "TRANSIENT", code: err.code };
    case "AUTH":
      return { type: "FAILED", failureClass: "AUTH", code: err.code };
    case "FORBIDDEN":
      return { type: "FAILED", failureClass: "PERMANENT", code: err.code };
    default:
      return { type: "FAILED", failureClass: "DATA", code: `${err.code}:${err.message}`.slice(0, 80) };
  }
}

/**
 * Falha de um POST de NOTIFICAÇÃO (convite inicial). O 503 é documentado nos endpoints de notificação,
 * mas sem garantia de que o pedido não foi processado: depois de enviar, só a recusa explícita do
 * provedor (400/401/403/404/422/429) prova ausência de efeito. 503 e status não previstos (UNAVAILABLE)
 * viram INCERTO → conciliação, nunca nova tentativa automática. Só para estes POSTs: GETs e outros
 * passos mantêm `falhaDe`.
 */
function falhaDoPedidoDeNotificacao(err: unknown): OperationOutcome {
  if (err instanceof ClicksignError && err.cls === "UNAVAILABLE") return { type: "AMBIGUOUS", code: `NOTIFY_${err.code}_${err.status}`.slice(0, 80) };
  return falhaDe(err);
}

async function conexao(c: NonNullable<Ctx>): Promise<ClicksignConn | OperationOutcome> {
  const conn = await loadConnection(c.e.environment as ClicksignEnv);
  if (!conn || conn.id !== c.e.connectionId) return { type: "FAILED", failureClass: "AUTH", code: "CLICKSIGN_NOT_CONNECTED" };
  return conn;
}
const ehDesfecho = (x: unknown): x is OperationOutcome => !!x && typeof x === "object" && "type" in (x as any);

/**
 * Passo concluiu (autorização conferida antes): preparação interrompida volta a andar — SÓ se não
 * restar outro passo bloqueado do envio (22/10/2026: os requisitos do 1º signatário concluíram depois
 * da falha de cadastro do 2º e limpavam o alerta, deixando o envelope "Preparando" com um passo parado).
 */
async function retomar(tx: Db, envelopeId: string) {
  const bloqueados = await tx.contractAutomationTask.count({
    where: { channel: "OPERATION", kind: { in: [...SEND_STEP_KINDS] }, businessKey: { contains: envelopeId }, state: { in: ["NEEDS_ATTENTION", "NEEDS_RECONCILIATION"] } },
  });
  if (bloqueados > 0) return;
  const r = await tx.contractSignatureEnvelope.updateMany({ where: { id: envelopeId, state: "NEEDS_ATTENTION", activatedAt: null, closedEventAt: null, canceledAt: null }, data: { state: "PREPARING", attentionReason: null } });
  if (r.count) {
    const e = await tx.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, select: { caseId: true } });
    if (e) await tx.contractCase.updateMany({ where: { id: e.caseId }, data: { signatureState: "CREATING" } });
  }
}

async function noEnvelope(envelopeId: string, step: string, data: Record<string, unknown>, proximos: Parameters<typeof enqueueTasks>[1]) {
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractSignatureEnvelope.update({ where: { id: envelopeId }, data: { ...data, step } as any });
    await retomar(tx, envelopeId);
    await enqueueTasks(tx, proximos);
  });
}

function tarefa(c: NonNullable<Ctx>, kind: string, businessKey: string) {
  return { ownerId: c.e.ownerId, channel: "OPERATION" as const, kind, caseId: c.e.caseId, versionId: c.e.versionId, businessKey };
}

// ---------------------------------------------------------------------------
// Consultas (sem efeito) — usadas antes de criar e na "verificação" da conciliação
// ---------------------------------------------------------------------------

/** Envelope com o nome exato (contém a marca única). `filter[name]` — Listar Envelopes v3. */
export async function findEnvelopeByName(conn: ClicksignConn, name: string): Promise<{ id: string; status: string }[]> {
  // encodeURIComponent não codifica ! ' ( ) * — nomes de contrato têm parênteses.
  const q = encodeURIComponent(name).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const r = await csRequest(conn, "GET", `/api/v3/envelopes?filter[name]=${q}`);
  const lista = Array.isArray(r.json.data) ? r.json.data : [];
  return lista.filter((d: any) => d?.attributes?.name === name).map((d: any) => ({ id: String(d.id), status: String(d.attributes?.status ?? "") }));
}

async function findDocument(conn: ClicksignConn, extEnvelope: string, filename: string): Promise<string | null> {
  const r = await csRequest(conn, "GET", `/api/v3/envelopes/${extEnvelope}/documents`);
  const d = (Array.isArray(r.json.data) ? r.json.data : []).find((x: any) => x?.attributes?.filename === filename);
  return d ? String(d.id) : null;
}

/**
 * Cadastros do envelope com este e-mail, com o nome devolvido — SÓ a partir de uma listagem ÍNTEGRA e
 * COMPLETA (revisão de 22/10/2026). Ausência de cadastro só é provada por `{ ok: true, signers: [] }`.
 * Corpo ilegível, `errors`, `data` ausente/nulo/objeto, entrada sem id/e-mail/nome, paginação que não
 * fecha (próxima página fora do envelope, laço, páginas demais) ou total declarado diferente do lido →
 * `{ ok: false }` (inconclusiva): quem chama NÃO cria, NÃO grava e NÃO trata como lista vazia.
 * Falha HTTP/rede continua saindo como ClicksignError.
 */
export type SignerListing = { ok: true; signers: { id: string; name: string }[] } | { ok: false; reason: string };
const MAX_SIGNER_PAGES = 20;
export async function findSigners(conn: ClicksignConn, extEnvelope: string, email: string): Promise<SignerListing> {
  const base = `/api/v3/envelopes/${extEnvelope}/signers`;
  const todos: { id: string; name: string; email: string }[] = [];
  const vistos = new Set<string>();
  let path: string | null = base;
  let declarado: number | null = null;
  for (let pagina = 0; path; pagina++) {
    if (pagina >= MAX_SIGNER_PAGES) return { ok: false, reason: "PAGINATION_TOO_LONG" };
    if (vistos.has(path)) return { ok: false, reason: "PAGINATION_LOOP" };
    vistos.add(path);
    const r = await csRequest(conn, "GET", path);
    if (r.unreadable) return { ok: false, reason: "BODY_UNREADABLE" };
    const j = r.json as Record<string, any>;
    if (!j || typeof j !== "object" || Array.isArray(j)) return { ok: false, reason: "BODY_NOT_OBJECT" };
    if (j.errors !== undefined) return { ok: false, reason: "BODY_HAS_ERRORS" };
    if (!Array.isArray(j.data)) return { ok: false, reason: j.data === undefined ? "DATA_MISSING" : j.data === null ? "DATA_NULL" : "DATA_NOT_ARRAY" };
    for (const x of j.data) {
      const id = x?.id, a = x?.attributes;
      if (typeof id !== "string" || !id.trim()) return { ok: false, reason: "ENTRY_WITHOUT_ID" };
      if (x.type !== undefined && x.type !== "signers") return { ok: false, reason: "ENTRY_WRONG_TYPE" };
      if (!a || typeof a !== "object" || typeof a.email !== "string" || !a.email.includes("@")) return { ok: false, reason: "ENTRY_WITHOUT_EMAIL" };
      if (typeof a.name !== "string") return { ok: false, reason: "ENTRY_WITHOUT_NAME" };
      todos.push({ id, name: a.name, email: a.email });
    }
    const rc = j.meta?.record_count;
    if (rc !== undefined) {
      if (typeof rc !== "number" || !Number.isInteger(rc) || rc < 0 || (declarado !== null && rc !== declarado)) return { ok: false, reason: "RECORD_COUNT_INVALID" };
      declarado = rc;
    }
    const next = j.links?.next;
    if (next === undefined || next === null) path = null;
    else {
      // Só segue a próxima página do MESMO recurso; qualquer outra coisa → incompleta.
      let u: URL;
      try {
        u = new URL(String(next), "https://clicksign.invalid");
      } catch {
        return { ok: false, reason: "PAGINATION_NEXT_INVALID" };
      }
      if (u.pathname !== base || !u.search) return { ok: false, reason: "PAGINATION_NEXT_INVALID" };
      path = u.pathname + u.search;
    }
  }
  if (new Set(todos.map((t) => t.id)).size !== todos.length) return { ok: false, reason: "ENTRY_REPEATED" };
  if (declarado !== null && declarado !== todos.length) return { ok: false, reason: "INCOMPLETE_LISTING" };
  const alvo = email.trim().toLowerCase();
  return { ok: true, signers: todos.filter((t) => t.email.trim().toLowerCase() === alvo).map(({ id, name }) => ({ id, name })) };
}
const mesmoNome = (a: string, b: string) => a.trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-BR") === b.trim().replace(/\s+/g, " ").toLocaleLowerCase("pt-BR");

/** Requisito já criado para (signatário, documento, ação). Só confia quando o provedor devolve os relacionamentos. */
async function findRequirement(conn: ClicksignConn, extEnvelope: string, extSigner: string, extDoc: string, kind: "qual" | "auth"): Promise<string | null | "UNVERIFIABLE"> {
  const r = await csRequest(conn, "GET", `/api/v3/envelopes/${extEnvelope}/requirements`);
  const lista: any[] = Array.isArray(r.json.data) ? r.json.data : [];
  const acao = kind === "qual" ? "agree" : "provide_evidence";
  const mesmos = lista.filter((x) => x?.attributes?.action === acao);
  if (!mesmos.length) return null;
  const comRel = mesmos.filter((x) => x?.relationships?.signer?.data?.id);
  if (comRel.length !== mesmos.length) return "UNVERIFIABLE";
  const d = comRel.find((x) => x.relationships.signer.data.id === extSigner && (!x.relationships.document?.data?.id || x.relationships.document.data.id === extDoc));
  return d ? String(d.id) : null;
}

export async function envelopeStatus(conn: ClicksignConn, extEnvelope: string): Promise<string> {
  const r = await csRequest(conn, "GET", `/api/v3/envelopes/${extEnvelope}`);
  return String(r.json.data?.attributes?.status ?? "");
}

// ---------------------------------------------------------------------------
// Passos
// ---------------------------------------------------------------------------

export async function runCreateEnvelope(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  if (!c) return { type: "FAILED", failureClass: "DATA", code: "ENVELOPE_NOT_FOUND" };
  if (c.e.externalEnvelopeId) return { type: "SUCCEEDED", externalId: c.e.externalEnvelopeId };
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;
  const name = envelopeName(c.e.case.title, c.versionNumber, c.e.marker);
  try {
    const r = await csRequest(conn, "POST", "/api/v3/envelopes", {
      data: {
        type: "envelopes",
        attributes: {
          name,
          locale: c.plan.locale,
          auto_close: c.plan.autoClose,
          remind_interval: c.plan.remindInterval,
          block_after_refusal: c.plan.blockAfterRefusal,
          deadline_at: c.plan.deadlineAt,
          default_subject: c.plan.subject,
          default_message: c.plan.message,
          deadline_partial_signature_action: c.plan.partialPolicy,
        },
      },
    });
    const id = r.json.data?.id ? String(r.json.data.id) : null;
    // 2xx sem ID: o envelope pode existir — não é falha limpa.
    if (!id) return { type: "AMBIGUOUS", code: "CREATE_WITHOUT_ID" };
    await noEnvelope(c.e.id, "ADD_DOCUMENT", { externalEnvelopeId: id }, [tarefa(c, "clicksign_add_document", csKey.document(c.e.id))]);
    return { type: "SUCCEEDED", externalId: id, checkpoint: { envelope: id } };
  } catch (err) {
    return falhaDe(err);
  }
}

export async function runAddDocument(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  if (!c?.e.externalEnvelopeId) return { type: "FAILED", failureClass: "DATA", code: "ENVELOPE_NOT_CREATED" };
  const proximos = c.e.signers.map((s) => tarefa(c, "clicksign_add_signer", csKey.signer(c.e.id, s.id)));
  if (c.e.externalDocumentId) {
    await noEnvelope(c.e.id, "ADD_SIGNERS", {}, proximos);
    return { type: "SUCCEEDED", externalId: c.e.externalDocumentId };
  }
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;
  const filename = documentFilename(c.versionNumber, c.e.marker);
  // Exatamente os bytes congelados do PDF APROVADO — nunca regenerar.
  const pdf = await frozenPdf(c.e.versionId, c.e.authorization.pdfSha256);
  if (!pdf.ok) return { type: "FAILED", failureClass: "DATA", code: "APPROVED_PDF_UNAVAILABLE" };
  if (pdf.sha256 !== c.e.authorization.pdfSha256) return { type: "FAILED", failureClass: "DATA", code: "APPROVED_PDF_HASH_MISMATCH" };
  try {
    const existente = await findDocument(conn, c.e.externalEnvelopeId, filename);
    const id =
      existente ??
      (await (async () => {
        const r = await csRequest(conn, "POST", `/api/v3/envelopes/${c.e.externalEnvelopeId}/documents`, {
          data: {
            type: "documents",
            attributes: {
              filename,
              content_base64: `data:application/pdf;base64,${pdf.pdf.toString("base64")}`,
              // Volta nos webhooks: liga o evento ao envelope do Finance.
              metadata: { b2c_envelope: c.e.id, b2c_marker: c.e.marker, b2c_pdf_sha256: pdf.sha256 },
            },
          },
        }, 60_000);
        return r.json.data?.id ? String(r.json.data.id) : null;
      })());
    if (!id) return { type: "AMBIGUOUS", code: "UPLOAD_WITHOUT_ID" };
    await noEnvelope(c.e.id, "ADD_SIGNERS", { externalDocumentId: id, sentPdfSha256: pdf.sha256, sentPdfBytes: pdf.pdf.length }, proximos);
    return { type: "SUCCEEDED", externalId: id, checkpoint: { document: id, sha256: pdf.sha256, reused: !!existente } };
  } catch (err) {
    return falhaDe(err);
  }
}

export async function runAddSigner(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  const signerId = /^cs_signer:[a-z0-9]+:([a-z0-9]+)$/.exec(ctx.task.businessKey)?.[1];
  const s = c?.e.signers.find((x) => x.id === signerId);
  if (!c?.e.externalEnvelopeId || !c.e.externalDocumentId || !s) return { type: "FAILED", failureClass: "DATA", code: "SIGNER_PRECONDITION" };
  const proximos = [tarefa(c, "clicksign_add_requirement", csKey.requirement(c.e.id, s.id, "qual")), tarefa(c, "clicksign_add_requirement", csKey.requirement(c.e.id, s.id, "auth"))];
  // Correção AUTORIZADA do nome (22/10/2026): só vale presa à mesma autorização/aprovação/plano/envelope e com o hash conferido.
  const corr = await correcaoDoSignatario(prisma as unknown as Db, c.e, s);
  if (!corr.ok) return { type: "FAILED", failureClass: "DATA", code: corr.code };
  const correcao = corr.correction;
  const salvar = async (id: string) => {
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      await tx.contractSignatureSigner.updateMany({ where: { id: s.id, externalSignerId: null }, data: { externalSignerId: id } });
      if (correcao) await tx.contractSignerCorrection.updateMany({ where: { id: correcao.id, state: "ACTIVE", appliedAt: null }, data: { appliedAt: new Date(), appliedExternalSignerId: id } });
      await tx.contractSignatureEnvelope.update({ where: { id: c.e.id }, data: { step: "ADD_REQUIREMENTS" } });
      await retomar(tx, c.e.id);
      await enqueueTasks(tx, proximos);
    });
  };
  if (s.externalSignerId) {
    await salvar(s.externalSignerId);
    return { type: "SUCCEEDED", externalId: s.externalSignerId };
  }
  const nome = correcao?.afterValue ?? s.name;
  // Nome fora das regras da Clicksign: falha de DADOS aqui, sem chamada (nada de repetir o mesmo 422).
  const problemas = signerNameProblems(nome);
  if (problemas.length) return { type: "FAILED", failureClass: "DATA", code: `SIGNER_NAME_INVALID:${problemas[0]}`.slice(0, 80) };
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;
  try {
    // Confere ANTES de criar (pelo e-mail): pedido anterior pode ter criado e perdido a resposta.
    const lista = await findSigners(conn, c.e.externalEnvelopeId, s.email);
    // Listagem inconclusiva NÃO prova ausência: nada é criado nem gravado; a tarefa volta a tentar
    // (e, esgotadas as tentativas, fica pedindo atenção) — nunca SUCCEEDED, nunca "lista vazia".
    if (!lista.ok) return { type: "FAILED", failureClass: "TRANSIENT", code: `SIGNER_LOOKUP_INCONCLUSIVE:${lista.reason}` };
    const existentes = lista.signers;
    if (existentes.length > 1) return { type: "FAILED", failureClass: "DATA", code: "SIGNER_DUPLICATED_IN_PROVIDER" };
    if (existentes.length === 1 && !mesmoNome(existentes[0].name, nome)) return { type: "FAILED", failureClass: "DATA", code: "SIGNER_EXISTS_WITH_OTHER_NAME" };
    const id =
      existentes[0]?.id ??
      (await (async () => {
        const r = await csRequest(conn, "POST", `/api/v3/envelopes/${c.e.externalEnvelopeId}/signers`, {
          data: {
            type: "signers",
            attributes: {
              name: nome,
              email: s.email,
              refusable: true,
              group: s.groupOrder,
              communicate_events: { signature_request: "email", signature_reminder: "email", document_signed: "email" },
            },
          },
        });
        return r.json.data?.id ? String(r.json.data.id) : null;
      })());
    if (!id) return { type: "AMBIGUOUS", code: "SIGNER_WITHOUT_ID" };
    await salvar(id);
    return { type: "SUCCEEDED", externalId: id, ...(correcao ? { checkpoint: { correctionId: correcao.id } } : {}) };
  } catch (err) {
    return falhaDe(err);
  }
}

export async function runAddRequirement(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  const m = /^cs_req:[a-z0-9]+:([a-z0-9]+):(qual|auth)$/.exec(ctx.task.businessKey);
  const s = c?.e.signers.find((x) => x.id === m?.[1]);
  const kind = m?.[2] as "qual" | "auth";
  if (!c?.e.externalEnvelopeId || !c.e.externalDocumentId || !s?.externalSignerId) return { type: "FAILED", failureClass: "DATA", code: "REQUIREMENT_PRECONDITION" };
  const campo = kind === "qual" ? "qualificationRequirementId" : "authRequirementId";
  const salvar = async (id: string) => {
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      await tx.contractSignatureSigner.updateMany({ where: { id: s.id, [campo]: null }, data: { [campo]: id } });
      await retomar(tx, c.e.id);
      const todos = await tx.contractSignatureSigner.findMany({ where: { envelopeId: c.e.id }, select: { qualificationRequirementId: true, authRequirementId: true } });
      if (todos.every((x) => x.qualificationRequirementId && x.authRequirementId)) {
        await tx.contractSignatureEnvelope.update({ where: { id: c.e.id }, data: { step: "ACTIVATE" } });
        await enqueueTasks(tx, [tarefa(c, "clicksign_activate", csKey.activate(c.e.id))]);
      }
    });
  };
  const atual = s[campo];
  if (atual) {
    await salvar(atual);
    return { type: "SUCCEEDED", externalId: atual };
  }
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;
  try {
    const achado = await findRequirement(conn, c.e.externalEnvelopeId, s.externalSignerId, c.e.externalDocumentId, kind);
    // Na 1ª tentativa, requisito da mesma ação sem relacionamento visível pode ser de OUTRO signatário: segue criando.
    // Numa repetição (efeito anterior incerto), não dá para provar — conciliação.
    if (achado === "UNVERIFIABLE" && ctx.task.attempt > 1) return { type: "AMBIGUOUS", code: "REQUIREMENT_UNVERIFIABLE" };
    let id = typeof achado === "string" && achado !== "UNVERIFIABLE" ? achado : null;
    if (!id) {
      const rel = { document: { data: { type: "documents", id: c.e.externalDocumentId } }, signer: { data: { type: "signers", id: s.externalSignerId } } };
      const attributes = kind === "qual" ? { action: "agree", role: s.qualification } : { action: "provide_evidence", auth: s.auth };
      const r = await csRequest(conn, "POST", `/api/v3/envelopes/${c.e.externalEnvelopeId}/requirements`, { data: { type: "requirements", attributes, relationships: rel } });
      id = r.json.data?.id ? String(r.json.data.id) : null;
    }
    if (!id) return { type: "AMBIGUOUS", code: "REQUIREMENT_WITHOUT_ID" };
    await salvar(id);
    return { type: "SUCCEEDED", externalId: id };
  } catch (err) {
    return falhaDe(err);
  }
}

/** Notificação separada após ativar? Só no modo "notify" (ver notices.ts: comportamento a verificar no sandbox). */
export function notifyAfterActivation(env: Record<string, string | undefined> = process.env) {
  return initialInviteMode(env) === "NOTIFY";
}

export async function runActivate(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  if (!c?.e.externalEnvelopeId || !c.e.externalDocumentId) return { type: "FAILED", failureClass: "DATA", code: "ACTIVATE_PRECONDITION" };
  if (c.e.signers.some((s) => !s.externalSignerId || !s.qualificationRequirementId || !s.authRequirementId)) return { type: "FAILED", failureClass: "DATA", code: "REQUIREMENTS_INCOMPLETE" };
  const depois = async () => {
    const modo = initialInviteMode();
    const notificar = modo === "NOTIFY";
    // Não verificado: ativado ≠ solicitado. Fica pendente até uma pessoa pedir a solicitação (invite-recovery.ts).
    const step = modo === "ACTIVATION" ? "DONE" : notificar ? "NOTIFY" : "INVITE_PENDING";
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      await recordActivationInvite(tx, c.e, modo);
      await tx.contractSignatureEnvelope.update({
        where: { id: c.e.id },
        data: { step, activatedAt: c.e.activatedAt ?? new Date(), ...(c.e.state === "PREPARING" || c.e.state === "NEEDS_ATTENTION" ? { state: "SENT", attentionReason: null } : {}) },
      });
      if (c.e.state === "PREPARING" || c.e.state === "NEEDS_ATTENTION") await tx.contractCase.updateMany({ where: { id: c.e.caseId }, data: { signatureState: "SENT" } });
      if (notificar) await enqueueTasks(tx, [tarefa(c, "clicksign_notify", csKey.notify(c.e.id))]);
    });
  };
  if (c.e.activatedAt) {
    await depois();
    return { type: "SUCCEEDED", externalId: c.e.externalEnvelopeId };
  }
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;
  try {
    const st = await envelopeStatus(conn, c.e.externalEnvelopeId);
    if (st !== "running") {
      if (st !== "draft") return { type: "FAILED", failureClass: "PERMANENT", code: `ENVELOPE_STATUS_${st || "UNKNOWN"}`.slice(0, 80) };
      // Exemplo do Guia de criação e da página de edição usam "running" (o texto do guia fala "active").
      const r = await csRequest(conn, "PATCH", `/api/v3/envelopes/${c.e.externalEnvelopeId}`, { data: { id: c.e.externalEnvelopeId, type: "envelopes", attributes: { status: "running" } } });
      if (r.json.data?.attributes?.status && r.json.data.attributes.status !== "running") return { type: "AMBIGUOUS", code: `ACTIVATE_STATUS_${r.json.data.attributes.status}`.slice(0, 80) };
    }
    await depois();
    return { type: "SUCCEEDED", externalId: c.e.externalEnvelopeId };
  } catch (err) {
    return falhaDe(err);
  }
}

/**
 * Solicitação inicial de assinatura (POST /notifications) — uma operação lógica por envelope
 * (csKey.notify, ContractProviderOperation única; selfReconciling: false → efeito incerto vai para
 * conciliação, nunca é repetido às cegas).
 *  · convite já ACEITO → nada a fazer; convite INCERTO/RECUSADO registrado → para (conciliação);
 *  · marcador antigo da ativação (sem chamada) → só segue com a recuperação humana gravada na tarefa,
 *    presa a ESSE marcador (invite-recovery.ts);
 *  · resposta: só `notified: true` explícito por signatário conta; resumo ilegível/incompleto =
 *    INCERTO (conciliação); recusa parcial guarda os aceitos no checkpoint e a nova tentativa pede
 *    SÓ para os que faltam (endpoint por signatário), sem repetir o pedido geral.
 * Aceite do provedor não é entrega: o registro diz "aceito pelo provedor".
 */
export async function runNotify(ctx: OperationContext): Promise<OperationOutcome> {
  const c = await carregar(ctx);
  if (!c?.e.externalEnvelopeId || !c.e.activatedAt) return { type: "FAILED", failureClass: "DATA", code: "NOTIFY_PRECONDITION" };
  if (c.e.notifiedAt) return { type: "SUCCEEDED", externalId: c.e.externalEnvelopeId };
  const aviso = await prisma.contractSignatureNotice.findFirst({ where: { envelopeId: c.e.id, kind: "INITIAL_INVITE" } });
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: ctx.task.id }, select: { input: true } });
  const recuperacao = readRecoveryInput(t?.input);
  if (aviso?.status === "PROVIDER_ACCEPTED") return { type: "SUCCEEDED", externalId: aviso.providerRef ?? c.e.externalEnvelopeId, checkpoint: { skipped: "INITIAL_INVITE_ALREADY_ACCEPTED" } };
  if (aviso && !isActivationMarker(aviso)) return { type: "FAILED", failureClass: "DATA", code: `INITIAL_INVITE_${aviso.status}_NEEDS_RECONCILIATION`.slice(0, 80) };
  if (aviso && recuperacao?.markerNoticeId !== aviso.id) return { type: "FAILED", failureClass: "DATA", code: "INITIAL_INVITE_MARKER_UNRECONCILED" };
  if (!aviso && recuperacao?.markerNoticeId) return { type: "FAILED", failureClass: "DATA", code: "INITIAL_INVITE_MARKER_CHANGED" };
  if (recuperacao) {
    if (c.e.environment !== "sandbox") return { type: "FAILED", failureClass: "PERMANENT", code: "INVITE_RECOVERY_SANDBOX_ONLY" };
    const { automationEnabled } = await import("@/lib/contract-automation/engine");
    if (!(await automationEnabled(c.e.ownerId))) return { type: "FAILED", failureClass: "DATA", code: "AUTOMATION_DISABLED" };
  }
  const alvos = c.e.signers.map((s) => s.externalSignerId);
  if (alvos.some((x) => !x)) return { type: "FAILED", failureClass: "DATA", code: "NOTIFY_SIGNERS_INCOMPLETE" };
  const esperados = alvos as string[];
  if (recuperacao && (recuperacao.signerIds.length !== esperados.length || esperados.some((x) => !recuperacao.signerIds.includes(x)))) return { type: "FAILED", failureClass: "DATA", code: "INVITE_RECOVERY_SIGNERS_CHANGED" };
  const conn = await conexao(c);
  if (ehDesfecho(conn)) return conn;

  const cp = readInviteCheckpoint(ctx.operation.checkpoint);
  const aceitos = new Set(cp.accepted.filter((x) => esperados.includes(x)));
  let ref = cp.ref ?? null;
  const salvo = () => ({ general: "answered" as const, ref, accepted: [...aceitos] });
  const corpo = { data: { type: "notifications", attributes: { message: c.plan.message.slice(0, 2000) } } };
  try {
    if (!cp.general) {
      let r: Awaited<ReturnType<typeof csRequest>>;
      try {
        r = await csRequest(conn, "POST", `/api/v3/envelopes/${c.e.externalEnvelopeId}/notifications`, corpo);
      } catch (err) {
        return falhaDoPedidoDeNotificacao(err);
      }
      const a = readInviteAnswer(r, esperados);
      if (a.kind === "INCOMPLETE") return { type: "AMBIGUOUS", code: `NOTIFY_RESPONSE_${a.reason}`.slice(0, 80) };
      ref = a.ref;
      a.accepted.forEach((x) => aceitos.add(x));
    } else {
      for (const sid of esperados.filter((x) => !aceitos.has(x))) {
        let r: Awaited<ReturnType<typeof csRequest>>;
        try {
          r = await csRequest(conn, "POST", `/api/v3/envelopes/${c.e.externalEnvelopeId}/signers/${sid}/notifications`, corpo);
        } catch (err) {
          // Os já aceitos ficam no checkpoint; este signatário fica INCERTO se o pedido pode ter saído.
          return { ...falhaDoPedidoDeNotificacao(err), checkpoint: salvo() };
        }
        const a = readInviteAnswer(r, [sid]);
        if (a.kind === "INCOMPLETE") return { type: "AMBIGUOUS", code: `NOTIFY_SIGNER_RESPONSE_${a.reason}`.slice(0, 80), checkpoint: salvo() };
        if (a.kind === "ALL") aceitos.add(sid);
      }
    }
  } catch (err) {
    return falhaDe(err);
  }
  if (esperados.some((x) => !aceitos.has(x))) return { type: "FAILED", failureClass: "TRANSIENT", code: "NOTIFY_PARTIAL", checkpoint: salvo() };

  const emails = c.e.signers.map((s) => s.email).join(", ");
  const nota = `Solicitação de assinatura ACEITA pelo provedor para ${emails} (resumo: notified=true para todos; sem prova de entrega).`;
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractSignatureEnvelope.update({ where: { id: c.e.id }, data: { notifiedAt: new Date(), step: "DONE", ...(recuperacao ? { attentionReason: null } : {}) } });
    if (!aviso) {
      await recordNotice(tx, { ownerId: c.e.ownerId, envelopeId: c.e.id, kind: "INITIAL_INVITE", origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED", providerRef: ref, requestedByLabel: recuperacao?.authorizedByLabel ?? null, note: `${nota}${recuperacao ? " Pedida por uma pessoa (solicitação inicial pendente)." : " Modo notify."}` });
      return;
    }
    // Marcador da ativação (sem chamada) vira o registro do pedido real; o antes fica na auditoria.
    const novo = { origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED", providerRef: ref, requestedByLabel: recuperacao!.authorizedByLabel, note: `${nota} Substitui o marcador da ativação (ACTIVATION/não verificado, ${aviso.createdAt.toISOString()}), que não fez chamada ao provedor.`.slice(0, 500) };
    const u = await tx.contractSignatureNotice.updateMany({ where: { id: aviso.id, origin: "ACTIVATION", status: "UNVERIFIED", providerRef: null }, data: novo });
    if (u.count !== 1) throw new Error("marcador do convite mudou durante o pedido");
    await auditUpdate(tx as any, "ContractSignatureNotice", aviso.id, { origin: aviso.origin, status: aviso.status, providerRef: aviso.providerRef, requestedByLabel: aviso.requestedByLabel, note: aviso.note }, novo, { origin: "JOB", correlationId: c.e.caseId, reason: `CLICKSIGN_INITIAL_INVITE_RECOVERED: autorizado por ${recuperacao!.authorizedByLabel} em ${recuperacao!.authorizedAt}` });
  });
  return { type: "SUCCEEDED", externalId: ref ?? c.e.externalEnvelopeId, checkpoint: salvo() };
}

/**
 * Antes de decidir conciliação: o efeito já está gravado no envelope?
 * (ex.: o processo caiu depois de gravar o ID e antes de concluir a operação).
 */
export async function alreadyRecorded(kind: string, businessKey: string): Promise<string | null> {
  const id = envelopeIdOf(businessKey);
  if (!id) return null;
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id }, select: { externalEnvelopeId: true, notifiedAt: true } });
  if (kind === "clicksign_create_envelope") return e?.externalEnvelopeId ?? null;
  if (kind === "clicksign_notify") return e?.notifiedAt ? e.externalEnvelopeId : null;
  return null;
}

export const STEP_ADAPTERS = {
  clicksign_create_envelope: { selfReconciling: false, run: runCreateEnvelope },
  clicksign_add_document: { selfReconciling: true, run: runAddDocument },
  clicksign_add_signer: { selfReconciling: true, run: runAddSigner },
  clicksign_add_requirement: { selfReconciling: true, run: runAddRequirement },
  clicksign_activate: { selfReconciling: true, run: runActivate },
  clicksign_notify: { selfReconciling: false, run: runNotify },
} as const;
