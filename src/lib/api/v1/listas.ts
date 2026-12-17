import { getRecebimentosMes } from "@/lib/metrics/recebimentos-mes";
import { clientesAtivosDoMes, pagouFaltaDoMes } from "@/lib/services/listas-do-mes";
import {
  linhasRecebimentosDoMes, nomeComModalidade, ordenarClientesAtivos, rotuloDaCompetencia,
  textoClientesAtivos, textoPagouFalta, textoRecebimentosDoMes, totaisClientesAtivos,
  type SituacaoCliente,
} from "@/lib/listas-israel";
import type { Competence } from "@/lib/competence";
import { dia } from "./common";

/**
 * F5 (reestruturação 12/2026) — LISTAS NO FORMATO DO ISRAEL pela API, só
 * leitura. Reaproveitam as MESMAS funções da tela (/cobrancas → "Listas do
 * mês") e dos relatórios recebimentos-mensal / clientes-ativos-mes /
 * pagou-falta-mes: o número da API bate com a tela e com o CSV/PDF.
 * `text` é o mesmo texto do botão "Copiar lista" (pronto para WhatsApp/Telegram).
 */

const partes = (c: Competence) => ({ year: Number(c.slice(0, 4)), month: Number(c.slice(5, 7)) });

export async function recebimentosDoMesLista(competence: Competence) {
  const r = await getRecebimentosMes(competence);
  return {
    competence,
    label: rotuloDaCompetencia(competence),
    lines: linhasRecebimentosDoMes(r).map((l) => ({ key: l.chave, label: l.rotulo, value: l.valor })),
    text: textoRecebimentosDoMes(r, competence),
  };
}

export async function clientesAtivosLista(competence: Competence) {
  const { year, month } = partes(competence);
  const itens = ordenarClientesAtivos(await clientesAtivosDoMes(year, month));
  const t = totaisClientesAtivos(itens);
  return {
    competence,
    label: rotuloDaCompetencia(competence),
    clients: itens.map((c) => ({
      id: c.id ?? null,
      name: c.nome,
      modality: c.modalidade ?? null,
      displayName: nomeComModalidade(c.nome, c.modalidade),
      value: c.valor,
    })),
    totals: {
      count: t.quantidade,
      mrr: { count: t.qMrr, monthlyAmount: t.mrr },
      tcv: { count: t.qTcv, contractAmount: t.tcv },
      withoutModality: t.semModalidade,
    },
    text: textoClientesAtivos(itens, competence),
  };
}

const situacao = (s: SituacaoCliente) => ({
  clientId: s.clientId,
  name: s.nome,
  modality: s.modalidade ?? null,
  displayName: nomeComModalidade(s.nome, s.modalidade),
  amount: s.valor,
  paid: s.pago,
  open: s.saldo,
  dueDate: s.vencimento ? dia(s.vencimento) : null,
});

export async function pagouFaltaLista(competence: Competence) {
  const { year, month } = partes(competence);
  const r = await pagouFaltaDoMes(year, month);
  const soma = (xs: SituacaoCliente[], k: "pago" | "saldo") =>
    Math.round(xs.reduce((s, x) => s + x[k], 0) * 100) / 100;
  return {
    competence,
    label: rotuloDaCompetencia(competence),
    paid: r.pagaram.map(situacao),
    missing: r.faltam.map(situacao),
    totals: {
      paidCount: r.pagaram.length,
      paidAmount: soma(r.pagaram, "pago"),
      missingCount: r.faltam.length,
      missingAmount: soma(r.faltam, "saldo"),
    },
    text: textoPagouFalta(r, competence),
  };
}
