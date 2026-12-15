import { prisma } from "@/lib/prisma";
import { CLIENT_STATUS_LABEL } from "@/lib/status-meta";
import { isRevenueActiveStatus } from "@/lib/client-status";
import { dateToDateKey, todayKey, type DateKey } from "@/lib/competence";

/**
 * ALERTAS DE COERÊNCIA STATUS × COBRANÇA (plano de reestruturação, F1 e 4.2).
 *
 * A REGRA, por extenso (documentada também em docs/REGRAS_MRR_TCV.md):
 *
 *  1. Só fatura (recebe cobrança automática) quem tem status de receita NA
 *     COMPETÊNCIA, pela linha do tempo: Ativo, Em renovação, Inadimplente.
 *  2. Prospecção/Lead nunca recebem cobrança automática. Se aparecer cobrança
 *     ou pagamento para eles, é incoerência: ou o cliente já é ativo (e o
 *     status precisa ser registrado, com data), ou a cobrança está errada.
 *  3. Pausado, Perdido e Inativo não recebem cobrança nova. Cobrança em aberto
 *     ou pagamento de competência POSTERIOR ao início desse status é
 *     incoerência. Dívida de antes da saída é fato e não gera alerta.
 *  4. Perdido/Inativo não podem ter contrato vigente (ACTIVE/RENEWAL): a perda
 *     encerra os contratos (lifecycle.encerrarRelacoes).
 *  5. Cliente TCV não pode ter contrato MRR vigente: a mudança MRR → TCV
 *     encerra o contrato MRR (client-lifecycle.mudarParaTcv).
 *  6. Cliente com contrato vigente ou pagamento que o ciclo de cobrança não
 *     enxerga (Prospecção com contrato; ativo sem modalidade; MRR sem valor
 *     mensal) fica "invisível para a cobrança".
 *
 * NADA AQUI CORRIGE DADO. Os alertas são calculados na hora e só sinalizam;
 * quem corrige é o usuário, pelos fluxos com confirmação.
 *
 * `alertasDeCoerencia` é PURA (testável sem banco). `carregarAlertasDeCoerencia`
 * monta a entrada a partir do banco, em lote (lista de clientes ou ficha).
 */

export type CodigoAlerta =
  | "SEM_RECEITA_COM_COBRANCA"
  | "SEM_RECEITA_COM_PAGAMENTO"
  | "INATIVO_COM_CONTRATO_ATIVO"
  | "CONTRATO_MRR_EM_CLIENTE_TCV"
  | "INVISIVEL_PARA_COBRANCA";

export type AlertaCoerencia = {
  codigo: CodigoAlerta;
  /** "alto" = dinheiro em jogo agora; "medio" = cadastro incoerente. */
  nivel: "alto" | "medio";
  mensagem: string;
};

export type EntradaCoerencia = {
  /** Status vigente (hoje, pela linha do tempo; na falta, Client.status). */
  status: string | null;
  /** Início (dia civil "YYYY-MM-DD") do status vigente. Nulo = desconhecido. */
  statusDesde?: DateKey | null;
  modality: string | null;
  monthlyValue?: number | null;
  /** Contratos ACTIVE/RENEWAL do cliente. */
  contratosVivos: { id: string; type: string; title?: string | null }[];
  /** Cobranças em aberto (PENDING/OVERDUE/PARTIAL), competência "YYYY-MM". */
  cobrancasAbertas: { competence: string; amount: number }[];
  /** Pagamentos confirmados: dia civil e competência da cobrança paga. */
  pagamentos: { paidAt: DateKey; competence: string; amount: number }[];
};

const SEM_RECEITA_PROSPECCAO = new Set(["PROSPECT", "LEAD"]);
const SEM_RECEITA_SAIDA = new Set(["PAUSED", "CHURNED", "INACTIVE"]);
const SAIU = new Set(["CHURNED", "INACTIVE"]);

const rotulo = (s: string) => CLIENT_STATUS_LABEL[s] ?? s;
const brl = (v: number) =>
  v.toLocaleString("pt-BR", { style: "currency", currency: "BRL" });

