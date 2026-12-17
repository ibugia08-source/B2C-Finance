import { prisma } from "@/lib/prisma";
import { ownerCached } from "@/lib/owner-cache";
import { CACHE_TAGS } from "@/lib/cache-tags";
import { currentWorkspaceId } from "@/lib/services/workspace";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { toNumber as n } from "@/lib/format";
import { hojeCivil } from "@/lib/civil-date";
import { toCompetence } from "@/lib/competence";
import { BILLING_OPEN_STATUSES } from "@/lib/billing-status";
import type { DataScope } from "@/lib/scope";
import {
  STATUS_DESPESA_EM_ABERTO, despesasVencidas, saldoDaDespesa,
} from "@/lib/services/despesas-vencidas";

/**
 * LIQUIDEZ DISPONÍVEL — versão 2 (01 §7.2; 02 §5.1 — sexto card do painel).
 *
 * A versão 1 descontava as RESERVAS RESTRITAS (CashBox), e as reservas saíram
 * do produto em 10/09/2026. A pergunta que o card responde não mudou —
 * "quanto dá para gastar hoje?" —, mudou de onde vem a restrição:
 *
 *   v1: contas + reservas − reservas restritas
 *   v2: contas ATIVAS − contas vencidas e vencendo em N dias
 *
 * CONTAS VENCIDAS + VENCENDO EM N DIAS (antes "compromisso imediato") é a
 * conta a pagar que já venceu — de QUALQUER mês, pela mesma função da visão
 * "Todas as vencidas" de Contas a Pagar — ou vence dentro da janela
 * configurada (padrão 7 dias). Esse dinheiro tem dono e tem data.
 *
 * POR QUE A JANELA É CURTA E NÃO 30 DIAS: o card responde "posso gastar
 * agora". Descontar tudo o que vence no mês transformaria o disponível em
 * saldo de fim de mês, que é outra pergunta — e que a projeção de 30 dias,
 * logo abaixo no mesmo card, já responde separadamente.
 */

/** Janela padrão de "contas vencidas + vencendo em N dias", em dias. */
export const JANELA_COMPROMISSO_PADRAO = 7;

export type Liquidez = {
  contas: number;
  /** Contas a pagar vencidas (qualquer mês) + vencendo dentro da janela — sai do disponível. */
  compromissos: number;
  /** Janela usada nesta apuração, em dias (configurável por workspace). */
  janelaDias: number;
  disponivel: number;
  /** Composição para o detalhe do card: as contas e o compromisso, aberto. */
  itens: {
    label: string;
    value: number;
    tipo: "conta" | "compromisso";
  }[];
  entradas30d: number;
  saidas30d: number;
  /** Projeção de 30 dias — vem de projecaoDeCaixa, nunca recalculada aqui. */
  projecao30d: number;
  /** Composição completa da projeção, para a tela abrir sem recalcular. */
  projecao: ProjecaoDeCaixa;
  /** Parte VENCIDA do compromisso (= "Todas as vencidas" de Contas a Pagar). */
  vencidas: { quantidade: number; total: number; mesesAnteriores: { quantidade: number; total: number } };
};

/** Rótulo único do compromisso (card do Caixa, composição e API). */
export function rotuloDoCompromisso(janelaDias: number): string {
  return janelaDias === 0
    ? "Contas vencidas"
    : `Contas vencidas + vencendo em ${janelaDias} ${janelaDias === 1 ? "dia" : "dias"}`;
}

/**
 * Janela do compromisso imediato, em dias, lida de Workspace.financeSettings.
 *
 * Fora de uma requisição (scripts, testes) cai no padrão em vez de estourar:
 * a liquidez é lida em tela, em relatório e em rotina, e uma configuração
 * ausente não pode derrubar nenhum dos três.
 */
