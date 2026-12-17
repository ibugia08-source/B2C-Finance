import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";

/**
 * ARQUIVAR CLIENTE — alternativa à exclusão física (plano de reestruturação
 * 4.6). Só preenche/limpa `Client.archivedAt`, com AuditLog. NÃO apaga nada:
 * cobranças, pagamentos, receitas e contratos continuam onde estão e seguem
 * contando nos totais, na inadimplência e no histórico (nenhuma consulta de
 * métrica filtra por `archivedAt`).
 *
 * Escopo por dono: as consultas passam pela extensão do Prisma.
 */

export type Ator = { id?: string | null; email?: string | null };

export async function arquivarClientes(
  ids: string[],
  arquivar: boolean,
  ator: Ator,
  motivo?: string | null
): Promise<{ ok: true; alterados: number } | { ok: false; error: string }> {
  const unicos = Array.from(new Set(ids.filter(Boolean)));
  if (unicos.length === 0) return { ok: false, error: "Selecione ao menos um cliente." };
  const clientes = await prisma.client.findMany({
    where: { id: { in: unicos } },
    select: { id: true, archivedAt: true },
  });
  if (clientes.length === 0) return { ok: false, error: "Cliente não encontrado." };

  const alvos = clientes.filter((c) => (arquivar ? c.archivedAt == null : c.archivedAt != null));
  if (alvos.length === 0)
    return {
      ok: false,
      error: arquivar ? "O cliente já está arquivado." : "O cliente não está arquivado.",
    };

  const agora = new Date();
  const novo = arquivar ? agora : null;
  const correlationId = randomUUID();
  const motivoTrilha =
    (arquivar ? "Cliente arquivado pela tela (no lugar da exclusão)." : "Cliente desarquivado pela tela.") +
    (motivo?.trim() ? ` Motivo: ${motivo.trim()}` : "");

  await prisma.$transaction(async (tx) => {
    for (const c of alvos) {
      await tx.client.update({ where: { id: c.id }, data: { archivedAt: novo } });
      await auditUpdate(tx as any, "Client", c.id, { archivedAt: c.archivedAt }, { archivedAt: novo }, {
        origin: "UI",
        reason: motivoTrilha,
        actorId: ator.id ?? null,
        actorEmail: ator.email ?? null,
        correlationId,
      });
    }
  });
  return { ok: true, alterados: alvos.length };
}
