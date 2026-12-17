import { effectiveEnv } from "@/lib/env/environment";
import { defineEndpoint } from "@/lib/api/http";
import { LeaseBody, TaskParams, atorDaConta } from "@/lib/api/v1/contract-automation";
import { buildAiContext } from "@/lib/contract-automation/ai";

/**
 * POST /api/v1/contract-automation/tasks/:id/ai-context — pacote autorizado
 * para a Responses API: modelo da lista permitida, prompt versionado, fontes
 * delimitadas e mascaradas, schema estrito (objeto). Exige o lease vigente.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.ai_context", scope: "contract_automation.ai_context", params: TaskParams, body: LeaseBody, write: { operation: "contract_automation.ai_context" } },
  async ({ auth, params, body }) => {
    const r = await buildAiContext({ taskId: params.id, leaseToken: body.leaseToken, actor: atorDaConta(auth) });
    return {
      data: { ...r, environment: effectiveEnv() },
      // Só metadados: o contexto (dados do contrato) não entra na trilha.
      audit: { entityType: "ContractAutomationTask", entityId: params.id, metadata: { model: r.request.model, promptVersion: r.promptVersion, versionId: r.versionId } },
    };
  }
);
