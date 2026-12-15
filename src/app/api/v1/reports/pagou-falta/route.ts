import { z } from "zod";
import { competenciaSchema, defineEndpoint } from "@/lib/api/http";
import { requireApiScope } from "@/lib/api/auth";
import { competenciaAtual } from "@/lib/api/v1/common";
import { pagouFaltaLista } from "@/lib/api/v1/listas";

/**
 * GET /api/v1/reports/pagou-falta?competence=AAAA-MM (F5, 12/2026).
 * Quem pagou e quem falta pagar na competência (cobranças de receita do
 * mês, sem canceladas/renegociadas), agrupado por cliente.
 */
export const dynamic = "force-dynamic";

export const GET = defineEndpoint(
  {
    action: "reports.pagou_falta",
    scope: "reports.read",
    query: z.object({ competence: competenciaSchema.optional() }).strict(),
  },
  async ({ query, auth }) => {
    requireApiScope(auth, "receivables.read");
    return { data: await pagouFaltaLista(query.competence ?? competenciaAtual()) };
  }
);
