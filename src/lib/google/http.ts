/**
 * TRANSPORTE HTTP DO GOOGLE (Etapa 3) e classificação de erros.
 *
 * Todo acesso ao Google passa por `googleHttp`, com timeout. A suíte troca o
 * transporte por um Google SIMULADO (setGoogleHttpForTests, só sob Vitest) —
 * o resto do código (OAuth, Forms, Drive, adaptadores) roda de verdade.
 * Mensagens de erro nunca carregam token, corpo de resposta ou dados.
 */

export type GoogleHttp = (url: string, init: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 20_000;

const real: GoogleHttp = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS), cache: "no-store" });
let substituto: GoogleHttp | null = null;

export function googleHttp(url: string, init: RequestInit): Promise<Response> {
  return (substituto ?? real)(url, init);
}

/** SÓ para testes: Google simulado (null restaura o real). */
export function setGoogleHttpForTests(h: GoogleHttp | null) {
  if (process.env.NODE_ENV === "production" || !process.env.VITEST) {
    throw new Error("Transporte simulado do Google só existe na suíte de testes.");
  }
  substituto = h;
}

/**
 * Classes de falha:
 *  · AUTH — credencial recusada (refresh negado, revogado): reconectar;
 *  · INSUFFICIENT_SCOPE — a conta não concedeu a permissão desta funcionalidade;
 *  · FORBIDDEN — sem acesso a ESTE arquivo/formulário (ex.: fora do drive.file);
 *  · NOT_FOUND — não existe ou o app não enxerga;
 *  · RATE_LIMIT / TRANSIENT — tentar de novo mais tarde;
 *  · TIMEOUT — sem resposta: para escrita, o efeito é DESCONHECIDO;
 *  · BAD_REQUEST / CONFLICT — pedido inválido / ID já usado.
 */
export type GoogleErrorKind =
  | "AUTH"
  | "INSUFFICIENT_SCOPE"
  | "FORBIDDEN"
  | "NOT_FOUND"
  | "RATE_LIMIT"
  | "TRANSIENT"
  | "TIMEOUT"
  | "BAD_REQUEST"
  | "CONFLICT"
  | "NOT_CONFIGURED";

export class GoogleError extends Error {
  constructor(readonly kind: GoogleErrorKind, readonly code: string, readonly status?: number) {
    super(`${kind}:${code}`);
  }
}

/** Classifica uma resposta não-OK do Google (lê só o código/razão, nunca devolve o corpo). */
export async function classifyGoogleResponse(res: Response): Promise<GoogleError> {
  let reason = "";
  let status = "";
  try {
    const j: any = await res.json();
    reason = String(j?.error?.errors?.[0]?.reason ?? j?.error?.details?.[0]?.reason ?? (typeof j?.error === "string" ? j.error : "") ?? "");
    status = String(j?.error?.status ?? "");
  } catch {
    /* corpo não-JSON */
  }
  const www = res.headers.get("www-authenticate") ?? "";
  const code = (reason || status || `HTTP_${res.status}`).slice(0, 60);
  if (res.status === 401) return new GoogleError("AUTH", code, 401);
  if (res.status === 403) {
    if (/insufficient_scope/i.test(www) || /insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/i.test(reason + status)) {
      return new GoogleError("INSUFFICIENT_SCOPE", code, 403);
    }
    if (/rateLimitExceeded|userRateLimitExceeded|RESOURCE_EXHAUSTED/i.test(reason + status)) return new GoogleError("RATE_LIMIT", code, 403);
    return new GoogleError("FORBIDDEN", code, 403);
  }
  if (res.status === 404) return new GoogleError("NOT_FOUND", code, 404);
  if (res.status === 409) return new GoogleError("CONFLICT", code, 409);
  if (res.status === 429) return new GoogleError("RATE_LIMIT", code, 429);
  if (res.status >= 500) return new GoogleError("TRANSIENT", code, res.status);
  return new GoogleError("BAD_REQUEST", code, res.status);
}

/** Exceção de rede/timeout → GoogleError TIMEOUT (sem mensagem original). */
export function networkError(e: unknown): GoogleError {
  if (e instanceof GoogleError) return e;
  return new GoogleError("TIMEOUT", (e as any)?.name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR");
}
