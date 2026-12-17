/**
 * INTEGRAÇÃO CONTRATOS ↔ FINANCEIRO (Etapa 8) — ADIADA (21/10/2026).
 *
 * A integração saiu do escopo desta entrega. Configuração CENTRAL, desligada
 * por padrão: só liga com `CONTRACT_FINANCE_INTEGRATION_ENABLED="true"`.
 * Desligada:
 *  · a aba "Financeiro" do dossiê e a tela de legado não aparecem nem
 *    carregam (acesso direto mostra só o aviso);
 *  · conciliação, vínculo, geração/ajuste/cancelamento de cobrança do
 *    contrato e decisões de legado são RECUSADOS no servidor, sem gravar nada;
 *  · a assinatura concluída não enfileira `finance_link_schedule`;
 *  · tarefa financeira antiga é encerrada (CANCELED) sem efeito e sem
 *    repetição automática.
 * Continua igual: ficha comercial (valores, MRR/TCV, vencimentos, parcelas),
 * documento, revisão, aprovação, Clicksign, coleta e Drive; o financeiro fora
 * dos contratos; e as travas das cobranças já vinculadas (billing-guard e o
 * gatilho do banco). Nenhum dado é apagado.
 */

export const CONTRACT_FINANCE_ENV = "CONTRACT_FINANCE_INTEGRATION_ENABLED";
export const FINANCE_DISABLED_CODE = "FINANCE_INTEGRATION_DISABLED";
/** Aviso de tela (aba e legado). */
export const FINANCE_DISABLED_NOTICE = "A integração dos contratos com o financeiro está desativada nesta entrega (adiada).";
/** Recusa de ação no servidor. */
export const FINANCE_DISABLED_MESSAGE = `${FINANCE_DISABLED_NOTICE} Nada foi alterado.`;

/** Operações da fila que pertencem à integração. */
export const CONTRACT_FINANCE_TASK_KINDS: readonly string[] = ["finance_link_schedule"];

export function contractFinanceEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[CONTRACT_FINANCE_ENV] === "true";
}

export const isContractFinanceTask = (kind: string) => CONTRACT_FINANCE_TASK_KINDS.includes(kind);

/** Recusa padrão (mesmo formato `{ ok: false, error }` das ações). */
export const financeDisabled = () => ({ ok: false as const, error: FINANCE_DISABLED_MESSAGE, code: FINANCE_DISABLED_CODE });
