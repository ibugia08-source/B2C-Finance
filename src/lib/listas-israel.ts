import { MONTHS_PT, formatBRL, formatDateBR } from "@/lib/format";
import { MONEY_EPSILON } from "@/lib/billing-status";

/**
 * LISTAS NO FORMATO DO ISRAEL (plano de reestruturação, §6.3; relato §5,
 * pedidos 2, 5 e 6). Funções PURAS: recebem números já calculados pela fonte
 * única (metrics/recebimentos-mes.ts, status-history) e só ordenam e
 * escrevem. Nenhuma regra de cálculo mora aqui.
 *
 * O texto gerado é o que o botão "Copiar lista" põe na área de transferência
 * — pensado para colar no WhatsApp/Telegram sem retoque.
 */

/** "2026-12" → "dezembro/2026". */
export function rotuloDaCompetencia(competencia: string): string {
  const y = Number(competencia.slice(0, 4));
  const m = Number(competencia.slice(5, 7));
  if (!y || !m || m < 1 || m > 12) return competencia;
  return `${MONTHS_PT[m - 1].toLowerCase()}/${y}`;
}

/**
 * Links de exportação de um relatório para UM mês (mesmo formato de período
 * do seletor: ?date=AAAA-MM-01_AAAA-MM-ÚLTIMO). CSV e PDF reaproveitam as
 * rotas de /relatorios/[tipo].
 */
export function exportacaoDoMes(chave: string, year: number, month: number) {
  const mm = String(month).padStart(2, "0");
  const ultimo = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const qs = `date=${year}-${mm}-01_${year}-${mm}-${String(ultimo).padStart(2, "0")}&preset=custom`;
  return {
    tela: `/relatorios/${chave}?${qs}`,
    csv: `/relatorios/${chave}/export?formato=csv&${qs}`,
    pdf: `/relatorios/${chave}/pdf?${qs}`,
  };
}

/** Moeda para texto puro: troca o espaço não separável do Intl por espaço comum. */
export function brlTexto(v: number): string {
  return formatBRL(v).replace(/ /g, " ");
}

// ===========================================================================
// (b) Clientes ativos no mês — "TCV - Nome" / "MRR - Nome"
// ===========================================================================

export type Modalidade = "MRR" | "TCV" | string | null | undefined;

/** "TCV - Nome" ou "MRR - Nome". Sem modalidade, só o nome (nada inventado). */
export function nomeComModalidade(nome: string, modalidade: Modalidade): string {
  const n = (nome ?? "").trim().replace(/\s+/g, " ");
  const m = (modalidade ?? "").toString().trim().toUpperCase();
  if (m !== "MRR" && m !== "TCV") return n;
  return `${m} - ${n}`;
}

export type ClienteAtivoLista = {
  id?: string;
  nome: string;
  modalidade: Modalidade;
  /** MRR: mensalidade; TCV: valor total do contrato. Nulo = não informado. */
  valor: number | null;
};

const ORDEM_MODALIDADE: Record<string, number> = { TCV: 0, MRR: 1 };
const comparaNome = (a: string, b: string) =>
  a.localeCompare(b, "pt-BR", { sensitivity: "base" });

/** TCV primeiro, depois MRR, depois sem modalidade; dentro de cada grupo, A→Z. */
export function ordenarClientesAtivos<T extends ClienteAtivoLista>(itens: T[]): T[] {
  const ordem = (m: Modalidade) => ORDEM_MODALIDADE[(m ?? "").toString().toUpperCase()] ?? 2;
  return [...itens].sort(
    (a, b) => ordem(a.modalidade) - ordem(b.modalidade) || comparaNome(a.nome, b.nome)
  );
}

