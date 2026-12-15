import { prisma } from "@/lib/prisma";

/**
 * Exclusão PROFUNDA de clientes (Gestão de Carteira → Excluir).
 *
 * Client é referenciado por Contract e Billing SEM cascade (restrição de FK)
 * — e desde que o ciclo mensal gera mensalidades, todo cliente ativo tem
 * cobranças, então `client.delete` puro falha (P2003). Aqui removemos o
 * rastro financeiro na ordem correta, numa transação:
 *   pagamentos → conciliações/receitas do cliente → históricos de cobrança
 *   → receitas extras → cobranças → contratos → cliente
 * (documentos, notas, contatos, perdas e upsells já caem por cascade;
 * transações/comissões apontam para null automaticamente).
 *
 * Escopo por dono: todas as consultas passam pela extensão do Prisma.
 */
export async function deleteClientsDeep(ids: string[]): Promise<{ deleted: number }> {
  if (ids.length === 0) return { deleted: 0 };

  // Confirma quais clientes existem (e pertencem ao dono).
  const owned = await prisma.client.findMany({
    where: { id: { in: ids } },
    select: { id: true },
  });
  const clientIds = owned.map((c) => c.id);
  if (clientIds.length === 0) return { deleted: 0 };

  const billings = await prisma.billing.findMany({
    where: { clientId: { in: clientIds } },
    select: { id: true },
  });
  const billingIds = billings.map((b) => b.id);

  await prisma.$transaction([
    ...(billingIds.length
      ? [prisma.payment.deleteMany({ where: { billingId: { in: billingIds } } })]
      : []),
    prisma.income.deleteMany({ where: { clientId: { in: clientIds } } }),
    prisma.collectionHistory.deleteMany({
      where: {
        OR: [
          { clientId: { in: clientIds } },
          ...(billingIds.length ? [{ billingId: { in: billingIds } }] : []),
        ],
      },
    }),
    prisma.extraRevenue.deleteMany({ where: { clientId: { in: clientIds } } }),
    prisma.billing.deleteMany({ where: { clientId: { in: clientIds } } }),
    prisma.contract.deleteMany({ where: { clientId: { in: clientIds } } }),
    prisma.client.deleteMany({ where: { id: { in: clientIds } } }),
  ]);

  return { deleted: clientIds.length };
}

/**
 * Movimento financeiro por cliente (só leitura): cobranças (de qualquer
 * status), pagamentos dessas cobranças, receitas (Income e Receita Extra) e
 * contratos. Qualquer um > 0 = o cliente tem histórico.
 */
export async function movimentoDosClientes(ids: string[]): Promise<
  Map<string, { nome: string; cobrancas: number; pagamentos: number; receitas: number; contratos: number }>
> {
  const out = new Map<string, { nome: string; cobrancas: number; pagamentos: number; receitas: number; contratos: number }>();
  if (ids.length === 0) return out;
  const clientes = await prisma.client.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true },
  });
  for (const c of clientes) {
    const [cobrancas, pagamentos, receitas, extras, contratos] = await Promise.all([
      prisma.billing.count({ where: { clientId: c.id } }),
      prisma.payment.count({ where: { billing: { clientId: c.id } } }),
      prisma.income.count({ where: { clientId: c.id } }),
      prisma.extraRevenue.count({ where: { clientId: c.id } }),
      prisma.contract.count({ where: { clientId: c.id } }),
    ]);
    out.set(c.id, { nome: c.name, cobrancas, pagamentos, receitas: receitas + extras, contratos });
  }
  return out;
}

/**
 * Exclusão exposta à UI (plano de reestruturação 4.6): RECUSA quando algum
 * cliente tem cobrança, pagamento, receita ou contrato — e sugere arquivar.
 * Só cliente sem nenhum movimento é apagado, e com AuditLog (retrato da linha
 * do cliente antes da exclusão). `deleteClientsDeep` continua existindo, mas
 * a tela não chega mais nele sem passar por aqui.
 */
export async function excluirClientesSemMovimento(
  ids: string[],
  ator: { id?: string | null; email?: string | null }
): Promise<
  | { ok: true; deleted: number }
  | { ok: false; error: string; code: "COM_MOVIMENTO" | "NAO_ENCONTRADO"; comMovimento?: string[] }
> {
  const unicos = Array.from(new Set(ids.filter(Boolean)));
  const mov = await movimentoDosClientes(unicos);
  if (mov.size === 0) return { ok: false, error: "Cliente não encontrado.", code: "NAO_ENCONTRADO" };

  const comMovimento = Array.from(mov.values()).filter(
    (m) => m.cobrancas + m.pagamentos + m.receitas + m.contratos > 0
  );
  if (comMovimento.length > 0) {
    const nomes = comMovimento.map((m) => m.nome);
    return {
      ok: false,
      code: "COM_MOVIMENTO",
      comMovimento: nomes,
      error:
        `Não é possível excluir: ${nomes.slice(0, 5).join(", ")}${nomes.length > 5 ? ` e mais ${nomes.length - 5}` : ""} ` +
        `${nomes.length === 1 ? "tem" : "têm"} cobrança, pagamento, receita ou contrato. ` +
        "Use Arquivar: o cliente sai de cena sem apagar o histórico.",
    };
  }

  // Sem movimento: retrato na trilha ANTES de apagar.
  const { auditRetrato } = await import("@/lib/audit-retrato");
  const { randomUUID } = await import("crypto");
  const correlationId = randomUUID();
  const linhas = await prisma.client.findMany({ where: { id: { in: Array.from(mov.keys()) } } });
  for (const c of linhas) {
    await auditRetrato(prisma as any, "Client", c.id, "DELETE", { antes: c }, {
      origin: "UI",
      reason: "Cliente sem nenhum movimento excluído pela tela.",
      actorId: ator.id ?? null,
      actorEmail: ator.email ?? null,
      correlationId,
    });
  }
  const r = await deleteClientsDeep(linhas.map((c) => c.id));
  return { ok: true, deleted: r.deleted };
}