export async function janelaDeCompromissoImediato(): Promise<number> {
  try {
    const id = await currentWorkspaceId();
    const w = await runWithoutScope(async () =>
      prisma.workspace.findUnique({ where: { id }, select: { financeSettings: true } })
    );
    const cfg = (w?.financeSettings ?? {}) as Record<string, unknown>;
    const dias = Number(cfg.compromissosImediatosDias);
    return Number.isFinite(dias) && dias >= 0 && dias <= 90
      ? Math.trunc(dias)
      : JANELA_COMPROMISSO_PADRAO;
  } catch {
    return JANELA_COMPROMISSO_PADRAO;
  }
}

/** Grava a janela (0 a 90 dias). Sem tela ainda — mesma via da base do ROAS. */
export async function definirJanelaDeCompromisso(dias: number) {
  if (!Number.isFinite(dias) || dias < 0 || dias > 90)
    return { ok: false as const, error: "A janela precisa estar entre 0 e 90 dias." };
  const id = await currentWorkspaceId();
  await runWithoutScope(async () =>
    prisma.workspace.update({
      where: { id },
      data: { financeSettings: { compromissosImediatosDias: Math.trunc(dias) } },
    })
  );
  return { ok: true as const };
}

// ===========================================================================
// PROJEÇÃO DE CAIXA — composição única (Reestruturação 2026-12, plano §4.1)
// ===========================================================================

/**
 * O relatório de 05/12/2026 mostrou o Fluxo com +R$ 9.692 em 30 dias e o
 * Caixa com −R$ 78.645,53 para "a mesma" projeção. Eram duas contas:
 *
 *   · /caixa descontava TODAS as despesas vencidas (de qualquer mês) e as
 *     parcelas de passivos, mas não via fatura de cartão nem folha;
 *   · /fluxo só via despesas que vencem DENTRO da janela (a vencida antiga
 *     sumia) e não tinha passivos;
 *   · e as janelas diferiam (+29 dias inclusivo × +30 exclusivo).
 *
 * Agora há UMA composição (`composicaoDaProjecao`): /caixa a resume em linhas
 * (`projecaoDeCaixa`), /fluxo a distribui dia a dia (`fluxoProjetado`, em
 * cash-flow.ts) — e o total das duas é o mesmo por construção.
 *
 * O QUE ENTRA, linha a linha:
 *  · partida: saldo das contas ATIVAS;
 *  · a receber: cobranças em aberto (pendente/parcial/vencida — RENEGOCIADA
 *    NÃO: a dívida renegociada vive nas parcelas, contar a original e as
 *    parcelas era contar duas vezes) com vencimento na janela, pelo saldo;
 *  · a receber vencido ANTES da janela: só informado, fora da soma;
 *  · despesas vencidas antes da janela, em linha PRÓPRIA (meses anteriores
 *    e deste mês separados) — a mesma função de "Todas as vencidas";
 *  · despesas da janela (pelo saldo; compra que já está em fatura fica com
 *    a fatura);
 *  · faturas de cartão da janela (total − pago);
 *  · folha APROVADA cujo pagamento (convenção: dia 5 do mês seguinte) cai na
 *    janela — folha PAGA já virou despesa, rascunho não é compromisso;
 *  · passivos financiados: a parcela mensal, uma vez a cada 30 dias de janela.
 *
 * É PREVISÃO DE CAIXA, não de competência: a data que manda é o vencimento.
 */

/** Convenção do pagamento da folha, na falta de data prevista no cadastro. */
export const DIA_DO_PAGAMENTO_DA_FOLHA = 5;

/** Teto por fonte. Acima disto a tela DIZ que truncou (nunca mente calada). */
const TETO_POR_FONTE = 2000;

export type TipoDeItemDaProjecao =
  | "COBRANCA" | "DESPESA" | "DESPESA_VENCIDA" | "FATURA" | "FOLHA" | "PASSIVO";

