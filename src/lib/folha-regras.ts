/**
 * REGRAS PURAS DA FOLHA (Reestruturação 2026-12 · plano §4.5).
 *
 * Sem banco e sem servidor: usadas pelas actions, pela tela (client) e pelos
 * testes. Nada aqui grava nada.
 */

/** Formas de pagamento aceitas na folha (valores de `Transaction.origin`). */
export const FORMAS_PAGAMENTO_FOLHA: Record<string, string> = {
  pix: "Pix",
  boleto: "Boleto",
  debito: "Débito em conta",
  dinheiro: "Dinheiro",
};

export function formaPagamentoValida(v: string | null | undefined): v is string {
  return !!v && Object.prototype.hasOwnProperty.call(FORMAS_PAGAMENTO_FOLHA, v);
}

/** "MM/AAAA" da competência (mês trabalhado) da folha. */
export function rotuloDaFolha(month: number, year: number): string {
  return `${String(month).padStart(2, "0")}/${year}`;
}

/** "DD/MM" de uma DATA CIVIL (lida pelas partes UTC, como formatDateBR). */
export function diaMesCivil(d: Date): string {
  return `${String(d.getUTCDate()).padStart(2, "0")}/${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** Descrição da despesa que paga os itens pendentes de uma folha já paga. */
export function descricaoItensPagos(month: number, year: number, pagoEm: Date): string {
  return `Folha ${rotuloDaFolha(month, year)} — itens pagos em ${diaMesCivil(pagoEm)}`;
}

/** Valor com sinal do item (desconto entra negativo). */
export function valorComSinal(item: { amount: unknown; kind: string }): number {
  return Number(item.amount) * (item.kind === "DEDUCTION" ? -1 : 1);
}

export type LinhaHistoricoSalario = {
  baseSalary: unknown; // Decimal do Prisma ou number
  validFrom: Date;
  createdAt?: Date;
};

const chaveMes = (d: Date) => d.getUTCFullYear() * 12 + d.getUTCMonth();
const chaveDia = (d: Date) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());

/** Ordena do mais recente ao mais antigo (vigência; empate: registro mais novo). */
function maisRecentePrimeiro(a: LinhaHistoricoSalario, b: LinhaHistoricoSalario) {
  const dv = chaveDia(b.validFrom) - chaveDia(a.validFrom);
  if (dv !== 0) return dv;
  return (b.createdAt?.getTime() ?? 0) - (a.createdAt?.getTime() ?? 0);
}

/**
 * SALÁRIO VIGENTE NA COMPETÊNCIA (mês trabalhado da folha).
 *
 * Regra: vale a linha do histórico com a vigência mais recente cujo MÊS seja
 * menor ou igual ao da competência — reajuste "a partir de 15/03" já vale
 * para a folha de 03 inteira (não há pró-rata; a folha é mensal). Empate na
 * mesma vigência: vale o registro mais novo (correção de digitação).
 *
 * Sem histórico (ou sem linha até a competência): cai no `baseSalary` atual
 * do cadastro — exatamente o comportamento anterior à M2.
 *
 * `validFrom` é coluna DATE: chega à meia-noite UTC, então o mês é lido pelas
 * partes UTC (mesma convenção das datas civis do sistema).
 */
export function salarioVigente(
  historico: LinhaHistoricoSalario[],
  competencia: { month: number; year: number },
  baseSalaryAtual: unknown
): number {
  const alvo = competencia.year * 12 + (competencia.month - 1);
  const candidatas = historico
    .filter((h) => chaveMes(h.validFrom) <= alvo)
    .sort(maisRecentePrimeiro);
  return candidatas.length > 0 ? Number(candidatas[0].baseSalary) : Number(baseSalaryAtual);
}

/**
 * Salário vigente num DIA (usado para o cache `Employee.baseSalary`):
 * a vigência mais recente que já começou até `dia`. Sem linha: null
 * (quem chama mantém o valor do cadastro).
 */
export function salarioNaData(historico: LinhaHistoricoSalario[], dia: Date): number | null {
  const alvo = chaveDia(dia);
  const candidatas = historico
    .filter((h) => chaveDia(h.validFrom) <= alvo)
    .sort(maisRecentePrimeiro);
  return candidatas.length > 0 ? Number(candidatas[0].baseSalary) : null;
}
