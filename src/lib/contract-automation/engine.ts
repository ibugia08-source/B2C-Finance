import { randomUUID } from "crypto";
import { Prisma, type ContractAutomationFailureClass, type ContractAutomationTask, type ContractAutomationTaskState } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { CONTRACT_FINANCE_TASK_KINDS, contractFinanceEnabled, FINANCE_DISABLED_CODE, isContractFinanceTask } from "@/lib/contract-finance/config";
import { CONTRACT_DRIVE_TASK_KINDS, contractDriveArchiveEnabled, disabledDriveDisposition, DRIVE_DISABLED_CODE, DRIVE_DISABLED_UNCERTAIN_CODE, isContractDriveTask } from "@/lib/contract-integrations/drive-policy";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { ApiError } from "@/lib/api/auth";
import { auditUpdate } from "@/lib/audit";
import {
  backoffSeconds,
  DEFAULT_MAX_ATTEMPTS,
  MAX_AUTOMATIC_CORRECTIONS,
  type Channel,
} from "./catalog";
import { hashLeaseToken, leaseTokenFor, leaseTokenForStored, leaseTokenMatches } from "./lease";
import { REVIEW_AGENT_KINDS, reviewPolicyOf } from "@/lib/contract-review/policy";

/**
 * MOTOR DA FILA DE AUTOMAÇÃO DE CONTRATOS (Etapa 2).
 *
 * Invariantes:
 *  · claim é atômico (SELECT … FOR UPDATE SKIP LOCKED na mesma transação do
 *    UPDATE): dois workers nunca recebem a mesma tarefa;
 *  · a mesma chave de claim devolve a MESMA reserva (ou nada) — nunca outra;
 *  · toda conclusão é "cercada" (fencing): só vale com o token do lease vigente
 *    e antes do prazo. Worker antigo, com lease vencido ou reassumido, recebe
 *    409 e não altera nada;
 *  · nada aqui chama provedor nem segura lock SQL durante chamada externa.
 *
 * O dono vem SEMPRE da credencial (runWithPrincipal no defineEndpoint); as
 * consultas cruas filtram ownerId explicitamente.
 */

/** Cliente do Prisma (normal ou de transação) — mesmos delegates. */
export type Db = typeof prisma;

export type Actor = { label: string; origin: "API" | "JOB" | "UI"; actorId?: string | null };

export type ClaimedTask = {
  id: string;
  channel: Channel;
  kind: string;
  caseId: string | null;
  versionId: string | null;
  leaseToken: string;
  leaseExpiresAt: string;
  attempt: number;
};

const LIBERA_LEASE = { leaseTokenHash: null, leaseExpiresAt: null } as const;

export async function auditTransition(
  db: Db,
  task: Pick<ContractAutomationTask, "id" | "state" | "caseId">,
  to: ContractAutomationTaskState,
  actor: Actor,
  reason?: string | null
) {
  if (task.state === to) return;
  await auditUpdate(db as any, "ContractAutomationTask", task.id, { state: task.state }, { state: to }, {
    origin: actor.origin,
    actorId: actor.actorId ?? null,
    actorEmail: actor.label,
    // Só códigos — nunca texto do contrato, saída do modelo ou credencial.
    reason: reason ?? null,
    correlationId: task.caseId,
  });
}

// ---------------------------------------------------------------------------
// Enfileirar
// ---------------------------------------------------------------------------

export type NewTask = {
  ownerId: string;
  channel: Channel;
  kind: string;
  caseId: string | null;
  versionId: string | null;
  businessKey: string;
  maxAttempts?: number;
  /** Entrada confiável dada por uma pessoa na tela (ex.: pedido ao editor). */
  input?: Prisma.InputJsonValue;
};

/** Idempotente: a mesma (dono, kind, businessKey) existe uma vez só. */
export async function enqueueTasks(db: Db, rows: NewTask[]): Promise<number> {
  if (rows.length === 0) return 0;
  const r = await db.contractAutomationTask.createMany({
    data: rows.map((t) => ({ ...t, maxAttempts: t.maxAttempts ?? DEFAULT_MAX_ATTEMPTS })),
    skipDuplicates: true,
  });
  return r.count;
}

// ---------------------------------------------------------------------------
// Claim
// ---------------------------------------------------------------------------

function claimed(t: ContractAutomationTask, token: string): ClaimedTask {
  return {
    id: t.id,
    channel: t.channel,
    kind: t.kind,
    caseId: t.caseId,
    versionId: t.versionId,
    leaseToken: token,
    leaseExpiresAt: t.leaseExpiresAt!.toISOString(),
    attempt: t.attempt,
  };
}

