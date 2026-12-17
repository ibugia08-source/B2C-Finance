import type { ContractProviderOperation } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { contractFinanceEnabled, FINANCE_DISABLED_CODE, isContractFinanceTask } from "@/lib/contract-finance/config";
import { contractDriveArchiveEnabled, disabledDriveDisposition, DRIVE_DISABLED_CODE, DRIVE_DISABLED_UNCERTAIN_CODE, isContractDriveTask } from "@/lib/contract-integrations/drive-policy";
import { ApiError } from "@/lib/api/auth";
import { hashDoPedido } from "@/lib/api/idempotency";
import { adapterFor, type OperationOutcome } from "./adapters";
import type { OperationKind } from "./catalog";
import { envelopeIdOf, isSendStep } from "@/lib/clicksign/steps";
import { checkAuthorization, haltEnvelope, noteStepProblem } from "@/lib/clicksign/send";
import { failureTransition, finishLeased, isVersionCurrent, requireLease, type Actor, type Db } from "./engine";

/**
 * EXECUTE — um passo externo por tarefa (Etapa 2).
 *
 * Só executa o `kind` gravado na tarefa (nada vem do chamador). Toda chamada
 * externa passa por ContractProviderOperation, única por (dono, operação,
 * chave de negócio):
 *   SUCCEEDED → não chama de novo, só conclui;
 *   IN_FLIGHT/UNKNOWN → não chama de novo: conciliação humana/automática;
 *   NEW/FAILED → marca IN_FLIGHT (commit) → chama → grava o desfecho.
 * Nenhum lock SQL fica aberto durante a chamada. Se o lease venceu enquanto
 * o provedor respondia, o desfecho da OPERAÇÃO é gravado assim mesmo (é
 * fato externo) e a tarefa responde 409 — quem a reassumir vê SUCCEEDED e
 * não repete o efeito.
 */

/**
 * Prazo LOCAL da transação de checkpoint (24/10/2026). Ela faz até ~6 idas ao banco (criar/ler a
 * operação, marcar IN_FLIGHT e, se já decidida, concluir a tarefa com auditoria); na homologação cada
 * ida custa ~0,41–0,46 s (RUNBOOK, medição de 20/10/2026), o que encosta nos 5 s padrão. Só esta
 * transação; o padrão global do Prisma não muda.
 */
export const OPERATION_CHECKPOINT_TX = { timeout: 15_000, maxWait: 10_000 };

/**
 * Código SEGURO de uma exceção para log e `lastErrorCode`: código do Prisma (P2028…), do provedor
 * (CLICKSIGN_…, DRIVE_…) ou o nome da classe. Nunca a mensagem (pode conter dados).
 */
export function safeErrorCode(err: unknown): string {
  const c = (err as { code?: unknown } | null)?.code;
  if (typeof c === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{1,47}$/.test(c)) return c;
  const n = err instanceof Error ? err.name : "";
  return /^[A-Za-z][A-Za-z0-9_]{1,47}$/.test(n) ? n : "UNKNOWN";
}

export type ExecuteState = "COMPLETED" | "WAITING_EXTERNAL" | "NEEDS_RECONCILIATION" | "RETRY_SCHEDULED" | "NEEDS_ATTENTION";

