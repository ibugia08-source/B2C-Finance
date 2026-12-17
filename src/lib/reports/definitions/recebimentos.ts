import { prisma } from "@/lib/prisma";
import { toNumber as n } from "@/lib/format";
import { chaveMesCivil, chaveDiaCivil } from "@/lib/civil-date";
import { type ReportQuery } from "../query";
import { type ReportDef, type ReportRow } from "../shared";

// ===== Fechamento mensal: recebimentos, atrasados, outro mês, receita extra =====
//
// FONTE ÚNICA (plano de reestruturação §4.1): o relatório soma o que foi
// APLICADO às cobranças (PaymentApplication), como o card do Dashboard e a
// Gestão do Mês (src/lib/metrics/recebimentos-mes.ts). Antes somava
// Payment.amount cru — contava o excedente de pagamento a maior e deixava
// de fora a Receita Extra e as entradas avulsas. Agora:
//  - coluna "Valor (cobranças)": aplicado à cobrança (Σ = recebidoNoMes);
//  - colunas "Receita extra" e "Avulsa": sempre separadas;
//  - coluna "Total": soma das três (Σ = total geral do mês).

const comp = (m: number, y: number) => `${String(m).padStart(2, "0")}/${y}`;

/** Aplicações dos pagamentos do período, classificadas pela regra de fechamento. */
async function aplicacoesComFechamento(q: ReportQuery): Promise<ReportRow[]> {
  const { start, end } = q.period;
  const billingSelect = {
    description: true, dueDate: true, revenueType: true, status: true, amount: true,
    competenceMonth: true, competenceYear: true, collector: true, recognitionMode: true,
    client: { select: { name: true, salesOwner: true } },
  } as const;
  const payments = await prisma.payment.findMany({
    // Mesmo filtro do card (getReceiptsSummaryImpl / recebimentos-mes).
    where: {
      status: "CONFIRMED",
      paidAt: { gte: start, lt: end },
      billing: {
        status: { not: "CANCELED" },
        ...(q.clientId ? { clientId: q.clientId } : {}),
      },
    },
    orderBy: { paidAt: "desc" },
    select: {
      amount: true,
      paidAt: true,
      method: true,
      billing: { select: billingSelect },
      applications: { select: { amount: true, billing: { select: billingSelect } } },
    },
  });

  const rows: ReportRow[] = [];
  for (const p of payments) {
    // Pagamento legado sem aplicação: no máximo o valor da própria cobrança.
    const parcelas =
      p.applications.length > 0
        ? p.applications
            .filter((a) => a.billing.status !== "CANCELED")
            .map((a) => ({ v: n(a.amount), b: a.billing }))
        : [{ v: Math.min(n(p.amount), n(p.billing.amount)), b: p.billing }];
    for (const { v, b } of parcelas) {
      if (v <= 0) continue;
      const compKey = b.competenceYear * 12 + (b.competenceMonth - 1);
      const paidKey = chaveMesCivil(p.paidAt);
      const acordo = b.recognitionMode === "SETTLEMENT_ONLY";
      const situacao = acordo
        ? "Parcela de acordo (recuperação)"
        : paidKey > compKey
          ? "Pago em outro mês (recuperação)"
          : paidKey < compKey
            ? "Adiantamento"
            : chaveDiaCivil(p.paidAt) > chaveDiaCivil(b.dueDate)
              ? "Pago com atraso"
              : "Pago no prazo";
      rows.push({
        cliente: b.client.name,
        descricao: b.description,
        modalidade: b.revenueType,
        competencia: comp(b.competenceMonth, b.competenceYear),
        vencimento: b.dueDate,
        pagoEm: p.paidAt,
        responsavel: b.collector ?? b.client.salesOwner,
        tipo: "Cobrança",
        situacao,
        valor: v,
        receitaExtra: 0,
        avulsa: 0,
        total: v,
      });
    }
  }
  return rows;
}