export async function claimTask(p: {
  ownerId: string;
  channel: Channel;
  executionId: string;
  claimKey: string;
  leaseSeconds: number;
  now?: Date;
}): Promise<ClaimedTask | null> {
  const now = p.now ?? new Date();
  leaseTokenFor("probe", "probe"); // sem segredo configurado → 503 antes de gravar qualquer coisa
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    // 1. Registro durável da chave. Conflito = a mesma chave já reservou:
    //    devolve a mesma reserva, nunca procura outra tarefa.
    const novo = await tx.$queryRaw<{ id: string }[]>`
      INSERT INTO "ContractAutomationClaim" ("id", "ownerId", "claimKey", "channel", "executionId", "createdAt")
      VALUES (${`clm_${randomUUID()}`}, ${p.ownerId}, ${p.claimKey}, ${p.channel}::"ContractAutomationChannel", ${p.executionId}, ${now})
      ON CONFLICT ("ownerId", "claimKey") DO NOTHING
      RETURNING "id"`;
    if (novo.length === 0) {
      const anterior = await tx.contractAutomationClaim.findFirst({ where: { claimKey: p.claimKey } });
      if (!anterior) throw new ApiError(409, "lease_conflict", "Reserva em andamento com esta chave. Tente de novo.");
      if (anterior.channel !== p.channel) {
        throw new ApiError(422, "idempotency_key_reused", "Esta chave de reserva já foi usada em outro canal.");
      }
      if (!anterior.taskId) return null;
      const t = await tx.contractAutomationTask.findFirst({ where: { id: anterior.taskId } });
      if (t && t.claimId === anterior.id && t.state === "LEASED" && t.leaseExpiresAt && t.leaseExpiresAt > now) {
        const token = leaseTokenForStored(anterior.id, t.id, t.leaseTokenHash);
        if (token) return claimed(t, token);
      }
      return null; // a reserva desta chave já terminou ou venceu
    }
    const claimId = novo[0].id;

    // 2. Teto de tarefas de IA simultâneas por dono (custo e cota do provedor).
    if (p.channel === "AI") {
      const { aiLimits } = await import("@/lib/contract-review/catalog");
      const emVoo = await tx.contractAutomationTask.count({ where: { ownerId: p.ownerId, channel: "AI", state: "LEASED", leaseExpiresAt: { gt: now } } });
      if (emVoo >= aiLimits().maxConcurrentAiTasks) return null;
    }

    // 3. Próxima tarefa livre — travada nesta transação; concorrentes pulam.
    // Integração financeira ADIADA: tarefas financeiras ficam ADORMECIDAS (intactas, fora da fila do n8n)
    // até a configuração ser ligada; se uma chegar a executar, executeOperation a encerra sem efeito.
    // Arquivamento no Drive DESLIGADO (drive-policy): mesmas regras — adormecidas, nunca reservadas pelo n8n.
    const adormecidas = [...(contractFinanceEnabled() ? [] : CONTRACT_FINANCE_TASK_KINDS), ...(contractDriveArchiveEnabled() ? [] : CONTRACT_DRIVE_TASK_KINDS)];
    const livre = await tx.$queryRaw<{ id: string }[]>`
      SELECT "id" FROM "ContractAutomationTask"
       WHERE "ownerId" = ${p.ownerId}
         AND "channel" = ${p.channel}::"ContractAutomationChannel"
         AND "state" IN ('PENDING', 'RETRY_SCHEDULED')
         AND "availableAt" <= ${now}
         AND "attempt" < "maxAttempts"
         AND NOT ("kind" = ANY(${adormecidas}::text[]))
         AND NOT ${revisorDispensado()}
       ORDER BY "availableAt", "createdAt"
       LIMIT 1
       FOR UPDATE SKIP LOCKED`;
    if (livre.length === 0) return null;

    const taskId = livre[0].id;
    const token = leaseTokenFor(claimId, taskId);
    const t = await tx.contractAutomationTask.update({
      where: { id: taskId },
      data: {
        state: "LEASED",
        attempt: { increment: 1 },
        leaseVersion: { increment: 1 },
        leaseTokenHash: hashLeaseToken(token),
        leaseExpiresAt: new Date(now.getTime() + p.leaseSeconds * 1000),
        claimId,
        // Contexto é de UMA tentativa: a nova reserva começa sem contexto entregue.
        contextHash: null,
        contextIssuedAt: null,
      },
    });
    await tx.contractAutomationClaim.update({ where: { id: claimId }, data: { taskId, leaseVersion: t.leaseVersion } });
    return claimed(t, token);
  });
}

// ---------------------------------------------------------------------------
// Lease: conferência e conclusão cercada
// ---------------------------------------------------------------------------

export async function requireLease(p: {
  taskId: string;
  token: string;
  channel: Channel;
  now: Date;
}): Promise<ContractAutomationTask> {
  // findFirst é escopado pelo dono da credencial: tarefa de outro dono = 404.
  const task = await prisma.contractAutomationTask.findFirst({ where: { id: p.taskId } });
  if (!task) throw new ApiError(404, "not_found", "Tarefa não encontrada.");
  if (task.channel !== p.channel) throw new ApiError(409, "channel_mismatch", "Esta tarefa é de outro canal.");
  if (task.state !== "LEASED" || !leaseTokenMatches(p.token, task.leaseTokenHash)) {
    throw new ApiError(409, "lease_conflict", "Reserva inválida ou substituída — esta execução não pode concluir a tarefa.");
  }
  if (!task.leaseExpiresAt || task.leaseExpiresAt <= p.now) {
    throw new ApiError(409, "lease_expired", "A reserva venceu — a tarefa será recuperada pela agenda.");
  }
  return task;
}

/**
 * Conclui/transiciona uma tarefa LEASED só se o token e o prazo ainda valem.
 * Falha → 409 (nada é alterado).
 */
export async function finishLeased(
  db: Db,
  task: ContractAutomationTask,
  token: string,
  now: Date,
  data: Prisma.ContractAutomationTaskUpdateManyMutationInput & { state: ContractAutomationTaskState },
  actor: Actor,
  reason?: string | null
): Promise<void> {
  const r = await db.contractAutomationTask.updateMany({
    where: { id: task.id, state: "LEASED", leaseTokenHash: hashLeaseToken(token), leaseExpiresAt: { gt: now } },
    data: { ...data, ...(data.state === "LEASED" ? {} : LIBERA_LEASE) },
  });
  if (r.count !== 1) {
    throw new ApiError(409, "lease_conflict", "Reserva inválida ou substituída — esta execução não pode concluir a tarefa.");
  }
  await auditTransition(db, task, data.state, actor, reason);
}

