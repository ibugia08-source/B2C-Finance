import { signatureEnvironmentAllowed, signatureLifecycleAllowed } from "./environment";
import { prisma } from "@/lib/prisma";
import { open as abrir, seal } from "@/lib/integrations/secret-box";

/**
 * CLIENTE DA API DO ENVELOPE CLICKSIGN v3 — só no servidor (Etapa 7).
 *
 * Referências (consulta de 16/10/2026, developers.clicksign.com):
 *  · /docs/ambientes-autenticacao-e-formato — hosts, `Authorization: <token>`
 *    SEM "Bearer", `Accept`/`Content-Type: application/vnd.api+json`;
 *  · /docs/mensagens-de-erro — 401 token inválido, 403 sem permissão,
 *    404, 422, 500, 503 (erros JSON:API: code, status, title, detail);
 *  · /docs/limite-de-requisicoes — 429, X-Rate-Limit-*; sandbox 20 req/10 s.
 * Hosts FIXOS por ambiente; nenhuma URL vem de fora. Produção exige liberação
 * explícita e conferência do destino; a homologação nunca acessa a conta real.
 */

export type ClicksignEnv = "sandbox" | "production";
export const CLICKSIGN_HOSTS: Record<ClicksignEnv, string> = {
  sandbox: "https://sandbox.clicksign.com",
  production: "https://app.clicksign.com",
};
/**
 * Origens dos links de download (presigned S3). A documentação diverge:
 * a página de limites cita `clicksign-content-sandbox`, o exemplo de upload
 * mostra `clicksign-sandbox-content`. Ambas aceitas no sandbox; nada além.
 */
export const DOWNLOAD_HOSTS: Record<ClicksignEnv, string[]> = {
  sandbox: ["clicksign-content-sandbox.s3.amazonaws.com", "clicksign-sandbox-content.s3.amazonaws.com"],
  production: ["clicksign-content-production.s3.amazonaws.com"],
};

/** Barreira aplicada também a cada chamada de worker e retomada. */
export function environmentAllowed(env: string): env is ClicksignEnv {
  return signatureEnvironmentAllowed(env);
}

export type ClicksignErrorClass = "AUTH" | "FORBIDDEN" | "NOT_FOUND" | "VALIDATION" | "RATE_LIMIT" | "UNAVAILABLE" | "AMBIGUOUS";
export class ClicksignError extends Error {
  constructor(public cls: ClicksignErrorClass, public status: number, public code: string, message: string, public retryAt?: number) {
    super(message);
  }
}

type Http = (url: string, init: RequestInit) => Promise<Response>;
let httpTeste: Http | null = null;
const http: Http = (u, i) => (httpTeste ?? fetch)(u, i);
export function setClicksignHttpForTests(h: Http | null) {
  if (process.env.NODE_ENV === "production" || !process.env.VITEST) throw new Error("Só na suíte de testes.");
  httpTeste = h;
}
export function clicksignHttp(): Http {
  return http;
}

export type ClicksignConn = { id: string; ownerId: string; environment: ClicksignEnv; token: string; publicId: string; accountKey: string | null };

const aadToken = (connectionId: string) => `clicksign:token:${connectionId}`;
const aadWebhook = (connectionId: string) => `clicksign:webhook:${connectionId}`;
export const sealToken = (connectionId: string, token: string) => seal(token, aadToken(connectionId));
export const sealWebhookSecret = (connectionId: string, secret: string) => seal(secret, aadWebhook(connectionId));

/** Conexão do dono no ambiente pedido, com o token aberto só em memória. */
export async function loadConnection(env: ClicksignEnv): Promise<ClicksignConn | null> {
  const c = await prisma.contractIntegrationConnection.findFirst({ where: { provider: `CLICKSIGN_${env.toUpperCase()}`, state: "ACTIVE" }, include: { secret: true } });
  if (!c?.secret?.accessTokenCipher || !c.publicId) return null;
  return { id: c.id, ownerId: c.ownerId, environment: env, token: abrir(c.secret.accessTokenCipher, aadToken(c.id)), publicId: c.publicId, accountKey: c.accountKey };
}

export function webhookSecretOf(connectionId: string, cipher: string): string {
  return abrir(cipher, aadWebhook(connectionId));
}

export type JsonApi = { data?: any; errors?: { code?: string; status?: string | number; title?: string; detail?: string }[] };