export type ItemDaProjecao = {
  id: string;
  tipo: TipoDeItemDaProjecao;
  descricao: string;
  /** Positivo entra, negativo sai. */
  valor: number;
  /** YYYY-MM-DD (dia ancorado em UTC, como as datas do banco). */
  dia: string;
  /** Já venceu (cobrança atrasada dentro da janela; linha de despesas vencidas). */
  atrasada?: boolean;
  /** Data por convenção, não por cadastro (folha, parcela de passivo). */
  estimada?: boolean;
  href: string | null;
};

export type OpcoesDaProjecao = {
  /** Primeiro dia da janela (inclusivo). */
  de: Date;
  /** Último dia da janela (inclusivo). */
  ate: Date;
  /** Recorte por conta: afeta o saldo de partida e as saídas endereçadas. */
  accountId?: string | null;
  /** Recorte por agência: afeta as cobranças. */
  agencyId?: string | null;
  /** Recorte de dados do usuário (padrão: o workspace inteiro). */
  escopo?: DataScope;
  /** Instante de referência para "hoje" (padrão: agora). */
  agora?: Date;
};

export type ComposicaoDaProjecao = {
  de: Date;
  ate: Date;
  /** Dia civil de hoje (00:00 UTC). */
  hoje: Date;
  contas: { accountId: string; nome: string; saldoAtual: number }[];
  partida: number;
  itens: ItemDaProjecao[];
  truncado: boolean;
  aReceber: number;
  aReceberVencido: number;
  despesasVencidasMesesAnteriores: number;
  despesasVencidasNoMes: number;
  /** Quantidades das duas linhas de vencidas acima. */
  quantidadeVencidasMesesAnteriores: number;
  quantidadeVencidasNoMes: number;
  despesasNaJanela: number;
  faturasDeCartao: number;
  folhaAprovada: number;
  passivoFinanciado: number;
};

const DIA_MS = 86_400_000;
const centavo = (v: number) => Math.round(v * 100) / 100;
const diaDe = (d: Date) => d.toISOString().slice(0, 10);
const inicioDoDiaUTC = (d: Date) =>
  new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));

/** Quantos dias a janela tem (inclusivo nas duas pontas). */
export function diasDaJanela(de: Date, ate: Date): number {
  return Math.max(1, Math.round((inicioDoDiaUTC(ate).getTime() - inicioDoDiaUTC(de).getTime()) / DIA_MS) + 1);
}

