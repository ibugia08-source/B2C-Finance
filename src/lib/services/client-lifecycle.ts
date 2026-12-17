import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { openTerm } from "@/lib/services/commercial-term";
import { iniciarOnboarding } from "@/lib/services/onboarding";

/**
 * O QUE UM CLIENTE PRECISA TER PARA EXISTIR DE VERDADE (F1.21 · 01 §4.1-4.3).
 *
 * Cliente cadastrado é só metade do fato. Sem a RELAÇÃO com a agência, a
 * cobrança nasce sem vínculo (o gatilho do banco não tem o que preencher) e o
 * cliente some da grade de avaliação. Sem o TERMO, o preço não tem histórico
 * e o MRR do mês passado deixa de ser explicável. Sem o ONBOARDING, o board
 * de implantação vira ficção.
 *
 * Este arquivo existe porque essa sequência estava escrita DENTRO da action de
 * cadastro manual, e a importação por planilha não passava por lá — 100
 * clientes importados nasciam pela metade, calados. Com o sistema entrando em
 * produção vazio (decisão 19.32), a planilha é a porta principal, não a
 * secundária: era o caminho mais usado que estava errado.
 *
 * NADA AQUI DERRUBA O CADASTRO. O cliente é o fato principal; relação, termo e
 * onboarding se reparam depois, e o que falhou volta como pendência em vez de
 * virar erro na cara de quem estava importando 300 linhas.
 */

export type NascimentoCliente = {
  status?: string | null;
  startedAt?: Date | null;
  modality?: "MRR" | "TCV" | null;
  monthlyValue?: number | null;
  totalContractValue?: number | null;
  contractMonths?: number | null;
  agencyId?: string | null;
};

export type ResultadoNascimento = {
  relationshipId: string | null;
  termoAberto: boolean;
  onboardingIniciado: boolean;
  /** O que não deu certo, em português, para virar pendência de revisão. */
  faltou: string[];
};

