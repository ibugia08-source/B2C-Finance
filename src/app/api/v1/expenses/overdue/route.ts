import { z } from "zod";
import { defineEndpoint, metaDePaginacao, paginacao } from "@/lib/api/http";
import { listarVencidasApi } from "@/lib/api/v1/expenses";

/**
 * GET /api/v1/expenses/overdue — TODAS as despesas vencidas e não pagas, de
 * qualquer mês (12/2026). Mesma função da visão "Todas as vencidas" de Contas
 * a Pagar e da linha de vencidas do Caixa: os totais batem. Leitura pura.
 */
export const dynamic = "force-dynamic";

const Query = z.object({ ...paginacao }).strict();

export const GET = defineEndpoint({ action: "expenses.overdue", scope: "expenses.read", query: Query }, async ({ query }) => {
  const r = await listarVencidasApi(query);
  return {
    data: r.itens,
    meta: {
      ...metaDePaginacao(query.page, query.pageSize, r.total),
      asOf: r.asOf,
      totals: r.totals,
    },
  };
});
