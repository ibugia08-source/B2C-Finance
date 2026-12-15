import { prisma } from "@/lib/prisma";
import { toNumber as n } from "@/lib/format";
import { runWithoutScope } from "@/lib/auth/owner-scope";
import { hojeCivilParaGravar } from "@/lib/civil-date";
import { descricaoItensPagos } from "@/lib/folha-regras";

/**
 * COMPLEMENTO DA FOLHA — lançamentos DEPOIS da folha paga.
 *
 * O fluxo real do dono: a folha (salários) é paga no início do mês; as
 * comissões da competência só fecham no mês SEGUINTE. A regra que preserva a
 * honestidade do dinheiro:
 *
 *  - a despesa criada quando a folha foi PAGA nunca muda de valor
 *    (dinheiro pago não é reescrito — mesma regra da Importação Total);
 *  - lançamento adicionado a uma folha paga entra como A PAGAR
 *    (settledAt nulo) e NÃO altera o que já foi pago;
 *  - "Pagar itens pendentes" (antes "Pagar complemento") cria uma NOVA
 *    despesa PAYROLL na data do pagamento informada, vinculada à folha
 *    (`Transaction.payrollId`), e carimba os itens cobertos;
 *  - remover item só enquanto ele não foi coberto por pagamento — depois
 *    disso, a correção é editar a linha: a diferença vira "Ajuste de …"
 *    a pagar na mesma folha (updatePayrollItem).
 *
 * A palavra "complemento" saiu da TELA (reestruturação 2026-12); os nomes de
 * função e as descrições antigas gravadas no banco ficam como estão.
 */

/** Outro pagamento do complemento carimbou os itens antes — aborta a transação. */
class ComplementoConcorrente extends Error {}

export type ResultadoComplemento =
  | { ok: true; total: number; itens: number; transactionId: string }
  | { ok: false; error: string };

export type OpcoesPagamentoPendentes = {
  /**
   * Data CIVIL do pagamento (formato de gravação: meia-noite do processo,
   * como parseDateBR/hojeCivilParaGravar). Padrão: hoje (dia da Bahia).
   */
  pagoEm?: Date;
  /** Forma de pagamento (Transaction.origin). Padrão: "pix" (legado). */
  origin?: string;
};

/**
 * "PAGAR ITENS PENDENTES" (nome antigo na tela: "Pagar complemento"; o nome
 * da função fica por compatibilidade). Cria UMA despesa PAYROLL vinculada à
 * folha (`payrollId`), na data informada, com a descrição
 * "Folha MM/AAAA — itens pagos em DD/MM". Despesas antigas com a descrição
 * "Complemento da folha …" continuam como estão no banco.
 */
