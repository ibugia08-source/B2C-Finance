import { signatureConnectionAllowed, signatureEnvironment } from "./environment";
import { randomBytes } from "crypto";
import type { ContractEnvelopeState, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { activeKeyId } from "@/lib/integrations/secret-box";
import { enqueueTasks } from "@/lib/contract-automation/engine";
import { frozenPdf } from "@/lib/contract-render/finance";
import { csRequest, ClicksignError, environmentAllowed, loadConnection, sealToken, sealWebhookSecret, type ClicksignEnv } from "./http";
import { planHash, planSignerProblems, validatePlan, type SendPlan } from "./plan";
import { signerNameProblems } from "./signer-name";

/**
 * ENVIO PARA ASSINATURA — Clicksign API v3 (Etapa 7).
 *
 * Autorização HUMANA explícita (permissão `contratos.enviar`, pessoa na tela)
 * presa à versão, ao hash do PDF aprovado e ao hash do plano completo. Os
 * passos técnicos (envelope → documento → signatários → requisitos →
 * ativação → notificação) rodam pela fila existente SEM pedir confirmação a
 * cada passo — e o backend confere a autorização em TODOS eles. Chat,
 * agentes e contas do n8n não criam autorização (não há rota de API; a
 * função exige pessoa na tela).
 * Editar o contrato ou revogar a aprovação revoga a autorização e interrompe
 * os passos pendentes, mas NUNCA cancela sozinho um envelope já enviado:
 * cancelamento externo é ação própria (`contratos.cancelar_assinatura`).
 */

type Db = typeof prisma;
export type SendActor = { id: string | null; label: string; origin: "UI" | "API" | "JOB" | "CHAT" };

export const STEP_LABEL: Record<string, string> = {
  CREATE_ENVELOPE: "Criar envelope", ADD_DOCUMENT: "Enviar o PDF aprovado", ADD_SIGNERS: "Cadastrar signatários", ADD_REQUIREMENTS: "Criar requisitos",
  ACTIVATE: "Ativar envelope", NOTIFY: "Notificar signatários", INVITE_PENDING: "Envelope ativado; solicitação inicial pendente", DONE: "Envio concluído",
};
export const CASE_SIGNATURE_STATE: Record<ContractEnvelopeState, "CREATING" | "SENT" | "PARTIALLY_SIGNED" | "FULLY_SIGNED" | "DECLINED" | "EXPIRED" | "CANCELED" | "NEEDS_RECONCILIATION"> = {
  PREPARING: "CREATING", SENT: "SENT", PARTIALLY_SIGNED: "PARTIALLY_SIGNED", COMPLETED: "FULLY_SIGNED", REFUSED: "DECLINED", EXPIRED: "EXPIRED", CANCELED: "CANCELED", NEEDS_ATTENTION: "NEEDS_RECONCILIATION",
};
export const csKey = {
  create: (e: string) => `cs_env:${e}`,
  document: (e: string) => `cs_doc:${e}`,
  signer: (e: string, s: string) => `cs_signer:${e}:${s}`,
  requirement: (e: string, s: string, k: "qual" | "auth") => `cs_req:${e}:${s}:${k}`,
  activate: (e: string) => `cs_activate:${e}`,
  notify: (e: string) => `cs_notify:${e}`,
  event: (inboxId: string) => `cs_evt:${inboxId}`,
  collect: (e: string, n: number) => `cs_collect:${e}:${n}`,
};

// ---------------------------------------------------------------------------
// Conexão por ambiente (token e segredo do webhook cifrados; nunca voltam à tela)
// ---------------------------------------------------------------------------

const novoPublicId = () => `cs_${randomBytes(12).toString("hex")}`;
const conflitoUnico = (e: unknown) => (e as { code?: string } | null)?.code === "P2002";

/**
 * Passo 1 da conexão: a URL do webhook existe ANTES do segredo, porque a Clicksign só gera o
 * HMAC SHA256 depois que a URL é cadastrada no painel dela. Cria (ou reaproveita) a linha da
 * conexão em DISCONNECTED, sem segredo: webhooks seguem recusados (exigem ACTIVE + segredo) e
 * nenhum envio a enxerga. Uma conexão existente nunca tem estado, credenciais ou publicId trocados.
 */
export async function prepareWebhookUrl(environment: string, actor: SendActor & { ownerId: string }) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Conexão é configurada por uma pessoa (Integrações)." };
  if (!signatureConnectionAllowed(environment)) return { ok: false as const, error: "Ambiente de assinatura não autorizado nesta instalação. Confira os destinos antes de preparar a conexão." };
  const env = environment as ClicksignEnv;
  const provider = `CLICKSIGN_${env.toUpperCase()}`;
  const preparar = () =>
    prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const atual = await tx.contractIntegrationConnection.findFirst({ where: { provider } });
      if (atual?.publicId) return { publicId: atual.publicId, created: false };
      const publicId = novoPublicId();
      const ctx = { origin: "UI" as const, actorId: actor.id, actorEmail: actor.label, reason: `CLICKSIGN_WEBHOOK_URL_PREPARED:${env}` };
      if (!atual) {
        const c = await tx.contractIntegrationConnection.create({ data: { ownerId: actor.ownerId, provider, state: "DISCONNECTED", environment: env, publicId } });
        await auditEvent(tx as any, "ContractIntegrationConnection", c.id, "CREATE", ctx);
        return { publicId, created: true };
      }
      // Linha antiga sem publicId: só preenche o que falta. Em corrida, quem chegar depois lê o do primeiro.
      const r = await tx.contractIntegrationConnection.updateMany({ where: { id: atual.id, publicId: null }, data: { publicId } });
      if (r.count === 0) return { publicId: (await tx.contractIntegrationConnection.findUniqueOrThrow({ where: { id: atual.id } })).publicId!, created: false };
      await auditUpdate(tx as any, "ContractIntegrationConnection", atual.id, { publicId: null }, { publicId }, ctx);
      return { publicId, created: true };
    });
  try {
    return { ok: true as const, ...(await preparar()) };
  } catch (e) {
    // Duplo clique/duas abas: a outra transação criou a linha (dono + provedor é único). Reler basta.
    if (!conflitoUnico(e)) throw e;
    return { ok: true as const, ...(await preparar()) };
  }
}