/** Decide o próximo estado depois de uma falha classificada. */
export function failureTransition(
  task: Pick<ContractAutomationTask, "attempt" | "maxAttempts">,
  cls: ContractAutomationFailureClass,
  code: string,
  now: Date
): { state: ContractAutomationTaskState; availableAt?: Date; failureClass: ContractAutomationFailureClass; failureCode: string; lastErrorAt: Date } {
  const repete =
    (cls === "TRANSIENT" || (cls === "SCHEMA" && task.attempt <= MAX_AUTOMATIC_CORRECTIONS)) &&
    task.attempt < task.maxAttempts;
  const base = { failureClass: cls, failureCode: code.slice(0, 80), lastErrorAt: now };
  if (cls === "AMBIGUOUS") return { ...base, state: "NEEDS_RECONCILIATION" };
  if (repete) return { ...base, state: "RETRY_SCHEDULED", availableAt: new Date(now.getTime() + backoffSeconds(task.attempt) * 1000) };
  return { ...base, state: "NEEDS_ATTENTION" };
}

/** A versão da tarefa ainda é a vigente do dossiê? (sem versão = sim) */
export async function isVersionCurrent(db: Db, task: Pick<ContractAutomationTask, "versionId" | "caseId">): Promise<boolean> {
  if (!task.versionId) return true;
  const v = await db.contractDocumentVersion.findFirst({ where: { id: task.versionId }, select: { status: true, caseId: true } });
  return !!v && v.status !== "SUPERSEDED" && v.caseId === task.caseId;
}

// ---------------------------------------------------------------------------
// Feature flag por workspace
// ---------------------------------------------------------------------------

export const AUTOMATION_FLAG = "contract_automation";

/** Automação ligada para este dono? Padrão: DESLIGADA. */
export async function automationEnabled(ownerId: string): Promise<boolean> {
  return runWithoutScope(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId }, select: { id: true } });
    if (!ws) return false;
    const flag = await prisma.featureFlag.findUnique({
      where: { workspaceId_key: { workspaceId: ws.id, key: AUTOMATION_FLAG } },
      select: { enabled: true },
    });
    return flag?.enabled === true;
  });
}

// ---------------------------------------------------------------------------
// Pipeline (máquina de estados das etapas)
// ---------------------------------------------------------------------------

const REVISORES = ["commercial_reviewer", "risk_reviewer"] as const;

/**
 * Revisor de IA de versão do fluxo "modelo aprovado" (contract-review/policy): não é reservado — nem pelo
 * n8n nem por "executar agora". A mesma regra de `reviewPolicyOf`, no SQL da reserva.
 */
const revisorDispensado = () => (Prisma.sql`("kind" = ANY(${[...REVIEW_AGENT_KINDS]}::text[]) AND EXISTS (
  SELECT 1 FROM "ContractDocumentVersion" dv
   WHERE dv."id" = "ContractAutomationTask"."versionId" AND dv."templateVersionId" IS NOT NULL AND dv."origin" <> 'EXTERNAL_EDIT'
     AND EXISTS (SELECT 1 FROM "ContractCase" cc WHERE cc."id" = dv."caseId" AND cc."signatureState" = 'NOT_SENT')))`);

/**
 * Política da versão (modelo aprovado × legado). Sem versão = legado. Dossiê já enviado/assinado conta como
 * legado aqui: o histórico dele não é mexido por esta política.
 */
export async function politicaDaVersao(db: Db, versionId: string | null) {
  if (!versionId) return "LEGADO" as const;
  const v = await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { templateVersionId: true, origin: true, case: { select: { signatureState: true } } } });
  if (!v || v.case.signatureState !== "NOT_SENT") return "LEGADO" as const;
  return reviewPolicyOf(v);
}

/**
 * Versão nova → revisão comercial e de risco (em paralelo) — só no fluxo LEGADO. No fluxo "modelo
 * aprovado" (modelo já revisado pelo usuário) nada é enfileirado: o documento segue para PDF + conferência.
 */
export async function onVersionCreated(db: Db, ownerId: string, caseId: string, versionId: string): Promise<number> {
  if ((await politicaDaVersao(db, versionId)) === "MODELO_APROVADO") {
    await db.contractCase.updateMany({ where: { id: caseId, documentState: "DRAFT" }, data: { documentState: "IN_REVIEW" } });
    return 0;
  }
  const n = await enqueueTasks(
    db,
    REVISORES.map((kind) => ({ ownerId, channel: "AI" as const, kind, caseId, versionId, businessKey: `${kind}:${versionId}` }))
  );
  await db.contractCase.updateMany({ where: { id: caseId, documentState: "DRAFT" }, data: { documentState: "IN_REVIEW" } });
  return n;
}

/**
 * Depois de uma etapa de IA concluída: libera a próxima e atualiza o estado
 * do documento. NUNCA aprova: no máximo READY_FOR_APPROVAL (decisão humana).
 */
