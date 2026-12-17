import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { auditUpdate } from "@/lib/audit";
import { AUTOMATION_FLAG } from "@/lib/contract-automation/engine";

/**
 * Administração da flag `contract_automation` pela TELA (lacuna de 30/10/2026: em produção não havia caminho
 * oficial — o script local recusa produção de propósito e SQL manual não é procedimento).
 *
 * Só esta linha muda: nenhum tick, claim, janela do Forms, cursor, envelope ou outra flag é tocado ao ligar ou
 * desligar. A troca é compare-and-set (o estado lido pela pessoa precisa ser o atual), idempotente (pedir o
 * estado que já vale não grava nada) e auditada na mesma transação. Ligar exige digitar a confirmação.
 */

export const CONFIRMACAO = { ligar: "LIGAR AUTOMAÇÃO", desligar: "DESLIGAR AUTOMAÇÃO" } as const;

export type FlagActor = { id: string; email: string; origin: "UI"; ownerId: string };
export type FlagResult =
  | { ok: true; changed: boolean; enabled: boolean }
  | { ok: false; error: string; code: "INVALID" | "CONFLICT" | "NO_WORKSPACE" };

class Conflito extends Error {}

/** Estado atual para a tela (sem flag gravada = desligada). */
export async function automationFlagStatus(ownerId: string) {
  return runWithoutScope(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId }, select: { id: true } });
    if (!ws) return { workspace: false as const, enabled: false, updatedAt: null as string | null };
    const f = await prisma.featureFlag.findUnique({ where: { workspaceId_key: { workspaceId: ws.id, key: AUTOMATION_FLAG } }, select: { enabled: true, updatedAt: true } });
    return { workspace: true as const, enabled: f?.enabled === true, updatedAt: f?.updatedAt.toISOString() ?? null };
  });
}

export async function setAutomationFlag(
  input: { enabled: unknown; expectedEnabled: unknown; confirmation: unknown; reason: unknown },
  actor: FlagActor
): Promise<FlagResult> {
  if (actor.origin !== "UI" || !actor.id) return { ok: false, error: "Ação de uma pessoa.", code: "INVALID" };
  if (typeof input.enabled !== "boolean" || typeof input.expectedEnabled !== "boolean") return { ok: false, error: "Pedido inválido.", code: "INVALID" };
  const enabled = input.enabled;
  const esperado = enabled ? CONFIRMACAO.ligar : CONFIRMACAO.desligar;
  if (String(input.confirmation ?? "").trim() !== esperado) return { ok: false, error: `Digite exatamente “${esperado}” para confirmar.`, code: "INVALID" };
  const reason = String(input.reason ?? "").trim();
  if (reason.length < 5 || reason.length > 300) return { ok: false, error: "Informe o motivo (5 a 300 caracteres).", code: "INVALID" };

  try {
    return await runWithoutScope(() =>
      prisma.$transaction(async (tx) => {
        const ws = await tx.workspace.findUnique({ where: { ownerId: actor.ownerId }, select: { id: true } });
        if (!ws) return { ok: false as const, error: "Workspace não encontrado.", code: "NO_WORKSPACE" as const };
        const atual = await tx.featureFlag.findUnique({ where: { workspaceId_key: { workspaceId: ws.id, key: AUTOMATION_FLAG } }, select: { id: true, enabled: true } });
        const vale = atual?.enabled === true;
        if (vale !== input.expectedEnabled) throw new Conflito();
        if (vale === enabled) return { ok: true as const, changed: false, enabled };
        if (atual) {
          const r = await tx.featureFlag.updateMany({ where: { id: atual.id, enabled: vale }, data: { enabled } });
          if (r.count !== 1) throw new Conflito();
        } else {
          // Corrida de criação cai na unique (workspaceId, key) e vira conflito.
          await tx.featureFlag.create({ data: { workspaceId: ws.id, key: AUTOMATION_FLAG, enabled } });
        }
        await auditUpdate(tx, "FeatureFlag", `${ws.id}:${AUTOMATION_FLAG}`, { enabled: vale }, { enabled }, { origin: "UI", reason, actorId: actor.id, actorEmail: actor.email });
        return { ok: true as const, changed: true, enabled };
      })
    );
  } catch (e) {
    if (e instanceof Conflito || (e as { code?: string })?.code === "P2002") {
      return { ok: false, error: "O estado da automação mudou desde que a tela foi aberta. Recarregue e confira antes de repetir.", code: "CONFLICT" };
    }
    throw e;
  }
}
