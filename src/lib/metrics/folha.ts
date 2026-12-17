/**
 * % DA FOLHA — definição ÚNICA (plano de reestruturação, §4.1).
 *
 * Folha elegível = itens das folhas APROVADAS ou PAGAS da competência, com o
 * desconto (DEDUCTION) entrando NEGATIVO. Rascunho não conta: é prévia, pode
 * mudar e inflava o Histórico Anual (1980% em set/2026).
 *
 * Denominador = faturamento da competência (o mesmo `faturamento_total` do
 * motor). Denominador zero → null, e a interface mostra "Não calculável" em
 * vez de 0% ou infinito.
 *
 * Funções puras (sem banco): servem ao motor, ao Histórico Anual e à
 * Gestão do Mês sem que cada tela reimplemente a regra.
 */

/** Status de folha que entram no % e na folha do período. */
export const FOLHA_STATUS_ELEGIVEIS = ["APPROVED", "PAID"] as const;

/** Rótulo para quando o % não pode ser calculado (faturamento zero). */
export const FOLHA_NAO_CALCULAVEL = "Não calculável";

export function folhaElegivel(status: string | null | undefined): boolean {
  return (FOLHA_STATUS_ELEGIVEIS as readonly string[]).includes(status ?? "");
}

/** Valor de um item com o sinal certo: desconto é negativo. */
export function valorLiquidoDoItem(item: { kind: string; amount: unknown }): number {
  const v = Number(item.amount ?? 0);
  return item.kind === "DEDUCTION" ? -v : v;
}

/** Soma líquida dos itens (desconto negativo). */
export function folhaLiquida(itens: { kind: string; amount: unknown }[]): number {
  return itens.reduce((s, i) => s + valorLiquidoDoItem(i), 0);
}

/** Folha ÷ faturamento. Denominador zero (ou inválido) → null. */
export function percentualFolha(folha: number, faturamento: number): number | null {
  if (!Number.isFinite(folha) || !Number.isFinite(faturamento)) return null;
  if (faturamento === 0) return null;
  return folha / faturamento;
}