export async function pagarComplementoDaFolha(
  runId: string,
  opcoes: OpcoesPagamentoPendentes = {}
): Promise<ResultadoComplemento> {
  const run = await prisma.payroll.findUnique({
    where: { id: runId },
    include: { items: true },
  });
  if (!run) return { ok: false, error: "Folha não encontrada." };
  if (run.status !== "PAID")
    return {
      ok: false,
      error:
        "“Pagar itens pendentes” é para folha JÁ PAGA. Antes disso, marque a folha como paga — o pagamento normal cobre todos os itens.",
    };

  const pendentes = run.items.filter((i) => i.settledAt == null);
  if (pendentes.length === 0)
    return { ok: false, error: "Nenhum lançamento a pagar nesta folha." };

  const total = pendentes.reduce(
    (s, i) => s + n(i.amount) * (i.kind === "DEDUCTION" ? -1 : 1),
    0
  );
  if (total <= 0)
    return {
      ok: false,
      error:
        "O valor dos itens pendentes precisa ser positivo — só descontos não geram pagamento. Confira os lançamentos a pagar.",
    };

  // Data CIVIL do pagamento: a informada ou hoje (dia da Bahia) — nunca o
  // instante do clique, que depois das 21h caía no dia seguinte.
  const paidAt = opcoes.pagoEm ?? hojeCivilParaGravar();
  const origin = opcoes.origin ?? "pix";
  const ids = pendentes.map((i) => i.id);
  // IDEMPOTENTE (auditoria 25/09/2026): duplo clique rodava duas vezes e
  // criava DUAS despesas PAYROLL. Agora o carimbo vem PRIMEIRO, condicional
  // (settledAt nulo), dentro da transação: a segunda chamada carimba menos
  // itens do que leu e aborta sem criar despesa.
  const tx = await prisma
    .$transaction(async (t) => {
      // runWithoutScope só no updateMany: a extensão injeta ownerId no where e
      // item legado sem dono nunca casaria. A posse já foi validada no
      // findUnique (escopado) da folha acima.
      const carimbo = await runWithoutScope(async () =>
        t.payrollItem.updateMany({
          where: { id: { in: ids }, payrollId: run.id, settledAt: null },
          data: { settledAt: paidAt },
        })
      );
      if (carimbo.count !== ids.length) throw new ComplementoConcorrente();
      const criada = await t.transaction.create({
        data: {
          // Data CIVIL do pagamento (ver acima) em `date` e `paidAt`.
          date: paidAt,
          paidAt,
          description: descricaoItensPagos(run.month, run.year, paidAt),
          amount: total,
          type: "despesa",
          origin,
          status: "pago",
          belongsTo: "empresa",
          expenseType: "PAYROLL",
          payrollId: run.id,
          hash: null,
        },
        select: { id: true },
      });
      // Comissões da competência que entraram na folha (APPROVED) ficam
      // quitadas junto — mesmo comportamento do pagamento original.
      await t.commission.updateMany({
        where: { month: run.month, year: run.year, status: "APPROVED" },
        data: { status: "PAID", paidAt },
      });
      return criada;
    })
    .catch((e) => {
      if (e instanceof ComplementoConcorrente) return null;
      throw e;
    });
  if (!tx)
    return {
      ok: false,
      error: "Estes itens já foram pagos (pagamento registrado ao mesmo tempo). Atualize a tela.",
    };

  return { ok: true, total, itens: pendentes.length, transactionId: tx.id };
}

/** Regra única de remoção de item: dinheiro pago não é reescrito. */
export function podeRemoverItem(
  runStatus: string,
  item: { settledAt: Date | null }
): { ok: true } | { ok: false; error: string } {
  if (runStatus === "PAID" && item.settledAt != null)
    return {
      ok: false,
      error:
        "Este item já foi pago — dinheiro pago não é reescrito. Para corrigir, edite a linha: a diferença entra como ajuste a pagar.",
    };
  return { ok: true };
}

/**
 * Traz as comissões PENDENTES da competência para dentro da folha (vira item
 * COMMISSION; a comissão passa a APPROVED — a transição garante que nunca
 * entra duas vezes). Funciona também com a folha PAGA: o item nasce sem
 * carimbo, ou seja, complemento a pagar.
 */
export async function incorporarComissoesPendentes(run: {
  id: string;
  month: number;
  year: number;
}): Promise<number> {
  const pending = await prisma.commission.findMany({
    where: { month: run.month, year: run.year, status: "PENDING" },
    include: { client: { select: { name: true } } },
  });
  if (pending.length === 0) return 0;
  await prisma.$transaction([
    prisma.payrollItem.createMany({
      data: pending.map((c) => ({
        payrollId: run.id,
        employeeId: c.employeeId,
        kind: "COMMISSION" as const,
        amount: c.amount,
        notes: [c.client?.name ? `Comissão — ${c.client.name}` : "Comissão", c.notes]
          .filter(Boolean)
          .join(" · "),
      })),
    }),
    prisma.commission.updateMany({
      where: { id: { in: pending.map((c) => c.id) } },
      data: { status: "APPROVED" },
    }),
  ]);
  return pending.length;
}