export async function afterAiCompleted(
  db: Db,
  task: ContractAutomationTask,
  output: { findings: { severity: string }[]; readyForHumanReview: boolean; extractedFields: { path: string; valueJson: string; sourceId: string; location: string; confidence: string }[] }
): Promise<string | null> {
  if (task.kind === "extractor" && task.caseId) {
    // Extração vira EVIDÊNCIA pendente de decisão humana — não altera a ficha.
    const conf = { high: 0.9, medium: 0.6, low: 0.3 } as Record<string, number>;
    const fontes = new Set(
      (await db.contractSource.findMany({ where: { caseId: task.caseId }, select: { id: true } })).map((s) => s.id)
    );
    const linhas = output.extractedFields.filter((f) => fontes.has(f.sourceId));
    if (linhas.length) {
      await db.contractFieldEvidence.createMany({
        data: linhas.map((f) => ({
          ownerId: task.ownerId,
          caseId: task.caseId!,
          sourceId: f.sourceId,
          fieldPath: f.path,
          value: f.valueJson.slice(0, 2000),
          location: f.location.slice(0, 300),
          confidence: conf[f.confidence] ?? null,
          decision: "PENDING" as const,
          note: `Extraído por IA (tarefa ${task.id})`,
        })),
      });
    }
    return null;
  }
  if (!task.versionId || !task.caseId) return null;

  if ((REVISORES as readonly string[]).includes(task.kind)) {
    // Execução antiga (ou manual) num documento do fluxo "modelo aprovado": registra, não encadeia o final.
    if ((await politicaDaVersao(db, task.versionId)) === "MODELO_APROVADO") return null;
    const feitos = await db.contractAutomationTask.count({
      where: { versionId: task.versionId, kind: { in: [...REVISORES] }, state: "COMPLETED" },
    });
    // A tarefa atual já foi gravada como COMPLETED na mesma transação.
    if (feitos === REVISORES.length) {
      await enqueueTasks(db, [
        { ownerId: task.ownerId, channel: "AI", kind: "final_reviewer", caseId: task.caseId, versionId: task.versionId, businessKey: `final_reviewer:${task.versionId}` },
      ]);
      return "final_reviewer";
    }
    return null;
  }

  if (task.kind === "final_reviewer") return settleDocumentState(db, task.caseId, task.versionId);
  return null;
}

/**
 * Fluxo "modelo aprovado": PDF presente + verificações determinísticas vigentes e íntegras → pronto para a
 * conferência humana (READY_FOR_APPROVAL, que NÃO é aprovação); senão IN_REVIEW. Só sai de estados de
 * revisão; idempotente. Chamado depois das verificações (que rodam ao fim da renderização).
 */
export async function settleApprovedTemplateState(db: Db, caseId: string, versionId: string): Promise<string | null> {
  const v = await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { status: true, pdfHash: true, caseId: true, versionNumber: true } });
  if (!v || v.caseId !== caseId || v.status === "SUPERSEDED" || v.status === "SIGNED" || v.status === "APPROVED") return null;
  const { reviewReadiness } = await import("@/lib/contract-review/runs");
  const pronto = await reviewReadiness(versionId, db, { policy: "MODELO_APROVADO" });
  // Condição ATÔMICA: só se o dossiê ainda estiver nesta versão — callback tardio de uma versão antiga não
  // marca a versão nova (que pode ter nascido entre a leitura e a escrita).
  const emRevisao = { id: caseId, currentVersionNumber: v.versionNumber, signatureState: "NOT_SENT" as const, documentState: { in: ["DRAFT", "IN_REVIEW", "CHANGES_REQUIRED", "READY_FOR_APPROVAL"] as ("DRAFT" | "IN_REVIEW" | "CHANGES_REQUIRED" | "READY_FOR_APPROVAL")[] } };
  const pronta = !!v.pdfHash && pronto.state === "READY_FOR_HUMAN_REVIEW";
  // Pronta → READY_FOR_APPROVAL; não pronta → volta a IN_REVIEW só quem estava em revisão (DRAFT fica DRAFT).
  await db.contractCase.updateMany({
    where: pronta ? emRevisao : { ...emRevisao, documentState: { in: ["IN_REVIEW", "CHANGES_REQUIRED", "READY_FOR_APPROVAL"] } },
    data: { documentState: pronta ? "READY_FOR_APPROVAL" : "IN_REVIEW" },
  });
  return pronta ? "human_review" : "document_checks_pending";
}

/**
 * Estado do documento depois da revisão final (Etapa 5). NUNCA aprova:
 *  · regras determinísticas pendentes, desatualizadas ou impedindo a revisão
 *    (sem PDF, hash, variável sobrando…) → continua IN_REVIEW;
 *  · saída final não liberada, BLOCKER de agente ou BLOCKER determinístico
 *    aberto → CHANGES_REQUIRED;
 *  · senão → READY_FOR_APPROVAL ("pronto para revisão humana" — a aprovação
 *    é um ato humano da Etapa 7).
 * Também roda quando a revisão determinística termina depois do revisor final.
 */
export async function settleDocumentState(db: Db, caseId: string, versionId: string): Promise<string | null> {
  // Modelo aprovado: o estado sai SÓ de PDF + verificações técnicas (sem revisor final). Resultado tardio de
  // revisor nunca rebaixa; aprovado/assinado/cancelado/substituído não são tocados.
  if ((await politicaDaVersao(db, versionId)) === "MODELO_APROVADO") return settleApprovedTemplateState(db, caseId, versionId);
  const final = await db.contractAutomationTask.findFirst({ where: { versionId, kind: "final_reviewer", state: "COMPLETED" }, orderBy: { completedAt: "desc" }, select: { result: true } });
  if (!final) return null;
  const v = await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { status: true } });
  if (!v || v.status === "SUPERSEDED") return null;
  const { reviewReadiness } = await import("@/lib/contract-review/runs");
  const pronto = await reviewReadiness(versionId, db);
  // Só estados de revisão: APPROVED/SUPERSEDED/CANCELED nunca são tocados aqui.
  const emRevisao = { id: caseId, documentState: { in: ["IN_REVIEW", "CHANGES_REQUIRED", "READY_FOR_APPROVAL"] as ("IN_REVIEW" | "CHANGES_REQUIRED" | "READY_FOR_APPROVAL")[] } };
  if (pronto.state !== "READY_FOR_HUMAN_REVIEW") {
    await db.contractCase.updateMany({ where: emRevisao, data: { documentState: "IN_REVIEW" } });
    return "document_checks_pending";
  }
  // A revisão final só vale para o que ela VIU (21/10/2026): fonte ou proposta nova depois do contexto
  // deixa a execução desatualizada — o documento não avança com ela (nem CHANGES_REQUIRED nem pronto).
  const execucaoFinal = pronto.agentRuns.find((a) => a.profile === "final_reviewer");
  if (!execucaoFinal || execucaoFinal.state !== "COMPLETED" || !execucaoFinal.fresh) {
    await db.contractCase.updateMany({ where: emRevisao, data: { documentState: "IN_REVIEW" } });
    return "final_review_outdated";
  }
  // Decisões humanas contam: BLOCKER mantido/descartado com justificativa deixa de pesar.
  const bloqueia = !(final.result as any)?.readyForHumanReview || pronto.openBlockers > 0;
  await db.contractCase.updateMany({ where: emRevisao, data: { documentState: bloqueia ? "CHANGES_REQUIRED" : "READY_FOR_APPROVAL" } });
  return bloqueia ? "human_changes" : "human_review";
}

