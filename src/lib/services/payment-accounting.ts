import { BILLING_OPEN_STATUSES, MONEY_EPSILON } from "@/lib/billing-status";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { publish } from "@/lib/outbox";
import { post, reverter } from "@/lib/accounting/engine";
import { currentWorkspaceId } from "@/lib/services/workspace";
import { toCompetence } from "@/lib/competence";
import { systemContext, type EngineContext } from "@/lib/engines/context";
import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { toNumber as n } from "@/lib/format";
import { chaveDiaCivil, chaveMesCivil, hojeCivil } from "@/lib/civil-date";

/**
 * Núcleo CONTÁBIL do pagamento de cobrança (fechamento mensal B2C).
 * Usado pela Server Action de Recebimentos e pelos testes de cenário —
 * a regra vive num lugar só.
 *
 * Regras:
 *  - Pagamento no mês da COMPETÊNCIA → recebimento do mês; se depois do
 *    vencimento, marca isLate (aviso "!", continua contando no mês).
 *  - Pagamento em mês POSTERIOR → o mês original permanece inadimplente
 *    no fechamento; o pagamento fica registrado como INADIMPLÊNCIA
 *    REGULARIZADA (flag paidInDifferentMonth) e conta no faturamento do
 *    mês do pagamento pela camada de recebimentos (getReceiptsSummary).
 *    NÃO cria Receita Extra automática — Receita Extra é SÓ manual.
 *  - Income de conciliação (caixa) é criado por pagamento; receitas
 *    avulsas (billingId null) não se misturam — sem dupla contagem.
 */


export type SettleInput = {
  billingId: string;
  amount: number;
  paidAt: Date;
  method: string; // PaymentMethod
  accountId: string | null;
  notes: string | null;
  /**
   * Identidade do fato EXTERNO (gateway, importação). Achado da F5.2: a unique
   * (externalSource, externalId) do Payment existia desde a F1.5, mas
   * ninguém GRAVAVA as colunas — a guarda de idempotência lia um campo
   * sempre nulo, e a trava do banco nunca podia agir. Pagamento externo sem
   * identidade gravada é pagamento que o reenvio do provedor duplica.
   */
  externalSource?: string | null;
  externalId?: string | null;
  /**
   * Excedente acima do saldo: aplicar já nas cobranças em aberto mais
   * antigas do cliente (padrão) ou só guardar como crédito (false).
   */
  applyExcess?: boolean;
};

export type SettleResult =
  | {
      ok: true;
      fullyPaid: boolean;
      isLate: boolean;
      paidInDifferentMonth: boolean;
      extraRevenueId: string | null;
      paymentId: string;
      clientId: string;
      /** F1.8 — quanto do pagamento passou do saldo desta cobrança (0 = nada). */
      creditGenerated: number;
      /**
       * Do excedente, quanto já foi APLICADO nas cobranças em aberto mais
       * antigas do mesmo cliente (na mesma transação), e em quantas.
       */
      creditApplied: number;
      creditAppliedBillings: number;
      /** O que sobrou como crédito guardado (creditGenerated − creditApplied). */
      creditRemaining: number;
    }
  | { ok: false; error: string };

/**
 * paidTotal DERIVADO das aplicações (F1.4 · ref. 01 §4.5).
 *
 * A coluna continua existindo — a listagem do mês precisa do saldo sem
 * juntar tabela —, mas ela deixou de ser a VERDADE: a verdade é a soma das
 * PaymentApplication. Somar e subtrair na mão é o que produz saldo que não
 * fecha depois de um estorno no meio de dois parciais.
 *
 * Recebe o cliente da transação de propósito: recalcular fora dela leria um
 * estado que ainda pode ser desfeito.
 */
async function recomputePaidTotal(
  tx: { paymentApplication: { aggregate: (a: any) => Promise<any> } },
  billingId: string
): Promise<number> {
  const soma = await tx.paymentApplication.aggregate({
    where: { billingId },
    _sum: { amount: true },
  });
  return n(soma._sum.amount);
}

/** Erro de negócio do fechamento — vira `{ ok:false }`, nunca 500. */
class SettleError extends Error {}