export async function composicaoDaProjecao(op: OpcoesDaProjecao): Promise<ComposicaoDaProjecao> {
  const de = inicioDoDiaUTC(op.de);
  const ateDia = inicioDoDiaUTC(op.ate < op.de ? op.de : op.ate);
  const ate = new Date(ateDia.getTime() + DIA_MS - 1); // 23:59:59.999 do último dia
  const hoje = hojeCivil(op.agora ?? new Date());
  const hojeKey = diaDe(hoje);
  const deKey = diaDe(de);
  const escopo: DataScope = op.escopo ?? { kind: "WORKSPACE" };
  const escopoDaAgencia =
    escopo.kind === "AGENCY"
      ? { relationship: { agencyId: escopo.agencyId } }
      : op.agencyId
        ? { relationship: { agencyId: op.agencyId } }
        : {};
  const daConta = op.accountId ? { accountId: op.accountId } : {};

  const [contas, cobrancas, vencidoAntes, despesas, vencidas, faturas, folhas, passivos] = await Promise.all([
    prisma.account.findMany({
      where: { active: true, ...(op.accountId ? { id: op.accountId } : {}) },
      orderBy: { name: "asc" },
      select: { id: true, name: true, balance: true },
    }),
    prisma.billing.findMany({
      where: {
        ...escopoDaAgencia,
        // RENEGOTIATED fica de fora: as parcelas da renegociação é que contam.
        status: { in: [...BILLING_OPEN_STATUSES] },
        dueDate: { gte: de, lte: ate },
      },
      orderBy: { dueDate: "asc" },
      take: TETO_POR_FONTE,
      select: {
        id: true, description: true, amount: true, paidTotal: true, dueDate: true,
        client: { select: { id: true, name: true } },
      },
    }),
    prisma.billing.aggregate({
      where: { ...escopoDaAgencia, status: { in: [...BILLING_OPEN_STATUSES] }, dueDate: { lt: de } },
      _sum: { amount: true, paidTotal: true },
    }),
    prisma.transaction.findMany({
      where: {
        type: "despesa",
        status: { in: [...STATUS_DESPESA_EM_ABERTO] },
        // Despesa de fatura fica com a fatura (contagem dupla).
        invoiceId: null,
        ...daConta,
        OR: [
          { dueDate: { gte: de, lte: ate } },
          { dueDate: null, date: { gte: de, lte: ate } },
        ],
      },
      orderBy: { dueDate: "asc" },
      take: TETO_POR_FONTE,
      select: {
        id: true, description: true, amount: true, paidAmount: true, dueDate: true, date: true,
      },
    }),
    // A MESMA função de "Todas as vencidas" (Contas a Pagar e API).
    despesasVencidas({ hoje: op.agora }),
    prisma.creditCardInvoice.findMany({
      where: { status: { not: "paga" }, dueDate: { gte: de, lte: ate } },
      orderBy: { dueDate: "asc" },
      take: TETO_POR_FONTE,
      select: {
        id: true, dueDate: true, total: true, paid: true,
        card: { select: { name: true, accountId: true } },
      },
    }),
    prisma.payroll.findMany({
      where: { status: "APPROVED" },
      orderBy: [{ year: "asc" }, { month: "asc" }],
      take: 24,
      select: { id: true, month: true, year: true, items: { select: { amount: true, kind: true } } },
    }),
    prisma.liability.findMany({
      where: { monthlyPayment: { not: null }, remainingValue: { gt: 0 } },
      select: { id: true, name: true, monthlyPayment: true },
    }),
  ]);

  const truncado =
    cobrancas.length === TETO_POR_FONTE ||
    despesas.length === TETO_POR_FONTE ||
    faturas.length === TETO_POR_FONTE;

  const itens: ItemDaProjecao[] = [];

  // ENTRADAS — cobrança pelo SALDO.
  let aReceber = 0;
  for (const b of cobrancas) {
    const saldo = centavo(n(b.amount) - n(b.paidTotal));
    if (saldo <= 0) continue;
    const dia = diaDe(b.dueDate);
    aReceber += saldo;
    itens.push({
      id: b.id,
      tipo: "COBRANCA",
      descricao: `${b.client?.name ?? "Cliente"} — ${b.description}`,
      valor: saldo,
      dia,
      atrasada: dia < hojeKey,
      href: b.client ? `/clientes/${b.client.id}?tab=cobrancas` : "/cobrancas",
    });
  }
  const aReceberVencido = Math.max(
    0,
    centavo(n(vencidoAntes._sum.amount) - n(vencidoAntes._sum.paidTotal))
  );

  // DESPESAS VENCIDAS ANTES DA JANELA — linha própria, no primeiro dia.
  // Quando a janela começa no passado, as vencidas que caem nela aparecem no
  // dia delas (abaixo) e não aqui: nada é contado duas vezes.
  const antesDaJanela = vencidas.itens.filter(
    (v) => diaDe(v.dueDate ?? v.date) < deKey && (!op.accountId || v.accountId === op.accountId)
  );
  const anteriores = antesDaJanela.filter((v) => v.mesAnterior);
  const doMes = antesDaJanela.filter((v) => !v.mesAnterior);
  const somaSaldo = (xs: { saldo: number }[]) => centavo(xs.reduce((s, x) => s + x.saldo, 0));
  const despesasVencidasMesesAnteriores = somaSaldo(anteriores);
  const despesasVencidasNoMes = somaSaldo(doMes);
  if (anteriores.length > 0) {
    itens.push({
      id: "vencidas-meses-anteriores",
      tipo: "DESPESA_VENCIDA",
      descricao: `Despesas vencidas de meses anteriores (${anteriores.length})`,
      valor: -despesasVencidasMesesAnteriores,
      dia: deKey,
      atrasada: true,
      href: "/despesas?status=todas_vencidas",
    });
  }
  if (doMes.length > 0) {
    itens.push({
      id: "vencidas-do-mes",
      tipo: "DESPESA_VENCIDA",
      descricao: `Despesas vencidas neste mês, ainda não pagas (${doMes.length})`,
      valor: -despesasVencidasNoMes,
      dia: deKey,
      atrasada: true,
      href: "/despesas?status=todas_vencidas",
    });
  }

  // DESPESAS DA JANELA — pelo saldo (parcial já pago não sai de novo).
  let despesasNaJanela = 0;
  for (const d of despesas) {
    const valor = saldoDaDespesa(d);
    if (valor <= 0) continue;
    const dia = diaDe(d.dueDate ?? d.date);
    despesasNaJanela += valor;
    itens.push({
      id: d.id,
      tipo: "DESPESA",
      descricao: d.description ?? "Despesa",
      valor: -valor,
      dia,
      ...(dia < hojeKey ? { atrasada: true } : {}),
      href: "/despesas",
    });
  }

  // FATURAS DE CARTÃO DA JANELA.
  let faturasDeCartao = 0;
  for (const f of faturas) {
    if (op.accountId && f.card?.accountId !== op.accountId) continue;
    const saldo = centavo(n(f.total) - n(f.paid));
    if (saldo <= 0) continue;
    faturasDeCartao += saldo;
    itens.push({
      id: f.id,
      tipo: "FATURA",
      descricao: `Fatura ${f.card?.name ?? "do cartão"}`,
      valor: -saldo,
      dia: diaDe(f.dueDate),
      href: "/cartoes",
    });
  }

  // FOLHA APROVADA — data por convenção; sem conta no cadastro, só no consolidado.
  let folhaAprovada = 0;
  if (!op.accountId) {
    for (const p of folhas) {
      const total = centavo(
        p.items.reduce((s, i) => s + n(i.amount) * (i.kind === "DEDUCTION" ? -1 : 1), 0)
      );
      if (total <= 0) continue;
      const pagamento = new Date(Date.UTC(p.year, p.month, DIA_DO_PAGAMENTO_DA_FOLHA));
      if (pagamento < de || pagamento > ate) continue;
      folhaAprovada += total;
      itens.push({
        id: p.id,
        tipo: "FOLHA",
        descricao: `Folha de ${toCompetence(p.year, p.month)} (aprovada)`,
        valor: -total,
        dia: diaDe(pagamento),
        estimada: true,
        href: "/folha",
      });
    }
  }

  // PASSIVOS FINANCIADOS — a parcela mensal, uma vez a cada 30 dias de janela
  // (mesma regra que o Caixa sempre usou), sem conta no cadastro.
  let passivoFinanciado = 0;
  if (!op.accountId) {
    const meses = Math.ceil(diasDaJanela(de, ateDia) / 30);
    for (const l of passivos) {
      const parcela = centavo(n(l.monthlyPayment));
      if (parcela <= 0) continue;
      for (let i = 0; i < meses; i++) {
        passivoFinanciado += parcela;
        itens.push({
          id: `${l.id}-${i}`,
          tipo: "PASSIVO",
          descricao: `Parcela de ${l.name}`,
          valor: -parcela,
          dia: diaDe(new Date(de.getTime() + i * 30 * DIA_MS)),
          estimada: true,
          href: null,
        });
      }
    }
  }

  return {
    de,
    ate,
    hoje,
    contas: contas.map((c) => ({ accountId: c.id, nome: c.name, saldoAtual: centavo(n(c.balance)) })),
    partida: centavo(contas.reduce((s, c) => s + n(c.balance), 0)),
    itens,
    truncado,
    aReceber: centavo(aReceber),
    aReceberVencido,
    despesasVencidasMesesAnteriores,
    despesasVencidasNoMes,
    quantidadeVencidasMesesAnteriores: anteriores.length,
    quantidadeVencidasNoMes: doMes.length,
    despesasNaJanela: centavo(despesasNaJanela),
    faturasDeCartao: centavo(faturasDeCartao),
    folhaAprovada: centavo(folhaAprovada),
    passivoFinanciado: centavo(passivoFinanciado),
  };
}