export async function saveConnection(input: { environment: string; token: string; webhookSecret: string; accountKey?: string | null }, actor: SendActor & { ownerId: string }) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Conexão é configurada por uma pessoa (Integrações)." };
  // Conectar não libera envio: as travas de envio (produção liberada, convite verificado) ficam em
  // `environmentAllowed`, conferido de novo na autorização e em cada POST.
  if (!signatureConnectionAllowed(input.environment)) return { ok: false as const, error: "Ambiente de assinatura não autorizado nesta instalação. Confira os destinos antes de conectar." };
  const token = String(input.token ?? "").trim();
  const secret = String(input.webhookSecret ?? "").trim();
  if (token.length < 20 || /\s/.test(token) || /^bearer\s/i.test(token)) return { ok: false as const, error: "Cole o Access Token do ambiente selecionado (sem o prefixo Bearer)." };
  if (secret.length < 16) return { ok: false as const, error: "Cole o segredo HMAC SHA256 gerado no cadastro do webhook." };
  const env = input.environment as ClicksignEnv;
  // Confere o token antes de gravar: uma leitura simples.
  try {
    await csRequest({ id: "teste", ownerId: "", environment: env, token, publicId: "", accountKey: null }, "GET", "/api/v3/envelopes");
  } catch (e) {
    if (e instanceof ClicksignError && (e.cls === "AUTH" || e.cls === "FORBIDDEN")) return { ok: false as const, error: e.message };
    return { ok: false as const, error: "Não foi possível conferir o token no Clicksign agora (rede/indisponível). Nada foi gravado." };
  }
  const provider = `CLICKSIGN_${env.toUpperCase()}`;
  // A URL preparada (passo 1) é a mesma já cadastrada na Clicksign: o publicId existente nunca muda.
  const gravar = () => prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const atual = await tx.contractIntegrationConnection.findFirst({ where: { provider } });
    const c = atual
      ? await tx.contractIntegrationConnection.update({ where: { id: atual.id }, data: { state: "ACTIVE", environment: env, accountKey: input.accountKey?.trim() || null, publicId: atual.publicId ?? novoPublicId(), connectedById: actor.id, connectedAt: new Date(), lastErrorCode: null, disconnectedAt: null } })
      : await tx.contractIntegrationConnection.create({ data: { ownerId: actor.ownerId, provider, state: "ACTIVE", environment: env, accountKey: input.accountKey?.trim() || null, publicId: novoPublicId(), connectedById: actor.id, connectedAt: new Date() } });
    await tx.contractIntegrationSecret.upsert({
      where: { connectionId: c.id },
      create: { ownerId: c.ownerId, connectionId: c.id, accessTokenCipher: sealToken(c.id, token), webhookSecretCipher: sealWebhookSecret(c.id, secret), keyId: activeKeyId() },
      update: { accessTokenCipher: sealToken(c.id, token), webhookSecretCipher: sealWebhookSecret(c.id, secret), keyId: activeKeyId() },
    });
    await auditUpdate(tx as any, "ContractIntegrationConnection", c.id, { state: atual?.state ?? null, environment: atual?.environment ?? null }, { state: "ACTIVE", environment: env, tokenRotated: new Date().toISOString() }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, reason: `CLICKSIGN_CONNECTED:${env}` });
    return c;
  });
  let r;
  try {
    r = await gravar();
  } catch (e) {
    // Duplo clique: a outra transação criou a linha ou o segredo primeiro; a segunda passa a atualizar.
    if (!conflitoUnico(e)) throw e;
    r = await gravar();
  }
  return { ok: true as const, publicId: r.publicId };
}

export async function disconnectClicksign(environment: string, actor: SendActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Ação de uma pessoa." };
  const c = await prisma.contractIntegrationConnection.findFirst({ where: { provider: `CLICKSIGN_${String(environment).toUpperCase()}` } });
  if (!c) return { ok: false as const, error: "Não há conexão." };
  await prisma.$transaction(async (tx) => {
    await tx.contractIntegrationSecret.deleteMany({ where: { connectionId: c.id } });
    await tx.contractIntegrationConnection.update({ where: { id: c.id }, data: { state: "DISCONNECTED", disconnectedAt: new Date() } });
  });
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Configuração: signatário da B2C e padrões (nada inferido de contrato antigo)
// ---------------------------------------------------------------------------

export async function saveSignatureSettings(input: { providerSignerName: string; providerSignerEmail: string; providerSignerRole: string; defaultSubject: string; defaultMessage: string; defaultDeadlineDays: number; remindInterval: number | null }, actor: SendActor & { ownerId: string }) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Ação de uma pessoa." };
  const email = String(input.providerSignerEmail ?? "").trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return { ok: false as const, error: "E-mail do signatário da B2C inválido." };
  // Nome da PESSOA que assina pela B2C: vazio fica pendente (nenhum envio sai); preenchido precisa ser aceito pela Clicksign.
  const nomeB2c = String(input.providerSignerName ?? "");
  if (nomeB2c.trim()) {
    const p = signerNameProblems(nomeB2c);
    if (p.length) return { ok: false as const, error: `Nome do signatário da B2C: ${p.join(" ")}`, field: "providerSignerName" as const };
  }
  const dias = Math.floor(Number(input.defaultDeadlineDays));
  if (!(dias >= 1 && dias <= 89)) return { ok: false as const, error: "Prazo padrão do convite entre 1 e 89 dias." };
  if (input.remindInterval !== null && ![1, 2, 3, 7, 14].includes(Number(input.remindInterval))) return { ok: false as const, error: "Lembretes: nenhum, 1, 2, 3, 7 ou 14 dias." };
  const data = {
    providerSignerName: nomeB2c.trim() || null,
    providerSignerEmail: email || null,
    providerSignerRole: String(input.providerSignerRole ?? "").trim().slice(0, 120) || null,
    defaultSubject: String(input.defaultSubject ?? "").trim().slice(0, 100) || null,
    defaultMessage: String(input.defaultMessage ?? "").trim().slice(0, 2000) || null,
    defaultDeadlineDays: dias,
    remindInterval: input.remindInterval === null ? null : Number(input.remindInterval),
    updatedById: actor.id,
  };
  await prisma.contractSignatureSettings.upsert({ where: { ownerId: actor.ownerId }, create: { ownerId: actor.ownerId, ...data }, update: data });
  return { ok: true as const };
}