export async function settleBillingPayment(
  input: SettleInput,
  ctx: EngineContext = systemContext("UI")
): Promise<SettleResult> {
  try {
    // Resolvido FORA da transação: é leitura de configuração, não do fato.
    const workspaceId = await currentWorkspaceId();
    // TRANSAÇÃO ÚNICA (auditoria 2026-08-13): Payment + Income de conciliação
    // + saldo/status da cobrança são gravados de forma atômica. A releitura do
    // saldo acontece DENTRO da transação e o update é guardado pelo paidTotal
    // lido — dois cliques "Pago" quase simultâneos não pagam em dobro: o
    // segundo falha na guarda e recebe erro amigável.
    return await prisma.$transaction(async (tx) => {
      const billing = await tx.billing.findUnique({
        where: { id: input.billingId },
        include: {
          contract: { select: { id: true } },
          client: { select: { name: true } },
        },
      });
      if (!billing) throw new SettleError("Cobrança não encontrada.");
      if (billing.status === "CANCELED")
        throw new SettleError("Cobrança cancelada não recebe pagamento.");

      const openAmount = Math.max(0, n(billing.amount) - n(billing.paidTotal));

      // F1.8 — EXCEDENTE VIRA CRÉDITO (01 §3.12; 02 §1).
      // O v1 RECUSAVA pagamento acima do saldo. A spec inverte: "aplica até
      // o saldo e cria crédito". Recusar obrigava o operador a inventar um
      // valor diferente do que o cliente realmente pagou — e aí o extrato
      // deixava de bater com o sistema, que é o pior desfecho possível.
      const aplicado = Math.min(input.amount, openAmount);
      const excedente = Math.max(0, input.amount - openAmount);
      if (aplicado <= MONEY_EPSILON && excedente <= MONEY_EPSILON) {
        throw new SettleError("Informe um valor maior que zero.");
      }
      if (openAmount <= MONEY_EPSILON) {
        throw new SettleError("Esta cobrança já está quitada. Registre o valor na próxima.");
      }

      const fullyPaidPrevisto = n(billing.paidTotal) + aplicado >= n(billing.amount) - MONEY_EPSILON;

      // ===== Classificação do fechamento mensal =====
      // paidAt e dueDate são DATAS CIVIS (lidas pelo dia UTC). Comparar os
      // instantes brutos marcava "com atraso" o pagamento feito NO dia do
      // vencimento quando um dos dois vinha com hora (03:00Z × 00:00Z).
      const compKey = billing.competenceYear * 12 + (billing.competenceMonth - 1);
      const paidKey = chaveMesCivil(input.paidAt);
      const inLaterMonth = paidKey > compKey;
      const lateSameMonth =
        !inLaterMonth && chaveDiaCivil(input.paidAt) > chaveDiaCivil(billing.dueDate);

      const payment = await tx.payment.create({
        data: {
          billingId: billing.id,
          amount: input.amount,
          paidAt: input.paidAt,
          method: input.method as any,
          accountId: input.accountId,
          notes: input.notes,
          externalSource: input.externalSource ?? null,
          externalId: input.externalId ?? null,
        },
      });

      // F1.4 — a APLICAÇÃO é o fato que liga dinheiro e cobrança (01 §4.5).
      // paidTotal deixou de ser somado na mão: agora é derivado daqui.
      await tx.paymentApplication.create({
        data: {
          paymentId: payment.id,
          billingId: billing.id,
          // Só o que coube nesta cobrança. O resto vira crédito abaixo —
          // é a diferença entre "quanto entrou" (Payment) e "quanto desta
          // cobrança foi quitado" (aplicação).
          amount: aplicado,
          appliedAt: input.paidAt,
        },
      });

      let creditGenerated = 0;
      let creditId: string | null = null;
      if (excedente > MONEY_EPSILON) {
        // upsert não serve: a unique é (clientId, relationshipId) e
        // relationshipId é nulável — Prisma exige valor não nulo na chave
        // composta do where, e cobrança legada pode estar sem relação.
        const existente = await tx.customerCredit.findFirst({
          where: { clientId: billing.clientId, relationshipId: billing.relationshipId },
          select: { id: true },
        });
        const credito = existente
          ? await tx.customerCredit.update({
              where: { id: existente.id },
              data: { balance: { increment: excedente } },
              select: { id: true },
            })
          : await tx.customerCredit.create({
              data: {
                clientId: billing.clientId,
                relationshipId: billing.relationshipId,
                balance: excedente,
              },
              select: { id: true },
            });
        await tx.customerCreditMovement.create({
          data: {
            creditId: credito.id,
            kind: "IN",
            amount: excedente,
            sourcePaymentId: payment.id,
            reason: `Pagamento acima do saldo de ${billing.description}`,
          },
        });
        creditGenerated = excedente;
        creditId = credito.id;
      }

      const newPaidTotal = await recomputePaidTotal(tx, billing.id);
      const fullyPaid = newPaidTotal >= n(billing.amount) - MONEY_EPSILON;

      // Conciliação caixa ↔ competência (Income vinculado à cobrança E ao
      // pagamento — a reversão apaga por paymentId, nunca por coincidência
      // de valor/data). RECOVERY é SÓ pagamento em mês posterior à
      // competência; atraso dentro do próprio mês é isLate, não recuperação.
      await tx.income.create({
        data: {
          description: `${billing.description} (${fullyPaidPrevisto ? "quitação" : "parcial"})`,
          amount: input.amount,
          receivedAt: input.paidAt,
          sourceType:
            input.method === "CASH" ? "CASH" : input.method === "PIX" ? "PIX" : "BANK_ACCOUNT",
          incomeType: "SALE",
          status: "RECEIVED",
          accountId: input.accountId,
          clientId: billing.clientId,
          contractId: billing.contractId,
          billingId: billing.id,
          paymentId: payment.id,
          revenueType: inLaterMonth ? "RECOVERY" : billing.revenueType,
        },
      });

      // Guarda otimista: só atualiza se o saldo ainda for o lido acima.
      // runWithoutScope: a extensão multi-tenant injeta ownerId no where de
      // updateMany, e cobrança legada com ownerId NULL nunca casaria (o
      // pagamento falharia para sempre com a mensagem de concorrência). A
      // posse já foi validada no findUnique acima — o bypass aqui é seguro.
      const updated = await runWithoutScope(async () =>
        tx.billing.updateMany({
          where: { id: billing.id, paidTotal: billing.paidTotal },
          data: {
            paidTotal: newPaidTotal,
            status: fullyPaid ? "PAID" : "PARTIAL",
            paidAt: fullyPaid ? input.paidAt : null,
            collectionStatus: fullyPaid ? "PAID" : billing.collectionStatus,
            isLate: fullyPaid ? lateSameMonth : billing.isLate,
            paidInDifferentMonth: fullyPaid ? inLaterMonth : billing.paidInDifferentMonth,
          },
        })
      );
      if (updated.count === 0)
        throw new SettleError(
          "Outro pagamento desta cobrança foi registrado ao mesmo tempo — confira o saldo antes de repetir."
        );

      // EXCEDENTE APLICADO NA HORA (auditoria 25/09/2026). O toast prometia
      // "fica como crédito para a próxima cobrança", mas nada aplicava o
      // crédito — ele ficava parado e a próxima cobrança seguia em aberto.
      // Agora o excedente quita as cobranças em aberto MAIS ANTIGAS do mesmo
      // cliente, dentro desta transação, pelo mesmo mecanismo do applyCredit
      // (PaymentApplication do pagamento original — sem Payment novo, o
      // dinheiro entra no caixa uma vez só). O estorno já desfaz essas
      // aplicações (aplicacoesEmOutras). O que não couber fica como crédito.
      let creditApplied = 0;
      let creditAppliedBillings = 0;
      if (creditGenerated > MONEY_EPSILON && input.applyExcess !== false) {
        const abertas = await tx.billing.findMany({
          where: {
            clientId: billing.clientId,
            id: { not: billing.id },
            status: { in: [...BILLING_OPEN_STATUSES] },
            // Etapa 9A: excedente nunca cruza teste × real (mesma marca da cobrança paga).
            isTest: (billing as { isTest?: boolean }).isTest ?? false,
          },
          orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }],
        });
        let restante = creditGenerated;
        for (const alvo of abertas) {
          if (restante <= MONEY_EPSILON) break;
          const aberto = Math.max(0, n(alvo.amount) - n(alvo.paidTotal));
          if (aberto <= MONEY_EPSILON) continue;
          const usar = Math.round(Math.min(aberto, restante) * 100) / 100;
          await tx.paymentApplication.create({
            data: { paymentId: payment.id, billingId: alvo.id, amount: usar, appliedAt: input.paidAt },
          });
          const pagoAlvo = await recomputePaidTotal(tx, alvo.id);
          const quitadaAlvo = pagoAlvo >= n(alvo.amount) - MONEY_EPSILON;
          const compAlvo = alvo.competenceYear * 12 + (alvo.competenceMonth - 1);
          const tardeAlvo = paidKey > compAlvo;
          await tx.billing.update({
            where: { id: alvo.id },
            data: {
              paidTotal: pagoAlvo,
              status: quitadaAlvo ? "PAID" : "PARTIAL",
              ...(quitadaAlvo
                ? {
                    paidAt: input.paidAt,
                    collectionStatus: "PAID" as const,
                    isLate:
                      !tardeAlvo && chaveDiaCivil(input.paidAt) > chaveDiaCivil(alvo.dueDate),
                    paidInDifferentMonth: tardeAlvo,
                  }
                : {}),
            },
          });
          await tx.collectionHistory.create({
            data: {
              billingId: alvo.id,
              clientId: alvo.clientId,
              status: quitadaAlvo ? "PAID" : "PROMISED",
              message: `R$ ${usar.toFixed(2)} abatidos com o valor pago a mais em ${billing.description}.`,
            },
          });
          await auditUpdate(
            tx as any, "Billing", alvo.id,
            { paidTotal: n(alvo.paidTotal), status: alvo.status },
            { paidTotal: pagoAlvo, status: quitadaAlvo ? "PAID" : "PARTIAL" },
            ctx
          );
          restante -= usar;
          creditApplied += usar;
          creditAppliedBillings += 1;
        }
        if (creditApplied > MONEY_EPSILON && creditId) {
          await tx.customerCredit.update({
            where: { id: creditId },
            data: { balance: { decrement: creditApplied } },
          });
          await tx.customerCreditMovement.create({
            data: {
              creditId,
              kind: "OUT",
              amount: creditApplied,
              sourcePaymentId: payment.id,
              reason: `Excedente aplicado em ${creditAppliedBillings} cobrança(s) em aberto`,
            },
          });
        }
      }

      await tx.collectionHistory.create({
        data: {
          billingId: billing.id,
          clientId: billing.clientId,
          status: fullyPaid ? "PAID" : "PROMISED",
          message: fullyPaid
            ? `Pagamento total registrado (${input.method}).${inLaterMonth ? " Pago em mês posterior à competência — inadimplência regularizada (o mês original permanece não recebido)." : lateSameMonth ? " Pago com atraso (dentro do mês)." : ""}`
            : `Pagamento parcial de R$ ${input.amount.toFixed(2)} registrado (${input.method}).`,
        },
      });

      // ===== Fim do pipeline de 03 §4.1 =====
      // "... -> Payment -> PaymentApplication -> AccountingEngine ->
      //  AuditLog -> OutboxEvent -> commit". Os três passos abaixo rodam
      // DENTRO da transação de propósito: postar o razão ou notificar
      // depois do commit abriria uma janela em que o dinheiro existe e o
      // lançamento (ou o aviso) não.
      const competencia = toCompetence(billing.competenceYear, billing.competenceMonth);

      // Razão: hoje a bandeira ledger_enabled está DESLIGADA, então o motor
      // valida a regra e não escreve. Ligar é a F1.6 — e quando ligar, o
      // lançamento já nasce dentro desta transação.
      // Etapa 9A: pagamento de cobrança SINTÉTICA (isTest) não posta no razão nem avisa o CRM.
      const sintetico = billing.isTest === true;
      const contabil = sintetico ? { ok: true as const } : await post(
        {
          eventType: "CUSTOMER_PAYMENT_RECEIVED",
          sourceType: "Payment",
          sourceId: payment.id,
          competence: competencia,
          amount: input.amount,
          postedAt: input.paidAt,
          context: { workspaceId, ownerId: billing.ownerId, clientId: billing.clientId },
        },
        tx as any
      );
      if (!contabil.ok) throw new SettleError(contabil.error);

      await auditEvent(tx as any, "Payment", payment.id, "CREATE", ctx);
      await auditUpdate(
        tx as any, "Billing", billing.id,
        { paidTotal: n(billing.paidTotal), status: billing.status },
        { paidTotal: newPaidTotal, status: fullyPaid ? "PAID" : "PARTIAL" },
        ctx
      );

      if (!sintetico) await publish(tx as any, {
        workspaceId,
        eventType: "pagamento.registrado",
        channel: "crm",
        sourceType: "Payment",
        sourceId: payment.id,
        payload: {
          billingId: billing.id,
          clientId: billing.clientId,
          amount: input.amount,
          fullyPaid,
        },
      });

      // Receita Extra automática foi REMOVIDA (regra atual: Receita Extra é
      // apenas manual). O pagamento em mês posterior fica registrado pelas
      // flags e conta como recuperação na camada de recebimentos.
      return {
        ok: true as const,
        fullyPaid,
        isLate: fullyPaid ? lateSameMonth : false,
        paidInDifferentMonth: fullyPaid ? inLaterMonth : false,
        extraRevenueId: null,
        paymentId: payment.id,
        clientId: billing.clientId,
        creditGenerated,
        creditApplied,
        creditAppliedBillings,
        creditRemaining: Math.max(0, Math.round((creditGenerated - creditApplied) * 100) / 100),
      };
    });
  } catch (e) {
    if (e instanceof SettleError) return { ok: false, error: e.message };
    throw e; // infra/DB: deixa o try/catch da action reportar
  }
}