export function totaisClientesAtivos(itens: ClienteAtivoLista[]) {
  let mrr = 0, tcv = 0, qMrr = 0, qTcv = 0, semModalidade = 0;
  for (const i of itens) {
    const m = (i.modalidade ?? "").toString().toUpperCase();
    if (m === "MRR") { qMrr++; mrr += i.valor ?? 0; }
    else if (m === "TCV") { qTcv++; tcv += i.valor ?? 0; }
    else semModalidade++;
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  return { quantidade: itens.length, mrr: r2(mrr), tcv: r2(tcv), qMrr, qTcv, semModalidade };
}

export function textoClientesAtivos(itens: ClienteAtivoLista[], competencia: string): string {
  const lista = ordenarClientesAtivos(itens);
  const t = totaisClientesAtivos(lista);
  const linhas = [`Clientes ativos — ${rotuloDaCompetencia(competencia)} (${t.quantidade})`, ""];
  if (lista.length === 0) linhas.push("Nenhum cliente ativo no mês.");
  for (const i of lista) {
    const valor = i.valor != null ? ` — ${brlTexto(i.valor)}` : "";
    linhas.push(`${nomeComModalidade(i.nome, i.modalidade)}${valor}`);
  }
  linhas.push("", `MRR: ${t.qMrr} cliente(s) · ${brlTexto(t.mrr)}/mês`);
  linhas.push(`TCV: ${t.qTcv} cliente(s) · ${brlTexto(t.tcv)}`);
  if (t.semModalidade > 0) linhas.push(`Sem modalidade: ${t.semModalidade}`);
  return linhas.join("\n");
}

// ===========================================================================
// (a) Recebimentos do mês — os seis números do Israel
// ===========================================================================

/** Só os campos da fonte única que a lista usa (RecebimentosMes os tem). */
export type RecebimentosParaLista = {
  esperado: number;
  recebidoReferenteAoMes: number;
  recuperacaoInadimplentes: number;
  outrosRecebimentos: { total: number };
  inadimplentes: number;
  aindaAberto: number;
};

export type LinhaRecebimentos = {
  chave:
    | "esperado"
    | "recebidoReferenteAoMes"
    | "recuperacaoInadimplentes"
    | "outrosRecebimentos"
    | "inadimplentes"
    | "aindaAberto";
  rotulo: string;
  valor: number;
};

/** As seis linhas, na ordem em que o Israel pede (relato §5, item 5). */
export function linhasRecebimentosDoMes(r: RecebimentosParaLista): LinhaRecebimentos[] {
  return [
    { chave: "esperado", rotulo: "Esperado", valor: r.esperado },
    { chave: "recebidoReferenteAoMes", rotulo: "Recebido referente ao mês", valor: r.recebidoReferenteAoMes },
    { chave: "recuperacaoInadimplentes", rotulo: "Recuperação de inadimplentes", valor: r.recuperacaoInadimplentes },
    { chave: "outrosRecebimentos", rotulo: "Outros recebimentos", valor: r.outrosRecebimentos.total },
    { chave: "inadimplentes", rotulo: "Inadimplentes", valor: r.inadimplentes },
    { chave: "aindaAberto", rotulo: "Ainda aberto", valor: r.aindaAberto },
  ];
}

export function textoRecebimentosDoMes(r: RecebimentosParaLista, competencia: string): string {
  return [
    `Recebimentos — ${rotuloDaCompetencia(competencia)}`,
    "",
    ...linhasRecebimentosDoMes(r).map((l) => `${l.rotulo}: ${brlTexto(l.valor)}`),
  ].join("\n");
}

// ===========================================================================
// (c) Quem pagou / quem falta no mês
// ===========================================================================

export type CobrancaParaLista = {
  clientId: string;
  nome: string;
  modalidade: Modalidade;
  amount: number;
  paidTotal: number;
  status: string;
  dueDate: Date | null;
};

export type SituacaoCliente = {
  clientId: string;
  nome: string;
  modalidade: Modalidade;
  valor: number;
  pago: number;
  saldo: number;
  /** Vencimento mais cedo entre as cobranças com saldo (ou a primeira, se pagou). */
  vencimento: Date | null;
};

/**
 * Agrupa as cobranças do mês por cliente. Pagou = nenhuma cobrança com saldo
 * (tolerância de 1 centavo); falta = alguma cobrança ainda com saldo.
 * Canceladas e renegociadas não entram (não são dívida do mês).
 */
export function separarPagouFalta(cobrancas: CobrancaParaLista[]): {
  pagaram: SituacaoCliente[];
  faltam: SituacaoCliente[];
} {
  const porCliente = new Map<string, SituacaoCliente & { vencAberto: Date | null }>();
  for (const c of cobrancas) {
    if (c.status === "CANCELED" || c.status === "RENEGOTIATED") continue;
    const saldo = c.status === "PAID" ? 0 : Math.max(0, c.amount - c.paidTotal);
    const atual = porCliente.get(c.clientId) ?? {
      clientId: c.clientId, nome: c.nome, modalidade: c.modalidade,
      valor: 0, pago: 0, saldo: 0, vencimento: c.dueDate, vencAberto: null,
    };
    atual.valor += c.amount;
    atual.pago += Math.min(c.amount, c.paidTotal);
    atual.saldo += saldo;
    if (saldo > MONEY_EPSILON && c.dueDate && (!atual.vencAberto || c.dueDate < atual.vencAberto)) {
      atual.vencAberto = c.dueDate;
    }
    porCliente.set(c.clientId, atual);
  }
  const r2 = (v: number) => Math.round(v * 100) / 100;
  const pagaram: SituacaoCliente[] = [];
  const faltam: SituacaoCliente[] = [];
  for (const { vencAberto, ...s } of porCliente.values()) {
    const item = { ...s, valor: r2(s.valor), pago: r2(s.pago), saldo: r2(s.saldo) };
    if (item.saldo > MONEY_EPSILON) faltam.push({ ...item, vencimento: vencAberto ?? s.vencimento });
    else pagaram.push(item);
  }
  pagaram.sort((a, b) => comparaNome(a.nome, b.nome));
  faltam.sort(
    (a, b) =>
      (a.vencimento?.getTime() ?? Infinity) - (b.vencimento?.getTime() ?? Infinity) ||
      comparaNome(a.nome, b.nome)
  );
  return { pagaram, faltam };
}

export function textoPagouFalta(
  r: { pagaram: SituacaoCliente[]; faltam: SituacaoCliente[] },
  competencia: string
): string {
  const soma = (xs: SituacaoCliente[], k: "pago" | "saldo") =>
    Math.round(xs.reduce((s, x) => s + x[k], 0) * 100) / 100;
  const linhas = [`Quem pagou / quem falta — ${rotuloDaCompetencia(competencia)}`, ""];
  linhas.push(`Pagaram (${r.pagaram.length}) · ${brlTexto(soma(r.pagaram, "pago"))}`);
  if (r.pagaram.length === 0) linhas.push("—");
  for (const p of r.pagaram) linhas.push(`✓ ${nomeComModalidade(p.nome, p.modalidade)} — ${brlTexto(p.pago)}`);
  linhas.push("", `Faltam (${r.faltam.length}) · ${brlTexto(soma(r.faltam, "saldo"))}`);
  if (r.faltam.length === 0) linhas.push("—");
  for (const f of r.faltam) {
    const venc = f.vencimento ? ` (vence ${formatDateBR(f.vencimento)})` : "";
    linhas.push(`• ${nomeComModalidade(f.nome, f.modalidade)} — ${brlTexto(f.saldo)}${venc}`);
  }
  return linhas.join("\n");
}
