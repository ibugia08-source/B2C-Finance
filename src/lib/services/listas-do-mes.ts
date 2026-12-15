import { prisma } from "@/lib/prisma";
import { toNumber as n } from "@/lib/format";
import { toCompetence } from "@/lib/competence";
import { getActiveClientsForCompetence } from "@/lib/clients/status-history";
import {
  separarPagouFalta,
  type ClienteAtivoLista,
  type SituacaoCliente,
} from "@/lib/listas-israel";

/**
 * Carga do banco das LISTAS NO FORMATO DO ISRAEL (plano §6.3). Só leitura.
 * A formatação ("TCV - Nome", texto para copiar) é pura e mora em
 * lib/listas-israel.ts; os números de recebimentos vêm da fonte única
 * (metrics/recebimentos-mes.ts) e não passam por aqui.
 */

/**
 * Clientes ATIVOS (geram receita) no encerramento da competência, pela linha
 * do tempo de status — a mesma regra de /cobrancas. Valor: MRR = mensalidade
 * do cadastro; TCV = valor total do contrato do cadastro.
 */
export async function clientesAtivosDoMes(year: number, month: number): Promise<ClienteAtivoLista[]> {
  const ativos = await getActiveClientsForCompetence(toCompetence(year, month));
  if (ativos.size === 0) return [];
  const clientes = await prisma.client.findMany({
    where: { id: { in: [...ativos] } },
    select: { id: true, name: true, modality: true, monthlyValue: true, totalContractValue: true },
    orderBy: { name: "asc" },
  });
  return clientes.map((c) => ({
    id: c.id,
    nome: c.name,
    modalidade: c.modality,
    valor:
      c.modality === "MRR"
        ? c.monthlyValue != null ? n(c.monthlyValue) : null
        : c.modality === "TCV"
          ? c.totalContractValue != null ? n(c.totalContractValue) : null
          : null,
  }));
}

/**
 * Quem pagou / quem falta na competência: cobranças de receita do mês
 * (sem canceladas, renegociadas e parcelas de acordo), agrupadas por cliente.
 */
export async function pagouFaltaDoMes(
  year: number,
  month: number,
  opts: { clientId?: string } = {}
): Promise<{ pagaram: SituacaoCliente[]; faltam: SituacaoCliente[] }> {
  const cobrancas = await prisma.billing.findMany({
    where: {
      competenceYear: year,
      competenceMonth: month,
      recognitionMode: "REVENUE",
      status: { notIn: ["CANCELED", "RENEGOTIATED"] },
      ...(opts.clientId ? { clientId: opts.clientId } : {}),
    },
    select: {
      clientId: true, amount: true, paidTotal: true, status: true, dueDate: true,
      client: { select: { name: true, modality: true } },
    },
  });
  return separarPagouFalta(
    cobrancas.map((b) => ({
      clientId: b.clientId,
      nome: b.client.name,
      modalidade: b.client.modality,
      amount: n(b.amount),
      paidTotal: n(b.paidTotal),
      status: b.status,
      dueDate: b.dueDate,
    }))
  );
}
