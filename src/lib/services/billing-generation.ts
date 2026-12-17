import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { getValidDueDateForMonth } from "@/lib/financial/due-date";
import { toNumber as n } from "@/lib/format";
import { isRevenueActiveStatus } from "@/lib/client-status";
import { CLIENT_STATUS_LABEL } from "@/lib/status-meta";
import { todayKey, type DateKey } from "@/lib/competence";
import { auditEvent } from "@/lib/audit";

/**
 * "GERAR COBRANÇAS DO MÊS" COM PRÉVIA (plano de reestruturação 4.3).
 *
 * Antes, o botão selecionava só por Contract.status (ACTIVE/RENEWAL) e criava
 * todos os meses faltantes desde o início do contrato — inclusive para cliente
 * Perdido com contrato esquecido "ativo" (caso Livi Concept). Agora:
 *
 *  · simulação e execução usam a MESMA lista (`planejar`): o que a prévia
 *    mostra é exatamente o que a execução cria;
 *  · só entra a competência em que o cliente tem status de receita (Ativo,
 *    Em renovação, Inadimplente) PELA LINHA DO TEMPO de status;
 *  · Perdido, Inativo, Pausado, Prospecção e Lead ficam de fora, com motivo;
 *  · contrato MRR de cliente TCV é ignorado (incoerente — vai para alerta);
 *  · competência antes da entrada do cliente não é gerada;
 *  · meses PASSADOS ausentes aparecem separados e só são criados se forem
 *    marcados um a um;
 *  · escopo por cliente (lista de ids);
 *  · idempotente: o que já existe (inclusive cancelado = removido do mês) não
 *    é recriado;
 *  · cada execução grava AuditLog com um correlationId.
 */

const LIVE = ["ACTIVE", "RENEWAL"] as const;
/** Teto de meses olhados para trás num contrato recorrente sem cobrança. */
const JANELA_MESES = 36;

export type ItemGeracao = {
  /** Identificador estável do item: contrato | competência | tipo. */
  chave: string;
  clientId: string;
  clientName: string;
  contractId: string;
  contractTitle: string;
  /** "YYYY-MM" */
  competence: string;
  month: number;
  year: number;
  amount: number;
  /** ISO */
  dueDate: string;
  revenueType: "MRR" | "TCV" | "ONE_TIME" | "SETUP";
  /** Competência anterior à atual (só é criada se marcada). */
  passado: boolean;
};

export type IgnoradoGeracao = {
  clientId: string;
  clientName: string;
  contractId: string;
  contractTitle: string;
  codigo: "STATUS" | "MODALIDADE" | "ARQUIVADO" | "ANTES_DA_ENTRADA";
  motivo: string;
  competencias: string[];
};

export type PreviaGeracao = {
  /** Competência atual "YYYY-MM". */
  competencia: string;
  /** Competência atual (ou posterior): entra por padrão. */
  atuais: ItemGeracao[];
  /** Meses anteriores sem cobrança: só se marcados. */
  passados: ItemGeracao[];
  ignorados: IgnoradoGeracao[];
  totalAtuais: number;
};

const compKey = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

function mesesEntre(start: Date, end: Date): { m: number; y: number }[] {
  const out: { m: number; y: number }[] = [];
  const cur = new Date(start.getFullYear(), start.getMonth(), 1);
  const last = new Date(end.getFullYear(), end.getMonth(), 1);
  while (cur <= last) {
    out.push({ m: cur.getMonth() + 1, y: cur.getFullYear() });
    cur.setMonth(cur.getMonth() + 1);
  }
  return out.slice(-JANELA_MESES);
}

function vencimento(y: number, m: number, billingDay: number, naoAntesDe: Date): Date {
  const d = getValidDueDateForMonth(y, m, billingDay);
  return d < naoAntesDe ? naoAntesDe : d;
}

function rotuloStatus(s: string | null): string {
  if (!s) return "sem status registrado na competência";
  return CLIENT_STATUS_LABEL[s] ?? s;
}

/**
 * A LISTA ÚNICA: o que seria criado, o que fica de fora e por quê.
 * Não grava nada.
 */
