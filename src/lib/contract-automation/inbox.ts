import { prisma } from "@/lib/prisma";
import { hashDoPedido } from "@/lib/api/idempotency";
import { auditTransition, isVersionCurrent, type Actor, type Db } from "./engine";

/**
 * INBOX DE CALLBACKS DE PROVEDOR (Etapa 2).
 *
 * Retoma uma tarefa WAITING_EXTERNAL quando o provedor avisa que terminou.
 * Garantias:
 *  · deduplicação persistente por (provedor, ambiente, id do evento) — o
 *    mesmo callback repetido não conclui de novo nem cria nada;
 *  · o dono vem de quem chama (conexão autenticada), nunca do payload;
 *  · callback de versão que não é a da tarefa, ou de versão substituída, é
 *    ignorado e não altera a versão atual.
 *
 * As rotas de webhook (Clicksign, renderizador) chegam nas etapas 4 e 7 e
 * vão chamar esta função depois de validar assinatura/HMAC.
 */

export type ProviderEvent = {
  ownerId: string;
  provider: string;
  environment: "sandbox" | "production" | "test";
  externalEventId: string;
  eventType: string;
  taskId: string;
  versionId: string | null;
  /** Mínimo necessário (ids/estados) — nunca o documento. */
  payload: Record<string, unknown>;
};

export type ProviderEventResult = {
  duplicate: boolean;
  state: "PROCESSED" | "IGNORED" | "RECEIVED" | "FAILED";
  reason?: string;
};

export async function receiveProviderEvent(ev: ProviderEvent, actor: Actor, now: Date = new Date()): Promise<ProviderEventResult> {
  const criado = await prisma.contractIntegrationInbox.createMany({
    data: [
      {
        ownerId: ev.ownerId,
        provider: ev.provider,
        environment: ev.environment,
        externalEventId: ev.externalEventId,
        eventType: ev.eventType,
        taskId: ev.taskId,
        payloadHash: hashDoPedido(ev.payload),
        payload: ev.payload as any,
      },
    ],
    skipDuplicates: true,
  });
  const linha = await prisma.contractIntegrationInbox.findFirst({
    where: { provider: ev.provider, environment: ev.environment, externalEventId: ev.externalEventId },
  });
  if (criado.count === 0 || !linha) {
    // Repetido (ou de outro dono, que nem aparece aqui): nenhum efeito novo.
    return { duplicate: true, state: (linha?.state as ProviderEventResult["state"]) ?? "IGNORED" };
  }

  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const ignora = async (reason: string): Promise<ProviderEventResult> => {
      await tx.contractIntegrationInbox.update({ where: { id: linha.id }, data: { state: "IGNORED", errorCode: reason, processedAt: now } });
      return { duplicate: false, state: "IGNORED", reason };
    };
    const task = await tx.contractAutomationTask.findFirst({ where: { id: ev.taskId } });
    if (!task) return ignora("TASK_NOT_FOUND");
    if (task.versionId !== ev.versionId) return ignora("VERSION_MISMATCH");
    if (task.state !== "WAITING_EXTERNAL") return ignora("TASK_NOT_WAITING");
    if (!(await isVersionCurrent(tx, task))) {
      await tx.contractAutomationTask.updateMany({ where: { id: task.id, state: "WAITING_EXTERNAL" }, data: { state: "STALE", failureCode: "VERSION_SUPERSEDED", lastErrorAt: now } });
      await auditTransition(tx, task, "STALE", actor, "VERSION_SUPERSEDED");
      return ignora("STALE_VERSION");
    }
    const r = await tx.contractAutomationTask.updateMany({
      where: { id: task.id, state: "WAITING_EXTERNAL" },
      data: { state: "COMPLETED", completedAt: now, result: { externalEventId: ev.externalEventId, eventType: ev.eventType } },
    });
    if (r.count !== 1) return ignora("TASK_NOT_WAITING");
    await auditTransition(tx, task, "COMPLETED", actor, `EVENT:${ev.eventType}`.slice(0, 80));
    await tx.contractIntegrationInbox.update({ where: { id: linha.id }, data: { state: "PROCESSED", processedAt: now } });
    return { duplicate: false, state: "PROCESSED" };
  });
}