/**
 * PROJEÇÃO DE CAIXA POR HORIZONTE — fonte ÚNICA (DA-01 · auditoria 11/09/2026;
 * Reestruturação 2026-12).
 *
 * É a CONSERVADORA: o a receber vencido não entra como entrada — fica
 * reportado à parte, em `aReceberVencido`. Sem dupla contagem: a partida é
 * sempre o saldo BRUTO das contas ativas, nunca o disponível (que já
 * desconta o vencido).
 */
export type ProjecaoDeCaixa = {
  horizonteDias: number;
  /** Saldo bruto das contas ativas — o ponto de partida. */
  partida: number;
  /** Cobranças que vencem de hoje até o limite. Entram na projeção. */
  aReceber: number;
  /** Cobranças JÁ VENCIDAS e em aberto. NÃO entram — só informam. */
  aReceberVencido: number;
  /** Tudo o que sai no horizonte, incluindo as despesas já vencidas. */
  aPagar: number;
  /** Parcelas de passivo financiado no horizonte. */
  passivoFinanciado: number;
  /** partida + aReceber − aPagar − passivoFinanciado */
  projecao: number;
  // ----- abertura de `aPagar` (linhas próprias; campos acrescentados em 12/2026)
  /** Despesas vencidas de meses anteriores, ainda não pagas (saldo). */
  despesasVencidasMesesAnteriores: number;
  quantidadeVencidasMesesAnteriores: number;
  /** Despesas vencidas neste mês, antes de hoje (saldo). */
  despesasVencidasNoMes: number;
  quantidadeVencidasNoMes: number;
  /** Despesas que vencem de hoje até o limite (saldo). */
  despesasNaJanela: number;
  /** Faturas de cartão que vencem no horizonte (total − pago). */
  faturasDeCartao: number;
  /** Folha aprovada cujo pagamento (convenção) cai no horizonte. */
  folhaAprovada: number;
};