// ---------------------------------------------------------------------------
// Tick: recuperar, invalidar e liberar trabalho
// ---------------------------------------------------------------------------

/** Lease vencido: operação em voo vira UNKNOWN (conciliar); o resto tenta de novo, com limite. */
export async function recoverExpiredLeases(ownerId: string, now: Date, actor: Actor): Promise<number> {
  const vencidas = await prisma.contractAutomationTask.findMany({
    where: { ownerId, state: "LEASED", leaseExpiresAt: { lt: now } },
    take: 100,
  });
  let n = 0;
  const { resultadoRecebido, reprocessarResultadoRecebido, MAX_REPROCESSOS, REPROCESSOS_POR_TICK } = await import("./ai");
  let reprocessados = 0;
  for (const t of vencidas) {
    // IA com resultado JÁ RECEBIDO para este contexto (o processamento falhou depois): reprocessa o
    // resultado guardado em vez de marcar "resultado desconhecido" — nenhuma nova chamada ao provedor.
    const guardado = t.channel === "AI" ? resultadoRecebido(t.result) : null;
    if (guardado && t.contextHash && guardado.contextHash === t.contextHash && guardado.reprocessos < MAX_REPROCESSOS) {
      // Cada reprocessamento leva ~20 s na latência da homologação: poucos por tick; o resto fica para o próximo.
      if (reprocessados >= REPROCESSOS_POR_TICK) continue;
      reprocessados++;
      await reprocessarResultadoRecebido(t.id, actor, now);
      n++;
      continue;
    }
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const emVoo = await tx.contractProviderOperation.findFirst({ where: { taskId: t.id, state: "IN_FLIGHT" } });
      // Adaptador que confere antes de escrever pode simplesmente tentar de novo (com limite).
      const confere = emVoo && t.channel === "OPERATION" && (await import("./adapters")).adapterFor(t.kind as any).selfReconciling;
      // IA com contexto já entregue: a chamada ao provedor pode ter acontecido (e sido cobrada).
      // Resultado desconhecido NÃO é repetido sozinho — uma pessoa decide (Etapa 5).
      const iaAmbigua = t.channel === "AI" && !!t.contextIssuedAt;
      // Resultado guardado que esgotou os reprocessamentos: não é "desconhecido" — fica para uma pessoa, guardado.
      const naoProcessado = !!guardado && !!t.contextHash && guardado.contextHash === t.contextHash;
      // Integração financeira ADIADA: reserva vencida de tarefa financeira encerra, sem repetição automática.
      const financeiraDesligada = t.channel === "OPERATION" && isContractFinanceTask(t.kind) && !contractFinanceEnabled();
      // Drive DESLIGADO (drive-policy): o destino vem do estado REAL da operação no provedor — a mesma regra de
      // executeOperation —, lido travado nesta transação (o fato externo gravado por um executor atrasado espera
      // por ela): sem operação/NEW/FAILED → encerra sem efeito; IN_FLIGHT/UNKNOWN → conciliação (não confere,
      // não repete, não rebaixa o artefato); SUCCEEDED → só conclui. Nada chama o adaptador/Google aqui.
      const driveDesligado = t.channel === "OPERATION" && isContractDriveTask(t.kind) && !contractDriveArchiveEnabled();
      const opDrive = driveDesligado
        ? ((await tx.$queryRaw<{ id: string; state: string }[]>`
            SELECT "id", "state"::text AS "state" FROM "ContractProviderOperation"
             WHERE "ownerId" = ${t.ownerId} AND "operationType" = ${t.kind} AND "businessKey" = ${t.businessKey}
             FOR UPDATE`)[0] ?? null)
        : null;
      const destinoDrive = driveDesligado ? disabledDriveDisposition(opDrive?.state) : null;
      const dados = financeiraDesligada
        ? { state: "CANCELED" as const, failureClass: "PERMANENT" as const, failureCode: FINANCE_DISABLED_CODE, lastErrorAt: now }
        : destinoDrive === "FINISH"
        ? { state: "COMPLETED" as const, completedAt: now, failureClass: null, failureCode: null }
        : destinoDrive === "RECONCILE"
        ? { state: "NEEDS_RECONCILIATION" as const, failureClass: "AMBIGUOUS" as const, failureCode: DRIVE_DISABLED_UNCERTAIN_CODE, lastErrorAt: now }
        : destinoDrive === "CANCEL"
        ? { state: "CANCELED" as const, failureClass: "PERMANENT" as const, failureCode: DRIVE_DISABLED_CODE, lastErrorAt: now }
        : iaAmbigua
        ? { state: "NEEDS_ATTENTION" as const, failureClass: "AMBIGUOUS" as const, failureCode: naoProcessado ? "AI_RESULT_UNPROCESSED" : "AI_RESULT_UNKNOWN", lastErrorAt: now }
        : emVoo && !confere
          ? { state: "NEEDS_RECONCILIATION" as const, failureClass: "AMBIGUOUS" as const, failureCode: "LEASE_EXPIRED_DURING_OPERATION", lastErrorAt: now }
          : failureTransition(t, "TRANSIENT", emVoo ? "LEASE_EXPIRED_DURING_OPERATION" : "LEASE_EXPIRED", now);
      const r = await tx.contractAutomationTask.updateMany({
        where: { id: t.id, state: "LEASED", leaseVersion: t.leaseVersion, leaseExpiresAt: { lt: now } },
        data: { ...dados, ...LIBERA_LEASE },
      });
      if (r.count !== 1) return; // alguém concluiu a tempo
      // Só sem efeito iniciado o artefato volta a "não pedido"; incerto ou concluído fica como está.
      const artefatoDrive = destinoDrive === "CANCEL" && t.kind === "drive_archive_artifact" ? /^drive_archive:(.+)$/.exec(t.businessKey)?.[1] : null;
      if (artefatoDrive) await tx.contractArtifact.updateMany({ where: { id: artefatoDrive, archiveState: "PENDING" }, data: { archiveState: "NOT_REQUESTED", lastErrorCode: DRIVE_DISABLED_CODE } });
      if (destinoDrive === "RECONCILE" && opDrive?.state === "IN_FLIGHT") {
        await tx.contractProviderOperation.updateMany({ where: { id: opDrive.id, state: "IN_FLIGHT" }, data: { state: "UNKNOWN", lastErrorCode: "LEASE_EXPIRED" } });
      }
      if (iaAmbigua && t.versionId && t.caseId) {
        const { recordAgentRun } = await import("@/lib/contract-review/agent-runs");
        await recordAgentRun(tx, { task: t, state: "FAILED", now, contextHash: t.contextHash, responseId: guardado?.responseId ?? null, usage: guardado?.usage ?? null, failureCodes: [naoProcessado ? "AI_RESULT_UNPROCESSED" : "AI_RESULT_UNKNOWN"] });
      }
      if (emVoo) {
        await tx.contractProviderOperation.updateMany({ where: { id: emVoo.id, state: "IN_FLIGHT" }, data: { state: "UNKNOWN", lastErrorCode: "LEASE_EXPIRED" } });
      }
      await auditTransition(tx, t, dados.state, actor, dados.failureCode ?? (destinoDrive === "FINISH" ? "OPERATION_ALREADY_SUCCEEDED" : null));
      n++;
    });
  }
  return n;
}

