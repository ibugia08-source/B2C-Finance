import { prisma } from "@/lib/prisma";
import { toNumber as n } from "@/lib/format";
import { hojeCivil, mesCivilAtual } from "@/lib/civil-date";
import { BILLING_OPEN_STATUSES, MONEY_EPSILON } from "@/lib/billing-status";
import { getRecebimentosMes, type RecebimentosMes } from "@/lib/metrics/recebimentos-mes";
import { despesasVencidas, saldoDaDespesa, STATUS_DESPESA_EM_ABERTO } from "@/lib/services/despesas-vencidas";
import { folhaLiquida } from "@/lib/metrics/folha";
import { carregarAlertasDeCoerencia, type AlertaCoerencia } from "@/lib/services/coherence-alerts";
import { carregarPendenciasDeCadastro, type ClienteComPendencias } from "@/lib/services/data-quality";

/**
 * TELA INICIAL ("Início") — o que o Israel pergunta todo dia (relato §5 e
 * §9; plano §6.2). SÓ LEITURA e sem regra nova: cada bloco lê a fonte única
 * que já existe (recebimentos-mes, despesas-vencidas, metrics/folha,
 * coherence-alerts) ou uma consulta direta e simples, e devolve também o
 * link da lista que forma o número.
 *
 * Fases sequenciais (pool pequeno na Vercel): nunca dois agregadores
 * pesados ao mesmo tempo.
 */