async function planejar(opts: { clientIds?: string[]; hoje?: DateKey }): Promise<PreviaGeracao> {
  const hoje = opts.hoje ?? todayKey();
  const compAtual = hoje.slice(0, 7);
  const [hy, hm, hd] = hoje.split("-").map(Number);
  const hojeData = new Date(hy, hm - 1, hd);

  const contratos = await prisma.contract.findMany({
    where: {
      status: { in: [...LIVE] },
      ...(opts.clientIds ? { clientId: { in: opts.clientIds } } : {}),
    },
    select: {
      id: true, clientId: true, title: true, type: true, recurrence: true,
      monthlyValue: true, totalValue: true, setupFee: true,
      startDate: true, endDate: true, billingDay: true,
      client: {
        select: {
          id: true, name: true, modality: true, startedAt: true, createdAt: true,
          archivedAt: true, deletedAt: true,
        },
      },
    },
    orderBy: [{ clientId: "asc" }, { startDate: "asc" }],
  });

  const clientIds = [...new Set(contratos.map((c) => c.clientId))];
  const existentes = clientIds.length
    ? await prisma.billing.findMany({
        where: { clientId: { in: clientIds } },
        select: { clientId: true, contractId: true, competenceMonth: true, competenceYear: true, revenueType: true },
      })
    : [];
  // Mesmo dedupe de generateBillingsForContract: MRR por CLIENTE (as
  // mensalidades do ciclo nascem sem contractId); os demais por CONTRATO.
  // CANCELED conta como existente (removido do mês não volta sozinho).
  const mrrDoCliente = new Set(
    existentes.filter((b) => b.revenueType === "MRR").map((b) => `${b.clientId}|${compKey(b.competenceYear, b.competenceMonth)}`)
  );
  const doContrato = new Set(
    existentes
      .filter((b) => b.contractId)
      .map((b) => `${b.contractId}|${compKey(b.competenceYear, b.competenceMonth)}|${b.revenueType}`)
  );

  // Candidatos brutos (sem olhar status), por contrato.
  type Bruto = Omit<ItemGeracao, "passado" | "chave" | "clientName" | "contractTitle"> & {
    contrato: (typeof contratos)[number];
  };
  const brutos: Bruto[] = [];
  const planejadosMrr = new Set<string>();
  for (const c of contratos) {
    const revenueType =
      c.type === "TCV" ? "TCV" : c.type === "ONE_TIME" ? "ONE_TIME" : c.type === "SETUP" ? "SETUP" : "MRR";
    const first = { m: c.startDate.getMonth() + 1, y: c.startDate.getFullYear() };
    const existe = (y: number, m: number, tipo: string) => {
      const k = compKey(y, m);
      if (doContrato.has(`${c.id}|${k}|${tipo}`)) return true;
      if (tipo === "MRR" && (mrrDoCliente.has(`${c.clientId}|${k}`) || planejadosMrr.has(`${c.clientId}|${k}`))) return true;
      return false;
    };
    const push = (y: number, m: number, amount: number, tipo: Bruto["revenueType"]) => {
      if (amount <= 0 || existe(y, m, tipo)) return;
      if (tipo === "MRR") planejadosMrr.add(`${c.clientId}|${compKey(y, m)}`);
      brutos.push({
        clientId: c.clientId,
        contractId: c.id,
        competence: compKey(y, m),
        month: m,
        year: y,
        amount,
        dueDate: vencimento(y, m, c.billingDay, c.startDate).toISOString(),
        revenueType: tipo,
        contrato: c,
      });
    };
    // TCV/avulso/setup e recorrência NONE: cobrança ÚNICA no mês de início.
    const unica =
      c.recurrence === "NONE" || c.type === "TCV" || c.type === "ONE_TIME" || c.type === "SETUP";
    if (unica) {
      push(first.y, first.m, n(c.totalValue) || n(c.monthlyValue), revenueType);
    } else {
      const horizonte = c.endDate && c.endDate < hojeData ? c.endDate : hojeData;
      for (const { m, y } of mesesEntre(c.startDate, horizonte))
        push(y, m, n(c.monthlyValue), revenueType);
    }
    if (n(c.setupFee) > 0) push(first.y, first.m, n(c.setupFee), "SETUP");
  }

  // Status de cada cliente em cada competência envolvida (linha do tempo).
  const competencias = [...new Set(brutos.map((b) => b.competence))];
  const { getStatusesForCompetences } = await import("@/lib/clients/status-history");
  const statusPorComp = competencias.length
    ? await getStatusesForCompetences(competencias, { clientIds, today: hoje })
    : new Map();

  const atuais: ItemGeracao[] = [];
  const passados: ItemGeracao[] = [];
  const ignorados = new Map<string, IgnoradoGeracao>();
  const ignorar = (b: Bruto, codigo: IgnoradoGeracao["codigo"], motivo: string) => {
    const k = `${b.contractId}|${codigo}|${motivo}`;
    const atual = ignorados.get(k);
    if (atual) {
      if (!atual.competencias.includes(b.competence)) atual.competencias.push(b.competence);
      return;
    }
    ignorados.set(k, {
      clientId: b.clientId,
      clientName: b.contrato.client.name,
      contractId: b.contractId,
      contractTitle: b.contrato.title,
      codigo,
      motivo,
      competencias: [b.competence],
    });
  };

  for (const b of brutos) {
    const cli = b.contrato.client;
    if (cli.archivedAt || cli.deletedAt) {
      ignorar(b, "ARQUIVADO", "Cliente arquivado");
      continue;
    }
    if (b.contrato.type === "MRR" && cli.modality === "TCV") {
      ignorar(b, "MODALIDADE", "Contrato MRR em cliente TCV (incoerente)");
      continue;
    }
    const entrada = cli.startedAt ?? cli.createdAt;
    const fimDoMes = new Date(b.year, b.month, 1);
    if (entrada && entrada >= fimDoMes) {
      ignorar(b, "ANTES_DA_ENTRADA", "Competência anterior à entrada do cliente");
      continue;
    }
    const status = (statusPorComp.get(b.competence)?.get(b.clientId) as string | undefined) ?? null;
    if (!isRevenueActiveStatus(status)) {
      ignorar(b, "STATUS", `Cliente ${rotuloStatus(status)}`);
      continue;
    }
    const item: ItemGeracao = {
      chave: `${b.contractId}|${b.competence}|${b.revenueType}`,
      clientId: b.clientId,
      clientName: cli.name,
      contractId: b.contractId,
      contractTitle: b.contrato.title,
      competence: b.competence,
      month: b.month,
      year: b.year,
      amount: b.amount,
      dueDate: b.dueDate,
      revenueType: b.revenueType,
      passado: b.competence < compAtual,
    };
    (item.passado ? passados : atuais).push(item);
  }

  const ordem = (a: ItemGeracao, b: ItemGeracao) =>
    a.clientName.localeCompare(b.clientName, "pt-BR") || a.competence.localeCompare(b.competence);
  atuais.sort(ordem);
  passados.sort(ordem);
  return {
    competencia: compAtual,
    atuais,
    passados,
    ignorados: [...ignorados.values()].sort((a, b) => a.clientName.localeCompare(b.clientName, "pt-BR")),
    totalAtuais: Math.round(atuais.reduce((s, i) => s + i.amount, 0) * 100) / 100,
  };
}

