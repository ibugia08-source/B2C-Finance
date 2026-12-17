import { defineEndpoint } from "@/lib/api/http";
import { AlertBody } from "@/lib/api/v1/contract-automation";
import { effectiveEnv } from "@/lib/env/environment";

/**
 * POST /api/v1/contract-automation/alerts — alerta interno de falha do n8n
 * (Etapa 9A; workflow "00 Alertas", acionado como errorWorkflow).
 * Só códigos (schema estrito): workflow, nó, código do erro, status HTTP e o
 * ambiente que o workflow ACHA que é. Fica registrado na trilha da API
 * (Integrações → Atividades) com ação `contract_automation.alert`; a resposta
 * diz se o ambiente bate. Nada é executado, reenviado ou corrigido aqui.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.alert", scope: "contract_automation.alert", body: AlertBody, write: { operation: "contract_automation.alert" } },
  async ({ body }) => {
    const ambiente = effectiveEnv();
    const confere = (body.environment === "homologacao" && ambiente === "staging") || (body.environment === "producao" && ambiente === "production");
    return {
      data: { recorded: true, environment: ambiente, environmentMatches: confere },
      audit: { entityType: "ContractAutomationAlert", metadata: { workflow: body.workflow, node: body.node, errorCode: body.errorCode, httpStatus: body.httpStatus, declared: body.environment, environmentMatches: confere, executionId: body.executionId } },
    };
  }
);
