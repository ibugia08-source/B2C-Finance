import { prisma } from "@/lib/prisma";
import { ownerCached } from "@/lib/owner-cache";
import { CACHE_TAGS } from "@/lib/cache-tags";
import { toNumber as n } from "@/lib/format";
import { BILLING_OPEN_STATUSES } from "@/lib/billing-status";
import { chaveMesCivil, hojeCivil } from "@/lib/civil-date";

/**
 * RECEBIMENTOS DO MÊS — FONTE ÚNICA (plano de reestruturação, §4.1).
 *
 * Antes, cada tela somava o recebido do seu jeito: o card do Dashboard
 * (aplicações por data de pagamento + extras), a tabela de /cobrancas
 * (paidTotal das cobranças da competência, sem as PAID_OTHER_MONTH) e o
 * relatório (Payment.amount cru). Setembro/2026 saiu com três números.
 *
 * Esta função é a única que responde "quanto entrou" para uma competência M.
 * Ela parte da mesma regra de getReceiptsSummaryImpl (revenue-metrics.ts):
 * conta o que foi APLICADO às cobranças (PaymentApplication), nunca o valor
 * cru do pagamento — o excedente de um pagamento a maior é crédito do
 * cliente e aparece à parte, em `excedenteCredito`.
 *
 * Duas leituras legítimas, sempre lado a lado e com a ponte entre elas:
 *  - `recebidoReferenteAoMes` (COMPETÊNCIA): o que foi pago às cobranças de
 *    M, inclusive parciais, quando quer que tenha sido pago.
 *  - `recebidoNoMes` (CAIXA): o que foi pago dentro de M, seja qual for a
 *    competência da cobrança.
 *
 * Ponte: recebidoNoMes = referente pago dentro do mês + recuperação de
 * inadimplentes + adiantamentos. `outrosRecebimentos` (Receita Extra manual
 * e entrada avulsa) fica SEMPRE em linha separada; o total geral é
 * recebidoNoMes + outrosRecebimentos (= "Recebido" do Dashboard).
 *
 * Parcelas de acordo (recognitionMode SETTLEMENT_ONLY) não são receita nova:
 * ficam fora do `esperado` e o dinheiro delas entra como recuperação.
 * Cobranças RENEGOTIATED ficam fora do `esperado` e do em aberto (a dívida
 * mudou para o acordo).
 */

export type Competencia = { year: number; month: number };

export type RecebimentosOpcoes = {
  /** Filtra um cliente (a tela de /cobrancas aceita ?cliente=). */
  clientId?: string;
  /** "Hoje" para separar vencido de a vencer. Padrão: dia civil de hoje. */
  hoje?: Date;
};

