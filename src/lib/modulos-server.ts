import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { currentWorkspaceId } from "@/lib/services/workspace";
import { auditUpdate, type AuditContext } from "@/lib/audit";
import {
  MODULOS,
  moduloPorChave,
  resolverModulos,
  type EstadoModulos,
} from "@/lib/modulos";

/**
 * Leitura/gravação das flags de módulo (ver lib/modulos.ts). Uma consulta só
 * para todos os módulos. Falha de leitura → padrões do código (os 7 módulos
 * ocultos continuam ocultos; nada aparece por acidente).
 */
export async function estadoDosModulos(workspaceId?: string): Promise<EstadoModulos> {
  try {
    const ws = workspaceId ?? (await currentWorkspaceId());
    const linhas = await runWithoutScope(async () =>
      prisma.featureFlag.findMany({
        where: { workspaceId: ws, key: { in: MODULOS.map((m) => m.flag) } },
        select: { key: true, enabled: true },
      })
    );
    const flags: Record<string, boolean> = {};
    for (const l of linhas) flags[l.key] = l.enabled;
    return resolverModulos(flags, process.env.B2C_MODULOS_VISIVEIS);
  } catch {
    return resolverModulos({}, process.env.B2C_MODULOS_VISIVEIS);
  }
}

export async function moduloVisivel(chave: string): Promise<boolean> {
  const estado = await estadoDosModulos();
  return estado[chave] !== false;
}

/**
 * Grava uma flag (cria ou atualiza a linha) e registra a mudança no AuditLog,
 * na mesma transação. Generaliza setLedgerEnabled (lib/accounting/health.ts).
 */
export async function setFeatureFlag(
  key: string,
  enabled: boolean,
  ctx: AuditContext & { workspaceId?: string; descricao?: string } = {}
): Promise<void> {
  const workspaceId = ctx.workspaceId ?? (await currentWorkspaceId());
  await runWithoutScope(async () =>
    prisma.$transaction(async (tx) => {
      const existente = await tx.featureFlag.findFirst({
        where: { workspaceId, key },
        select: { id: true, enabled: true },
      });
      const linha = existente
        ? await tx.featureFlag.update({ where: { id: existente.id }, data: { enabled } })
        : await tx.featureFlag.create({
            data: { workspaceId, key, enabled, description: ctx.descricao ?? null },
          });
      await auditUpdate(
        tx,
        "FeatureFlag",
        linha.id,
        { key: existente ? key : null, enabled: existente ? existente.enabled : null },
        { key, enabled },
        ctx
      );
    })
  );
}

/** Liga (visível) ou desliga (oculto) um módulo pela chave. */
export async function definirModuloVisivel(
  chave: string,
  visivel: boolean,
  ctx: AuditContext = {}
): Promise<void> {
  const m = moduloPorChave(chave);
  if (!m) throw new Error(`Módulo desconhecido: ${chave}`);
  await setFeatureFlag(m.flag, visivel, {
    ...ctx,
    descricao: `Visibilidade do módulo ${m.nome} (Configurações → Módulos)`,
  });
}
