import { effectiveEnv } from "@/lib/env/environment";
import { defineEndpoint } from "@/lib/api/http";
import { TickBody, atorDaConta } from "@/lib/api/v1/contract-automation";
import { tick } from "@/lib/contract-automation/engine";

/**
 * POST /api/v1/contract-automation/tick — agenda (workflow 01, a cada 5 min).
 * Curto: recupera leases vencidos (operação em voo vira conciliação), encerra
 * tarefas de versão substituída e, com a automação LIGADA no workspace,
 * transforma fatos da outbox em tarefas. Não chama IA nem provedor.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.tick", scope: "contract_automation.tick", body: TickBody, write: { operation: "contract_automation.tick" } },
  async ({ auth, body }) => {
    const r = await tick(auth.ownerId, atorDaConta(auth));
    return {
      data: { enqueued: r.enqueued, recovered: r.recovered, pausedConnections: r.pausedConnections, stale: r.stale, automationEnabled: r.automationEnabled, environment: effectiveEnv() },
      audit: { entityType: "ContractAutomation", metadata: { executionId: body.executionId, enqueued: r.enqueued, recovered: r.recovered, stale: r.stale } },
    };
  }
);
