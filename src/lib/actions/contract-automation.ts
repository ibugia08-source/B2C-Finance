"use server";
import { requirePermission } from "@/lib/auth/viewer";
import { revalidateAgency } from "@/lib/revalidate";
import { resolveReconciliation, retryAttentionTask } from "@/lib/contract-automation/attention";
import type { ActionResult } from "./clients";

/**
 * Fila de atenção da automação de contratos (Etapa 2) — decisões HUMANAS.
 * A credencial do n8n não chega aqui (não há rota de API para isto).
 */

export async function retryContractAutomationTask(id: string): Promise<ActionResult> {
  const viewer = await requirePermission("contratos.editar");
  const r = await retryAttentionTask(id, { label: viewer.email, origin: "UI", actorId: viewer.id });
  if (r.ok) revalidateAgency();
  return r;
}

export async function reconcileContractAutomationTask(
  id: string,
  decision: { outcome: "HAPPENED" | "DID_NOT_HAPPEN"; reference: string; note: string }
): Promise<ActionResult> {
  const viewer = await requirePermission("contratos.editar");
  const r = await resolveReconciliation(
    id,
    { outcome: decision?.outcome, reference: String(decision?.reference ?? ""), note: String(decision?.note ?? "") },
    { label: viewer.email, origin: "UI", actorId: viewer.id }
  );
  if (r.ok) revalidateAgency();
  return r;
}