/** Uma chamada. Rede/timeout depois de enviar = AMBÍGUO (pode ter sido processada). */
export async function csRequest(conn: ClicksignConn, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; json: JsonApi; unreadable?: true }> {
  return request(conn, method, path, body, timeoutMs, false);
}

/** Única escrita permitida com novos envios suspensos: cancelar um documento existente.
 * O serviço de cancelamento conserva permissão humana, reserva durável e reconciliação. */
export async function csCancelDocument(conn: ClicksignConn, envelopeId: string, documentId: string) {
  if (![envelopeId, documentId].every((id) => /^[A-Za-z0-9_-]+$/.test(id))) {
    throw new ClicksignError("VALIDATION", 0, "PATH_NOT_ALLOWED", "Identificador inválido.");
  }
  return request(conn, "PATCH", `/api/v3/envelopes/${envelopeId}/documents/${documentId}`,
    { data: { id: documentId, type: "documents", attributes: { status: "canceled" } } }, 30_000, true);
}

async function request(conn: ClicksignConn, method: "GET" | "POST" | "PATCH" | "DELETE", path: string, body: unknown, timeoutMs: number, cancelOnly: boolean): Promise<{ status: number; json: JsonApi; unreadable?: true }> {
  const allowed = method === "GET" || cancelOnly ? signatureLifecycleAllowed(conn.environment) : environmentAllowed(conn.environment);
  if (!allowed) throw new ClicksignError("FORBIDDEN", 0, "ENVIRONMENT_DISABLED", "Ambiente de assinatura não autorizado nesta instalação.");
  if (!/^\/api\/v3\/[A-Za-z0-9/_\-?=&[\].%]+$/.test(path) || path.includes("..")) throw new ClicksignError("VALIDATION", 0, "PATH_NOT_ALLOWED", "Caminho fora da API v3.");
  let res: Response;
  try {
    res = await http(`${CLICKSIGN_HOSTS[conn.environment]}${path}`, {
      method,
      redirect: "manual",
      headers: { Authorization: conn.token, Accept: "application/vnd.api+json", "Content-Type": "application/vnd.api+json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    throw new ClicksignError("AMBIGUOUS", 0, "NETWORK_OR_TIMEOUT", "Sem resposta do Clicksign: o pedido pode ter sido processado.");
  }
  let json: JsonApi = {};
  let unreadable = false;
  try {
    json = (await res.json()) as JsonApi;
  } catch {
    json = {};
    unreadable = true;
  }
  // `unreadable`: 2xx com corpo que não é JSON. Quem precisa PROVAR algo pela resposta (ex.: ausência
  // de um cadastro) deve recusar; os demais consumidores seguem vendo `json: {}` como antes.
  if (res.ok) return unreadable ? { status: res.status, json, unreadable: true } : { status: res.status, json };
  const det = json.errors?.[0]?.detail?.slice(0, 200) ?? `HTTP ${res.status}`;
  if (res.status === 401) throw new ClicksignError("AUTH", 401, "CLICKSIGN_UNAUTHORIZED", "Token do Clicksign inválido ou expirado — reconecte em Integrações.");
  if (res.status === 403) throw new ClicksignError("FORBIDDEN", 403, "CLICKSIGN_FORBIDDEN", "O token não tem permissão para este recurso (plano/conta).");
  if (res.status === 404) throw new ClicksignError("NOT_FOUND", 404, "CLICKSIGN_NOT_FOUND", det);
  if (res.status === 429) {
    const reset = Number(res.headers.get("X-Rate-Limit-Reset"));
    throw new ClicksignError("RATE_LIMIT", 429, "CLICKSIGN_RATE_LIMIT", "Limite de requisições do Clicksign atingido.", Number.isFinite(reset) && reset > 0 ? reset * 1000 : undefined);
  }
  if (res.status === 400 || res.status === 422) throw new ClicksignError("VALIDATION", res.status, "CLICKSIGN_VALIDATION", det);
  if (res.status >= 500 && res.status !== 503) throw new ClicksignError("AMBIGUOUS", res.status, "CLICKSIGN_SERVER_ERROR", "Erro interno do Clicksign: o pedido pode ou não ter sido processado.");
  throw new ClicksignError("UNAVAILABLE", res.status, "CLICKSIGN_UNAVAILABLE", det);
}
