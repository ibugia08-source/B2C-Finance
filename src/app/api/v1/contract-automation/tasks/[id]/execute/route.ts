import { effectiveEnv } from "@/lib/env/environment";
import { defineEndpoint } from "@/lib/api/http";
import { LeaseBody, TaskParams, atorDaConta } from "@/lib/api/v1/contract-automation";
import { executeOperation } from "@/lib/contract-automation/operations";

/**
 * POST /api/v1/contract-automation/tasks/:id/execute — executa UM passo do
 * kind gravado na tarefa (o chamador não escolhe operação, URL nem dados).
 * Todos os kinds têm adaptador (Etapas 3–8). `environment` na resposta deixa o
 * workflow de homologação travar se estiver falando com outro ambiente.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.execute", scope: "contract_automation.execute_operation", params: TaskParams, body: LeaseBody, write: { operation: "contract_automation.execute" } },
  async ({ auth, params, body }) => {
    const r = await executeOperation({ taskId: params.id, leaseToken: body.leaseToken, actor: atorDaConta(auth) });
    return { data: { ...r, environment: effectiveEnv() }, audit: { entityType: "ContractAutomationTask", entityId: params.id, metadata: { taskState: r.taskState } } };
  }
);
