import { calcularRecebimentosPeriodo, limitesDaCompetencia } from "@/lib/metrics/recebimentos-mes";
import { clientesAtivosDoMes, pagouFaltaDoMes } from "@/lib/services/listas-do-mes";
import { linhasRecebimentosDoMes, nomeComModalidade, rotuloDaCompetencia } from "@/lib/listas-israel";
import { type ReportQuery } from "../query";
import { monthsInPeriod, type ReportDef, type ReportRow } from "../shared";

/**
 * RELATÓRIOS NO FORMATO DO ISRAEL (plano de reestruturação §6.3, Fase 3).
 * Reaproveitam a tela, o CSV/XLSX e o PDF de /relatorios. Os números vêm da
 * fonte única (recebimentos-mes) e das mesmas cargas de /cobrancas — o
 * arquivo bate com o que se vê na tela.
 */

const chave = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

// ===== (a) Recebimentos por mês =====
async function buildRecebimentosMensal(q: ReportQuery): Promise<ReportRow[]> {
  const rows: ReportRow[] = [];
  // Sequencial de propósito: cada mês abre várias consultas (pool pequeno).
  for (const { y, m } of monthsInPeriod(q)) {
    const { start, end } = limitesDaCompetencia({ year: y, month: m });
    const r = await calcularRecebimentosPeriodo(start, end, q.clientId ? { clientId: q.clientId } : {});
    const row: ReportRow = { mes: chave(y, m), mesRotulo: rotuloDaCompetencia(chave(y, m)) };
    for (const l of linhasRecebimentosDoMes(r)) row[l.chave] = l.valor;
    rows.push(row);
  }
  return rows;
}

export const recebimentosMensalReport: ReportDef = {
  key: "recebimentos-mensal",
  title: "Recebimentos por mês (formato do Israel)",
  description:
    "Uma linha por mês: esperado, recebido referente ao mês, recuperação de inadimplentes, outros recebimentos, inadimplentes e ainda aberto. Mesma fonte da Gestão do Mês.",
  columns: [
    { key: "mesRotulo", label: "Mês/Ano", kind: "text" },
    { key: "esperado", label: "Esperado", kind: "money", total: true },
    { key: "recebidoReferenteAoMes", label: "Recebido referente ao mês", kind: "money", total: true },
    { key: "recuperacaoInadimplentes", label: "Recuperação de inadimplentes", kind: "money", total: true },
    { key: "outrosRecebimentos", label: "Outros recebimentos", kind: "money", total: true },
    { key: "inadimplentes", label: "Inadimplentes", kind: "money", total: true },
    { key: "aindaAberto", label: "Ainda aberto", kind: "money", total: true },
  ],
  filterFields: ["periodo", "cliente"],
  groupOptions: [],
  defaultSort: { key: "mes", dir: "asc" },
  defaultPeriodo: "ano",
  build: buildRecebimentosMensal,
};

// ===== (b) Clientes ativos por mês =====
async function buildClientesAtivosMes(q: ReportQuery): Promise<ReportRow[]> {
  const rows: ReportRow[] = [];
  for (const { y, m } of monthsInPeriod(q)) {
    for (const c of await clientesAtivosDoMes(y, m)) {
      rows.push({
        mes: rotuloDaCompetencia(chave(y, m)),
        cliente: nomeComModalidade(c.nome, c.modalidade),
        modalidade: c.modalidade ?? "—",
        valor: c.valor,
      });
    }
  }
  return rows;
}

export const clientesAtivosMesReport: ReportDef = {
  key: "clientes-ativos-mes",
  title: "Clientes ativos no mês (TCV - / MRR -)",
  description:
    "Clientes que geram receita no mês, com \"TCV - \" ou \"MRR - \" antes do nome e o valor do cadastro (MRR: mensalidade; TCV: valor do contrato).",
  columns: [
    { key: "mes", label: "Mês", kind: "text" },
    { key: "cliente", label: "Cliente", kind: "text" },
    { key: "modalidade", label: "Modalidade", kind: "text" },
    { key: "valor", label: "Valor", kind: "money", total: true },
  ],
  filterFields: ["periodo"],
  groupOptions: ["mes", "modalidade"],
  defaultSort: { key: "cliente", dir: "asc" },
  build: buildClientesAtivosMes,
};

// ===== (c) Quem pagou / quem falta =====
async function buildPagouFalta(q: ReportQuery): Promise<ReportRow[]> {
  const rows: ReportRow[] = [];
  for (const { y, m } of monthsInPeriod(q)) {
    const r = await pagouFaltaDoMes(y, m, q.clientId ? { clientId: q.clientId } : {});
    const mes = rotuloDaCompetencia(chave(y, m));
    for (const [situacao, lista] of [["Pagou", r.pagaram], ["Falta", r.faltam]] as const) {
      for (const c of lista) {
        rows.push({
          mes,
          situacao,
          cliente: nomeComModalidade(c.nome, c.modalidade),
          vencimento: c.vencimento,
          valor: c.valor,
          pago: c.pago,
          saldo: c.saldo,
        });
      }
    }
  }
  return rows;
}

export const pagouFaltaReport: ReportDef = {
  key: "pagou-falta-mes",
  title: "Quem pagou / quem falta no mês",
  description:
    "Cobranças do mês por cliente: quem já quitou e quem ainda tem saldo, com vencimento. Canceladas, renegociadas e parcelas de acordo ficam fora.",
  columns: [
    { key: "mes", label: "Mês", kind: "text" },
    { key: "situacao", label: "Situação", kind: "text" },
    { key: "cliente", label: "Cliente", kind: "text" },
    { key: "vencimento", label: "Vencimento", kind: "date" },
    { key: "valor", label: "Valor", kind: "money", total: true },
    { key: "pago", label: "Pago", kind: "money", total: true },
    { key: "saldo", label: "Saldo", kind: "money", total: true },
  ],
  filterFields: ["periodo", "cliente"],
  groupOptions: ["situacao", "mes"],
  defaultSort: { key: "situacao", dir: "desc" },
  build: buildPagouFalta,
};
