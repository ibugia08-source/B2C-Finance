import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { currentWorkspaceId } from "@/lib/services/workspace";

/**
 * LEITURA GENÉRICA DE FLAG (plano de reestruturação, seção 3.3).
 *
 * A linha em `FeatureFlag` (workspaceId + key) manda. Linha AUSENTE = padrão
 * do código (`padrao`, que por regra é o comportamento mais seguro). Este
 * módulo só LÊ: ligar/desligar é gesto deliberado (tela ou script), nunca
 * efeito colateral do deploy.
 *
 * Exemplo: `await isFeatureEnabled("acao.limpar_sistema")` → false enquanto
 * ninguém criar a linha com enabled = true.
 */
export async function isFeatureEnabled(
  key: string,
  opts: { padrao?: boolean; workspaceId?: string } = {}
): Promise<boolean> {
  const padrao = opts.padrao ?? false;
  try {
    const workspaceId = opts.workspaceId ?? (await currentWorkspaceId());
    const flag = await runWithoutScope(async () =>
      prisma.featureFlag.findFirst({
        where: { workspaceId, key },
        select: { enabled: true },
      })
    );
    return flag ? flag.enabled === true : padrao;
  } catch {
    // Falha de leitura → padrão do código (fail closed para flags de risco,
    // cujo padrão é false).
    return padrao;
  }
}

/** Flag que libera "Limpar o sistema" fora de produção (plano 4.6). */
export const FLAG_LIMPAR_SISTEMA = "acao.limpar_sistema";