/** Mensagem padrão do pacote (02-PROCESSOS-E-REGRAS) — editável e congelada no plano. */
export function defaultMessage(nomeFantasia: string, primeiroNome: string) {
  return `Olá, ${primeiroNome}!\n\nSeja bem-vindo(a) à B2C Gestão! Encaminhamos seu contrato de prestação de serviços para assinatura digital. Por favor, confira o documento e siga as orientações deste e-mail para concluir a assinatura.\n\nSe tiver alguma dúvida ou precisar de um ajuste, fale conosco antes de assinar.\n\nAtenciosamente,\nEquipe B2C Gestão`.replace(/\{nome\}/g, nomeFantasia);
}

/** Plano sugerido para a tela (a pessoa confere e edita). Contratante = representante DESTA versão. */
export async function suggestedPlan(versionId: string, now: Date = new Date()): Promise<SendPlan | null> {
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, include: { clientParty: true, case: { select: { title: true } } } });
  if (!v) return null;
  const s = await prisma.contractSignatureSettings.findFirst({});
  const dias = s?.defaultDeadlineDays ?? 15;
  const nomeFantasia = v.clientParty.tradeName || v.clientParty.legalName || v.case.title;
  const primeiro = (v.clientParty.representativeName ?? "").split(/\s+/)[0] || "tudo bem";
  return {
    environment: signatureEnvironment(),
    signers: [
      { partyRole: "CONTRATANTE", name: v.clientParty.representativeName ?? "", email: v.clientParty.representativeEmail ?? "", qualification: "party", auth: "email", group: 1 },
      { partyRole: "CONTRATADA", name: s?.providerSignerName ?? "", email: s?.providerSignerEmail ?? "", qualification: "party", auth: "email", group: 1 },
    ],
    deadlineAt: new Date(now.getTime() + dias * 24 * 3600_000).toISOString(),
    // null gravado = "Sem lembretes" (escolha da pessoa); o padrão 3 vale só quando não há configuração.
    remindInterval: (s ? s.remindInterval : 3) as SendPlan["remindInterval"],
    subject: (s?.defaultSubject ?? `Assinatura do contrato — B2C Gestão e ${nomeFantasia}`).slice(0, 100),
    message: s?.defaultMessage ?? defaultMessage(nomeFantasia, primeiro),
    locale: "pt-BR",
    autoClose: true,
    blockAfterRefusal: true,
    partialPolicy: "canceled",
  };
}

// ---------------------------------------------------------------------------
// Autorização humana
// ---------------------------------------------------------------------------

export type AuthorizeInput = { versionId: string; expectedPdfSha256: string; plan: SendPlan };

/**
 * Limites da transação da autorização de envio (22/10/2026). Reproduzido com o
 * banco de testes atrás de um proxy de 420 ms por ida (latência medida na
 * homologação): a transação antiga fazia 18 idas (~7,5 s) e expirava nos 5 s
 * padrão do Prisma (P2028 em contractSignatureSigner.createMany). Agora a trava
 * e, depois dela, as conferências numa consulta só; as escritas de substituição
 * só acontecem quando há o que substituir: 14 idas (~5,9 s nessa latência — ainda
 * acima dos 5 s, por isso o prazo explícito). `timeout` 20 s ≈ 3× o tempo medido,
 * cobrindo também a espera pela trava enquanto outra autorização do MESMO
 * dossiê termina; `maxWait` 10 s para obter conexão do pool. Só esta
 * transação; o padrão global não muda. Nenhuma chamada ao Clicksign aqui dentro.
 */
export const SEND_AUTHORIZATION_TX = { timeout: 20_000, maxWait: 10_000 };

export type FalhaDaAutorizacao = { ok: false; status: number; error: string; code: string };

/**
 * Falha do banco ao registrar a autorização → resposta para o painel. Só P2028
 * (prazo da transação: o Prisma desfaz tudo) permite dizer "nada foi criado";
 * qualquer outra falha pode ter resultado incerto → atualizar e conferir antes
 * de repetir. Nunca há nova tentativa automática.
 */
export function authorizationFailure(e: unknown, ctx: { caseId: string; ms: number }): FalhaDaAutorizacao {
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : (e as Error)?.name ?? "Error";
  // Diagnóstico seguro: código, dossiê e tempo — nunca e-mail de signatário, mensagem, token ou texto do banco.
  console.error(`[autorização de envio] registro não concluído (code=${code.slice(0, 40)}, caseId=${ctx.caseId}, ${ctx.ms} ms)`);
  if (code === "P2028") {
    return { ok: false, status: 503, code: "SEND_AUTH_DB_TIMEOUT", error: "O banco demorou demais e a autorização de envio NÃO foi registrada: nenhum envelope foi criado e nada foi enviado ao Clicksign. Tente autorizar de novo em instantes." };
  }
  if (code === "P2002" || code === "P2034") {
    return { ok: false, status: 409, code: "SEND_AUTH_CONFLICT", error: "Outra alteração deste dossiê aconteceu ao mesmo tempo. Atualize a página e confira a aba Assinatura antes de tentar de novo." };
  }
  return { ok: false, status: 503, code: "SEND_AUTH_FAILED", error: "Não foi possível confirmar se a autorização de envio foi registrada. Atualize a página e confira a aba Assinatura (envelope e passos) antes de tentar de novo." };
}