/** Receita Extra manual e entradas avulsas do período — sempre em colunas próprias. */
async function outrosRecebimentos(q: ReportQuery): Promise<ReportRow[]> {
  const { start, end } = q.period;
  // Competências do período (mesma regra de revenue-metrics: meses que o
  // período intersecta) — a Receita Extra entra pela competência informada.
  const meses: { competenceYear: number; competenceMonth: number }[] = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  const fim = new Date(end);
  fim.setDate(fim.getDate() - 1);
  const ultimo = new Date(fim.getFullYear(), fim.getMonth(), 1);
  while (cur <= ultimo && meses.length < 24) {
    meses.push({ competenceYear: cur.getFullYear(), competenceMonth: cur.getMonth() + 1 });
    cur.setMonth(cur.getMonth() + 1);
  }
  const cliente = q.clientId ? { clientId: q.clientId } : {};
  const [extras, avulsas] = await Promise.all([
    prisma.extraRevenue.findMany({
      where: {
        origin: "MANUAL",
        OR: [...meses, { competenceYear: null, receivedAt: { gte: start, lt: end } }],
        ...cliente,
      },
      select: {
        description: true, amount: true, receivedAt: true,
        competenceMonth: true, competenceYear: true,
        client: { select: { name: true, salesOwner: true } },
      },
    }),
    prisma.income.findMany({
      where: { status: "RECEIVED", billingId: null, receivedAt: { gte: start, lt: end }, ...cliente },
      select: {
        description: true, amount: true, receivedAt: true, revenueType: true,
        client: { select: { name: true, salesOwner: true } },
      },
    }),
  ]);
  return [
    ...extras.map((e) => ({
      cliente: e.client?.name ?? "—",
      descricao: e.description,
      modalidade: null,
      competencia:
        e.competenceMonth && e.competenceYear
          ? comp(e.competenceMonth, e.competenceYear)
          : comp(e.receivedAt.getMonth() + 1, e.receivedAt.getFullYear()),
      vencimento: null,
      pagoEm: e.receivedAt,
      responsavel: e.client?.salesOwner ?? null,
      tipo: "Receita extra",
      situacao: "Receita extra manual",
      valor: 0,
      receitaExtra: n(e.amount),
      avulsa: 0,
      total: n(e.amount),
    })),
    ...avulsas.map((i) => ({
      cliente: i.client?.name ?? "—",
      descricao: i.description,
      modalidade: i.revenueType,
      competencia: comp(i.receivedAt.getMonth() + 1, i.receivedAt.getFullYear()),
      vencimento: null,
      pagoEm: i.receivedAt,
      responsavel: i.client?.salesOwner ?? null,
      tipo: "Avulsa",
      situacao: "Entrada avulsa",
      valor: 0,
      receitaExtra: 0,
      avulsa: n(i.amount),
      total: n(i.amount),
    })),
  ];
}

/** Recebimentos do período (aplicações + receita extra + avulsas). */
export async function buildRecebimentos(q: ReportQuery): Promise<ReportRow[]> {
  const [cobrancas, outros] = await Promise.all([aplicacoesComFechamento(q), outrosRecebimentos(q)]);
  return [...cobrancas, ...outros];
}

export const recebimentosReport: ReportDef = {
  key: "recebimentos",
  title: "Recebimentos do período",
  description:
    "Valor aplicado às cobranças, com a classificação do fechamento mensal (no prazo, com atraso, recuperação, adiantamento). Inclui parciais; pagamento a maior não entra (é crédito). Receita extra e avulsas em colunas separadas.",
  columns: [
    { key: "pagoEm", label: "Pago em", kind: "date" },
    { key: "cliente", label: "Cliente", kind: "text" },
    { key: "descricao", label: "Descrição", kind: "text" },
    { key: "tipo", label: "Tipo", kind: "text" },
    { key: "modalidade", label: "Modalidade", kind: "text" },
    { key: "competencia", label: "Competência", kind: "text" },
    { key: "vencimento", label: "Vencimento", kind: "date" },
    { key: "situacao", label: "Situação", kind: "text" },
    { key: "responsavel", label: "Responsável", kind: "text" },
    { key: "valor", label: "Valor (cobranças)", kind: "money", total: true },
    { key: "receitaExtra", label: "Receita extra", kind: "money", total: true },
    { key: "avulsa", label: "Avulsa", kind: "money", total: true },
    { key: "total", label: "Total", kind: "money", total: true },
  ],
  filterFields: ["periodo", "cliente"],
  groupOptions: ["situacao", "tipo", "modalidade", "cliente", "competencia"],
  defaultSort: { key: "pagoEm", dir: "desc" },
  build: buildRecebimentos,
};
