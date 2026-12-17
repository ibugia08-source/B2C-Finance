import { escopoAtual } from "@/lib/services/data-scope";
import {
  composicaoDaProjecao, resumoDaComposicao, diasDaJanela,
  DIA_DO_PAGAMENTO_DA_FOLHA as DIA_DA_FOLHA,
  type ItemDaProjecao, type ProjecaoDeCaixa, type TipoDeItemDaProjecao,
} from "@/lib/services/liquidity";

/**
 * FLUXO DE CAIXA PROJETADO, DIA A DIA (F3.11 · ref. 01 §7.2; 02 §4.4).
 *
 * A tela antiga respondia "como está a liquidez em 30, 60 e 90 dias" com três
 * números e uma tabela por conta. A pergunta que ela NÃO respondia é a que se
 * faz na segunda de manhã: **em que dia o dinheiro acaba, e por causa de
 * quê?** É para isso que a projeção agora é DIÁRIA, com o horizonte na mão de
 * quem lê e os lançamentos de cada dia à vista.
 *
 * É PREVISÃO DE CAIXA, não de competência: a data que manda é o VENCIMENTO,
 * nunca a competência. Projeção montada por competência mostra dinheiro que
 * ainda não entrou como se estivesse na conta, e é assim que se aprova uma
 * despesa contra um recebimento que só cai no mês seguinte.
 *
 * O QUE ENTRA, e por quê cada um:
 *
 *  ENTRADAS  cobrança em aberto com vencimento no período, pelo SALDO
 *            (valor − aplicações já feitas). Vencida que cai dentro da
 *            janela vem MARCADA: ela conta no caixa do dia em que venceu,
 *            mas quem lê precisa saber que aquele dinheiro já está atrasado
 *            — é a diferença entre "vai entrar" e "era para ter entrado".
 *
 *  SAÍDAS    despesa não paga com vencimento no período (as recorrências e
 *            as parcelas futuras JÁ MATERIALIZADAS entram por serem
 *            despesas como as outras) e fatura de cartão com vencimento no
 *            período, pelo saldo (total − pago).
 *
 *            A PARTIÇÃO CONTRA CONTAGEM DUPLA: compra no cartão é uma
 *            Transaction com `invoiceId`, e a fatura é o agregado dela.
 *            Contar as duas somaria o mesmo gasto duas vezes, então a
 *            despesa com fatura fica de fora e a fatura entra inteira.
 *            Compra de cartão AINDA sem fatura fechada entra sozinha —
 *            senão ela não apareceria em lugar nenhum.
 *
 *  FOLHA     folha APPROVED ainda não paga. Folha PAID já virou Transaction
 *            no ato do pagamento (actions/payroll), então contá-la aqui
 *            seria a mesma contagem dupla; e DRAFT fica fora porque
 *            rascunho não é compromisso (01: "Folha DRAFT fora do
 *            realizado").
 *
 *            A folha não tem campo de data prevista de pagamento — só
 *            `paidAt`, preenchido quando alguém paga. Então a data é uma
 *            CONVENÇÃO declarada (dia 5 do mês seguinte à competência) e a
 *            linha aparece marcada como estimada. Inventar em silêncio
 *            seria pior; omitir a maior saída do mês, muito pior ainda.
 *
 *  VENCIDAS  (Reestruturação 2026-12) despesa vencida ANTES da janela não
 *            some mais: entra no primeiro dia, em linha própria ("Despesas
 *            vencidas de meses anteriores" e "… neste mês"), pela mesma
 *            função da visão "Todas as vencidas" de Contas a Pagar.
 *
 *  PASSIVOS  parcela mensal dos passivos financiados, uma a cada 30 dias de
 *            janela (estimada) — a mesma regra que o /caixa sempre usou.
 *
 * FONTE ÚNICA: tudo isso é montado em `composicaoDaProjecao`
 * (services/liquidity.ts), a mesma composição que o /caixa resume em linhas.
 * Aqui ela só é distribuída dia a dia — por isso Caixa e Fluxo, na mesma
 * janela, dão o mesmo número.
 *
 * O LIMITE, dito na tela: a projeção conta o que JÁ EXISTE. Mensalidade que
 * ainda não foi gerada e aluguel do mês que vem que ninguém lançou não
 * entram. Ela é sistematicamente otimista nas saídas e pessimista nas
 * entradas — e é melhor que quem lê saiba disso do que descubra sozinho.
 */

/** Horizontes de um clique. "Personalizado" é o intervalo livre. */
export const HORIZONTES = [7, 15, 30] as const;
export type Horizonte = (typeof HORIZONTES)[number];
export const HORIZONTE_PADRAO: Horizonte = 30;

/** Convenção do pagamento da folha, na falta de data prevista no cadastro. */
export const DIA_DO_PAGAMENTO_DA_FOLHA = DIA_DA_FOLHA;

export const AVISO_DA_PROJECAO =
  "A projeção conta só o que já existe: cobrança emitida, despesa lançada (inclusive as vencidas de meses anteriores), fatura fechada, folha aprovada e parcelas de passivos. Mensalidade ainda não gerada e despesa recorrente que ninguém lançou não entram.";

