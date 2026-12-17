import { z } from "zod";
import { competenciaSchema, defineEndpoint } from "@/lib/api/http";
import { requireApiScope } from "@/lib/api/auth";
import { competenciaAtual } from "@/lib/api/v1/common";
import { clientesAtivosLista } from "@/lib/api/v1/listas";

/**
 * GET /api/v1/reports/clientes-ativos?competence=AAAA-MM (F5, 12/2026).
 * Clientes ativos (geram receita) na competência, pela linha do tempo de
 * status, no formato "TCV - Nome" / "MRR - Nome" + valor do cadastro.
 */
export const dynamic = "force-dynamic";

export const GET = defineEndpoint(
  {
    action: "reports.clientes_ativos",
    scope: "reports.read",
    query: z.object({ competence: competenciaSchema.optional() }).strict(),
  },
  async ({ query, auth }) => {
    requireApiScope(auth, "clients.read");
    return { data: await clientesAtivosLista(query.competence ?? competenciaAtual()) };
  }
);