export async function authorizeSend(caseId: string, input: AuthorizeInput, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return { ok: false as const, status: 403, error: "Autorizar envio é ato de uma pessoa com a permissão “Autorizar envio para assinatura”." };
  // Recusa ANTES de gravar autorização/envelope/tarefa e antes de qualquer chamada ao Clicksign.
  const problemas = validatePlan(input.plan);
  if (problemas.length) return { ok: false as const, status: 422, error: problemas.join(" "), signerErrors: planSignerProblems(input.plan) };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: input.versionId, caseId }, select: { id: true, ownerId: true, caseId: true, status: true, pdfHash: true, versionNumber: true } });
  if (!v) return { ok: false as const, status: 404, error: "Versão não encontrada." };
  // Etapa 9A (C47): automação de contratos DESLIGADA → nenhum envio novo. Callbacks,
  // conciliação, coleta de arquivos e histórico continuam funcionando. Conferida de novo sob a trava.
  const { automationEnabled, AUTOMATION_FLAG } = await import("@/lib/contract-automation/engine");
  const desligada = { ok: false as const, status: 423, error: "Automação de contratos desligada: novos envios para assinatura estão bloqueados (callbacks e histórico continuam)." };
  if (!(await automationEnabled(v.ownerId))) return desligada;
  if (v.status !== "APPROVED") return { ok: false as const, status: 422, error: "Só a versão APROVADA pode ser enviada para assinatura." };
  if (!v.pdfHash || v.pdfHash !== input.expectedPdfSha256) return { ok: false as const, status: 409, error: "O PDF mudou desde que a tela foi aberta. Atualize antes de autorizar." };
  const pdf = await frozenPdf(v.id, v.pdfHash);
  if (!pdf.ok) return { ok: false as const, status: 409, error: pdf.error };
  const conn = await loadConnection(input.plan.environment);
  if (!conn) return { ok: false as const, status: 422, error: "Clicksign do ambiente selecionado não conectado: configure em Integrações → Clicksign." };
  const hash = planHash(input.plan, v.id, v.pdfHash);
  const pdfHash = v.pdfHash;

  const inicio = Date.now();
  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      // 1) Trava o dossiê (serializa com aprovação, revogação, edição e outra autorização).
      // 2) SÓ DEPOIS, numa consulta só, relê sob a trava: aprovação vigente DESTA versão e PDF (revogada,
      //    versão substituída ou PDF trocado → sem linha), envelope aberto, autorização ativa e C47.
      //    Separadas de propósito: em READ COMMITTED uma consulta que ESPERA o FOR UPDATE só relê a linha
      //    travada — subconsultas na mesma instrução usariam o retrato anterior ao commit de quem segurava a trava.
      const [trava] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContractCase" WHERE "id" = ${caseId} AND "ownerId" = ${v.ownerId} FOR UPDATE`;
      if (!trava) return { ok: false as const, status: 404, error: "Dossiê não encontrado." };
      const [c] = await tx.$queryRaw<{ id: string; approvalId: string | null; automacao: boolean | null; autorizacaoAtiva: boolean; envId: string | null; envState: string | null; envAuthorizationId: string | null; envExternalId: string | null }[]>`
        SELECT k."id",
               (SELECT a."id" FROM "ContractApproval" a
                 WHERE a."caseId" = k."id" AND a."ownerId" = k."ownerId" AND a."state" = 'ACTIVE' AND a."versionId" = ${v.id} AND a."pdfSha256" = ${pdfHash}
                 LIMIT 1) AS "approvalId",
               (SELECT f."enabled" FROM "Workspace" w JOIN "FeatureFlag" f ON f."workspaceId" = w."id" AND f."key" = ${AUTOMATION_FLAG}
                 WHERE w."ownerId" = k."ownerId") AS "automacao",
               EXISTS (SELECT 1 FROM "ContractSendAuthorization" s WHERE s."caseId" = k."id" AND s."ownerId" = k."ownerId" AND s."state" = 'ACTIVE') AS "autorizacaoAtiva",
               e."id" AS "envId", e."state"::text AS "envState", e."authorizationId" AS "envAuthorizationId", e."externalEnvelopeId" AS "envExternalId"
          FROM "ContractCase" k
          LEFT JOIN LATERAL (
            SELECT x."id", x."state", x."authorizationId", x."externalEnvelopeId" FROM "ContractSignatureEnvelope" x
             WHERE x."caseId" = k."id" AND x."ownerId" = k."ownerId" AND x."state" IN ('PREPARING', 'SENT', 'PARTIALLY_SIGNED', 'NEEDS_ATTENTION')
             ORDER BY x."createdAt" DESC LIMIT 1
          ) e ON TRUE
         WHERE k."id" = ${caseId} AND k."ownerId" = ${v.ownerId}`;
      if (!c) return { ok: false as const, status: 404, error: "Dossiê não encontrado." };
      if (c.automacao !== true) return desligada;
      if (!c.approvalId) return { ok: false as const, status: 422, error: "Não há aprovação vigente desta versão com este PDF." };
      if (c.envId) {
        if (c.envAuthorizationId && c.envExternalId) return { ok: false as const, status: 409, error: "Já existe envelope em andamento no Clicksign para este dossiê. Cancele-o antes de autorizar outro envio." };
        if (c.envState !== "NEEDS_ATTENTION" || c.envExternalId) return { ok: false as const, status: 409, error: "Já há um envio em preparação para este dossiê." };
        // Preparação interrompida SEM nada criado no provedor: pode ser substituída.
        await tx.contractSignatureEnvelope.update({ where: { id: c.envId }, data: { state: "CANCELED", attentionReason: "Substituída por nova autorização (nada foi criado no Clicksign)." } });
      }
      if (c.autorizacaoAtiva) await tx.contractSendAuthorization.updateMany({ where: { caseId, state: "ACTIVE" }, data: { state: "REVOKED", revokedAt: new Date(), revokedReason: "PLAN_REPLACED" } });
      const auth = await tx.contractSendAuthorization.create({
        data: { ownerId: v.ownerId, caseId, versionId: v.id, approvalId: c.approvalId, pdfSha256: pdfHash, planHash: hash, plan: input.plan as unknown as Prisma.InputJsonValue, environment: input.plan.environment, authorizedById: actor.id!, authorizedByLabel: actor.label },
      });
      const env = await tx.contractSignatureEnvelope.create({
        data: {
          ownerId: v.ownerId, caseId, versionId: v.id, authorizationId: auth.id, connectionId: conn.id, environment: input.plan.environment,
          marker: `B2C-${auth.id.slice(-10).toUpperCase()}`, deadlineAt: new Date(input.plan.deadlineAt), partialPolicy: input.plan.partialPolicy,
        },
      });
      await tx.contractSignatureSigner.createMany({
        data: input.plan.signers.map((s) => ({ ownerId: v.ownerId, envelopeId: env.id, partyRole: s.partyRole, qualification: s.qualification, auth: s.auth, name: s.name.trim(), email: s.email.trim().toLowerCase(), groupOrder: s.group, required: true })),
      });
      await tx.contractCase.update({ where: { id: caseId }, data: { signatureState: "QUEUED" } });
      await enqueueTasks(tx, [{ ownerId: v.ownerId, channel: "OPERATION", kind: "clicksign_create_envelope", caseId, versionId: v.id, businessKey: csKey.create(env.id) }]);
      await auditEvent(tx as any, "ContractSendAuthorization", auth.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: caseId, reason: `Envio autorizado (v${v.versionNumber}, PDF ${pdfHash.slice(0, 12)}…, plano ${hash.slice(0, 12)}…, ${input.plan.environment})` });
      return { ok: true as const, authorizationId: auth.id, envelopeId: env.id };
    }, SEND_AUTHORIZATION_TX);
  } catch (err) {
    return authorizationFailure(err, { caseId, ms: Date.now() - inicio });
  }
}