/**
 * Nova reserva INTERNA para reprocessar um resultado de IA já recebido
 * (reserva anterior vencida). Mantém contexto, tentativa e o resultado
 * guardado; conta o reprocessamento; cercada por leaseVersion. Devolve o
 * corpo para o mesmo caminho de registro do ai-result.
 */
export async function relocarParaReprocessar(
  taskId: string,
  now: Date,
  actor: Actor
): Promise<{ ok: true; body: { leaseToken: string; contextHash: string; responseId: string | null; providerStatus: "completed" | "failed" | "incomplete" | "refused"; output: unknown; usage: Record<string, unknown> | null; failureCode: string | null } } | { ok: false; code: string }> {
  const { resultadoRecebido, MAX_REPROCESSOS } = await import("./ai");
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const t = await tx.contractAutomationTask.findFirst({ where: { id: taskId } });
    const g = t ? resultadoRecebido(t.result) : null;
    if (!t || t.channel !== "AI" || t.state !== "LEASED" || !t.leaseExpiresAt || t.leaseExpiresAt >= now) return { ok: false as const, code: "NOT_EXPIRED_LEASE" };
    if (!g || !t.contextHash || g.contextHash !== t.contextHash) return { ok: false as const, code: "NO_STORED_RESULT" };
    if (g.reprocessos >= MAX_REPROCESSOS) return { ok: false as const, code: "REPROCESS_LIMIT" };
    const claimId = `clm_${randomUUID()}`;
    await tx.contractAutomationClaim.create({ data: { id: claimId, ownerId: t.ownerId, claimKey: `reprocess:${claimId}`, channel: "AI", executionId: `reprocess-${claimId}`, createdAt: now } });
    const token = leaseTokenFor(claimId, t.id);
    const r = await tx.contractAutomationTask.updateMany({
      where: { id: t.id, state: "LEASED", leaseVersion: t.leaseVersion, leaseExpiresAt: { lt: now } },
      data: {
        leaseVersion: { increment: 1 }, leaseTokenHash: hashLeaseToken(token), leaseExpiresAt: new Date(now.getTime() + 120_000), claimId,
        result: { ...(t.result as Record<string, unknown>), recebido: { ...g, reprocessos: g.reprocessos + 1 } } as Prisma.InputJsonValue,
      },
    });
    if (r.count !== 1) return { ok: false as const, code: "LEASE_RACE" };
    await tx.contractAutomationClaim.update({ where: { id: claimId }, data: { taskId: t.id, leaseVersion: t.leaseVersion + 1 } });
    await auditUpdate(tx as any, "ContractAutomationTask", t.id, { reprocessos: g.reprocessos }, { reprocessos: g.reprocessos + 1 }, {
      origin: actor.origin, actorId: actor.actorId ?? null, actorEmail: actor.label, reason: "AI_RESULT_REPROCESS", correlationId: t.caseId ?? t.id,
    });
    return {
      ok: true as const,
      body: { leaseToken: token, contextHash: g.contextHash, responseId: g.responseId, providerStatus: g.providerStatus, output: g.output, usage: (g.usage as Record<string, unknown> | null) ?? null, failureCode: g.failureCode },
    };
  });
}

