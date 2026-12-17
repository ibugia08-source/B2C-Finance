import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { claimSpecificTask } from "@/lib/contract-automation/engine";
import { executeOperation, type ExecuteState } from "@/lib/contract-automation/operations";
import { ApiError } from "@/lib/api/auth";

/**
 * "EXECUTAR AGORA" pela tela (Etapa 3).
 *
 * Usa a MESMA fila da Etapa 2: reserva a tarefa específica (lease + fencing)
 * e executa o mesmo adaptador que o n8n executaria. Se o n8n já tiver
 * reservado a tarefa, nada acontece aqui (null) — não há execução dupla.
 * Para sincronização do Forms, segue as páginas seguintes da mesma janela
 * até `maxSteps` — e só COMEÇA uma página nova enquanto houver orçamento de
 * tempo: o clique roda dentro de UMA invocação da função (Vercel Pro com
 * Fluid compute: 300 s). Uma página (até 10 respostas) leva ~1 min na pior
 * latência medida; depois de 150 s nenhuma página nova é iniciada e as
 * restantes ficam PENDING na fila (sem gastar tentativa) para "Retomar".
 */
export const RUN_NOW_BUDGET_MS = 150_000;

export async function runOperationNow(
  taskId: string,
  actor: { userId: string; email: string },
  maxSteps = 10,
  opts: { budgetMs?: number; agora?: () => number } = {}
): Promise<{ ok: true; steps: number; lastState: ExecuteState | "BUSY" } | { ok: false; error: string }> {
  const agora = opts.agora ?? Date.now;
  const inicio = agora();
  const first = await prisma.contractAutomationTask.findFirst({ where: { id: taskId, channel: "OPERATION" } });
  if (!first) return { ok: false, error: "Tarefa não encontrada." };
  const janela = /^forms_sync_page:(fsw_[a-f0-9]{24}):\d+$/.exec(first.businessKey)?.[1] ?? null;
  let atual: string | null = first.id;
  let steps = 0;
  let lastState: ExecuteState | "BUSY" = "BUSY";
  while (atual && steps < maxSteps) {
    const t = await claimSpecificTask({ ownerId: first.ownerId, taskId: atual, executionId: `ui-${randomUUID()}` });
    if (!t) break;
    try {
      const r = await executeOperation({ taskId: t.id, leaseToken: t.leaseToken, actor: { label: actor.email, origin: "UI", actorId: actor.userId } });
      lastState = r.taskState;
    } catch (e) {
      if (e instanceof ApiError) return { ok: false, error: e.message };
      throw e;
    }
    steps++;
    if (!janela || lastState !== "COMPLETED") break;
    if (agora() - inicio >= (opts.budgetMs ?? RUN_NOW_BUDGET_MS)) break; // próxima página fica na fila
    const prox: { id: string } | null = await prisma.contractAutomationTask.findFirst({
      where: { kind: "forms_sync_page", businessKey: { startsWith: `forms_sync_page:${janela}:` }, state: { in: ["PENDING", "RETRY_SCHEDULED"] } },
      orderBy: { createdAt: "asc" },
      select: { id: true },
    });
    atual = prox?.id ?? null;
  }
  return { ok: true, steps, lastState };
}
