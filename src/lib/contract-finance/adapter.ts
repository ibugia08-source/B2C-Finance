import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import { refreshProposal } from "./reconciliation";

/** finance_link_schedule (Etapa 8): grava a PROPOSTA de conciliação. Sem chamada externa; repetível. */
export async function runFinanceLinkSchedule(ctx: OperationContext): Promise<OperationOutcome> {
  const versionId = /^fin_prop:([a-z0-9]+)$/.exec(ctx.task.businessKey)?.[1] ?? ctx.task.versionId;
  if (!versionId) return { type: "FAILED", failureClass: "DATA", code: "FINANCE_BAD_TASK_KEY" };
  const r = await refreshProposal(versionId);
  if (!r.ok) return { type: "FAILED", failureClass: "DATA", code: "FINANCE_PROPOSAL_FAILED" };
  return { type: "SUCCEEDED", externalId: r.id, checkpoint: { reconciliationId: r.id, state: r.state } };
}