/**
 * Revisores de IA de versões do fluxo "modelo aprovado" que ficaram de antes (na fila, em nova tentativa,
 * pedindo atenção ou conciliação): saem como STALE com o motivo — sem chamar o provedor, sem repetição e sem
 * fabricar resultado. Execuções/achados já registrados continuam no histórico. Tarefa JÁ RESERVADA (LEASED)
 * não é tocada aqui: se ainda não recebeu contexto, `buildAiContext` a encerra antes de chamar a IA; se o
 * resultado chegar (ou for reprocessado), é registrado e `settleDocumentState` não mexe no documento.
 */
export async function retireNotRequiredReviews(ownerId: string, now: Date): Promise<number> {
  const r = await prisma.contractAutomationTask.updateMany({
    where: {
      ownerId,
      channel: "AI",
      kind: { in: [...REVIEW_AGENT_KINDS] },
      state: { in: ["PENDING", "RETRY_SCHEDULED", "NEEDS_ATTENTION", "NEEDS_RECONCILIATION"] },
      // Só rascunhos ainda não enviados; dossiê enviado/assinado fica como está.
      version: { templateVersionId: { not: null }, origin: { not: "EXTERNAL_EDIT" }, case: { signatureState: "NOT_SENT" } },
    },
    data: { state: "STALE", failureCode: REVIEW_NOT_REQUIRED_CODE, lastErrorAt: now },
  });
  return r.count;
}
export const REVIEW_NOT_REQUIRED_CODE = "REVIEW_NOT_REQUIRED_APPROVED_TEMPLATE";

/** Tentativas de IA de uma versão substituída não são pendências do contrato atual.
 * Preserva entrada, resultado e código da falha original; audita apenas o encerramento.
 * Não toca em operações externas, reservas em andamento, mensagens ou documentos. */
export async function retireObsoleteAiTasks(ownerId: string, actor: Actor, now: Date = new Date()): Promise<number> {
  return prisma.$transaction(async (raw) => {
    const tx = raw as unknown as Db;
    // Até 5 tarefas por rodada: ~11 idas × 0,45 s na homologação; prazo local de 15 s.
    const rows = await tx.contractAutomationTask.findMany({ where: { ownerId, channel: "AI", state: { in: ["PENDING", "RETRY_SCHEDULED", "NEEDS_ATTENTION"] }, version: { status: "SUPERSEDED" } }, take: 5 });
    let count = 0;
    for (const t of rows) {
      const changed = await tx.contractAutomationTask.updateMany({ where: { id: t.id, ownerId, channel: "AI", state: t.state, version: { status: "SUPERSEDED" } }, data: { state: "STALE", completedAt: now } });
      if (changed.count) { count++; await auditTransition(tx, t, "STALE", actor, "VERSION_SUPERSEDED"); }
    }
    return count;
  }, { timeout: 15_000, maxWait: 10_000 });
}

/** Uma janela que falhou só deixa a atenção depois de OUTRA sincronização cobrir seu corte.
 * Não transforma falha em sucesso; preserva o erro e encerra a tarefa antiga com auditoria. */
export async function retireCoveredFormFailures(ownerId: string, actor: Actor, now: Date = new Date()): Promise<number> {
  return prisma.$transaction(async (raw) => {
    const tx = raw as unknown as Db;
    const rows = await tx.contractAutomationTask.findMany({ where: { ownerId, kind: "forms_sync_page", state: "NEEDS_ATTENTION" }, take: 5, orderBy: { updatedAt: "asc" } });
    let count = 0;
    for (const t of rows) {
      const id = /^forms_sync_page:(fsw_[a-f0-9]{24}):\d+$/.exec(t.businessKey)?.[1];
      if (!id) continue;
      const w = await tx.contractFormSyncWindow.findFirst({ where: { id, ownerId, state: "FAILED" }, select: { startedAt: true, filterFrom: true, formConnectionId: true, formConnection: { select: { cursorAt: true, connection: { select: { state: true } } } } } });
      if (!w?.formConnection.cursorAt || w.formConnection.cursorAt < w.startedAt || w.formConnection.connection.state !== "ACTIVE") continue;
      // Um cursor movido por reconfiguração não prova cobertura. Exige janela concluída
      // do mesmo formulário que tenha relido desde o início do intervalo que falhou.
      const covered = await tx.contractFormSyncWindow.findFirst({ where: { ownerId, formConnectionId: w.formConnectionId, state: "COMPLETED", startedAt: { gte: w.startedAt }, ...(w.filterFrom ? { OR: [{ filterFrom: null }, { filterFrom: { lte: w.filterFrom } }] } : { filterFrom: null }) }, select: { id: true } });
      if (!covered) continue;
      const changed = await tx.contractAutomationTask.updateMany({ where: { id: t.id, ownerId, state: "NEEDS_ATTENTION" }, data: { state: "CANCELED", completedAt: now } });
      if (changed.count) { count++; await auditTransition(tx, t, "CANCELED", actor, "FORMS_FAILURE_COVERED_BY_CURSOR"); }
    }
    return count;
  }, { timeout: 15_000, maxWait: 10_000 });
}

/** Tarefas ainda não executadas de versão substituída não rodam mais. */
export async function markStaleTasks(ownerId: string, now: Date): Promise<number> {
  const r = await prisma.contractAutomationTask.updateMany({
    where: {
      ownerId,
      state: { in: ["PENDING", "RETRY_SCHEDULED", "WAITING_EXTERNAL"] },
      version: { status: "SUPERSEDED" },
    },
    data: { state: "STALE", failureCode: "VERSION_SUPERSEDED", lastErrorAt: now },
  });
  return r.count;
}