export async function executeOperation(p: { taskId: string; leaseToken: string; actor: Actor; now?: Date }): Promise<{ taskState: ExecuteState; caseId: string | null }> {
  const now = p.now ?? new Date();
  const task = await requireLease({ taskId: p.taskId, token: p.leaseToken, channel: "OPERATION", now });
  const kind = task.kind as OperationKind;
  const passoDeEnvio = isSendStep(kind);
  const fim = async (db: Db, data: Parameters<typeof finishLeased>[4], reason?: string | null) => {
    await finishLeased(db, task, p.leaseToken, now, data, p.actor, reason);
    // Passo do envio parado (conciliação/atenção): o envelope mostra o motivo e o estado externo.
    if (passoDeEnvio && (data.state === "NEEDS_RECONCILIATION" || data.state === "NEEDS_ATTENTION") && data.failureClass !== "APPROVAL_REQUIRED") {
      await noteStepProblem(envelopeIdOf(task.businessKey), kind, data.state, String(data.failureCode ?? ""));
    }
    // Arquivo assinado no Drive: com a tarefa já no estado final, recalcula o rótulo do envelope (só fora de
    // transação; a tarefa vale mesmo se o recálculo falhar — a agenda corrige depois).
    if (kind === "drive_archive_artifact" && db === (prisma as unknown as Db)) await recalcularRotulo();
    return { taskState: data.state as ExecuteState, caseId: task.caseId };
  };
  const recalcularRotulo = async () => {
    const artefato = /^drive_archive:(.+)$/.exec(task.businessKey)?.[1];
    if (!artefato) return;
    const { refreshArchiveStateForArtifact } = await import("@/lib/clicksign/archive-state");
    await refreshArchiveStateForArtifact(artefato).catch((e) => console.error(`[arquivo] rótulo do envelope não recalculado (artifactId=${artefato}, code=${safeErrorCode(e)})`));
  };

  // Envio para assinatura: autorização HUMANA vigente (versão, aprovação, hash
  // do PDF, hash do plano, signatários, ambiente) conferida ANTES de cada passo.
  // Inválida → nenhum passo novo; nada é cancelado no provedor automaticamente.
  // Credencial de automação (n8n), chat e agentes nunca criam essa autorização.
  if (passoDeEnvio) {
    const g = await checkAuthorization(envelopeIdOf(task.businessKey) ?? "");
    if (!g.ok) {
      await haltEnvelope(envelopeIdOf(task.businessKey), g.code, g.message);
      return fim(prisma, { state: "NEEDS_ATTENTION", failureClass: "APPROVAL_REQUIRED", failureCode: `SEND_AUTHORIZATION_INVALID:${g.code}`.slice(0, 80), lastErrorAt: now }, "SEND_AUTHORIZATION_INVALID");
    }
  }

  // Integração contratos ↔ financeiro ADIADA (contract-finance/config): tarefa antiga é encerrada
  // sem efeito (nenhuma operação/checkpoint) e sem repetição; o registro fica no histórico.
  if (isContractFinanceTask(kind) && !contractFinanceEnabled()) {
    return fim(prisma, { state: "CANCELED", failureClass: "PERMANENT", failureCode: FINANCE_DISABLED_CODE, lastErrorAt: now }, FINANCE_DISABLED_CODE);
  }

  // Arquivamento de contratos no Drive DESLIGADO (contract-integrations/drive-policy): tarefa antiga não
  // faz upload. Sem efeito iniciado → encerrada (o artefato volta a "não pedido", tudo numa transação);
  // efeito iniciado e incerto → conciliação humana; operação já concluída → segue e só fecha a tarefa.
  if (isContractDriveTask(kind) && !contractDriveArchiveEnabled()) {
    const op = await prisma.contractProviderOperation.findFirst({ where: { operationType: kind, businessKey: task.businessKey }, select: { id: true, state: true } });
    const destino = disabledDriveDisposition(op?.state);
    if (destino === "CANCEL") {
      const r = await prisma.$transaction(async (txRaw) => {
        const tx = txRaw as unknown as Db;
        const artefato = kind === "drive_archive_artifact" ? /^drive_archive:(.+)$/.exec(task.businessKey)?.[1] : null;
        if (artefato) await tx.contractArtifact.updateMany({ where: { id: artefato, archiveState: "PENDING" }, data: { archiveState: "NOT_REQUESTED", lastErrorCode: DRIVE_DISABLED_CODE } });
        return fim(tx, { state: "CANCELED", failureClass: "PERMANENT", failureCode: DRIVE_DISABLED_CODE, lastErrorAt: now }, DRIVE_DISABLED_CODE);
      }, OPERATION_CHECKPOINT_TX);
      if (kind === "drive_archive_artifact") await recalcularRotulo();
      return r;
    }
    if (destino === "RECONCILE") {
      if (op?.state === "IN_FLIGHT") await prisma.contractProviderOperation.updateMany({ where: { id: op.id, state: "IN_FLIGHT" }, data: { state: "UNKNOWN", lastErrorCode: DRIVE_DISABLED_UNCERTAIN_CODE } });
      return fim(prisma, { state: "NEEDS_RECONCILIATION", failureClass: "AMBIGUOUS", failureCode: DRIVE_DISABLED_UNCERTAIN_CODE, lastErrorAt: now }, DRIVE_DISABLED_UNCERTAIN_CODE);
    }
  }

  if (!(await isVersionCurrent(prisma, task))) {
    await finishLeased(prisma, task, p.leaseToken, now, { state: "STALE", failureCode: "VERSION_SUPERSEDED", lastErrorAt: now }, p.actor, "VERSION_SUPERSEDED");
    throw new ApiError(409, "stale_version", "A versão desta operação foi substituída — operação encerrada como obsoleta.", undefined, { taskState: "STALE" });
  }

  const adapter = adapterFor(kind);
  if (!adapter.implemented) {
    // Explícito: sem chamada externa, sem simular sucesso.
    return fim(prisma, { state: "NEEDS_ATTENTION", failureClass: "NOT_IMPLEMENTED", failureCode: `OPERATION_NOT_IMPLEMENTED:${kind}`, lastErrorAt: now }, `OPERATION_NOT_IMPLEMENTED:${kind}`);
  }

  // Checkpoint antes da chamada (transação curta).
  const requestHash = hashDoPedido({ kind, businessKey: task.businessKey, caseId: task.caseId, versionId: task.versionId });
  // Efeito já gravado no domínio (ex.: ID do envelope persistido antes de a operação concluir)?
  const jaGravado = adapter.alreadyRecorded ? await adapter.alreadyRecorded(kind, task.businessKey) : null;
  const preparo = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractProviderOperation.createMany({
      data: [{ ownerId: task.ownerId, taskId: task.id, operationType: kind, businessKey: task.businessKey, requestHash }],
      skipDuplicates: true,
    });
    const op = (await tx.contractProviderOperation.findFirst({ where: { operationType: kind, businessKey: task.businessKey } }))!;
    if (op.state === "SUCCEEDED") return { decidido: await fim(tx, { state: "COMPLETED", completedAt: now }, "OPERATION_ALREADY_SUCCEEDED") };
    if (jaGravado && (op.state === "IN_FLIGHT" || op.state === "UNKNOWN")) {
      await tx.contractProviderOperation.update({ where: { id: op.id }, data: { state: "SUCCEEDED", externalId: jaGravado, lastErrorCode: "RECOVERED_FROM_DOMAIN_CHECKPOINT" } });
      return { decidido: await fim(tx, { state: "COMPLETED", completedAt: now }, "RECOVERED_FROM_DOMAIN_CHECKPOINT") };
    }
    // Uma reserva pode ser reenviada com outra chave HTTP. IN_FLIGHT não é uma
    // nova tentativa: só a recuperação do lease pode transformá-la em UNKNOWN.
    if (op.state === "IN_FLIGHT") throw new ApiError(409, "lease_conflict", "Esta operação já está em execução. Aguarde a conclusão ou a recuperação da reserva.");
    // Adaptador que confere antes de escrever: desconhecido = conferir de novo (não é repetição cega).
    if (op.state === "UNKNOWN" && !adapter.selfReconciling) {
      return { decidido: await fim(tx, { state: "NEEDS_RECONCILIATION", failureClass: "AMBIGUOUS", failureCode: "PROVIDER_OUTCOME_UNKNOWN", lastErrorAt: now }, "PROVIDER_OUTCOME_UNKNOWN") };
    }
    const marcado = await tx.contractProviderOperation.updateMany({
      where: { id: op.id, state: { in: adapter.selfReconciling ? ["NEW", "FAILED", "UNKNOWN"] : ["NEW", "FAILED"] } },
      data: { state: "IN_FLIGHT", attempts: { increment: 1 }, lastErrorCode: null },
    });
    if (marcado.count !== 1) throw new ApiError(409, "lease_conflict", "Operação já em execução por outra reserva.");
    return { op };
  }, OPERATION_CHECKPOINT_TX);
  if ("decidido" in preparo) return preparo.decidido!;
  const op = preparo.op as ContractProviderOperation;

  let outcome: OperationOutcome;
  try {
    outcome = await adapter.run({
      ownerId: task.ownerId,
      task: { id: task.id, kind, caseId: task.caseId, versionId: task.versionId, businessKey: task.businessKey, attempt: task.attempt },
      operation: { id: op.id, requestHash, checkpoint: op.checkpoint },
    });
  } catch (err) {
    // Exceção depois de iniciar: não se sabe se o efeito ocorreu. O código seguro fica na operação,
    // na tarefa e no log (antes era só "ADAPTER_EXCEPTION": a causa não podia ser correlacionada).
    const codigo = safeErrorCode(err);
    console.error(`[operacao] exceção no adaptador (kind=${kind}, taskId=${task.id}, attempt=${task.attempt}, code=${codigo})`);
    outcome = { type: "AMBIGUOUS", code: `ADAPTER_EXCEPTION:${codigo}`.slice(0, 80) };
  }

  // 1º o fato externo (independe do lease), depois a tarefa (cercada).
  const estadoOp =
    outcome.type === "SUCCEEDED" || outcome.type === "WAITING_EXTERNAL" ? "SUCCEEDED" : outcome.type === "AMBIGUOUS" ? "UNKNOWN" : "FAILED";
  await prisma.contractProviderOperation.update({
    where: { id: op.id },
    data: {
      state: estadoOp,
      externalId: outcome.type === "SUCCEEDED" ? outcome.externalId ?? null : outcome.type === "WAITING_EXTERNAL" ? outcome.externalRef : op.externalId,
      checkpoint: ("checkpoint" in outcome && outcome.checkpoint ? outcome.checkpoint : (op.checkpoint ?? undefined)) as any,
      lastErrorCode: outcome.type === "FAILED" || outcome.type === "AMBIGUOUS" ? outcome.code.slice(0, 80) : null,
    },
  });

  switch (outcome.type) {
    case "SUCCEEDED":
      return fim(prisma, { state: "COMPLETED", completedAt: now, failureClass: null, failureCode: null });
    case "WAITING_EXTERNAL":
      return fim(prisma, { state: "WAITING_EXTERNAL", externalRef: outcome.externalRef.slice(0, 200) });
    case "AMBIGUOUS":
      // Quem confere sozinho volta para a fila (com recuo e limite); esgotado → conciliação humana.
      if (adapter.selfReconciling && task.attempt < task.maxAttempts) {
        return fim(prisma, { state: "RETRY_SCHEDULED", availableAt: new Date(now.getTime() + 60_000), failureClass: "AMBIGUOUS", failureCode: outcome.code.slice(0, 80), lastErrorAt: now }, outcome.code);
      }
      return fim(prisma, { state: "NEEDS_RECONCILIATION", failureClass: "AMBIGUOUS", failureCode: outcome.code.slice(0, 80), lastErrorAt: now }, outcome.code);
    case "FAILED": {
      const t = failureTransition(task, outcome.failureClass, outcome.code, now);
      return fim(prisma, t, t.failureCode);
    }
  }
}