/**
 * A autorização ainda vale para o envelope? Conferida em TODO passo técnico.
 * Inválida → nenhum passo novo; a tela mostra o que já existe no provedor.
 */
export async function checkAuthorization(envelopeId: string, db: Db = prisma) {
  const e = await db.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { authorization: true, signers: true } });
  if (!e) return { ok: false as const, code: "ENVELOPE_NOT_FOUND", message: "Envelope não encontrado." };
  const a = e.authorization;
  if (e.cancelRequestedAt) return { ok: false as const, code: "CANCEL_REQUESTED", message: "Cancelamento solicitado: nenhum novo passo de envio será executado.", envelope: e };
  const falha = (code: string, message: string) => ({ ok: false as const, code, message, envelope: e });
  if (a.state !== "ACTIVE") return falha("AUTHORIZATION_REVOKED", `Autorização de envio ${a.state === "REVOKED" ? `revogada (${a.revokedReason})` : "encerrada"}.`);
  const v = await db.contractDocumentVersion.findFirst({ where: { id: e.versionId }, select: { status: true, pdfHash: true } });
  if (!v || v.status === "SUPERSEDED") return falha("VERSION_SUPERSEDED", "A versão autorizada foi substituída.");
  if (v.pdfHash !== a.pdfSha256) return falha("PDF_CHANGED", "O PDF da versão não é o autorizado.");
  const ap = await db.contractApproval.findFirst({ where: { id: a.approvalId }, select: { state: true } });
  if (ap?.state !== "ACTIVE") return falha("APPROVAL_REVOKED", "A aprovação da versão foi revogada.");
  const plano = a.plan as unknown as SendPlan;
  if (planHash(plano, e.versionId, a.pdfSha256) !== a.planHash) return falha("PLAN_TAMPERED", "O plano gravado não confere com o autorizado.");
  const doPlano = new Set(plano.signers.map((s) => `${s.email.trim().toLowerCase()}|${s.qualification}|${s.auth}|${s.partyRole}`));
  const dosRows = new Set(e.signers.map((s) => `${s.email}|${s.qualification}|${s.auth}|${s.partyRole}`));
  if (doPlano.size !== dosRows.size || [...doPlano].some((x) => !dosRows.has(x))) return falha("SIGNERS_CHANGED", "Os signatários não conferem com o plano autorizado.");
  if (!environmentAllowed(e.environment)) return falha("ENVIRONMENT_DISABLED", "Ambiente desligado.");
  return { ok: true as const, envelope: e, authorization: a, plan: plano };
}

/** Descreve o que JÁ existe no provedor (para quem precisa decidir). */
export function externalSituation(e: { externalEnvelopeId: string | null; externalDocumentId: string | null; activatedAt: Date | null; notifiedAt: Date | null; environment: string }) {
  if (!e.externalEnvelopeId) return "Nada foi criado no Clicksign.";
  const partes = [`Envelope ${e.externalEnvelopeId} existe no Clicksign (${e.environment})`];
  partes.push(e.externalDocumentId ? "com o documento enviado" : "sem documento");
  partes.push(e.activatedAt ? "ATIVADO (signatários podem assinar)" : "em rascunho, não ativado");
  if (e.notifiedAt) partes.push("notificação disparada");
  return `${partes.join(", ")}.`;
}

/**
 * Revogação ligada à aprovação (nova versão, fonte, decisão, revogação manual):
 * a autorização deixa de valer e os passos pendentes param. Envelope já
 * ATIVADO continua no provedor — o sistema avisa, NÃO cancela sozinho.
 */
