import { defineEndpoint } from "@/lib/api/http";
import { effectiveEnv } from "@/lib/env/environment";

/** GET /api/v1/health — a API está no ar e esta credencial vale. Sem scope. */
export const dynamic = "force-dynamic";

export const GET = defineEndpoint({ action: "health", audit: false, scope: null }, async () => ({
  // Chegar aqui já provou banco no ar: a autenticação leu a conta de serviço.
  // `environment`: o smoke test da homologação confere que o app implantado se
  // reconhece como "staging" (configuração explícita, 9B.1) — nunca pelo nome.
  data: { status: "ok", apiVersion: "v1", database: "ok", environment: effectiveEnv() },
}));
