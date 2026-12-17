import type { AuditAction } from "@prisma/client";
import type { AuditContext } from "@/lib/audit";

/**
 * RETRATO NA TRILHA (plano de reestruturação, 4.6/4.7).
 *
 * O `auditEvent` registra que a linha inteira foi criada/apagada, mas sem os
 * valores. Quando o fato é uma EXCLUSÃO FÍSICA (ou um estado que pode sumir
 * depois), a trilha precisa guardar como a linha era — senão a pergunta
 * "quanto era aquela entrada apagada?" fica sem resposta.
 *
 * Aqui o retrato vai em `oldValue` (antes) e/ou `newValue` (depois), como
 * JSON. Datas viram ISO; Decimal vira texto (String(Decimal) preserva o valor).
 * Não apaga nada: só acrescenta uma linha ao AuditLog (append-only no banco).
 */

type Escritor = { auditLog: { create: (a: any) => Promise<any> } };

function serializar(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  return JSON.stringify(v, (_k, val) => {
    if (val instanceof Date) return val.toISOString();
    // Prisma.Decimal tem toJSON; bigint não é serializável por padrão.
    if (typeof val === "bigint") return val.toString();
    return val;
  });
}

export async function auditRetrato(
  db: Escritor,
  entity: string,
  entityId: string,
  action: AuditAction,
  retrato: { antes?: unknown; depois?: unknown; field?: string | null },
  ctx: AuditContext = {}
): Promise<void> {
  await db.auditLog.create({
    data: {
      entity,
      entityId,
      action,
      field: retrato.field ?? null,
      oldValue: serializar(retrato.antes),
      newValue: serializar(retrato.depois),
      origin: ctx.origin ?? "UI",
      reason: ctx.reason ?? null,
      actorId: ctx.actorId ?? null,
      actorEmail: ctx.actorEmail ?? null,
      correlationId: ctx.correlationId ?? null,
    },
  });
}