/** Agência padrão: a primeira ativa. Workspace-scoped, fora do escopo de dono. */
export async function agenciaPadrao(): Promise<string | null> {
  const a = await runWithoutScope(async () =>
    prisma.agency.findFirst({
      where: { active: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    })
  );
  return a?.id ?? null;
}

export async function abrirVidaDoCliente(
  clientId: string,
  dados: NascimentoCliente = {}
): Promise<ResultadoNascimento> {
  const faltou: string[] = [];
  const inicio = dados.startedAt ?? new Date();

  const agencyId = dados.agencyId ?? (await agenciaPadrao());
  if (!agencyId) {
    return {
      relationshipId: null,
      termoAberto: false,
      onboardingIniciado: false,
      faltou: ["nenhuma agência cadastrada — o cliente ficou sem relação"],
    };
  }

  // Idempotente: reimportar a mesma planilha não duplica a relação.
  const jaTem = await prisma.clientAgencyRelationship.findFirst({
    where: { clientId, agencyId, churnedAt: null },
    select: { id: true },
  });

  let relationshipId = jaTem?.id ?? null;
  if (!relationshipId) {
    try {
      const rel = await prisma.clientAgencyRelationship.create({
        data: {
          clientId,
          agencyId,
          lifecycleStatus: dados.status === "CHURNED" ? "CHURNED" : "ONBOARDING",
          startedAt: inicio,
        },
        select: { id: true },
      });
      relationshipId = rel.id;
    } catch {
      faltou.push("não foi possível criar a relação com a agência");
      return { relationshipId: null, termoAberto: false, onboardingIniciado: false, faltou };
    }
  }

  // TERMO — só quando há preço. Abrir termo com valor zero criaria um
  // histórico dizendo "este cliente valia R$ 0,00 em setembro", que é
  // exatamente a mentira que o histórico de preço existe para evitar.
  let termoAberto = false;
  const temPreco =
    (dados.monthlyValue ?? 0) > 0 || (dados.totalContractValue ?? 0) > 0;
  if (temPreco) {
    try {
      const jaTemTermo = await prisma.commercialTerm.findFirst({
        where: { relationshipId, validTo: null },
        select: { id: true },
      });
      if (!jaTemTermo) {
        await openTerm({
          relationshipId,
          modality: dados.modality ?? "MRR",
          monthlyValue: dados.monthlyValue ?? null,
          totalContractValue: dados.totalContractValue ?? null,
          contractMonths: dados.contractMonths ?? null,
          validFrom: inicio,
          reason: "Entrada do cliente",
        });
      }
      termoAberto = true;
    } catch {
      faltou.push("o preço não virou termo comercial");
    }
  } else if (dados.status !== "CHURNED" && dados.status !== "PROSPECT") {
    faltou.push("cliente ativo sem valor — sem preço não há termo nem MRR");
  }

  let onboardingIniciado = false;
  if (dados.status !== "CHURNED") {
    try {
      await iniciarOnboarding(relationshipId);
      onboardingIniciado = true;
    } catch {
      faltou.push("o roteiro de implantação não foi aberto");
    }
  }

  return { relationshipId, termoAberto, onboardingIniciado, faltou };
}

// ===========================================================================
// MUDANÇA DE MODALIDADE MRR → TCV (plano de reestruturação 4.2; caso Costa)
// ===========================================================================
//
// Trocar só o campo `modality` deixava o contrato MRR vivo, as mensalidades
// futuras em aberto e nenhuma cobrança TCV. A mudança é um FLUXO, com prévia
// e confirmação:
//  · contrato MRR vigente → ENDED (nunca apagado);
//  · contrato TCV novo + a cobrança TCV na competência escolhida;
//  · termo comercial vigente encerrado e termo TCV aberto (se houver relação);
//  · mensalidades MRR da competência escolhida em diante SEM pagamento →
//    CANCELED (soft delete, motivo "Mudança para TCV", canceledBy) — ficam em
//    "Removidos do mês". Pagas e parciais ficam: são fato de caixa;
//  · AuditLog de tudo com um correlationId só.

export type MudancaTcvInput = {
  clientId: string;
  /** Valor total do contrato TCV. */
  valorTotal: number;
  /** Prazo em meses. Nulo só com `indeterminado`. */
  prazoMeses: number | null;
  indeterminado?: boolean;
  /** Competência da cobrança TCV, "YYYY-MM". */
  competencia: string;
  /** Vencimento "YYYY-MM-DD" (opcional; padrão: hoje no mês atual, senão o dia de pagamento). */
  vencimento?: string | null;
  ator?: { id: string | null; email?: string | null } | null;
};

export type PreviaMudancaTcv = {
  clienteId: string;
  clienteNome: string;
  modalidadeAtual: string | null;
  contratosAEncerrar: { id: string; title: string; monthlyValue: number }[];
  cobrancasACancelar: { id: string; competence: string; amount: number; description: string }[];
  cobrancasMantidas: { id: string; competence: string; amount: number; paidTotal: number; status: string }[];
  novaCobranca: { competence: string; amount: number; dueDate: string };
  prazo: { meses: number | null; indeterminado: boolean };
  termo: { encerraVigente: boolean; abreNovo: boolean };
  avisos: string[];
};

type Falha = { ok: false; error: string };
const CANCELADO_POR_SISTEMA = "sistema: mudança para TCV";
const ck = (y: number, m: number) => `${y}-${String(m).padStart(2, "0")}`;

async function montarMudancaTcv(input: MudancaTcvInput) {
  const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(input.competencia ?? "");
  if (!m) return { ok: false, error: "Informe a competência da cobrança TCV." } as Falha;
  if (!(Number(input.valorTotal) > 0)) return { ok: false, error: "Informe o valor total do contrato (maior que zero)." } as Falha;
  const indeterminado = !!input.indeterminado;
  const prazo = indeterminado ? null : input.prazoMeses;
  if (!indeterminado && !(prazo != null && Number.isInteger(prazo) && prazo >= 1))
    return { ok: false, error: "Informe o prazo do contrato em meses (ou marque Indeterminado)." } as Falha;

  const cliente = await prisma.client.findFirst({
    where: { id: input.clientId },
    select: { id: true, name: true, modality: true, paymentDay: true, monthlyValue: true },
  });
  if (!cliente) return { ok: false, error: "Cliente não encontrado." } as Falha;
  if (cliente.modality === "TCV") return { ok: false, error: "Este cliente já é TCV." } as Falha;

  const ano = +m[1];
  const mes = +m[2];
  const { getValidDueDateForMonth } = await import("@/lib/financial/due-date");
  const { todayKey } = await import("@/lib/competence");
  const hoje = todayKey();
  let due: Date;
  const v = /^(\d{4})-(\d{2})-(\d{2})$/.exec(input.vencimento ?? "");
  if (v) due = new Date(+v[1], +v[2] - 1, +v[3]);
  else if (input.competencia === hoje.slice(0, 7)) due = new Date(+hoje.slice(0, 4), +hoje.slice(5, 7) - 1, +hoje.slice(8, 10));
  else due = getValidDueDateForMonth(ano, mes, cliente.paymentDay ?? +hoje.slice(8, 10));
  if (ck(due.getFullYear(), due.getMonth() + 1) !== input.competencia)
    return { ok: false, error: "O vencimento precisa cair dentro da competência escolhida." } as Falha;

  const [contratos, mensalidades, relacao] = await Promise.all([
    prisma.contract.findMany({
      where: { clientId: cliente.id, type: "MRR", status: { in: ["ACTIVE", "RENEWAL", "OVERDUE"] } },
      select: { id: true, title: true, status: true, monthlyValue: true, startDate: true, endDate: true, canceledAt: true },
    }),
    prisma.billing.findMany({
      where: {
        clientId: cliente.id,
        revenueType: "MRR",
        status: { notIn: ["CANCELED", "RENEGOTIATED"] },
        OR: [{ competenceYear: { gt: ano } }, { competenceYear: ano, competenceMonth: { gte: mes } }],
      },
      select: { id: true, competenceYear: true, competenceMonth: true, amount: true, paidTotal: true, status: true, description: true },
      orderBy: [{ competenceYear: "asc" }, { competenceMonth: "asc" }],
    }),
    prisma.clientAgencyRelationship.findFirst({
      where: { clientId: cliente.id, churnedAt: null },
      select: { id: true, currentCommercialTermId: true },
    }),
  ]);
  const termoVigente = relacao
    ? await prisma.commercialTerm.findFirst({ where: { relationshipId: relacao.id, validTo: null }, select: { id: true } })
    : null;

  const semPagamento = (b: (typeof mensalidades)[number]) =>
    (b.status === "PENDING" || b.status === "OVERDUE") && Number(b.paidTotal) === 0;
  const cancelar = mensalidades.filter(semPagamento);
  const manter = mensalidades.filter((b) => !semPagamento(b));

  const avisos: string[] = [];
  if (contratos.length === 0) avisos.push("Nenhum contrato MRR vigente para encerrar.");
  if (manter.length > 0)
    avisos.push(`${manter.length} mensalidade(s) a partir da competência já têm pagamento e continuam como estão.`);
  if (!relacao) avisos.push("Cliente sem relação com a agência: o termo comercial não será trocado.");

  const previa: PreviaMudancaTcv = {
    clienteId: cliente.id,
    clienteNome: cliente.name,
    modalidadeAtual: cliente.modality,
    contratosAEncerrar: contratos.map((c) => ({ id: c.id, title: c.title, monthlyValue: Number(c.monthlyValue) })),
    cobrancasACancelar: cancelar.map((b) => ({
      id: b.id, competence: ck(b.competenceYear, b.competenceMonth), amount: Number(b.amount), description: b.description,
    })),
    cobrancasMantidas: manter.map((b) => ({
      id: b.id, competence: ck(b.competenceYear, b.competenceMonth), amount: Number(b.amount),
      paidTotal: Number(b.paidTotal), status: b.status,
    })),
    novaCobranca: { competence: input.competencia, amount: Number(input.valorTotal), dueDate: due.toISOString() },
    prazo: { meses: prazo, indeterminado },
    termo: { encerraVigente: !!termoVigente, abreNovo: !!relacao },
    avisos,
  };
  return { ok: true as const, previa, cliente, contratos, cancelar, relacao, due, prazo, indeterminado };
}

/** PRÉVIA da mudança MRR → TCV (nada é gravado). */
export async function previaMudancaParaTcv(
  input: MudancaTcvInput
): Promise<{ ok: true; previa: PreviaMudancaTcv } | Falha> {
  const r = await montarMudancaTcv(input);
  if (!r.ok) return r;
  return { ok: true, previa: r.previa };
}

/** EXECUTA a mudança MRR → TCV (depois da confirmação na prévia). */
export async function mudarParaTcv(input: MudancaTcvInput): Promise<
  | {
      ok: true;
      correlationId: string;
      contratoTcvId: string;
      cobrancaTcvId: string;
      contratosEncerrados: number;
      cobrancasCanceladas: number;
      previa: PreviaMudancaTcv;
    }
  | Falha
> {
  const r = await montarMudancaTcv(input);
  if (!r.ok) return r;
  const { cliente, contratos, cancelar, relacao, due, prazo, indeterminado, previa } = r;
  const { randomUUID } = await import("crypto");
  const { auditEvent, auditUpdate } = await import("@/lib/audit");
  const { expectationFromBase } = await import("@/lib/renewal-expectation");
  const correlationId = randomUUID();
  const ctx = {
    origin: "UI" as const,
    reason: "Mudança para TCV",
    actorId: input.ator?.id ?? null,
    actorEmail: input.ator?.email ?? null,
    correlationId,
  };
  const canceladoPor = input.ator?.email || CANCELADO_POR_SISTEMA;
  const agora = new Date();
  const inicio = due;
  // O MRR vale até a véspera da competência TCV (nunca antes do próprio início).
  const vespera = new Date(inicio.getFullYear(), inicio.getMonth(), 0);
  const fimContratoTcv = prazo ? new Date(inicio.getFullYear(), inicio.getMonth() + prazo, 0) : null;
  const total = Number(input.valorTotal);
  const compLabel = `${input.competencia.slice(5, 7)}/${input.competencia.slice(0, 4)}`;

  const out = await prisma.$transaction(async (tx) => {
    // 1. Contratos MRR → ENDED (sem apagar).
    for (const c of contratos) {
      let fim = c.endDate && c.endDate < vespera ? c.endDate : vespera;
      if (fim < c.startDate) fim = c.startDate;
      await tx.contract.update({ where: { id: c.id }, data: { status: "ENDED", endDate: fim } });
      await auditUpdate(tx as any, "Contract", c.id, { status: c.status, endDate: c.endDate }, { status: "ENDED", endDate: fim }, ctx);
    }

    // 2. Mensalidades sem pagamento da competência em diante → CANCELED.
    let canceladas = 0;
    for (const b of cancelar) {
      const u = await tx.billing.updateMany({
        where: { id: b.id, status: { in: ["PENDING", "OVERDUE"] }, paidTotal: 0 },
        data: { status: "CANCELED", canceledAt: agora, cancelReason: "Mudança para TCV", canceledBy: canceladoPor },
      });
      if (u.count === 0) continue;
      canceladas++;
      await auditUpdate(tx as any, "Billing", b.id, { status: b.status }, { status: "CANCELED" }, ctx);
    }

    // 3. Contrato TCV novo + a cobrança TCV.
    const contrato = await tx.contract.create({
      data: {
        clientId: cliente.id,
        title: `Contrato ${cliente.name} — TCV`,
        type: "TCV",
        recurrence: "NONE",
        monthlyValue: 0,
        totalValue: total,
        startDate: inicio,
        endDate: fimContratoTcv,
        renewalDate: fimContratoTcv,
        billingDay: inicio.getDate(),
        status: "ACTIVE",
        notes: "Criado pela mudança de modalidade MRR → TCV.",
      },
      select: { id: true },
    });
    await auditEvent(tx as any, "Contract", contrato.id, "CREATE", ctx);

    const cobranca = await tx.billing.create({
      data: {
        clientId: cliente.id,
        contractId: contrato.id,
        description: `Contrato TCV ${compLabel} — ${cliente.name}`,
        competenceMonth: inicio.getMonth() + 1,
        competenceYear: inicio.getFullYear(),
        amount: total,
        dueDate: inicio,
        revenueType: "TCV",
        billingKind: "TCV",
        status: inicio < new Date(agora.getFullYear(), agora.getMonth(), agora.getDate()) ? "OVERDUE" : "PENDING",
      },
      select: { id: true },
    });
    await auditEvent(tx as any, "Billing", cobranca.id, "CREATE", ctx);

    // 4. Termo comercial: fecha o vigente e abre o TCV (mesma regra de openTerm).
    if (relacao) {
      await tx.commercialTerm.updateMany({
        where: { relationshipId: relacao.id, validTo: null },
        data: { validTo: inicio },
      });
      const termo = await tx.commercialTerm.create({
        data: {
          relationshipId: relacao.id,
          modality: "TCV",
          monthlyValue: null,
          totalContractValue: total,
          contractMonths: prazo,
          validFrom: inicio,
          contractId: contrato.id,
          reason: "Mudança para TCV",
        },
        select: { id: true },
      });
      await tx.clientAgencyRelationship.update({
        where: { id: relacao.id },
        data: { currentCommercialTermId: termo.id },
      });
      await auditEvent(tx as any, "CommercialTerm", termo.id, "CREATE", ctx);
    }

    // 5. Cadastro do cliente: TCV não tem mensalidade nem dia recorrente.
    const antes = await tx.client.findUniqueOrThrow({
      where: { id: cliente.id },
      select: {
        modality: true, monthlyValue: true, paymentDay: true, totalContractValue: true,
        contractMonths: true, contractIndefinite: true, expectedRenewalAt: true,
      },
    });
    const depois = {
      modality: "TCV" as const,
      monthlyValue: null,
      paymentDay: null,
      totalContractValue: total,
      contractMonths: prazo,
      contractIndefinite: indeterminado,
      expectedRenewalAt: indeterminado ? null : expectationFromBase(inicio, prazo),
    };
    await tx.client.update({ where: { id: cliente.id }, data: depois });
    await auditUpdate(
      tx as any,
      "Client",
      cliente.id,
      { ...antes, monthlyValue: antes.monthlyValue == null ? null : Number(antes.monthlyValue), totalContractValue: antes.totalContractValue == null ? null : Number(antes.totalContractValue) },
      depois,
      ctx
    );

    return { contratoTcvId: contrato.id, cobrancaTcvId: cobranca.id, canceladas };
  });

  return {
    ok: true,
    correlationId,
    contratoTcvId: out.contratoTcvId,
    cobrancaTcvId: out.cobrancaTcvId,
    contratosEncerrados: contratos.length,
    cobrancasCanceladas: out.canceladas,
    previa,
  };
}