/** Último dia (inclusivo) de um horizonte de N dias começando em `de`. */
export function fimDoHorizonte(de: Date, horizonteDias: number): Date {
  return new Date(inicioDoDiaUTC(de).getTime() + Math.max(0, horizonteDias - 1) * DIA_MS);
}

export async function projecaoDeCaixa(
  horizonteDias: number,
  hoje: Date = new Date()
): Promise<ProjecaoDeCaixa> {
  const inicio = hojeCivil(hoje);
  const c = await composicaoDaProjecao({
    de: inicio,
    ate: fimDoHorizonte(inicio, horizonteDias),
    agora: hoje,
  });
  return resumoDaComposicao(c, horizonteDias);
}

/** As linhas da composição viram a projeção — a única soma do sistema. */
export function resumoDaComposicao(c: ComposicaoDaProjecao, horizonteDias: number): ProjecaoDeCaixa {
  const partida = c.partida;
  const entradas = c.aReceber;
  const saidas = centavo(
    c.despesasVencidasMesesAnteriores + c.despesasVencidasNoMes + c.despesasNaJanela +
      c.faturasDeCartao + c.folhaAprovada
  );
  const financiado = c.passivoFinanciado;
  return {
    horizonteDias,
    partida,
    aReceber: entradas,
    aReceberVencido: c.aReceberVencido,
    aPagar: saidas,
    passivoFinanciado: financiado,
    projecao: centavo(partida + entradas - saidas - financiado),
    despesasVencidasMesesAnteriores: c.despesasVencidasMesesAnteriores,
    quantidadeVencidasMesesAnteriores: c.quantidadeVencidasMesesAnteriores,
    despesasVencidasNoMes: c.despesasVencidasNoMes,
    quantidadeVencidasNoMes: c.quantidadeVencidasNoMes,
    despesasNaJanela: c.despesasNaJanela,
    faturasDeCartao: c.faturasDeCartao,
    folhaAprovada: c.folhaAprovada,
  };
}