export async function revokeSendAuthorizations(db: Db, caseId: string, reason: string, by: string): Promise<void> {
  const ativas = await db.contractSendAuthorization.findMany({ where: { caseId, state: "ACTIVE" }, include: { envelope: true } });
  for (const a of ativas) {
    await db.contractSendAuthorization.update({ where: { id: a.id }, data: { state: "REVOKED", revokedAt: new Date(), revokedReason: reason.slice(0, 80) } });
    const e = a.envelope;
    if (e && ["PREPARING", "SENT", "PARTIALLY_SIGNED"].includes(e.state)) {
      const ativo = !!e.activatedAt;
      await db.contractSignatureEnvelope.update({
        where: { id: e.id },
        data: ativo
          ? { attentionReason: `Aprovação/autorização revogada (${reason}) com o envelope ATIVO no Clicksign. Ele NÃO foi cancelado automaticamente: decida cancelar o envio. ${externalSituation(e)}` }
          : { state: "NEEDS_ATTENTION", attentionReason: `Autorização revogada (${reason}) antes de concluir a preparação: nenhum passo novo será executado. ${externalSituation(e)}` },
      });
      if (!ativo) await db.contractCase.updateMany({ where: { id: caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } });
    }
    await auditUpdate(db as any, "ContractSendAuthorization", a.id, { state: "ACTIVE" }, { state: "REVOKED" }, { origin: "JOB", actorEmail: by, correlationId: caseId, reason: `Autorização de envio revogada: ${reason}` });
  }
}

// ---------------------------------------------------------------------------
// Execução imediata (mesma fila) e cancelamento externo
// ---------------------------------------------------------------------------

/** Executa já os passos pendentes deste envelope (mesma fila e travas do n8n). */
export async function advanceEnvelope(envelopeId: string, actor: { userId: string; email: string }, maxSteps = 30) {
  const { runOperationNow } = await import("@/lib/contract-integrations/run-now");
  let passos = 0;
  let ultimo = "NENHUM";
  while (passos < maxSteps) {
    const t = await prisma.contractAutomationTask.findFirst({
      where: { channel: "OPERATION", kind: { startsWith: "clicksign_" }, businessKey: { contains: envelopeId }, state: { in: ["PENDING", "RETRY_SCHEDULED"] }, availableAt: { lte: new Date() } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    if (!t) break;
    const r = await runOperationNow(t.id, actor, 1);
    passos++;
    if (!r.ok) return { ok: false as const, error: r.error, steps: passos };
    ultimo = r.lastState;
    if (r.lastState !== "COMPLETED") break;
  }
  return { ok: true as const, steps: passos, lastState: ultimo };
}

export { cancelEnvelope } from "./cancel";

// ---------------------------------------------------------------------------
// Parada dos passos e conciliação VERIFICADA no provedor
// ---------------------------------------------------------------------------

/** Autorização inválida no meio do envio: para os passos e mostra o estado externo. */
export async function haltEnvelope(envelopeId: string | null, code: string, message: string) {
  if (!envelopeId) return;
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId } });
  if (!e || !["PREPARING", "SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION"].includes(e.state)) return;
  const texto = `${message} Passos pendentes interrompidos (${code}). ${externalSituation(e)}${e.activatedAt ? " O envelope NÃO foi cancelado automaticamente." : ""}`;
  if (e.state === "PREPARING") {
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { state: "NEEDS_ATTENTION", attentionReason: texto } });
    await prisma.contractCase.updateMany({ where: { id: e.caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } });
  } else {
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { attentionReason: texto } });
  }
}

const PASSO_KIND: Record<string, string> = {
  clicksign_create_envelope: "criar o envelope", clicksign_add_document: "enviar o PDF", clicksign_add_signer: "cadastrar signatário",
  clicksign_add_requirement: "criar requisito", clicksign_activate: "ativar o envelope", clicksign_notify: "notificar os signatários",
};

/** Passo parou em conciliação/atenção (falha do provedor, efeito incerto). */
export async function noteStepProblem(envelopeId: string | null, kind: string, state: string, code: string) {
  if (!envelopeId) return;
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId } });
  if (!e) return;
  const incerto = state === "NEEDS_RECONCILIATION";
  const texto = incerto
    ? `Sem confirmação do Clicksign ao ${PASSO_KIND[kind] ?? kind} (${code}): o pedido pode ter sido processado. Nada é repetido às cegas — use “Verificar no Clicksign”. ${externalSituation(e)}`
    : `Falha ao ${PASSO_KIND[kind] ?? kind} (${code}). ${externalSituation(e)}`;
  if (e.state === "PREPARING") {
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { state: "NEEDS_ATTENTION", attentionReason: texto } });
    await prisma.contractCase.updateMany({ where: { id: e.caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } });
  } else if (["SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION"].includes(e.state)) {
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { attentionReason: texto } });
  }
}

/**
 * "Verificar no Clicksign" para o envelope cuja criação ficou incerta.
 *
 * A marca no NOME é só um localizador (`filter[name]`, Listar Envelopes v3):
 * não prova o vínculo. Antes de adotar, confere TUDO que dá para conferir:
 *  · mesma conexão/conta (a listagem só mostra envelopes da conta do token
 *    da conexão que criou este envio) e mesmo ambiente;
 *  · exatamente UM envelope com o nome exato, ainda em rascunho;
 *  · atributos = plano autorizado (prazo, política de assinatura parcial,
 *    idioma, fechamento automático, lembretes, assunto);
 *  · documentos: nenhum, ou só o nosso (nome de arquivo com a marca);
 *  · signatários: só os esperados (e-mail); requisitos: só para eles e com
 *    relacionamentos visíveis.
 * Qualquer resultado múltiplo, incompatível ou inconclusivo NÃO é adotado:
 * a tela mostra o motivo e a decisão fica com a pessoa (no painel do Clicksign).
 */