/** Regra pura: entrada → lista de alertas (vazia = coerente). */
export function alertasDeCoerencia(e: EntradaCoerencia): AlertaCoerencia[] {
  const out: AlertaCoerencia[] = [];
  const status = e.status ?? "";
  const desdeMes = e.statusDesde ? e.statusDesde.slice(0, 7) : null;

  // ---- Regras 2 e 3: status sem receita com cobrança/pagamento ----
  const prospeccao = SEM_RECEITA_PROSPECCAO.has(status);
  const saida = SEM_RECEITA_SAIDA.has(status);
  if (prospeccao || saida) {
    // Prospecção: qualquer cobrança/pagamento desde o início do status.
    // Saída: só competências DEPOIS do mês em que o status começou (o mês
    // da saída ainda é faturável, e dívida antiga é fato).
    const conta = (competence: string) =>
      desdeMes == null ? prospeccao : prospeccao ? competence >= desdeMes : competence > desdeMes;
    const abertas = e.cobrancasAbertas.filter((b) => conta(b.competence));
    if (abertas.length > 0) {
      const total = abertas.reduce((s, b) => s + b.amount, 0);
      out.push({
        codigo: "SEM_RECEITA_COM_COBRANCA",
        nivel: "alto",
        mensagem: `${rotulo(status)} com ${abertas.length} cobrança(s) em aberto (${brl(total)}). Confirme o status do cliente ou remova as cobranças do mês.`,
      });
    }
    const pagos = e.pagamentos.filter((p) =>
      prospeccao
        ? desdeMes == null || p.paidAt >= (e.statusDesde as string)
        : conta(p.competence)
    );
    if (pagos.length > 0) {
      const total = pagos.reduce((s, p) => s + p.amount, 0);
      out.push({
        codigo: "SEM_RECEITA_COM_PAGAMENTO",
        nivel: "alto",
        mensagem: `${rotulo(status)} com ${pagos.length} pagamento(s) (${brl(total)}). Se o cliente já é ativo, registre o status com a data do primeiro pagamento.`,
      });
    }
  }

  // ---- Regra 4: perdido/inativo com contrato vigente ----
  if (SAIU.has(status) && e.contratosVivos.length > 0) {
    out.push({
      codigo: "INATIVO_COM_CONTRATO_ATIVO",
      nivel: "alto",
      mensagem: `${rotulo(status)} com ${e.contratosVivos.length} contrato(s) ativo(s). Encerre o contrato para que ele não gere cobrança.`,
    });
  }

  // ---- Regra 5: contrato MRR vigente em cliente TCV ----
  if (e.modality === "TCV") {
    const mrr = e.contratosVivos.filter((c) => c.type === "MRR");
    if (mrr.length > 0) {
      out.push({
        codigo: "CONTRATO_MRR_EM_CLIENTE_TCV",
        nivel: "medio",
        mensagem: `Cliente TCV com contrato MRR ativo${mrr[0].title ? ` (${mrr[0].title})` : ""}. A geração de cobranças ignora esse contrato; encerre-o.`,
      });
    }
  }

  // ---- Regra 6: vigente, mas invisível para a cobrança ----
  const temVinculo = e.contratosVivos.length > 0;
  if (prospeccao && temVinculo) {
    out.push({
      codigo: "INVISIVEL_PARA_COBRANCA",
      nivel: "medio",
      mensagem: `${rotulo(status)} com contrato ativo: o ciclo de cobrança não gera nada para este cliente enquanto ele não for registrado como Ativo.`,
    });
  } else if (isRevenueActiveStatus(status) && (temVinculo || e.pagamentos.length > 0)) {
    if (!e.modality) {
      out.push({
        codigo: "INVISIVEL_PARA_COBRANCA",
        nivel: "medio",
        mensagem: "Cliente ativo sem modalidade (MRR/TCV): o ciclo de cobrança não enxerga este cliente. Defina a modalidade.",
      });
    } else if (e.modality === "MRR" && !((e.monthlyValue ?? 0) > 0)) {
      out.push({
        codigo: "INVISIVEL_PARA_COBRANCA",
        nivel: "medio",
        mensagem: "Cliente MRR ativo sem valor mensal: a mensalidade não é gerada. Informe o valor mensal.",
      });
    }
  }

  return out;
}

