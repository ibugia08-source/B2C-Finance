"use server";

import { revalidatePath } from "next/cache";
import { getViewer } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import {
  contagemParaLimpeza,
  limparSistema,
  type ResultadoLimpeza,
} from "@/lib/services/limpar-sistema";
import { FLAG_LIMPAR_SISTEMA, isFeatureEnabled } from "@/lib/feature-flags";
import { currentWorkspaceId } from "@/lib/services/workspace";
import {
  ehProducao,
  limpezaDisponivel,
  verificarPedidoDeLimpeza,
  type ConfirmacaoLimpeza,
} from "@/lib/limpar-sistema-guarda";

/**
 * LIMPAR O SISTEMA pela interface (Configurações → Zona de risco).
 *
 * Travas, nenhuma decorativa (plano de reestruturação 4.6):
 *  1. só ADMIN — não é permissão configurável, é papel;
 *  2. PRODUÇÃO recusa sempre, seja qual for a flag;
 *  3. fora de produção, a flag `acao.limpar_sistema` precisa estar LIGADA
 *     (linha ausente = desligada);
 *  4. a frase exata "APAGAR TUDO" E o nome do workspace digitados,
 *     conferidos DE NOVO aqui no servidor — a interface pode ser
 *     contornada, a action não;
 *  5. confirmação explícita de que existe backup, com a data — sem ela,
 *     recusa. A data fica registrada na trilha (AuditLog) da limpeza;
 *  6. o serviço confere estrutura intacta depois do corte e reporta alto
 *     se algo saiu do combinado.
 *
 * O que fica: usuários, agência, plano de contas, métricas, regras,
 * categorias, modelos de contrato e demais configurações. O que sai: TODO o
 * movimento — clientes, cobranças, pagamentos, despesas, avaliações,
 * fotografias, histórico.
 */

async function nomeDoWorkspace(): Promise<string> {
  const id = await currentWorkspaceId();
  const w = await runWithoutScope(async () =>
    prisma.workspace.findUnique({ where: { id }, select: { name: true } })
  );
  return w?.name ?? "";
}

/** Prévia (só leitura): contagens por tabela + nome do workspace a digitar. */
export async function previaLimpezaAction(): Promise<
  | {
      ok: true;
      nomeWorkspace: string;
      apagar: { tabela: string; registros: number }[];
      manter: { tabela: string; registros: number }[];
    }
  | { ok: false; error: string }
> {
  const viewer = await getViewer();
  if (viewer.role !== "ADMIN")
    return { ok: false, error: "Só o administrador pode limpar o sistema." };
  const disp = limpezaDisponivel({
    producao: ehProducao(),
    flagLigada: await isFeatureEnabled(FLAG_LIMPAR_SISTEMA),
  });
  if (!disp.ok) return { ok: false, error: disp.error };
  const [nomeWorkspace, contagem] = await Promise.all([nomeDoWorkspace(), contagemParaLimpeza()]);
  return { ok: true, nomeWorkspace, ...contagem };
}

export async function limparSistemaAction(
  confirmacao: ConfirmacaoLimpeza
): Promise<ResultadoLimpeza> {
  const viewer = await getViewer();
  if (viewer.role !== "ADMIN")
    return { ok: false, error: "Só o administrador pode limpar o sistema." };

  // Produção e flag primeiro: nem o nome do workspace é lido se o recurso
  // está bloqueado.
  const producao = ehProducao();
  const flagLigada = producao ? false : await isFeatureEnabled(FLAG_LIMPAR_SISTEMA);
  const disp = limpezaDisponivel({ producao, flagLigada });
  if (!disp.ok) return { ok: false, error: disp.error };

  const decisao = verificarPedidoDeLimpeza({
    producao,
    flagLigada,
    nomeWorkspaceCadastrado: await nomeDoWorkspace(),
    confirmacao,
  });
  if (!decisao.ok) return { ok: false, error: decisao.error };

  const r = await limparSistema({
    actorEmail: viewer.email,
    backupConfirmadoEm: decisao.backupData,
  });
  if (r.ok) {
    for (const p of [
      "/", "/dashboard", "/clientes", "/cobrancas", "/despesas", "/caixa",
      "/importacoes", "/configuracoes", "/avaliacoes", "/fechamento", "/relatorios",
    ])
      revalidatePath(p);
  }
  return r;
}
