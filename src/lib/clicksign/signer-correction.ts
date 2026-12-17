import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import { auditTransition, type Db } from "@/lib/contract-automation/engine";
import { ClicksignError, environmentAllowed, loadConnection, type ClicksignEnv } from "./http";
import { recipientAllowed, sandboxRecipients } from "./plan";
import { authorizationFailure, checkAuthorization, csKey, type SendActor } from "./send";
import { conteudoDe, correctionHash, isSignerNameFailure } from "./signer-correction-core";
import { signerNameProblems } from "./signer-name";
import { envelopeStatus, findSigners } from "./steps";

/**
 * CORREÇÃO DO CADASTRO DE UM SIGNATÁRIO AINDA NÃO CRIADO (22/10/2026).
 *
 * Incidente do sandbox: a Clicksign recusou o NOME do 2º signatário (número
 * em "B2C") depois de o envelope, o documento e o 1º signatário com seus
 * requisitos já existirem. Plano, autorização, envelope e signatário são
 * imutáveis (gatilhos) — e assim continuam. O conserto é um NOVO
 * consentimento humano, específico e auditável: "neste envelope, cadastre
 * este signatário com este nome" — sem nova aprovação documental, sem novo
 * envelope, sem tocar no que já existe no provedor.
 *
 * Sequência (sem HTTP dentro da transação):
 *  1. fora: pessoa com permissão de envio, na tela; nome novo válido; só o
 *     nome muda; tarefa do cadastro parada por erro de NOME (dados);
 *     autorização/aprovação/PDF/plano válidos (checkAuthorization); C47;
 *     sandbox e destinatário de teste; conferência na Clicksign: envelope em
 *     rascunho, documento presente e NENHUM cadastro com o e-mail — qualquer
 *     incerteza → nada é gravado;
 *  2. dentro: trava do dossiê, DEPOIS revalidação numa consulta (READ
 *     COMMITTED: a instrução que espera a trava não relê as outras tabelas);
 *     grava a correção (o gatilho confere o vínculo de novo), audita e
 *     devolve à fila SÓ a tarefa bloqueada.
 * O passo "cadastrar signatário" confere a correção de novo antes de usar o
 * nome (signer-correction-core) e procura pelo e-mail antes de criar.
 */

export const SIGNER_CORRECTION_TX = { timeout: 20_000, maxWait: 10_000 };

export type CorrectionInput = {
  envelopeId: string;
  signerId: string;
  /** O que a pessoa viu na tela: se mudou, recusa. */
  expectedBeforeName: string;
  expectedPlanHash: string;
  newName: string;
  /** Marcação explícita do consentimento na tela. */
  consent: boolean;
  note?: string | null;
};

type Recusa = { ok: false; status: number; code: string; error: string; field?: "newName"; problems?: string[] };
const recusa = (status: number, code: string, error: string, extra: Partial<Recusa> = {}): Recusa => ({ ok: false, status, code, error, ...extra });

/** Leitura para a tela: o que será corrigido, o que é reutilizado e o que fica. */
export async function signerCorrectionPreview(envelopeId: string) {
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { signers: { orderBy: { createdAt: "asc" } }, authorization: true, signerCorrections: { orderBy: { consentedAt: "asc" } } } });
  if (!e) return null;
  const tarefas = await prisma.contractAutomationTask.findMany({ where: { kind: "clicksign_add_signer", businessKey: { startsWith: `cs_signer:${e.id}:` } }, select: { id: true, businessKey: true, state: true, failureClass: true, failureCode: true } });
  const bloqueados = e.signers
    .map((s) => ({ s, t: tarefas.find((t) => t.businessKey === csKey.signer(e.id, s.id)) }))
    .filter((x) => x.t && x.t.state === "NEEDS_ATTENTION" && !x.s.externalSignerId)
    .map(({ s, t }) => ({
      signerId: s.id, taskId: t!.id, name: s.name, email: s.email, partyRole: s.partyRole, failureCode: t!.failureCode,
      correctable: isSignerNameFailure(t!.failureClass, t!.failureCode),
      activeCorrection: e.signerCorrections.find((c) => c.signerId === s.id && c.state === "ACTIVE")?.afterValue ?? null,
    }));
  return {
    envelopeId: e.id, planHash: e.authorization.planHash, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId,
    preserved: e.signers.filter((s) => s.externalSignerId).map((s) => ({ email: s.email, externalSignerId: s.externalSignerId, requirements: [s.qualificationRequirementId, s.authRequirementId].filter(Boolean).length })),
    blocked: bloqueados,
    corrections: e.signerCorrections.map((c) => ({ id: c.id, signerId: c.signerId, before: c.beforeValue, after: c.afterValue, state: c.state, consentedByLabel: c.consentedByLabel, consentedAt: c.consentedAt.toISOString(), appliedAt: c.appliedAt?.toISOString() ?? null, appliedExternalSignerId: c.appliedExternalSignerId, revokedAt: c.revokedAt?.toISOString() ?? null, revokedReason: c.revokedReason })),
  };
}