// ===========================================================================
// Carga do banco (em lote)
// ===========================================================================

const ABERTAS = ["PENDING", "OVERDUE", "PARTIAL"] as const;
const comp = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

/**
 * Alertas dos clientes informados (escopo do dono). Poucas consultas para a
 * lista inteira — nada de uma consulta por cliente.
 */
export async function carregarAlertasDeCoerencia(
  clientIds: string[],
  opts: { today?: DateKey } = {}
): Promise<Map<string, AlertaCoerencia[]>> {
  const out = new Map<string, AlertaCoerencia[]>();
  if (clientIds.length === 0) return out;
  const today = opts.today ?? todayKey();
  const hoje = new Date(`${today}T12:00:00.000Z`);

  const [clientes, intervalos, contratos, abertas, pagamentos] = await Promise.all([
    prisma.client.findMany({
      where: { id: { in: clientIds } },
      select: { id: true, status: true, modality: true, monthlyValue: true },
    }),
    prisma.clientStatusHistory.findMany({
      where: {
        clientId: { in: clientIds },
        effectiveFrom: { lte: hoje },
        OR: [{ effectiveTo: null }, { effectiveTo: { gte: hoje } }],
      },
      select: { clientId: true, status: true, effectiveFrom: true },
    }),
    prisma.contract.findMany({
      where: { clientId: { in: clientIds }, status: { in: ["ACTIVE", "RENEWAL"] } },
      select: { id: true, clientId: true, type: true, title: true },
    }),
    prisma.billing.findMany({
      where: { clientId: { in: clientIds }, status: { in: [...ABERTAS] } },
      select: { clientId: true, competenceYear: true, competenceMonth: true, amount: true, paidTotal: true },
    }),
    prisma.payment.findMany({
      where: { status: "CONFIRMED", billing: { clientId: { in: clientIds } } },
      select: {
        amount: true,
        paidAt: true,
        billing: { select: { clientId: true, competenceYear: true, competenceMonth: true } },
      },
    }),
  ]);

  const vigente = new Map<string, { status: string; desde: DateKey }>();
  for (const i of intervalos)
    if (!vigente.has(i.clientId))
      vigente.set(i.clientId, { status: i.status, desde: dateToDateKey(i.effectiveFrom) });

  const agrupar = <T extends { clientId: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const l = m.get(r.clientId);
      if (l) l.push(r);
      else m.set(r.clientId, [r]);
    }
    return m;
  };
  const contratosPor = agrupar(contratos);
  const abertasPor = agrupar(abertas);
  const pagosPor = agrupar(pagamentos.map((p) => ({ ...p, clientId: p.billing.clientId })));

  for (const c of clientes) {
    const v = vigente.get(c.id);
    const alertas = alertasDeCoerencia({
      status: v?.status ?? c.status,
      statusDesde: v?.desde ?? null,
      modality: c.modality,
      monthlyValue: c.monthlyValue == null ? null : Number(c.monthlyValue),
      contratosVivos: (contratosPor.get(c.id) ?? []).map((k) => ({ id: k.id, type: k.type, title: k.title })),
      cobrancasAbertas: (abertasPor.get(c.id) ?? []).map((b) => ({
        competence: comp(b.competenceYear, b.competenceMonth),
        amount: Math.max(0, Number(b.amount) - Number(b.paidTotal)),
      })),
      pagamentos: (pagosPor.get(c.id) ?? []).map((p) => ({
        paidAt: dateToDateKey(p.paidAt),
        competence: comp(p.billing.competenceYear, p.billing.competenceMonth),
        amount: Number(p.amount),
      })),
    });
    if (alertas.length > 0) out.set(c.id, alertas);
  }
  return out;
}

/** Alertas de UM cliente (ficha). */
export async function carregarAlertasDoCliente(
  clientId: string,
  opts: { today?: DateKey } = {}
): Promise<AlertaCoerencia[]> {
  return (await carregarAlertasDeCoerencia([clientId], opts)).get(clientId) ?? [];
}