const DIA_MS = 86_400_000;
const r2 = (v: number) => Math.round(v * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

export type ClienteAtrasado = {
  clientId: string;
  nome: string;
  saldo: number;
  cobrancas: number;
  vencimentoMaisAntigo: Date;
  /** Tem cobrança vencida de competência anterior ao mês corrente. */
  mesesAnteriores: boolean;
};

export type VencimentoHoje = { id: string; nome: string; descricao: string | null; saldo: number; href: string };

export type ProximaFolha = {
  competencia: string; // "YYYY-MM"
  status: "DRAFT" | "APPROVED" | "PAID" | "NAO_GERADA";
  valor: number;
  itens: number;
  paidAt: Date | null;
  href: string;
};

export type Inicio = {
  hoje: Date;
  competencia: string;
  recebimentos: RecebimentosMes;
  atrasados: {
    total: number;
    doMes: number;
    anteriores: number;
    clientes: ClienteAtrasado[];
  };
  hojeReceber: VencimentoHoje[];
  hojePagar: VencimentoHoje[];
  despesas: {
    pagas: { quantidade: number; total: number };
    aVencerSemana: { quantidade: number; total: number };
    vencidas: { quantidade: number; total: number; mesesAnteriores: { quantidade: number; total: number } };
  };
  folha: ProximaFolha;
  alertas: {
    coerencia: { clientId: string; nome: string; alertas: AlertaCoerencia[] }[];
    cadastro: ClienteComPendencias[];
  };
};

/** Agrupa cobranças vencidas por cliente (pura; exportada para teste). */
export function agruparAtrasados(
  cobrancas: {
    clientId: string;
    nome: string;
    saldo: number;
    dueDate: Date;
    competenceYear: number;
    competenceMonth: number;
  }[],
  mesAtual: { year: number; month: number }
): ClienteAtrasado[] {
  const chaveAtual = mesAtual.year * 12 + mesAtual.month - 1;
  const porCliente = new Map<string, ClienteAtrasado>();
  for (const b of cobrancas) {
    if (b.saldo <= MONEY_EPSILON) continue;
    const c = porCliente.get(b.clientId) ?? {
      clientId: b.clientId, nome: b.nome, saldo: 0, cobrancas: 0,
      vencimentoMaisAntigo: b.dueDate, mesesAnteriores: false,
    };
    c.saldo = r2(c.saldo + b.saldo);
    c.cobrancas += 1;
    if (b.dueDate < c.vencimentoMaisAntigo) c.vencimentoMaisAntigo = b.dueDate;
    if (b.competenceYear * 12 + b.competenceMonth - 1 < chaveAtual) c.mesesAnteriores = true;
    porCliente.set(b.clientId, c);
  }
  return [...porCliente.values()].sort((a, b) => b.saldo - a.saldo);
}

export async function montarInicio(opts: { agora?: Date } = {}): Promise<Inicio> {
  const agora = opts.agora ?? new Date();
  const hoje = hojeCivil(agora);
  const amanha = new Date(hoje.getTime() + DIA_MS);
  const em7 = new Date(hoje.getTime() + 7 * DIA_MS);
  const mes = mesCivilAtual(agora);
  const competencia = `${mes.year}-${String(mes.month).padStart(2, "0")}`;
  const inicioMes = new Date(mes.year, mes.month - 1, 1);
  const fimMes = new Date(mes.year, mes.month, 1);

  // ---- Fase 1: recebimentos (fonte única) ----
  const recebimentos = await getRecebimentosMes(mes);

  // ---- Fase 2: consultas leves ----
  const [vencidasCobranca, cobrancasHoje, despesasHoje, despesasDoMes] = await Promise.all([
    prisma.billing.findMany({
      where: { status: { in: [...BILLING_OPEN_STATUSES] }, dueDate: { lt: hoje } },
      select: {
        clientId: true, amount: true, paidTotal: true, dueDate: true,
        competenceYear: true, competenceMonth: true,
        client: { select: { name: true } },
      },
    }),
    prisma.billing.findMany({
      where: { status: { in: [...BILLING_OPEN_STATUSES] }, dueDate: { gte: hoje, lt: amanha } },
      orderBy: { amount: "desc" },
      select: { id: true, clientId: true, description: true, amount: true, paidTotal: true, client: { select: { name: true } } },
    }),
    prisma.transaction.findMany({
      where: {
        type: "despesa",
        status: { in: [...STATUS_DESPESA_EM_ABERTO] },
        invoiceId: null,
        OR: [
          { dueDate: { gte: hoje, lt: amanha } },
          { dueDate: null, date: { gte: hoje, lt: amanha } },
        ],
      },
      orderBy: { amount: "desc" },
      select: { id: true, description: true, supplier: true, amount: true, paidAmount: true },
    }),
    // Mesma base da lista de /despesas (lançamentos do mês, sem canceladas).
    prisma.transaction.findMany({
      where: { type: "despesa", date: { gte: inicioMes, lt: fimMes }, status: { not: "cancelado" } },
      select: { status: true, amount: true, paidAmount: true, dueDate: true, date: true },
    }),
  ]);

  const clientes = agruparAtrasados(
    vencidasCobranca.map((b) => ({
      clientId: b.clientId,
      nome: b.client.name,
      saldo: Math.max(0, n(b.amount) - n(b.paidTotal)),
      dueDate: b.dueDate,
      competenceYear: b.competenceYear,
      competenceMonth: b.competenceMonth,
    })),
    mes
  );
  let doMes = 0, anteriores = 0;
  for (const b of vencidasCobranca) {
    const saldo = Math.max(0, n(b.amount) - n(b.paidTotal));
    if (b.competenceYear * 12 + b.competenceMonth < mes.year * 12 + mes.month) anteriores += saldo;
    else doMes += saldo;
  }

  const pagas = despesasDoMes.filter((t) => t.status === "pago");
  const aVencer = despesasDoMes.filter((t) => {
    if (!(STATUS_DESPESA_EM_ABERTO as readonly string[]).includes(t.status)) return false;
    const v = t.dueDate ?? t.date;
    return v >= hoje && v < em7;
  });

  // ---- Fase 3: vencidas (todas, de qualquer mês) e folha ----
  const vencidas = await despesasVencidas({ hoje: agora });
  const folhas = await prisma.payroll.findMany({
    where: { OR: [{ status: { not: "PAID" } }, { year: mes.year, month: mes.month }] },
    orderBy: [{ year: "asc" }, { month: "asc" }],
    include: { items: { select: { kind: true, amount: true } } },
  });
  // Próxima folha = a mais antiga ainda não paga; sem pendente, a do mês.
  const alvo = folhas.find((f) => f.status !== "PAID") ?? folhas.find((f) => f.year === mes.year && f.month === mes.month);
  const folha: ProximaFolha = alvo
    ? {
        competencia: `${alvo.year}-${String(alvo.month).padStart(2, "0")}`,
        status: alvo.status,
        valor: r2(folhaLiquida(alvo.items)),
        itens: alvo.items.length,
        paidAt: alvo.paidAt,
        href: `/folha?mes=${alvo.year}-${String(alvo.month).padStart(2, "0")}`,
      }
    : { competencia, status: "NAO_GERADA", valor: 0, itens: 0, paidAt: null, href: `/folha?mes=${competencia}` };

  // ---- Fase 4: alertas (só sinalizam; nada é corrigido) ----
  const carteira = await prisma.client.findMany({
    where: { archivedAt: null, deletedAt: null },
    select: { id: true, name: true },
  });
  const mapaAlertas = await carregarAlertasDeCoerencia(carteira.map((c) => c.id));
  const nomes = new Map(carteira.map((c) => [c.id, c.name]));
  const coerencia = [...mapaAlertas.entries()]
    .filter(([, a]) => a.length > 0)
    .map(([clientId, alertas]) => ({ clientId, nome: nomes.get(clientId) ?? "—", alertas }))
    .sort((a, b) => a.nome.localeCompare(b.nome, "pt-BR"));
  const cadastro = await carregarPendenciasDeCadastro();

  const soma = (xs: { amount: unknown; paidAmount?: unknown }[], saldo = false) =>
    r2(xs.reduce((s, t) => s + (saldo ? saldoDaDespesa(t) : n(t.amount)), 0));

  return {
    hoje,
    competencia,
    recebimentos,
    atrasados: { total: r2(doMes + anteriores), doMes: r2(doMes), anteriores: r2(anteriores), clientes },
    hojeReceber: cobrancasHoje
      .map((b) => ({
        id: b.id,
        nome: b.client.name,
        descricao: b.description,
        saldo: r2(Math.max(0, n(b.amount) - n(b.paidTotal))),
        href: `/clientes/${b.clientId}`,
      }))
      .filter((b) => b.saldo > MONEY_EPSILON),
    hojePagar: despesasHoje
      .map((t) => ({
        id: t.id,
        nome: t.description,
        descricao: t.supplier,
        saldo: saldoDaDespesa(t),
        href: `/despesas?mes=${competencia}&status=pendente`,
      }))
      .filter((t) => t.saldo > MONEY_EPSILON),
    despesas: {
      pagas: { quantidade: pagas.length, total: soma(pagas) },
      aVencerSemana: { quantidade: aVencer.length, total: soma(aVencer, true) },
      vencidas: {
        quantidade: vencidas.quantidade,
        total: vencidas.total,
        mesesAnteriores: vencidas.mesesAnteriores,
      },
    },
    folha,
    alertas: { coerencia, cadastro },
  };
}

/** Datas do mês corrente no formato do filtro de vencimento de /cobrancas. */
export function filtroVencimentoDeHoje(hoje: Date): string {
  return `vde=${iso(hoje)}&vate=${iso(hoje)}`;
}
