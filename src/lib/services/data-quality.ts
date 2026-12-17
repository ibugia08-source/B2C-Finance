import { prisma } from "@/lib/prisma";
import { isRevenueActiveStatus, REVENUE_ACTIVE_STATUSES } from "@/lib/client-status";
import { todayKey, type DateKey } from "@/lib/competence";

/**
 * CADASTRO INCOMPLETO (plano de reestruturação, F2; relato §3 e §10.1).
 *
 * REGRA DE OURO: SINALIZAR, NUNCA SOBRESCREVER. Nada aqui grava no banco —
 * a lista sai calculada na hora e mostra o que o Israel precisa conferir
 * (TCV de R$ 1, "cliente desde" igual ao dia da importação, prazo ou dia de
 * pagamento ausente). Quem corrige é a pessoa, na ficha do cliente.
 *
 * `pendenciasDeCadastro` é PURA (testável sem banco);
 * `carregarPendenciasDeCadastro` monta a entrada a partir do banco.
 */

/** Dia da importação inicial da carteira (04/09/2026): "cliente desde" igual a ele é suspeito. */
export const DATA_IMPORTACAO_INICIAL: DateKey = "2026-09-04";

/** TCV até este valor é placeholder da importação, não contrato real. */
export const TCV_VALOR_SUSPEITO = 1;

export type CodigoPendencia =
  | "TCV_VALOR_SIMBOLICO"
  | "DESDE_IGUAL_IMPORTACAO"
  | "SEM_DATA_DE_INICIO"
  | "TCV_SEM_PRAZO"
  | "MRR_SEM_VENCIMENTO"
  | "MRR_SEM_VALOR"
  | "SEM_MODALIDADE";

export type PendenciaCadastro = { codigo: CodigoPendencia; mensagem: string };

export type EntradaCadastro = {
  status: string | null;
  modality: string | null;
  monthlyValue: number | null;
  totalContractValue: number | null;
  contractMonths: number | null;
  contractIndefinite: boolean;
  paymentDay: number | null;
  /** "Cliente desde" como dia civil "YYYY-MM-DD" (nulo = não informado). */
  desde: DateKey | null;
  /** Dias (civis) em que houve importação que criou/atualizou este cliente. */
  diasDeImportacao?: DateKey[];
};

/** Regra pura: só olha clientes que geram receita (Ativo, Em renovação, Inadimplente). */
export function pendenciasDeCadastro(e: EntradaCadastro): PendenciaCadastro[] {
  if (!isRevenueActiveStatus(e.status)) return [];
  const out: PendenciaCadastro[] = [];
  const modalidade = (e.modality ?? "").toUpperCase();

  if (!modalidade) {
    out.push({ codigo: "SEM_MODALIDADE", mensagem: "Sem modalidade (MRR/TCV)." });
  }
  if (modalidade === "TCV") {
    if (e.totalContractValue == null || e.totalContractValue <= TCV_VALOR_SUSPEITO) {
      out.push({
        codigo: "TCV_VALOR_SIMBOLICO",
        mensagem:
          e.totalContractValue == null
            ? "TCV sem valor do contrato."
            : "TCV com valor de R$ 1 (provável valor provisório da importação).",
      });
    }
    if (!e.contractIndefinite && !(e.contractMonths && e.contractMonths > 0)) {
      out.push({ codigo: "TCV_SEM_PRAZO", mensagem: "TCV sem duração do contrato (meses) e sem prazo indeterminado." });
    }
  }
  if (modalidade === "MRR") {
    if (!(e.paymentDay && e.paymentDay >= 1 && e.paymentDay <= 31)) {
      out.push({ codigo: "MRR_SEM_VENCIMENTO", mensagem: "MRR sem dia de vencimento." });
    }
    if (!(e.monthlyValue && e.monthlyValue > 0)) {
      out.push({ codigo: "MRR_SEM_VALOR", mensagem: "MRR sem valor mensal." });
    }
  }
  if (!e.desde) {
    out.push({ codigo: "SEM_DATA_DE_INICIO", mensagem: "Sem data de \"cliente desde\"." });
  } else {
    const dias = new Set([DATA_IMPORTACAO_INICIAL, ...(e.diasDeImportacao ?? [])]);
    if (dias.has(e.desde)) {
      out.push({
        codigo: "DESDE_IGUAL_IMPORTACAO",
        mensagem: `"Cliente desde" igual ao dia da importação (${e.desde.split("-").reverse().join("/")}); confira a data real de entrada.`,
      });
    }
  }
  return out;
}

export type ClienteComPendencias = {
  id: string;
  nome: string;
  modalidade: string | null;
  pendencias: PendenciaCadastro[];
};

/** Clientes que geram receita com pelo menos uma pendência (só leitura). */
export async function carregarPendenciasDeCadastro(): Promise<ClienteComPendencias[]> {
  const clientes = await prisma.client.findMany({
    where: { archivedAt: null, deletedAt: null, status: { in: [...REVENUE_ACTIVE_STATUSES] } },
    select: {
      id: true, name: true, status: true, modality: true, monthlyValue: true,
      totalContractValue: true, contractMonths: true, contractIndefinite: true,
      paymentDay: true, startedAt: true,
    },
    orderBy: { name: "asc" },
  });
  if (clientes.length === 0) return [];
  const importados = await prisma.importedRecord.findMany({
    where: { entity: "clientes", entityId: { in: clientes.map((c) => c.id) } },
    select: { entityId: true, batch: { select: { createdAt: true } } },
  });
  const diasPorCliente = new Map<string, DateKey[]>();
  for (const r of importados) {
    if (!r.entityId) continue;
    const lista = diasPorCliente.get(r.entityId) ?? [];
    lista.push(todayKey(r.batch.createdAt));
    diasPorCliente.set(r.entityId, lista);
  }
  const num = (v: unknown) => (v == null ? null : Number(v));
  const out: ClienteComPendencias[] = [];
  for (const c of clientes) {
    const pendencias = pendenciasDeCadastro({
      status: c.status,
      modality: c.modality,
      monthlyValue: num(c.monthlyValue),
      totalContractValue: num(c.totalContractValue),
      contractMonths: c.contractMonths,
      contractIndefinite: c.contractIndefinite,
      paymentDay: c.paymentDay,
      desde: c.startedAt ? c.startedAt.toISOString().slice(0, 10) : null,
      diasDeImportacao: diasPorCliente.get(c.id),
    });
    if (pendencias.length > 0) out.push({ id: c.id, nome: c.name, modalidade: c.modality, pendencias });
  }
  return out;
}