async function getLiquidezImpl(hojeISO: string): Promise<Liquidez> {
  const agora = new Date(hojeISO);
  const hoje = hojeCivil(agora);
  const janelaDias = await janelaDeCompromissoImediato();
  // Limite EXCLUSIVO da janela: vence de hoje até hoje + N − 1.
  const limiteImediatoKey = diaDe(new Date(hoje.getTime() + janelaDias * DIA_MS));

  // A projeção de 30 dias NÃO é calculada aqui: ela vem da composição única,
  // a mesma do Fluxo dia a dia. Ter duas contas com o mesmo nome foi o que
  // produziu a divergência da DA-01 (e a de 12/2026, Caixa × Fluxo).
  const comp = await composicaoDaProjecao({ de: hoje, ate: fimDoHorizonte(hoje, 30), agora });
  const proj = resumoDaComposicao(comp, 30);

  const contas = comp.contas;
  const somaContas = comp.partida;
  // Vencida entra INTEIRA (o saldo), por mais antiga que seja: dívida vencida
  // não deixa de ser compromisso porque envelheceu. É o mesmo número da visão
  // "Todas as vencidas" de Contas a Pagar.
  const vencidoTotal = centavo(proj.despesasVencidasMesesAnteriores + proj.despesasVencidasNoMes);
  const vencendoNaJanela = comp.itens
    .filter((i) => i.tipo === "DESPESA" && i.dia >= diaDe(hoje) && i.dia < limiteImediatoKey)
    .reduce((s, i) => s - i.valor, 0);
  const compromissos = centavo(vencidoTotal + vencendoNaJanela);
  const entradas30d = proj.aReceber;
  // Saídas que VENCEM no horizonte (sem o que já venceu).
  const saidas30d = centavo(proj.despesasNaJanela + proj.faturasDeCartao + proj.folhaAprovada);

  const disponivel = centavo(somaContas - compromissos);

  return {
    contas: centavo(somaContas),
    compromissos,
    janelaDias,
    disponivel,
    itens: [
      ...contas.map((c) => ({
        label: c.nome, value: c.saldoAtual, tipo: "conta" as const,
      })),
      ...(compromissos > 0
        ? [{
            label: rotuloDoCompromisso(janelaDias),
            value: -compromissos,
            tipo: "compromisso" as const,
          }]
        : []),
    ],
    entradas30d: centavo(entradas30d),
    saidas30d,
    projecao30d: proj.projecao,
    projecao: proj,
    vencidas: {
      quantidade: proj.quantidadeVencidasMesesAnteriores + proj.quantidadeVencidasNoMes,
      total: vencidoTotal,
      mesesAnteriores: {
        quantidade: proj.quantidadeVencidasMesesAnteriores,
        total: proj.despesasVencidasMesesAnteriores,
      },
    },
  };
}

// Chave nova (12/2026): o formato ganhou `vencidas` e linhas na projeção — um
// resultado antigo em cache não pode ser lido com o formato novo.
export const getLiquidez = ownerCached("liquidez-v3", getLiquidezImpl, {
  revalidate: 300,
  tags: [CACHE_TAGS.DASHBOARD_METRICS],
});