export type RecebimentosMes = {
  /** "YYYY-MM" da primeira competência (ou do mês, no caso comum). */
  competencia: string;
  /** Competências cobertas (um período de vários meses soma todas). */
  competencias: string[];

  /** Σ cobranças da competência com reconhecimento de receita, sem canceladas e sem renegociadas. */
  esperado: number;

  /** Aplicado às cobranças da competência, inclusive parciais, em qualquer data. */
  recebidoReferenteAoMes: number;
  referenteDetalhe: {
    /** Pago dentro do próprio mês da competência. */
    pagoDentroDoMes: number;
    /** Pago em mês posterior (aparece como recuperação no mês do pagamento). */
    pagoDepois: number;
    /** Pago antes da competência (adiantamento, contado no mês do pagamento). */
    pagoAntes: number;
  };

  /** Aplicado a cobranças com o pagamento dentro do período (caixa). */
  recebidoNoMes: number;
  /** Parte do recebidoNoMes aplicada a competências anteriores (inclui parcelas de acordo). */
  recuperacaoInadimplentes: number;
  /** Só a parte da recuperação que veio de parcelas de acordo (⊂ recuperação). */
  recuperacaoAcordos: number;
  /** Parte do recebidoNoMes aplicada a competências posteriores. */
  adiantamentos: number;

  /** Receita Extra manual + entrada avulsa. Nunca somada ao recebido de cobranças. */
  outrosRecebimentos: {
    receitaExtraManual: number;
    avulsas: number;
    total: number;
  };

  /** Saldo das cobranças da competência já vencidas (dueDate < hoje). */
  inadimplentes: number;
  /** Saldo das cobranças da competência ainda não vencidas. */
  aindaAberto: number;
  /** Parcelas de acordo (SETTLEMENT_ONLY) com competência no período: fora do esperado. */
  parcelasAcordo: { valor: number; aberto: number; vencido: number };

  /** Valor pago a maior que virou crédito do cliente (não é recuperação). */
  excedenteCredito: number;

  ponte: {
    referentePagoNoMes: number;
    recuperacaoInadimplentes: number;
    adiantamentos: number;
    recebidoNoMes: number;
    /** true quando a soma das partes bate com recebidoNoMes (tolerância de 1 centavo). */
    fecha: boolean;
  };
  /** recebidoNoMes + outrosRecebimentos.total (= "Recebido" do Dashboard). */
  totalGeral: number;

  /** Legendas para exibir junto de cada número (o que inclui e o que não inclui). */
  legendas: Record<
    | "esperado"
    | "recebidoReferenteAoMes"
    | "recebidoNoMes"
    | "recuperacaoInadimplentes"
    | "adiantamentos"
    | "outrosRecebimentos"
    | "totalGeral"
    | "inadimplentes"
    | "aindaAberto"
    | "excedenteCredito",
    string
  >;
};

export const LEGENDAS_RECEBIMENTOS: RecebimentosMes["legendas"] = {
  esperado:
    "cobranças da competência; não inclui canceladas, renegociadas, parcelas de acordo nem receita extra",
  recebidoReferenteAoMes:
    "pago às cobranças desta competência em qualquer data; inclui parciais; não inclui receita extra",
  recebidoNoMes:
    "pago dentro do mês, de qualquer competência; inclui parciais; não inclui receita extra",
  recuperacaoInadimplentes:
    "pago neste mês para competências anteriores e parcelas de acordo; não inclui pagamento a maior",
  adiantamentos: "pago neste mês para competências futuras",
  outrosRecebimentos: "receita extra manual + entradas avulsas; sempre separado das cobranças",
  totalGeral: "recebido no mês + outros recebimentos; inclui receita extra",
  inadimplentes: "saldo das cobranças desta competência já vencidas",
  aindaAberto: "saldo das cobranças desta competência ainda dentro do prazo",
  excedenteCredito: "pago a maior que virou crédito do cliente; não entra no recebido",
};

const r2 = (v: number) => Math.round(v * 100) / 100;
const chaveComp = (y: number, m: number) => y * 12 + (m - 1);
const rotuloComp = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

/** Meses (1º dia, datas locais) que intersectam o período — a MESMA regra de revenue-metrics. */
function mesesDoPeriodo(start: Date, end: Date, cap = 24): Competencia[] {
  const out: Competencia[] = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  const fim = new Date(end);
  fim.setDate(fim.getDate() - 1);
  const ultimo = new Date(fim.getFullYear(), fim.getMonth(), 1);
  while (cur <= ultimo && out.length < cap) {
    out.push({ year: cur.getFullYear(), month: cur.getMonth() + 1 });
    cur.setMonth(cur.getMonth() + 1);
  }
  return out;
}

/** Limites do mês no MESMO formato das telas (datas locais, fim exclusivo). */
export function limitesDaCompetencia(c: Competencia): { start: Date; end: Date } {
  return { start: new Date(c.year, c.month - 1, 1), end: new Date(c.year, c.month, 1) };
}

type BillingResumo = {
  status: string;
  competenceMonth: number;
  competenceYear: number;
  recognitionMode: string;
};

/**
 * Cálculo do período [start, end). Para um mês, use getRecebimentosMes.
 * Exportado sem cache para testes e scripts de conferência.
 */
