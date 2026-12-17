import { FRASE_DE_CONFIRMACAO } from "@/lib/limpar-sistema-meta";

/**
 * GUARDAS DE "LIMPAR O SISTEMA" (plano de reestruturação, 4.6).
 *
 * Funções PURAS (sem banco, sem sessão): a action, o serviço, a página e os
 * testes leem as mesmas regras. Ordem das travas — a primeira que falhar
 * responde:
 *   1. produção: recusa SEMPRE, seja qual for a flag;
 *   2. flag `acao.limpar_sistema` desligada (ou ausente): recusa;
 *   3. frase "APAGAR TUDO" exata;
 *   4. nome do workspace digitado igual ao cadastrado;
 *   5. backup confirmado, com a data do backup informada (não futura).
 *
 * Nada aqui apaga dado: só decide se o pedido pode seguir.
 */

type Env = Record<string, string | undefined>;

/** Mesma dedução conservadora de scripts/guard.ts (inferEnvFromUrl). */
function ambientePelaUrl(url: string): "local" | "staging" | "production" | "unknown" {
  if (!url) return "unknown";
  let host = "";
  let path = "";
  try {
    const u = new URL(url);
    host = u.hostname;
    path = u.pathname;
  } catch {
    return "unknown";
  }
  if (host === "127.0.0.1" || host === "localhost" || host === "::1") return "local";
  if (/staging|homolog/i.test(host + path)) return "staging";
  return "production";
}

/**
 * Produção = APP_ENV=production, OU VERCEL_ENV=production, OU qualquer URL de
 * banco configurada apontando para host remoto que não seja staging. Na
 * dúvida entre "é" e "não é" produção, é.
 */
export function ehProducao(env: Env = process.env): boolean {
  if ((env.APP_ENV ?? "").trim().toLowerCase() === "production") return true;
  if ((env.VERCEL_ENV ?? "").trim().toLowerCase() === "production") return true;
  const urls = [env.POSTGRES_PRISMA_URL, env.POSTGRES_URL_NON_POOLING, env.DATABASE_URL]
    .filter((u): u is string => !!u);
  return urls.some((u) => ambientePelaUrl(u) === "production");
}

export type MotivoRecusa = "PRODUCAO" | "FLAG_DESLIGADA" | "FRASE" | "WORKSPACE" | "BACKUP";

export type ConfirmacaoLimpeza = {
  frase: string;
  nomeWorkspace: string;
  /** Checkbox "confirmo que existe backup feito em <data>". */
  backupConfirmado: boolean;
  /** Data do backup, "AAAA-MM-DD". */
  backupData: string;
};

export type DecisaoLimpeza =
  | { ok: true; backupData: string }
  | { ok: false; motivo: MotivoRecusa; error: string };

export const MSG_PRODUCAO =
  "Limpar o sistema está bloqueado em produção. Nenhum dado foi apagado.";
export const MSG_FLAG =
  "Limpar o sistema está desativado (flag acao.limpar_sistema desligada). Nenhum dado foi apagado.";

/** Travas 1 e 2: o recurso está disponível neste ambiente? */
export function limpezaDisponivel(opts: {
  producao: boolean;
  flagLigada: boolean;
}): { ok: true } | { ok: false; motivo: MotivoRecusa; error: string } {
  if (opts.producao) return { ok: false, motivo: "PRODUCAO", error: MSG_PRODUCAO };
  if (!opts.flagLigada) return { ok: false, motivo: "FLAG_DESLIGADA", error: MSG_FLAG };
  return { ok: true };
}

/** Todas as travas, na ordem. */
export function verificarPedidoDeLimpeza(opts: {
  producao: boolean;
  flagLigada: boolean;
  nomeWorkspaceCadastrado: string;
  confirmacao: ConfirmacaoLimpeza;
  hoje?: Date;
}): DecisaoLimpeza {
  const disp = limpezaDisponivel(opts);
  if (!disp.ok) return disp;
  const c = opts.confirmacao;
  if ((c.frase ?? "").trim() !== FRASE_DE_CONFIRMACAO)
    return { ok: false, motivo: "FRASE", error: `Digite exatamente ${FRASE_DE_CONFIRMACAO} para confirmar.` };
  const esperado = opts.nomeWorkspaceCadastrado.trim();
  if (!esperado || (c.nomeWorkspace ?? "").trim() !== esperado)
    return { ok: false, motivo: "WORKSPACE", error: `Digite exatamente o nome do workspace (${esperado}) para confirmar.` };
  if (!c.backupConfirmado)
    return { ok: false, motivo: "BACKUP", error: "Confirme que existe um backup feito antes de limpar." };
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((c.backupData ?? "").trim());
  const data = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
  if (!m || !data || Number.isNaN(data.getTime()) || data.getUTCDate() !== +m[3])
    return { ok: false, motivo: "BACKUP", error: "Informe a data do backup (dia/mês/ano)." };
  const hoje = opts.hoje ?? new Date();
  const hojeUtc = Date.UTC(hoje.getFullYear(), hoje.getMonth(), hoje.getDate());
  if (data.getTime() > hojeUtc)
    return { ok: false, motivo: "BACKUP", error: "A data do backup não pode ser no futuro." };
  return { ok: true, backupData: c.backupData.trim() };
}