/**
 * Reverte um pagamento (exclusão): saldo, status, flags e Receita Extra.
 *
 * 01 §4.10: estorno é REVERSÃO com motivo, nunca edição destrutiva
 * silenciosa. Por isso a trilha registra REVERSE — e o motor cobra o
 * motivo antes de chegar aqui.
 */
export async function revertBillingPayment(
  paymentId: string,
  ctx: EngineContext = systemContext("UI")
): Promise<{ ok: true; clientId: string } | { ok: false; error: string }> {
  const payment = await prisma.payment.findUnique({
    where: { id: paymentId },
    include: { billing: true, applications: true },
  });
  if (!payment) return { ok: false, error: "Pagamento não encontrado." };

  const b = payment.billing;
  const today = hojeCivil();
  // Resolvido FORA da transação, como no registro: leitura de configuração.
  const workspaceId = await currentWorkspaceId();

  // O que este pagamento sustenta ALÉM da própria cobrança (F1.8):
  //  · aplicações de crédito em OUTRAS cobranças — o delete abaixo as leva
  //    junto (onDelete: Cascade), e sem reabrir essas cobranças aqui elas
  //    ficariam "pagas" com um dinheiro que deixou de existir;
  //  · a sobra ainda não aplicada — é o crédito em caixa do cliente, e o
  //    cache CustomerCredit.balance não tem FK com o pagamento: sem a baixa
  //    explícita, o estorno deixaria um crédito fantasma.
  const aplicacoesEmOutras = payment.applications.filter((a) => a.billingId !== b.id);
  const sobraDeCredito = Math.max(
    0,
    n(payment.amount) - payment.applications.reduce((s, a) => s + n(a.amount), 0)
  );

  // Transação interativa: pagamento, Income de conciliação, saldo/status da
  // cobrança E a Receita Extra automática são revertidos de forma atômica —
  // uma falha em qualquer passo desfaz tudo (antes, a Receita Extra ficava
  // fora da transação e podia divergir em caso de erro no meio).
  await prisma.$transaction(async (tx) => {
    // A aplicação some junto com o pagamento (onDelete: Cascade), e é isso
    // que faz o paidTotal recalculado abaixo já vir sem ela.
    await tx.payment.delete({ where: { id: paymentId } });
    // Conciliação: apaga pelo vínculo direto (paymentId). Fallback legado
    // (Incomes anteriores ao vínculo): coincidência de valor/data, limitado a
    // UM registro sem paymentId — dois parciais iguais no mesmo dia nunca
    // perdem as duas conciliações ao desfazer um.
    const linked = await tx.income.deleteMany({ where: { paymentId } });
    if (linked.count === 0) {
      const legacy = await tx.income.findFirst({
        where: {
          billingId: b.id,
          amount: n(payment.amount),
          receivedAt: payment.paidAt,
          paymentId: null,
        },
        select: { id: true },
      });
      if (legacy) await tx.income.delete({ where: { id: legacy.id } });
    }
    const newPaidTotal = await recomputePaidTotal(tx, b.id);
    const status =
      newPaidTotal <= MONEY_EPSILON ? (b.dueDate < today ? "OVERDUE" : "PENDING") : "PARTIAL";

    await tx.billing.update({
      where: { id: b.id },
      data: {
        paidTotal: newPaidTotal,
        status,
        paidAt: null,
        isLate: false,
        paidInDifferentMonth: false,
        // A régua de cobrança volta ao início: deixar PAID aqui faria a
        // fila e o kanban tratarem como quitada uma cobrança reaberta.
        ...(b.collectionStatus === "PAID"
          ? { collectionStatus: "NOT_CONTACTED" as const }
          : {}),
      },
    });

    // Cobranças que receberam CRÉDITO deste pagamento: a aplicação sumiu na
    // cascata, então o saldo delas é recalculado e o status reaberto — com
    // rastro, porque uma cobrança que "despaga sozinha" sem história é
    // chamado de suporte na certa.
    for (const ap of aplicacoesEmOutras) {
      const alvo = await tx.billing.findUnique({ where: { id: ap.billingId } });
      if (!alvo) continue;
      const pagoAgora = await recomputePaidTotal(tx, alvo.id);
      const quitada = pagoAgora >= n(alvo.amount) - MONEY_EPSILON;
      const statusAlvo = quitada
        ? "PAID"
        : pagoAgora > MONEY_EPSILON
          ? "PARTIAL"
          : alvo.dueDate < today
            ? "OVERDUE"
            : "PENDING";
      await tx.billing.update({
        where: { id: alvo.id },
        data: {
          paidTotal: pagoAgora,
          status: statusAlvo,
          ...(quitada
            ? {}
            : {
                paidAt: null,
                isLate: false,
                paidInDifferentMonth: false,
                ...(alvo.collectionStatus === "PAID"
                  ? { collectionStatus: "NOT_CONTACTED" as const }
                  : {}),
              }),
        },
      });
      await tx.collectionHistory.create({
        data: {
          billingId: alvo.id,
          clientId: alvo.clientId,
          status: "NOT_CONTACTED",
          message: `Estorno de pagamento do cliente desfez R$ ${n(ap.amount).toFixed(2)} de crédito aplicado nesta cobrança — saldo reaberto.`,
        },
      });
      await auditUpdate(
        tx as any, "Billing", alvo.id,
        { paidTotal: n(alvo.paidTotal), status: alvo.status },
        { paidTotal: pagoAgora, status: statusAlvo },
        ctx
      );
    }

    // Crédito ainda em caixa sustentado por este pagamento: sai do cache com
    // movimento de SAÍDA — o saldo continua batendo com a conta derivada
    // (Σ pagamentos − Σ aplicações), que é o invariante da F1.8.
    if (sobraDeCredito > MONEY_EPSILON) {
      const movimentoIn = await tx.customerCreditMovement.findFirst({
        where: { sourcePaymentId: paymentId, kind: "IN" },
        select: { creditId: true, credit: { select: { balance: true } } },
      });
      if (movimentoIn) {
        const saldoAtual = n(movimentoIn.credit.balance);
        const devolver = Math.min(saldoAtual, sobraDeCredito);
        if (devolver > MONEY_EPSILON) {
          await tx.customerCredit.update({
            where: { id: movimentoIn.creditId },
            data: { balance: { decrement: devolver } },
          });
          await tx.customerCreditMovement.create({
            data: {
              creditId: movimentoIn.creditId,
              kind: "OUT",
              amount: devolver,
              sourcePaymentId: paymentId,
              reason: "Estorno do pagamento que originou o crédito",
            },
          });
          await auditUpdate(
            tx as any, "CustomerCredit", movimentoIn.creditId,
            { balance: saldoAtual },
            { balance: saldoAtual - devolver },
            ctx
          );
        }
      }
    }

    // ESTORNO NO RAZÃO (F3.1 · 01 §3.10 "Reversal", §2.14).
    //
    // O pagamento sai do banco operacional, mas o LANÇAMENTO não é apagado:
    // ele é neutralizado por um estorno espelhado, na competência do
    // original. Apagar faria o razão de um mês fechado mudar sozinho — e é
    // justamente o que a fotografia e o job de integridade existem para
    // impedir. Com o estorno, a leitura do mês passa a ser a soma dos dois, e
    // dá para responder "isto foi estornado" em vez de "isto nunca existiu".
    const lancamento = await tx.ledgerTransaction.findFirst({
      where: { eventType: "CUSTOMER_PAYMENT_RECEIVED", sourceType: "Payment", sourceId: paymentId },
      select: { id: true },
    });
    if (lancamento) {
      const r = await reverter(lancamento.id, "Estorno de pagamento", tx as any);
      if (!r.ok) throw new SettleError(r.error);
    }

    // O CRM recebeu "pagamento.registrado" quando o fato entrou; sem o
    // contra-fato, a integração guardaria um pago que não existe mais.
    // Mesmo canal, mesmo envelope — quem decide o que fazer é o provedor.
    await publish(tx as any, {
      workspaceId,
      eventType: "pagamento.estornado",
      channel: "crm",
      sourceType: "Payment",
      sourceId: paymentId,
      payload: {
        billingId: b.id,
        clientId: b.clientId,
        amount: n(payment.amount),
        paidAt: payment.paidAt.toISOString(),
        reason: ctx.reason,
      },
    });

    // Trilha do estorno, dentro da transação (03 §4.1). A mesma linha REVERSE
    // agora guarda o RETRATO do pagamento apagado em `oldValue` (plano 4.6):
    // valor, data, forma e aplicações — o Payment some do banco operacional,
    // a trilha não.
    const { auditRetrato } = await import("@/lib/audit-retrato");
    await auditRetrato(tx as any, "Payment", paymentId, "REVERSE", {
      antes: {
        id: payment.id,
        billingId: payment.billingId,
        clientId: b.clientId,
        amount: payment.amount,
        paidAt: payment.paidAt,
        method: payment.method,
        status: payment.status,
        accountId: payment.accountId,
        notes: payment.notes,
        aplicacoes: payment.applications.map((a) => ({ billingId: a.billingId, amount: a.amount })),
      },
    }, ctx);
    await auditUpdate(
      tx as any, "Billing", b.id,
      { paidTotal: n(b.paidTotal), status: b.status },
      { paidTotal: newPaidTotal, status },
      ctx
    );

    // Reverte a Receita Extra automática correspondente (pagamento feito em
    // mês posterior à competência).
    const compKey = b.competenceYear * 12 + (b.competenceMonth - 1);
    const paidKey = chaveMesCivil(payment.paidAt);
    if (paidKey > compKey) {
      const er = await tx.extraRevenue.findFirst({
        where: { originBillingId: b.id, origin: "AUTOMATIC" },
      });
      if (er) {
        const remaining = n(er.amount) - n(payment.amount);
        if (remaining <= MONEY_EPSILON) {
          await tx.extraRevenue.deleteMany({ where: { id: er.id } });
        } else {
          await tx.extraRevenue.updateMany({
            where: { id: er.id },
            data: { amount: remaining },
          });
        }
      }
    }
  });

  return { ok: true, clientId: b.clientId };
}