export async function calcularRecebimentosPeriodo(
  start: Date,
  end: Date,
  opts: RecebimentosOpcoes = {}
): Promise<RecebimentosMes> {
  const meses = mesesDoPeriodo(start, end);
  const compWhere = meses.map(({ year, month }) => ({
    competenceYear: year,
    competenceMonth: month,
  }));
  const clienteBilling = opts.clientId ? { clientId: opts.clientId } : {};
  const clienteDireto = opts.clientId ? { clientId: opts.clientId } : {};

  const billingSelect = {
    status: true,
    competenceMonth: true,
    competenceYear: true,
    recognitionMode: true,
  } as const;

  const [pagamentos, aplicacoesDaCompetencia, legadosDaCompetencia, cobrancas, extras, avulsas] =
    await Promise.all([
      // CAIXA: pagamentos confirmados dentro do período — mesmo filtro de
      // getReceiptsSummaryImpl, para o total geral bater com o Dashboard.
      prisma.payment.findMany({
        where: {
          status: "CONFIRMED",
          paidAt: { gte: start, lt: end },
          billing: { status: { not: "CANCELED" }, ...clienteBilling },
        },
        select: {
          amount: true,
          paidAt: true,
          billing: { select: { amount: true, ...billingSelect } },
          applications: { select: { amount: true, billing: { select: billingSelect } } },
        },
      }),
      // COMPETÊNCIA: tudo o que foi aplicado às cobranças de M, em qualquer data.
      compWhere.length
        ? prisma.paymentApplication.findMany({
            where: {
              payment: { status: "CONFIRMED" },
              billing: {
                status: { not: "CANCELED" },
                recognitionMode: "REVENUE",
                OR: compWhere,
                ...clienteBilling,
              },
            },
            select: {
              amount: true,
              payment: { select: { paidAt: true } },
              billing: { select: { competenceMonth: true, competenceYear: true } },
            },
          })
        : Promise.resolve([]),
      // Pagamento legado sem aplicação (anterior à F1.4): conta no máximo o
      // valor da própria cobrança — a mesma regra do card.
      compWhere.length
        ? prisma.payment.findMany({
            where: {
              status: "CONFIRMED",
              applications: { none: {} },
              billing: {
                status: { not: "CANCELED" },
                recognitionMode: "REVENUE",
                OR: compWhere,
                ...clienteBilling,
              },
            },
            select: {
              amount: true,
              paidAt: true,
              billing: { select: { amount: true, competenceMonth: true, competenceYear: true } },
            },
          })
        : Promise.resolve([]),
      compWhere.length
        ? prisma.billing.findMany({
            where: { status: { not: "CANCELED" }, OR: compWhere, ...clienteBilling },
            select: {
              amount: true,
              paidTotal: true,
              dueDate: true,
              status: true,
              recognitionMode: true,
            },
          })
        : Promise.resolve([]),
      // Receita Extra: só MANUAL, pela competência informada (legado sem
      // competência cai no mês do recebimento) — mesma regra do card.
      prisma.extraRevenue.findMany({
        where: {
          origin: "MANUAL",
          OR: [
            ...compWhere,
            { competenceYear: null, receivedAt: { gte: start, lt: end } },
          ],
          ...clienteDireto,
        },
        select: { amount: true },
      }),
      prisma.income.findMany({
        where: {
          status: "RECEIVED",
          billingId: null,
          receivedAt: { gte: start, lt: end },
          ...clienteDireto,
        },
        select: { amount: true },
      }),
    ]);

  // ===== Caixa do período, parcela a parcela =====
  let referentePagoNoMes = 0;
  let recuperacao = 0;
  let recuperacaoAcordos = 0;
  let adiantamentos = 0;
  let excedenteCredito = 0;

  type Parcela = { v: number; paidAt: Date; b: BillingResumo };
  const parcelas: Parcela[] = [];
  for (const p of pagamentos) {
    const valorPago = n(p.amount);
    if (p.applications.length > 0) {
      const aplicado = p.applications.reduce((s, a) => s + n(a.amount), 0);
      excedenteCredito += Math.max(0, valorPago - aplicado);
      for (const a of p.applications) {
        if (a.billing.status === "CANCELED") continue;
        parcelas.push({ v: n(a.amount), paidAt: p.paidAt, b: a.billing });
      }
    } else {
      const v = Math.min(valorPago, n(p.billing.amount));
      excedenteCredito += Math.max(0, valorPago - v);
      parcelas.push({ v, paidAt: p.paidAt, b: p.billing });
    }
  }
  for (const { v, paidAt, b } of parcelas) {
    if (v <= 0) continue;
    // Parcela de acordo liquida dívida antiga: é recuperação, nunca receita
    // nova do mês (nem adiantamento).
    if (b.recognitionMode === "SETTLEMENT_ONLY") {
      recuperacao += v;
      recuperacaoAcordos += v;
      continue;
    }
    const comp = chaveComp(b.competenceYear, b.competenceMonth);
    const pago = chaveMesCivil(paidAt);
    if (pago === comp) referentePagoNoMes += v;
    else if (pago > comp) recuperacao += v;
    else adiantamentos += v;
  }
  const recebidoNoMes = referentePagoNoMes + recuperacao + adiantamentos;

  // ===== Competência: referente ao mês, com a data em que foi pago =====
  let pagoDentroDoMes = 0;
  let pagoDepois = 0;
  let pagoAntes = 0;
  const classificar = (v: number, paidAt: Date, y: number, m: number) => {
    if (v <= 0) return;
    const comp = chaveComp(y, m);
    const pago = chaveMesCivil(paidAt);
    if (pago === comp) pagoDentroDoMes += v;
    else if (pago > comp) pagoDepois += v;
    else pagoAntes += v;
  };
  for (const a of aplicacoesDaCompetencia)
    classificar(n(a.amount), a.payment.paidAt, a.billing.competenceYear, a.billing.competenceMonth);
  for (const p of legadosDaCompetencia)
    classificar(
      Math.min(n(p.amount), n(p.billing.amount)),
      p.paidAt,
      p.billing.competenceYear,
      p.billing.competenceMonth
    );
  const recebidoReferenteAoMes = pagoDentroDoMes + pagoDepois + pagoAntes;

  // ===== Esperado e saldos =====
  const hoje = hojeCivil(opts.hoje);
  const abertos = new Set<string>(BILLING_OPEN_STATUSES);
  let esperado = 0;
  let inadimplentes = 0;
  let aindaAberto = 0;
  const parcelasAcordo = { valor: 0, aberto: 0, vencido: 0 };
  for (const b of cobrancas) {
    const saldo = abertos.has(b.status) ? Math.max(0, n(b.amount) - n(b.paidTotal)) : 0;
    const vencida = b.dueDate < hoje;
    if (b.recognitionMode === "SETTLEMENT_ONLY") {
      parcelasAcordo.valor += n(b.amount);
      parcelasAcordo.aberto += saldo;
      if (vencida) parcelasAcordo.vencido += saldo;
      continue;
    }
    if (b.status === "RENEGOTIATED") continue;
    esperado += n(b.amount);
    if (vencida) inadimplentes += saldo;
    else aindaAberto += saldo;
  }

  const receitaExtraManual = extras.reduce((s, e) => s + n(e.amount), 0);
  const avulsasTotal = avulsas.reduce((s, i) => s + n(i.amount), 0);
  const outrosTotal = receitaExtraManual + avulsasTotal;

  const primeira = meses[0] ?? { year: start.getFullYear(), month: start.getMonth() + 1 };
  const ponte = {
    referentePagoNoMes: r2(referentePagoNoMes),
    recuperacaoInadimplentes: r2(recuperacao),
    adiantamentos: r2(adiantamentos),
    recebidoNoMes: r2(recebidoNoMes),
    fecha: false,
  };
  ponte.fecha =
    Math.abs(
      ponte.referentePagoNoMes + ponte.recuperacaoInadimplentes + ponte.adiantamentos - ponte.recebidoNoMes
    ) <= 0.011;

  return {
    competencia: rotuloComp(primeira.year, primeira.month),
    competencias: meses.map(({ year, month }) => rotuloComp(year, month)),
    esperado: r2(esperado),
    recebidoReferenteAoMes: r2(recebidoReferenteAoMes),
    referenteDetalhe: {
      pagoDentroDoMes: r2(pagoDentroDoMes),
      pagoDepois: r2(pagoDepois),
      pagoAntes: r2(pagoAntes),
    },
    recebidoNoMes: r2(recebidoNoMes),
    recuperacaoInadimplentes: r2(recuperacao),
    recuperacaoAcordos: r2(recuperacaoAcordos),
    adiantamentos: r2(adiantamentos),
    outrosRecebimentos: {
      receitaExtraManual: r2(receitaExtraManual),
      avulsas: r2(avulsasTotal),
      total: r2(outrosTotal),
    },
    inadimplentes: r2(inadimplentes),
    aindaAberto: r2(aindaAberto),
    parcelasAcordo: {
      valor: r2(parcelasAcordo.valor),
      aberto: r2(parcelasAcordo.aberto),
      vencido: r2(parcelasAcordo.vencido),
    },
    excedenteCredito: r2(excedenteCredito),
    ponte,
    totalGeral: r2(recebidoNoMes + outrosTotal),
    legendas: LEGENDAS_RECEBIMENTOS,
  };
}