/** Fatos do domínio (outbox) → tarefas. Só roda com a automação ligada. */
export async function dispatchOutbox(ownerId: string, now: Date): Promise<number> {
  const eventos = await prisma.contractIntegrationOutbox.findMany({
    where: { ownerId, state: "PENDING" },
    orderBy: { createdAt: "asc" },
    take: 50,
  });
  let enfileiradas = 0;
  for (const ev of eventos) {
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const marcado = await tx.contractIntegrationOutbox.updateMany({
        where: { id: ev.id, state: "PENDING" },
        data: { state: "DISPATCHED", dispatchedAt: now, attempts: { increment: 1 } },
      });
      if (marcado.count !== 1) return; // outro tick pegou
      if (ev.eventType === "contract.version_created" && ev.versionId) {
        const v = await tx.contractDocumentVersion.findFirst({ where: { id: ev.versionId }, select: { status: true } });
        if (v && v.status !== "SUPERSEDED") enfileiradas += await onVersionCreated(tx, ownerId, ev.caseId, ev.versionId);
      } else if (ev.eventType === "contract.intake_received") {
        const sourceId = String((ev.payload as any)?.sourceId ?? "");
        // Fonte FORM estruturada (Google Forms ou formulário público): os campos JÁ entraram pelo mapeamento
        // determinístico, com evidências e respostas originais guardadas. Na jornada aprovada, dado de cliente
        // só vai à IA depois da escolha do modelo (geração → revisores); a chegada pela sincronização não
        // dispara o extrator (25/10/2026). A origem vem da FONTE do mesmo dono e dossiê do evento, pelo tipo
        // gravado — nunca por título. O evento fica DISPATCHED no histórico; origens não-FORM seguem como antes.
        const fonte = sourceId ? await tx.contractSource.findFirst({ where: { id: sourceId, ownerId, caseId: ev.caseId }, select: { type: true } }) : null;
        if (fonte && fonte.type !== "FORM") {
          enfileiradas += await enqueueTasks(tx, [
            { ownerId, channel: "AI", kind: "extractor", caseId: ev.caseId, versionId: null, businessKey: `extractor:source:${sourceId}` },
          ]);
        }
      }
    });
  }
  return enfileiradas;
}

export async function tick(ownerId: string, actor: Actor, now: Date = new Date()) {
  const recovered = await recoverExpiredLeases(ownerId, now, actor);
  const stale = (await retireObsoleteAiTasks(ownerId, actor, now)) + (await retireCoveredFormFailures(ownerId, actor, now)) + (await markStaleTasks(ownerId, now)) + (await retireNotRequiredReviews(ownerId, now));
  const enabled = await automationEnabled(ownerId);
  const { tickForms } = await import("@/lib/contract-integrations/forms");
  const { pausedConnectionCount } = await import("@/lib/google/connection");
  // Janelas do Forms só com a automação ligada; conexão pausada não agenda nada (sem laço).
  const { tickRender } = await import("@/lib/contract-render/finance");
  // Coleta de render perdido não depende da flag: é a conclusão de um pedido já feito.
  const coletas = await tickRender(ownerId, now);
  // Rótulo do arquivamento de envelopes concluídos (derivado dos arquivos; sem reenvio). Não depende da flag.
  const { refreshStaleArchiveStates } = await import("@/lib/clicksign/archive-state");
  await refreshStaleArchiveStates().catch((e) => console.error(`[arquivo] recálculo da agenda falhou (code=${String((e as { code?: unknown })?.code ?? (e as Error)?.name ?? "Error").slice(0, 40)})`));
  const enqueued = coletas + (enabled ? (await dispatchOutbox(ownerId, now)) + (await tickForms(ownerId, now)) : 0);
  return { enqueued, recovered, pausedConnections: await pausedConnectionCount(ownerId), stale, automationEnabled: enabled };
}

/**
 * Reserva de UMA tarefa específica, para a pessoa que pediu "executar agora"
 * na tela (mesma fila, mesmo lease e fencing do n8n — não é uma 2ª fila).
 * Se a tarefa não estiver livre (já reservada pelo n8n, concluída…) → null.
 */
export async function claimSpecificTask(p: { ownerId: string; taskId: string; executionId: string; leaseSeconds?: number; now?: Date }): Promise<ClaimedTask | null> {
  const now = p.now ?? new Date();
  leaseTokenFor("probe", "probe");
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const livre = await tx.$queryRaw<{ id: string; channel: Channel }[]>`
      SELECT "id", "channel"::text AS "channel" FROM "ContractAutomationTask"
       WHERE "ownerId" = ${p.ownerId} AND "id" = ${p.taskId}
         AND "state" IN ('PENDING', 'RETRY_SCHEDULED') AND "attempt" < "maxAttempts"
         AND NOT ${revisorDispensado()}
       FOR UPDATE SKIP LOCKED`;
    if (livre.length === 0) return null;
    const claimId = `clm_${randomUUID()}`;
    await tx.contractAutomationClaim.create({
      data: { id: claimId, ownerId: p.ownerId, claimKey: `ui:${p.executionId}`, channel: livre[0].channel, executionId: p.executionId, createdAt: now },
    });
    const token = leaseTokenFor(claimId, p.taskId);
    const t = await tx.contractAutomationTask.update({
      where: { id: p.taskId },
      data: {
        state: "LEASED", attempt: { increment: 1 }, leaseVersion: { increment: 1 }, leaseTokenHash: hashLeaseToken(token),
        leaseExpiresAt: new Date(now.getTime() + (p.leaseSeconds ?? 120) * 1000), claimId, availableAt: now,
        contextHash: null, contextIssuedAt: null,
      },
    });
    await tx.contractAutomationClaim.update({ where: { id: claimId }, data: { taskId: t.id, leaseVersion: t.leaseVersion } });
    return claimed(t, token);
  });
}