/** PRÉVIA: a lista do que seria criado (nada é gravado). */
export async function simularGeracaoDeCobrancas(
  opts: { clientIds?: string[]; hoje?: DateKey } = {}
): Promise<PreviaGeracao> {
  return planejar(opts);
}

export type OpcoesExecucao = {
  /** Universo (o mesmo da prévia). Omitido = todos os clientes. */
  escopo?: string[];
  /** Itens da competência atual: só destes clientes. Omitido = todos. */
  clientIds?: string[];
  /** Chaves dos itens de meses PASSADOS marcados. Omitido = nenhum. */
  mesesPassados?: string[];
  ator?: { id: string | null; email?: string | null } | null;
  hoje?: DateKey;
};

export type ResultadoExecucao = {
  criadas: number;
  total: number;
  correlationId: string;
  itens: ItemGeracao[];
  ignorados: IgnoradoGeracao[];
};

/**
 * EXECUÇÃO: recalcula a MESMA lista da prévia e cria só o que foi
 * selecionado. Idempotente — rodar de novo não cria nada (o que já existe
 * sai da lista).
 */
export async function executarGeracaoDeCobrancas(opts: OpcoesExecucao = {}): Promise<ResultadoExecucao> {
  const plano = await planejar({ clientIds: opts.escopo, hoje: opts.hoje });
  const clientes = opts.clientIds ? new Set(opts.clientIds) : null;
  const passados = new Set(opts.mesesPassados ?? []);
  const alvo = [
    ...plano.atuais.filter((i) => !clientes || clientes.has(i.clientId)),
    ...plano.passados.filter((i) => passados.has(i.chave)),
  ];
  const correlationId = randomUUID();
  const ctx = {
    origin: "UI" as const,
    reason: "Gerar cobranças do mês",
    actorId: opts.ator?.id ?? null,
    actorEmail: opts.ator?.email ?? null,
    correlationId,
  };
  const hoje = new Date();
  const criados: ItemGeracao[] = [];
  for (const i of alvo) {
    const due = new Date(i.dueDate);
    try {
      const b = await prisma.billing.create({
        data: {
          clientId: i.clientId,
          contractId: i.contractId,
          description: `${i.contractTitle} — ${String(i.month).padStart(2, "0")}/${i.year}`,
          competenceMonth: i.month,
          competenceYear: i.year,
          amount: i.amount,
          dueDate: due,
          revenueType: i.revenueType,
          billingKind: i.revenueType,
          status: due < hoje ? "OVERDUE" : "PENDING",
        },
        select: { id: true },
      });
      await auditEvent(prisma as any, "Billing", b.id, "CREATE", ctx);
      criados.push(i);
    } catch (e: any) {
      // Corrida com o ciclo (índice único parcial de MRR): já existe, segue.
      if (e?.code === "P2002") continue;
      throw e;
    }
  }
  return {
    criadas: criados.length,
    total: Math.round(criados.reduce((s, i) => s + i.amount, 0) * 100) / 100,
    correlationId,
    itens: criados,
    ignorados: plano.ignorados,
  };
}
