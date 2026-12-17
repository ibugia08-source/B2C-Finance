import { effectiveEnv } from "@/lib/env/environment";
import { defineEndpoint } from "@/lib/api/http";
import { AiResultBody, TaskParams, atorDaConta } from "@/lib/api/v1/contract-automation";
import { recordAiResult } from "@/lib/contract-automation/ai";

/**
 * POST /api/v1/contract-automation/tasks/:id/ai-result — devolve a saída do
 * agente. O Finance valida lease, contextHash, versão, schema e evidências.
 * Saída inválida nunca avança como sucesso; nada aqui aprova contrato.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.ai_result", scope: "contract_automation.ai_result", params: TaskParams, body: AiResultBody, write: { operation: "contract_automation.ai_result" } },
  async ({ auth, params, body }) => {
    const r = await recordAiResult({ taskId: params.id, body, actor: atorDaConta(auth) });
    return {
      data: { ...r, environment: effectiveEnv() },
      audit: { entityType: "ContractAutomationTask", entityId: params.id, metadata: { providerStatus: body.providerStatus, taskState: r.taskState, nextStep: r.nextStep } },
    };
  }
);
