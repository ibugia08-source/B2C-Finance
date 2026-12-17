import { effectiveEnv } from "@/lib/env/environment";
import { defineEndpoint } from "@/lib/api/http";
import { requireApiScope } from "@/lib/api/auth";
import { ClaimBody } from "@/lib/api/v1/contract-automation";
import { claimTask } from "@/lib/contract-automation/engine";

/**
 * POST /api/v1/contract-automation/tasks/claim — reserva UMA tarefa (ou null).
 * Scope pelo canal: AI → contract_automation.claim_ai; OPERATION →
 * contract_automation.claim_operation. Atômico sob concorrência; a mesma
 * Idempotency-Key (workflow+execução+canal) devolve a MESMA reserva, nunca
 * outra tarefa — também depois do TTL HTTP, pelo registro durável do claim.
 */
export const dynamic = "force-dynamic";

export const POST = defineEndpoint(
  { action: "contract_automation.claim", scope: null, body: ClaimBody, write: { operation: "contract_automation.claim" } },
  async ({ auth, body, idempotencyKey }) => {
    requireApiScope(auth, body.channel === "AI" ? "contract_automation.claim_ai" : "contract_automation.claim_operation");
    const task = await claimTask({
      ownerId: auth.ownerId,
      channel: body.channel,
      executionId: body.executionId,
      claimKey: idempotencyKey!,
      leaseSeconds: body.leaseSeconds,
    });
    return {
      data: { task, environment: effectiveEnv() },
      audit: {
        entityType: "ContractAutomationTask",
        entityId: task?.id,
        // O token do lease nunca vai para a trilha.
        metadata: { channel: body.channel, executionId: body.executionId, kind: task?.kind ?? null, attempt: task?.attempt ?? null },
      },
    };
  }
);
