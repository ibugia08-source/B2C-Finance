import { z } from "zod";
import { competenciaSchema, defineEndpoint } from "@/lib/api/http";
import { requireApiScope } from "@/lib/api/auth";
import { competenciaAtual } from "@/lib/api/v1/common";
import { recebimentosDoMesLista } from "@/lib/api/v1/listas";

/**
 * GET /api/v1/reports/recebimentos-mes?competence=AAAA-MM (F5, 12/2026).
 * Os seis números do Israel (esperado, recebido referente ao mês,
 * recuperação, outros, inadimplentes, ainda aberto) + texto para copiar.
 * Fonte única de recebimentos; só leitura.
 */
export const dynamic = "force-dynamic";

export const GET = defineEndpoint(
  {
    action: "reports.recebimentos_mes",
    scope: "reports.read",
    query: z.object({ competence: competenciaSchema.optional() }).strict(),
  },
  async ({ query, auth }) => {
    requireApiScope(auth, "receivables.read");
    return { data: await recebimentosDoMesLista(query.competence ?? competenciaAtual()) };
  }
);