/** Versão cacheada (por usuário e argumentos) — TTL 300s, como o card. */
export const getRecebimentosPeriodo = ownerCached(
  "recebimentos-periodo",
  (start: Date, end: Date, opts: RecebimentosOpcoes = {}) =>
    calcularRecebimentosPeriodo(start, end, opts),
  { revalidate: 300, tags: [CACHE_TAGS.REVENUE_METRICS] }
);

/** Recebimentos da competência M (fonte única do §4.1). Aceita {year, month} ou "YYYY-MM". */
export async function getRecebimentosMes(
  competencia: Competencia | string,
  opts: RecebimentosOpcoes = {}
): Promise<RecebimentosMes> {
  const c =
    typeof competencia === "string"
      ? {
          year: Number(competencia.slice(0, 4)),
          month: Number(competencia.slice(5, 7)),
        }
      : competencia;
  const { start, end } = limitesDaCompetencia(c);
  return getRecebimentosPeriodo(start, end, opts);
}

/**
 * Totais da seção "Recebimentos do Mês" de /cobrancas, tirados da fonte
 * única. Extraído da página para ser testável (paridade com o card,
 * relatório e API). Antes a página somava paidTotal das linhas e descartava
 * PAID_OTHER_MONTH — perdia a parte paga dentro do mês de uma cobrança
 * quitada depois.
 */
export function totaisDaGestaoDoMes(r: RecebimentosMes) {
  return {
    /** Recebido de cobranças no mês (caixa), sem receita extra. */
    recebido: r.recebidoNoMes,
    referentePagoNoMes: r.ponte.referentePagoNoMes,
    recuperacao: r.recuperacaoInadimplentes,
    adiantamentos: r.adiantamentos,
    receitaExtraManual: r.outrosRecebimentos.receitaExtraManual,
    avulsas: r.outrosRecebimentos.avulsas,
    outrosRecebimentos: r.outrosRecebimentos.total,
    totalGeral: r.totalGeral,
    recebidoReferenteAoMes: r.recebidoReferenteAoMes,
    excedenteCredito: r.excedenteCredito,
    /** A receber da competência: a vencer + vencido + parcelas de acordo em aberto. */
    aReceber: r2(r.aindaAberto + r.inadimplentes + r.parcelasAcordo.aberto),
    atrasado: r2(r.inadimplentes + r.parcelasAcordo.vencido),
    legendas: r.legendas,
  };
}
export type TotaisGestaoDoMes = ReturnType<typeof totaisDaGestaoDoMes>;