export async function verifyCreateEnvelope(envelopeId: string, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return { ok: false as const, error: "Conciliação do envio exige a permissão “Autorizar envio para assinatura”." };
  const { envelopeName, findEnvelopeByName, documentFilename } = await import("./steps");
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { case: { select: { title: true } }, signers: true, authorization: true } });
  if (!e) return { ok: false as const, error: "Envelope não encontrado." };
  if (e.externalEnvelopeId) return { ok: true as const, found: "RECORDED" as const, externalEnvelopeId: e.externalEnvelopeId };
  const task = await prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_create_envelope", businessKey: csKey.create(e.id) } });
  if (!task || task.state !== "NEEDS_RECONCILIATION") return { ok: false as const, error: "A criação deste envelope não está em conciliação." };
  const conn = await loadConnection(e.environment as ClicksignEnv);
  if (!conn) return { ok: false as const, error: "Clicksign não conectado." };
  if (conn.id !== e.connectionId || conn.environment !== e.environment) return { ok: false as const, error: "A conexão atual não é a que criou este envio (conta/ambiente diferentes): o Finance não adota envelope de outra conta.", inconclusive: true };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: e.versionId }, select: { versionNumber: true } });
  const nome = envelopeName(e.case.title, v?.versionNumber ?? 0, e.marker);
  const plano = e.authorization.plan as unknown as SendPlan;
  const problemas: string[] = [];
  let achado: { id: string; status: string };
  try {
    const achados = await findEnvelopeByName(conn, nome);
    if (achados.length === 0) return { ok: true as const, found: "NONE" as const, marker: e.marker };
    if (achados.length > 1) return { ok: false as const, error: `Há ${achados.length} envelopes com a marca ${e.marker} no Clicksign: resultado múltiplo não é adotado. Resolva no painel (exclua os rascunhos extras) e verifique de novo.` };
    achado = achados[0];
    if (achado.status !== "draft") problemas.push(`o envelope está “${achado.status}”, não em rascunho`);
    const det = await csRequest(conn, "GET", `/api/v3/envelopes/${achado.id}`);
    const at = det.json.data?.attributes ?? {};
    const confere = (campo: string, esperado: unknown, recebido: unknown, igual: (a: any, b: any) => boolean = (a, b) => a === b) => {
      if (recebido === undefined) problemas.push(`atributo ${campo} não veio na resposta (inconclusivo)`);
      else if (!igual(esperado, recebido)) problemas.push(`${campo} diferente do plano autorizado`);
    };
    confere("deadline_at", plano.deadlineAt, at.deadline_at, (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) < 60_000);
    confere("deadline_partial_signature_action", plano.partialPolicy, at.deadline_partial_signature_action);
    confere("locale", plano.locale, at.locale);
    confere("auto_close", plano.autoClose, at.auto_close);
    confere("remind_interval", plano.remindInterval, at.remind_interval, (a, b) => (a ?? null) === (b === null || b === undefined ? null : Number(b)));
    confere("default_subject", plano.subject, at.default_subject);
    const docs = await csRequest(conn, "GET", `/api/v3/envelopes/${achado.id}/documents`);
    const listaDocs: any[] = Array.isArray(docs.json.data) ? docs.json.data : [];
    if (listaDocs.some((d) => d?.attributes?.filename !== documentFilename(v?.versionNumber ?? 0, e.marker))) problemas.push("há documento que não é o deste envio");
    if (listaDocs.length > 1) problemas.push("mais de um documento no envelope");
    const sigs = await csRequest(conn, "GET", `/api/v3/envelopes/${achado.id}/signers`);
    const listaSig: any[] = Array.isArray(sigs.json.data) ? sigs.json.data : [];
    const esperados = new Set(e.signers.map((x) => x.email));
    const emails = listaSig.map((x) => String(x?.attributes?.email ?? "").toLowerCase());
    if (emails.some((m) => !esperados.has(m))) problemas.push("há signatário que não está no plano autorizado");
    if (new Set(emails).size !== emails.length) problemas.push("signatário repetido no envelope");
    const reqs = await csRequest(conn, "GET", `/api/v3/envelopes/${achado.id}/requirements`);
    const listaReq: any[] = Array.isArray(reqs.json.data) ? reqs.json.data : [];
    const idsSig = new Set(listaSig.map((x) => String(x.id)));
    for (const r of listaReq) {
      const sid = r?.relationships?.signer?.data?.id;
      if (!sid) problemas.push("requisito sem relacionamento visível (inconclusivo)");
      else if (!idsSig.has(String(sid))) problemas.push("requisito de signatário fora do plano");
    }
  } catch (err) {
    return { ok: false as const, error: err instanceof ClicksignError ? err.message : "Falha ao consultar o Clicksign." };
  }
  if (problemas.length) {
    const msg = `Envelope ${achado.id} encontrado pela marca, mas NÃO adotado: ${[...new Set(problemas)].join("; ")}. Confira no painel do Clicksign.`;
    await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { attentionReason: msg.slice(0, 1000) } });
    return { ok: false as const, error: msg, incompatible: true };
  }
  const check = await checkAuthorization(e.id);
  const a = achado;
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { externalEnvelopeId: a.id, ...(check.ok ? { step: "ADD_DOCUMENT", state: "PREPARING", attentionReason: null } : {}) } });
    await tx.contractProviderOperation.updateMany({
      where: { taskId: task.id, state: { in: ["UNKNOWN", "IN_FLIGHT"] } },
      data: { state: "SUCCEEDED", externalId: a.id, lastErrorCode: "RECONCILED_VERIFIED", reconciliationOutcome: "HAPPENED", reconciliationReference: a.id, reconciliationNote: `Conferido no Clicksign: conta/ambiente da conexão, nome com a marca ${e.marker}, rascunho, atributos do plano, documentos/signatários/requisitos compatíveis.`, reconciledById: actor.id, reconciledByLabel: actor.label, reconciledAt: new Date() },
    });
    await tx.contractAutomationTask.updateMany({ where: { id: task.id, state: "NEEDS_RECONCILIATION" }, data: { state: "COMPLETED", completedAt: new Date() } });
    if (check.ok) {
      await tx.contractCase.updateMany({ where: { id: e.caseId }, data: { signatureState: "CREATING" } });
      await enqueueTasks(tx, [{ ownerId: e.ownerId, channel: "OPERATION", kind: "clicksign_add_document", caseId: e.caseId, versionId: e.versionId, businessKey: csKey.document(e.id) }]);
    }
    await auditUpdate(tx as any, "ContractSignatureEnvelope", e.id, { externalEnvelopeId: null }, { externalEnvelopeId: a.id }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId, reason: "CLICKSIGN_CREATE_VERIFIED" });
  });
  return { ok: true as const, found: "ADOPTED" as const, externalEnvelopeId: a.id };
}