export async function authorizeSignerCorrection(caseId: string, input: CorrectionInput, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return recusa(403, "FORBIDDEN", "Corrigir o cadastro de um signatário é ato de uma pessoa com a permissão “Autorizar envio para assinatura”, na tela.");
  if (input?.consent !== true) return recusa(422, "CONSENT_REQUIRED", "Marque a confirmação: a correção do cadastro é um novo consentimento para este envio.");
  const novo = String(input.newName ?? "");
  const problemas = signerNameProblems(novo);
  if (problemas.length) return recusa(422, "SIGNER_NAME_INVALID", `Novo nome: ${problemas.join(" ")}`, { field: "newName", problems: problemas });

  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: String(input.envelopeId), caseId }, include: { signers: true, authorization: true } });
  if (!e) return recusa(404, "NOT_FOUND", "Envelope não encontrado.");
  const s = e.signers.find((x) => x.id === input.signerId);
  if (!s) return recusa(404, "NOT_FOUND", "Signatário não encontrado neste envelope.");
  if (s.externalSignerId) return recusa(409, "SIGNER_ALREADY_CREATED", "Este signatário já existe na Clicksign: o cadastro não é corrigido por aqui (cancele o envelope e faça novo envio, se necessário).");
  if (s.name !== input.expectedBeforeName || e.authorization.planHash !== input.expectedPlanHash) return recusa(409, "STALE_VIEW", "O envio mudou desde que a tela foi aberta. Atualize antes de corrigir.");
  if (novo === s.name) return recusa(422, "NO_CHANGE", "O novo nome é igual ao atual.");
  if (e.activatedAt || e.canceledAt || e.closedEventAt || !["PREPARING", "NEEDS_ATTENTION"].includes(e.state)) {
    return recusa(409, "ENVELOPE_NOT_DRAFT", "O envelope já foi ativado, cancelado ou encerrado: o cadastro não pode ser corrigido neste envio.");
  }
  if (e.authorization.state !== "ACTIVE") return recusa(422, "AUTHORIZATION_NOT_ACTIVE", "A autorização de envio deste envelope não está vigente.");
  const tarefa = await prisma.contractAutomationTask.findFirst({ where: { businessKey: csKey.signer(e.id, s.id), kind: "clicksign_add_signer" } });
  if (!tarefa || tarefa.state !== "NEEDS_ATTENTION") return recusa(409, "SIGNER_STEP_NOT_BLOCKED", "O cadastro deste signatário não está parado aguardando correção.");
  if (!isSignerNameFailure(tarefa.failureClass, tarefa.failureCode)) return recusa(422, "NOT_A_NAME_FAILURE", "O cadastro parou por outro motivo (não o nome): corrigir o nome não resolve.");
  // Autorização, aprovação, versão, PDF, plano e signatários (o mesmo conferido em cada passo).
  const ok = await checkAuthorization(e.id);
  if (!ok.ok) return recusa(422, ok.code, ok.message);
  if (!environmentAllowed(e.environment)) return recusa(422, "ENVIRONMENT_DISABLED", "Ambiente desligado.");
  if (e.environment === "sandbox" && !recipientAllowed(s.email, sandboxRecipients())) return recusa(422, "RECIPIENT_NOT_ALLOWED", `${s.email} não é um endereço de teste configurado para o sandbox.`);
  const { automationEnabled, AUTOMATION_FLAG } = await import("@/lib/contract-automation/engine");
  const desligada = recusa(423, "AUTOMATION_DISABLED", "Automação de contratos desligada: nenhum passo de envio é retomado.");
  if (!(await automationEnabled(e.ownerId))) return desligada;

  // Conferência na Clicksign ANTES do consentimento (fora da transação). Incerteza → nada é gravado.
  let providerCheck: Record<string, unknown> = { checkedAt: new Date().toISOString(), envelope: null, document: null, signersWithEmail: 0 };
  if (e.externalEnvelopeId) {
    const conn = await loadConnection(e.environment as ClicksignEnv);
    if (!conn || conn.id !== e.connectionId) return recusa(422, "CLICKSIGN_NOT_CONNECTED", "Conexão com a Clicksign deste envio indisponível: nada foi gravado.");
    try {
      const status = await envelopeStatus(conn, e.externalEnvelopeId);
      if (status !== "draft") return recusa(409, "PROVIDER_ENVELOPE_NOT_DRAFT", `Na Clicksign o envelope está "${status || "desconhecido"}", não em rascunho: o cadastro não pode ser corrigido neste envio. Nada foi gravado.`);
      const { csRequest } = await import("./http");
      if (e.externalDocumentId) {
        const docs = await csRequest(conn, "GET", `/api/v3/envelopes/${e.externalEnvelopeId}/documents`);
        const lista = Array.isArray(docs.json.data) ? docs.json.data : [];
        if (!lista.some((d: { id?: unknown }) => String(d?.id) === e.externalDocumentId)) return recusa(409, "PROVIDER_DOCUMENT_MISSING", "O documento enviado não aparece no envelope da Clicksign: confira antes de continuar. Nada foi gravado.");
      }
      const lista = await findSigners(conn, e.externalEnvelopeId, s.email);
      // Só uma listagem íntegra e completa prova que o e-mail ainda não tem cadastro.
      if (!lista.ok) return recusa(503, "PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE", `A lista de signatários do envelope veio incompleta ou num formato inesperado da Clicksign (${lista.reason}): não dá para provar que ${s.email} ainda não foi cadastrado. Nada foi gravado e o cadastro continua parado; tente de novo mais tarde ou confira no painel da Clicksign.`);
      const comEmail = lista.signers;
      if (comEmail.length === 1) return recusa(409, "PROVIDER_SIGNER_EXISTS", `Já existe um cadastro de ${s.email} neste envelope na Clicksign ("${comEmail[0].name}"): use a conciliação do passo, não a correção. Nada foi gravado.`);
      if (comEmail.length > 1) return recusa(409, "PROVIDER_SIGNER_DUPLICATED", `Há ${comEmail.length} cadastros de ${s.email} neste envelope na Clicksign: situação inconsistente, confira no painel da Clicksign. Nada foi gravado.`);
      providerCheck = { checkedAt: new Date().toISOString(), envelope: status, document: e.externalDocumentId ? "present" : null, signersWithEmail: 0 };
    } catch (err) {
      const code = err instanceof ClicksignError ? err.code : "CLICKSIGN_EXCEPTION";
      return recusa(503, "PROVIDER_CHECK_INCONCLUSIVE", `Não foi possível conferir o envelope na Clicksign agora (${code}): nada foi gravado. Tente de novo em instantes.`);
    }
  }

  const conteudo = conteudoDe(
    { ownerId: e.ownerId, caseId: e.caseId, envelopeId: e.id, signerId: s.id, authorizationId: e.authorizationId, approvalId: e.authorization.approvalId, planHash: e.authorization.planHash, beforeValue: s.name, afterValue: novo, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, consentedById: actor.id },
    s
  );
  const inicio = Date.now();
  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      // 1) Trava do dossiê. 2) SÓ DEPOIS, numa consulta, tudo que pode ter mudado enquanto esperava.
      const [trava] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContractCase" WHERE "id" = ${e.caseId} AND "ownerId" = ${e.ownerId} FOR UPDATE`;
      if (!trava) return recusa(404, "NOT_FOUND", "Dossiê não encontrado.");
      const [r] = await tx.$queryRaw<{ aprovacao: string | null; autorizacao: string | null; planHash: string | null; envState: string | null; activatedAt: Date | null; canceledAt: Date | null; closedEventAt: Date | null; extEnv: string | null; extDoc: string | null; signerName: string | null; extSigner: string | null; corrVigente: boolean; taskState: string | null; automacao: boolean | null }[]>`
        SELECT
          (SELECT ap."state"::text FROM "ContractApproval" ap WHERE ap."id" = ${e.authorization.approvalId} AND ap."ownerId" = ${e.ownerId}) AS "aprovacao",
          a."state"::text AS "autorizacao", a."planHash",
          x."state"::text AS "envState", x."activatedAt", x."canceledAt", x."closedEventAt", x."externalEnvelopeId" AS "extEnv", x."externalDocumentId" AS "extDoc",
          (SELECT g."name" FROM "ContractSignatureSigner" g WHERE g."id" = ${s.id} AND g."envelopeId" = x."id") AS "signerName",
          (SELECT g."externalSignerId" FROM "ContractSignatureSigner" g WHERE g."id" = ${s.id} AND g."envelopeId" = x."id") AS "extSigner",
          EXISTS (SELECT 1 FROM "ContractSignerCorrection" c WHERE c."signerId" = ${s.id} AND c."state" = 'ACTIVE') AS "corrVigente",
          (SELECT t."state"::text FROM "ContractAutomationTask" t WHERE t."id" = ${tarefa.id} AND t."ownerId" = ${e.ownerId}) AS "taskState",
          (SELECT f."enabled" FROM "Workspace" w JOIN "FeatureFlag" f ON f."workspaceId" = w."id" AND f."key" = ${AUTOMATION_FLAG} WHERE w."ownerId" = ${e.ownerId}) AS "automacao"
        FROM "ContractSignatureEnvelope" x
        JOIN "ContractSendAuthorization" a ON a."id" = x."authorizationId"
        WHERE x."id" = ${e.id} AND x."ownerId" = ${e.ownerId}`;
      if (!r) return recusa(404, "NOT_FOUND", "Envelope não encontrado.");
      if (r.aprovacao !== "ACTIVE") return recusa(422, "APPROVAL_REVOKED", "A aprovação documental desta versão não está vigente.");
      if (r.autorizacao !== "ACTIVE" || r.planHash !== e.authorization.planHash) return recusa(422, "AUTHORIZATION_NOT_ACTIVE", "A autorização de envio original não está vigente.");
      if (r.automacao !== true) return desligada;
      if (r.activatedAt || r.canceledAt || r.closedEventAt || !["PREPARING", "NEEDS_ATTENTION"].includes(r.envState ?? "")) return recusa(409, "ENVELOPE_NOT_DRAFT", "O envelope mudou (ativado, cancelado ou encerrado) enquanto a correção era registrada.");
      if (r.extEnv !== e.externalEnvelopeId || r.extDoc !== e.externalDocumentId) return recusa(409, "STALE_VIEW", "O envelope mudou enquanto a correção era registrada. Atualize.");
      if (r.extSigner) return recusa(409, "SIGNER_ALREADY_CREATED", "O signatário foi criado na Clicksign enquanto a correção era registrada: nada foi alterado.");
      if (r.signerName !== s.name) return recusa(409, "STALE_VIEW", "O cadastro mudou. Atualize.");
      if (r.corrVigente) return recusa(409, "CORRECTION_EXISTS", "Já há uma correção autorizada para este signatário.");
      if (r.taskState !== "NEEDS_ATTENTION") return recusa(409, "SIGNER_STEP_NOT_BLOCKED", "O cadastro deste signatário não está mais parado aguardando correção.");

      const c = await tx.contractSignerCorrection.create({
        data: {
          ownerId: e.ownerId, caseId: e.caseId, envelopeId: e.id, signerId: s.id, authorizationId: e.authorizationId, approvalId: e.authorization.approvalId,
          planHash: e.authorization.planHash, field: "name", beforeValue: s.name, afterValue: novo, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId,
          providerCheck: providerCheck as Prisma.InputJsonValue, correctionHash: correctionHash(conteudo), note: input.note?.trim().slice(0, 500) || null,
          consentedById: actor.id!, consentedByLabel: actor.label,
        },
      });
      // Só a tarefa bloqueada volta para a fila (mesmo envelope; nada reaberto além dela).
      const t = await tx.contractAutomationTask.updateMany({ where: { id: tarefa.id, state: "NEEDS_ATTENTION" }, data: { state: "PENDING", availableAt: new Date(), failureClass: null, failureCode: null } });
      if (t.count !== 1) throw Object.assign(new Error("tarefa mudou"), { code: "P2034" });
      await auditTransition(tx, tarefa, "PENDING", { origin: "UI", actorId: actor.id, label: actor.label }, `SIGNER_CORRECTION:${c.id}`);
      await auditEvent(tx as any, "ContractSignerCorrection", c.id, "CREATE", {
        origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId,
        reason: `Correção do nome do signatário ${s.partyRole} (${s.email}) no envelope ${e.marker}; mesmo envelope/documento; aprovação documental mantida`,
      });
      await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { attentionReason: `Cadastro de ${s.email} corrigido por ${actor.label} (nome autorizado de novo). Retomando no MESMO envelope — nada do que já existe na Clicksign é refeito.` } });
      return { ok: true as const, correctionId: c.id, taskId: tarefa.id };
    }, SIGNER_CORRECTION_TX);
  } catch (err) {
    const f = authorizationFailure(err, { caseId, ms: Date.now() - inicio });
    // P2028 = desfeito; o resto, incerto. A mensagem é a da autorização, adaptada à correção.
    return { ...f, error: f.code === "SEND_AUTH_DB_TIMEOUT" ? "O banco demorou demais e a correção NÃO foi registrada: nada mudou no envio. Tente de novo." : f.code === "SEND_AUTH_CONFLICT" ? "Outra alteração deste envio aconteceu ao mesmo tempo. Atualize e confira antes de tentar de novo." : "Não foi possível confirmar se a correção foi registrada. Atualize a página e confira a aba Assinatura antes de tentar de novo." };
  }
}