export type TipoDeLancamento = TipoDeItemDaProjecao;

export type LancamentoDoDia = Omit<ItemDaProjecao, "dia">;

export type DiaDoFluxo = {
  /** YYYY-MM-DD (dia ancorado em UTC, como todas as datas do banco). */
  dia: string;
  entradas: number;
  saidas: number;
  /** Saldo consolidado ao fim deste dia. */
  saldoAcumulado: number;
  lancamentos: LancamentoDoDia[];
};

export type ContaNoFluxo = {
  accountId: string;
  nome: string;
  saldoAtual: number;
};

export type FluxoProjetado = {
  de: Date;
  ate: Date;
  /** Saldo consolidado das contas ativas no recorte escolhido. */
  saldoInicial: number;
  contas: ContaNoFluxo[];
  dias: DiaDoFluxo[];
  totalEntradas: number;
  totalSaidas: number;
  saldoFinal: number;
  /** Primeiro dia em que o saldo projetado cruza o zero, se cruzar. */
  primeiroDiaNegativo: { dia: string; saldo: number } | null;
  /** Alguma fonte bateu no teto de leitura — a tela avisa. */
  truncado: boolean;
  aviso: string;
  /**
   * Resumo em linhas da MESMA composição (igual ao /caixa na mesma janela):
   * vencidas de meses anteriores em linha própria, passivos, folha…
   */
  resumo: ProjecaoDeCaixa;
};

export type OpcoesDoFluxo = {
  de: Date;
  ate: Date;
  /** Recorte por conta bancária: afeta o saldo inicial e as saídas endereçadas. */
  accountId?: string | null;
  /** Recorte por agência: afeta as cobranças (via relação cliente×agência). */
  agencyId?: string | null;
};

/** Dia canônico de um instante: as datas do banco são meia-noite UTC. */
function diaDe(d: Date): string {
  return d.toISOString().slice(0, 10);
}

function diasEntre(de: Date, ate: Date): string[] {
  const out: string[] = [];
  const cursor = new Date(Date.UTC(de.getUTCFullYear(), de.getUTCMonth(), de.getUTCDate()));
  const fim = new Date(Date.UTC(ate.getUTCFullYear(), ate.getUTCMonth(), ate.getUTCDate()));
  // Teto duro de 400 dias: um intervalo digitado errado (ano trocado) não
  // pode virar uma tabela de dez mil linhas.
  for (let i = 0; cursor <= fim && i < 400; i++) {
    out.push(diaDe(cursor));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return out;
}

const centavo = (v: number) => Math.round(v * 100) / 100;

export async function fluxoProjetado(opcoes: OpcoesDoFluxo): Promise<FluxoProjetado> {
  // O recorte da URL só APERTA o recorte do usuário: quem enxerga uma agência
  // não vê outra escolhendo na querystring (S8) — regra aplicada na composição.
  const escopo = await escopoAtual();

  // FONTE ÚNICA (Reestruturação 2026-12): a mesma composição que o /caixa
  // resume em linhas. Aqui ela só é distribuída dia a dia.
  const comp = await composicaoDaProjecao({
    de: opcoes.de,
    ate: opcoes.ate,
    accountId: opcoes.accountId ?? null,
    agencyId: opcoes.agencyId ?? null,
    escopo,
  });
  const { de, ate, truncado, contas } = comp;

  // Uma passada, tudo indexado por dia: nenhuma consulta dentro de laço.
  const porDia = new Map<string, LancamentoDoDia[]>();
  for (const item of comp.itens) {
    const { dia, ...l } = item;
    const lista = porDia.get(dia);
    if (lista) lista.push(l);
    else porDia.set(dia, [l]);
  }

  const saldoInicial = comp.partida;

  let acumulado = saldoInicial;
  let totalEntradas = 0;
  let totalSaidas = 0;
  let primeiroDiaNegativo: { dia: string; saldo: number } | null = null;

  const dias: DiaDoFluxo[] = diasEntre(de, ate).map((dia) => {
    const lancamentos = (porDia.get(dia) ?? []).sort((a, b) => b.valor - a.valor);
    const entradas = centavo(
      lancamentos.filter((l) => l.valor > 0).reduce((s, l) => s + l.valor, 0)
    );
    const saidas = centavo(
      lancamentos.filter((l) => l.valor < 0).reduce((s, l) => s - l.valor, 0)
    );
    acumulado = centavo(acumulado + entradas - saidas);
    totalEntradas = centavo(totalEntradas + entradas);
    totalSaidas = centavo(totalSaidas + saidas);
    if (acumulado < 0 && !primeiroDiaNegativo)
      primeiroDiaNegativo = { dia, saldo: acumulado };
    return { dia, entradas, saidas, saldoAcumulado: acumulado, lancamentos };
  });

  return {
    de,
    ate,
    saldoInicial,
    contas,
    dias,
    totalEntradas,
    totalSaidas,
    saldoFinal: acumulado,
    primeiroDiaNegativo,
    truncado,
    aviso: AVISO_DA_PROJECAO,
    resumo: resumoDaComposicao(comp, diasDaJanela(de, ate)),
  };
}