/**
 * Notificação incerta: encerrar o passo SEM reenviar (evita convite em dobro).
 * O convite fica registrado como INCERTO — nunca como entregue.
 */
export async function skipNotifyStep(envelopeId: string, note: string, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return { ok: false as const, error: "Exige a permissão “Autorizar envio para assinatura”." };
  const nota = String(note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Explique a decisão (mínimo 10 caracteres)." };
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId } });
  if (!e) return { ok: false as const, error: "Envelope não encontrado." };
  const task = await prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_notify", businessKey: csKey.notify(e.id) } });
  if (!task || task.state !== "NEEDS_RECONCILIATION") return { ok: false as const, error: "A notificação deste envelope não está em conciliação." };
  const { recordNotice } = await import("./notices");
  const { isActivationMarker } = await import("./invite-core");
  const marcador = await prisma.contractSignatureNotice.findFirst({ where: { envelopeId: e.id, kind: "INITIAL_INVITE" } });
  if (marcador && !isActivationMarker(marcador)) return { ok: false as const, error: "O convite inicial deste envelope já tem registro próprio: confira-o antes de encerrar o passo." };
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractProviderOperation.updateMany({ where: { taskId: task.id, state: { in: ["UNKNOWN", "IN_FLIGHT"] } }, data: { state: "FAILED", lastErrorCode: "SKIPPED_BY_HUMAN" } });
    await tx.contractAutomationTask.updateMany({ where: { id: task.id, state: "NEEDS_RECONCILIATION" }, data: { state: "CANCELED", failureCode: "NOTIFY_SKIPPED_BY_HUMAN" } });
    const incerto = { origin: "NOTIFY_ENDPOINT", status: "UNCERTAIN", requestedByLabel: actor.label, note: `Sem resposta do Clicksign; passo encerrado sem reenviar: ${nota.slice(0, 300)}` };
    if (!marcador) await recordNotice(tx, { ownerId: e.ownerId, envelopeId: e.id, kind: "INITIAL_INVITE", ...incerto } as Parameters<typeof recordNotice>[1]);
    else {
      // Índice único do convite inicial: o marcador da ativação (sem chamada) passa a registrar o pedido INCERTO.
      const u = await tx.contractSignatureNotice.updateMany({ where: { id: marcador.id, origin: "ACTIVATION", status: "UNVERIFIED" }, data: incerto });
      if (u.count !== 1) throw new Error("marcador do convite mudou");
      await auditUpdate(tx as any, "ContractSignatureNotice", marcador.id, { origin: marcador.origin, status: marcador.status, requestedByLabel: marcador.requestedByLabel, note: marcador.note }, incerto, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId, reason: "CLICKSIGN_NOTIFY_SKIPPED" });
    }
    await tx.contractSignatureEnvelope.update({ where: { id: e.id }, data: { step: "DONE", attentionReason: "Convite inicial INCERTO (sem resposta clara do Clicksign): o pedido pode ter saído. Encerrado sem reenviar. Confira no painel do Clicksign e com os signatários e registre o que encontrou; não reenvie por outra ação (nem lembrete) — caixa vazia não prova que nada saiu." } });
    await auditUpdate(tx as any, "ContractSignatureEnvelope", e.id, { step: e.step }, { step: "DONE" }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: e.caseId, reason: "CLICKSIGN_NOTIFY_SKIPPED" });
  });
  return { ok: true as const };
}

/**
 * "Não ocorreu" para criação de envelope: só se o Clicksign NÃO tiver nenhum
 * envelope com a marca (consulta na hora). Achou algum (compatível ou não) →
 * recusa: primeiro resolva no painel (excluir o rascunho), senão o próximo
 * envio criaria um segundo envelope.
 */
export async function confirmCreateDidNotHappen(envelopeId: string, reference: string, note: string, actor: SendActor & { canSend: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canSend) return { ok: false as const, error: "Exige a permissão “Autorizar envio para assinatura”." };
  const { envelopeName, findEnvelopeByName } = await import("./steps");
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, include: { case: { select: { title: true } } } });
  if (!e) return { ok: false as const, error: "Envelope não encontrado." };
  const task = await prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_create_envelope", businessKey: csKey.create(e.id) } });
  if (!task || task.state !== "NEEDS_RECONCILIATION") return { ok: false as const, error: "A criação deste envelope não está em conciliação." };
  const conn = await loadConnection(e.environment as ClicksignEnv);
  if (!conn) return { ok: false as const, error: "Clicksign não conectado: não dá para conferir que nada foi criado." };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: e.versionId }, select: { versionNumber: true } });
  try {
    const achados = await findEnvelopeByName(conn, envelopeName(e.case.title, v?.versionNumber ?? 0, e.marker));
    if (achados.length) return { ok: false as const, error: `Há ${achados.length} envelope(s) com a marca ${e.marker} no Clicksign: não dá para declarar que não ocorreu. Resolva no painel (exclua o rascunho) e verifique de novo.` };
  } catch (err) {
    return { ok: false as const, error: err instanceof ClicksignError ? err.message : "Falha ao consultar o Clicksign." };
  }
  const { resolveReconciliation } = await import("@/lib/contract-automation/attention");
  return resolveReconciliation(task.id, { outcome: "DID_NOT_HAPPEN", reference, note }, { label: actor.label, origin: "UI", actorId: actor.id });
}
