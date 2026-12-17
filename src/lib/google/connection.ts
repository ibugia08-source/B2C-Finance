import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { needsReencrypt, open, seal, activeKeyId } from "@/lib/integrations/secret-box";
import {
  featureGranted,
  GOOGLE_ENDPOINTS,
  googleConfig,
  normalizeScopes,
  REQUESTABLE_FEATURES,
  scopesFor,
  type GoogleFeature,
} from "./config";
import { classifyGoogleResponse, GoogleError, googleHttp, networkError } from "./http";

/**
 * CONEXÃO GOOGLE DO FINANCE (Etapa 3).
 *
 *  · state: 32 bytes aleatórios, só o sha256 no banco; uso ÚNICO (consumo
 *    atômico), 10 minutos, preso ao usuário que iniciou E ao navegador
 *    (nonce em cookie httpOnly). PKCE S256 quando ligado;
 *  · tokens: cifrados (secret-box) em ContractIntegrationSecret, com AAD
 *    por conexão e finalidade. Nunca vão para log, auditoria, resposta de
 *    rota ou tela;
 *  · refresh recusado (invalid_grant/unauthorized_client) → NEEDS_RECONNECT. A partir daí
 *    nenhuma chamada tenta de novo sozinha (sem laço): só reconectar;
 *  · permissão faltando → INSUFFICIENT_SCOPE, com a funcionalidade afetada.
 */

export const OAUTH_COOKIE = "b2c_google_oauth";
export const OAUTH_STATE_TTL_SECONDS = 600;
const PROVIDER = "GOOGLE";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const aad = (connectionId: string, what: "refresh" | "access") => `conn:${connectionId}:${what}`;

export type ConnectionStatus = {
  configured: boolean;
  missingConfig: string[];
  state: "NOT_CONNECTED" | "ACTIVE" | "NEEDS_RECONNECT" | "INSUFFICIENT_SCOPE" | "DISCONNECTED";
  accountEmail: string | null;
  grantedScopes: string[];
  features: Record<GoogleFeature, boolean>;
  connectedAt: string | null;
  lastRefreshedAt: string | null;
  lastErrorCode: string | null;
};

/** Estado visível da conexão — sem nenhum segredo. */
export async function connectionStatus(): Promise<ConnectionStatus> {
  const cfg = googleConfig();
  const c = await prisma.contractIntegrationConnection.findFirst({
    where: { provider: PROVIDER },
    select: { state: true, accountEmail: true, grantedScopes: true, connectedAt: true, lastRefreshedAt: true, lastErrorCode: true },
  });
  const granted = c && c.state !== "DISCONNECTED" ? c.grantedScopes : [];
  return {
    configured: cfg.ok,
    missingConfig: cfg.ok ? [] : cfg.missing,
    state: c ? c.state : "NOT_CONNECTED",
    accountEmail: c?.accountEmail ?? null,
    grantedScopes: granted,
    features: { identity: featureGranted(granted, "identity"), forms: featureGranted(granted, "forms"), drive: featureGranted(granted, "drive") },
    connectedAt: c?.connectedAt?.toISOString() ?? null,
    lastRefreshedAt: c?.lastRefreshedAt?.toISOString() ?? null,
    lastErrorCode: c?.lastErrorCode ?? null,
  };
}

// ---------------------------------------------------------------------------
// Início do OAuth
// ---------------------------------------------------------------------------

export async function startGoogleAuthorization(p: {
  ownerId: string;
  userId: string;
  features: GoogleFeature[];
  now?: Date;
}): Promise<{ url: string; browserNonce: string }> {
  const cfg = googleConfig();
  if (!cfg.ok) throw new GoogleError("NOT_CONFIGURED", cfg.missing.join(","));
  const now = p.now ?? new Date();
  const features = [...new Set(p.features.filter((f) => REQUESTABLE_FEATURES.includes(f)))];
  if (features.length === 0) throw new GoogleError("BAD_REQUEST", "NO_FEATURE");
  const scopes = scopesFor(features);

  const state = randomBytes(32).toString("base64url");
  const browserNonce = randomBytes(32).toString("base64url");
  const verifier = randomBytes(48).toString("base64url");
  const stateHash = sha(state);

  // Faxina: states vencidos deste dono não servem para nada.
  await prisma.contractOAuthState.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 86_400_000) } } });
  await prisma.contractOAuthState.create({
    data: {
      ownerId: p.ownerId,
      userId: p.userId,
      stateHash,
      browserBindingHash: sha(browserNonce),
      codeVerifierCipher: seal(verifier, `oauth:${stateHash}`),
      requestedScopes: scopes,
      features,
      expiresAt: new Date(now.getTime() + OAUTH_STATE_TTL_SECONDS * 1000),
    },
  });

  const atual = await prisma.contractIntegrationConnection.findFirst({ where: { provider: PROVIDER }, select: { accountEmail: true } });
  const q = new URLSearchParams({
    client_id: cfg.config.clientId,
    redirect_uri: cfg.config.redirectUri,
    response_type: "code",
    scope: scopes.join(" "),
    access_type: "offline",
    include_granted_scopes: "true",
    // consent: garante refresh_token também na reconexão.
    prompt: "consent",
    state,
  });
  if (cfg.config.pkce) {
    q.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    q.set("code_challenge_method", "S256");
  }
  if (atual?.accountEmail) q.set("login_hint", atual.accountEmail);
  return { url: `${GOOGLE_ENDPOINTS.authorize}?${q}`, browserNonce };
}

// ---------------------------------------------------------------------------
// Retorno do OAuth
// ---------------------------------------------------------------------------

export type CallbackResult =
  | { ok: true; state: "ACTIVE" | "INSUFFICIENT_SCOPE"; missingFeatures: GoogleFeature[] }
  | { ok: false; code: "STATE_INVALID" | "STATE_BINDING" | "CONSENT_DENIED" | "OAUTH_ERROR" | "EXCHANGE_FAILED" | "NO_REFRESH_TOKEN" | "ID_TOKEN_INVALID" | "ACCOUNT_MISMATCH" | "NOT_CONFIGURED" | "PREVIOUS_ACCESS_REJECTED" | "PREVIOUS_ACCESS_UNVERIFIED" | "OAUTH_CONFIG_REJECTED" };

/** Erros de renovação que significam "este refresh token não vale (mais) para este cliente OAuth". */
const REFRESH_INVALIDO = new Set(["invalid_grant", "unauthorized_client"]);

/**
 * O refresh token do Google é emitido para UM cliente OAuth. Reaproveitar o anterior numa reconexão
 * (o Google pode não devolver um novo) só vale se ele renova com o cliente ATUAL — senão a conexão
 * ficaria ACTIVE e quebraria na primeira renovação (ex.: troca para o cliente separado de produção).
 */
async function conferirRefreshAnterior(cfg: { clientId: string; clientSecret: string }, refresh: string): Promise<"OK" | "REJECTED" | "UNVERIFIED" | "CONFIG"> {
  let res: Response;
  try {
    res = await googleHttp(GOOGLE_ENDPOINTS.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, refresh_token: refresh, grant_type: "refresh_token" }),
    });
  } catch {
    return "UNVERIFIED";
  }
  let corpo: any = null;
  try {
    corpo = await res.json();
  } catch {
    corpo = null;
  }
  if (res.ok) return corpo && typeof corpo.access_token === "string" && corpo.access_token ? "OK" : "UNVERIFIED";
  if (res.status >= 500 || res.status === 429) return "UNVERIFIED";
  return REFRESH_INVALIDO.has(String(corpo?.error ?? "")) ? "REJECTED" : "CONFIG";
}

function idTokenClaims(idToken: string | undefined, clientId: string, now: Date): { sub: string; email: string | null } | null {
  // Recebido DIRETO do endpoint de token do Google por HTTPS: confere emissor,
  // público e validade (a assinatura protege tokens que passam por terceiros).
  if (!idToken) return null;
  try {
    const c = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString("utf8"));
    const issOk = c.iss === "https://accounts.google.com" || c.iss === "accounts.google.com";
    if (!issOk || c.aud !== clientId || typeof c.sub !== "string" || !c.exp || c.exp * 1000 < now.getTime()) return null;
    return { sub: c.sub, email: c.email_verified === false ? null : typeof c.email === "string" ? c.email : null };
  } catch {
    return null;
  }
}

export async function completeGoogleAuthorization(p: {
  ownerId: string;
  userId: string;
  userEmail: string;
  params: URLSearchParams;
  browserNonce: string | undefined;
  now?: Date;
}): Promise<CallbackResult> {
  const now = p.now ?? new Date();
  const cfg = googleConfig();
  if (!cfg.ok) return { ok: false, code: "NOT_CONFIGURED" };
  const state = p.params.get("state");
  if (!state || state.length > 200) return { ok: false, code: "STATE_INVALID" };
  const stateHash = sha(state);

  // Consumo ATÔMICO: só uma chamada passa, dentro do prazo, do mesmo dono.
  const consumido = await prisma.contractOAuthState.updateMany({
    where: { stateHash, consumedAt: null, expiresAt: { gt: now } },
    data: { consumedAt: now },
  });
  if (consumido.count !== 1) return { ok: false, code: "STATE_INVALID" };
  const st = (await prisma.contractOAuthState.findFirst({ where: { stateHash } }))!;
  const nonceOk =
    !!p.browserNonce &&
    timingSafeEqual(Buffer.from(sha(p.browserNonce), "hex"), Buffer.from(st.browserBindingHash, "hex"));
  if (st.userId !== p.userId || !nonceOk) return { ok: false, code: "STATE_BINDING" };

  const actor = { origin: "UI" as const, actorId: p.userId, actorEmail: p.userEmail };
  const err = p.params.get("error");
  if (err) {
    // Consentimento negado não derruba nem altera uma conexão que já existia.
    return { ok: false, code: err === "access_denied" ? "CONSENT_DENIED" : "OAUTH_ERROR" };
  }
  const code = p.params.get("code");
  if (!code) return { ok: false, code: "OAUTH_ERROR" };

  const body = new URLSearchParams({
    code,
    client_id: cfg.config.clientId,
    client_secret: cfg.config.clientSecret,
    redirect_uri: cfg.config.redirectUri,
    grant_type: "authorization_code",
  });
  if (cfg.config.pkce) body.set("code_verifier", open(st.codeVerifierCipher, `oauth:${stateHash}`));
  let tok: any;
  try {
    const res = await googleHttp(GOOGLE_ENDPOINTS.token, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body });
    if (!res.ok) return { ok: false, code: "EXCHANGE_FAILED" };
    tok = await res.json();
  } catch {
    return { ok: false, code: "EXCHANGE_FAILED" };
  }
  const claims = idTokenClaims(tok.id_token, cfg.config.clientId, now);
  if (!claims || typeof tok.access_token !== "string") return { ok: false, code: "ID_TOKEN_INVALID" };

  const existente = await prisma.contractIntegrationConnection.findFirst({ where: { provider: PROVIDER }, include: { secret: true } });
  if (existente?.accountSubject && existente.accountSubject !== claims.sub && existente.state !== "DISCONNECTED") {
    // Trocar de conta quebraria formulários e pastas ligados à conta anterior.
    return { ok: false, code: "ACCOUNT_MISMATCH" };
  }
  const refresh: string | null = typeof tok.refresh_token === "string" ? tok.refresh_token : null;
  const refreshAnterior =
    existente?.secret?.refreshTokenCipher && existente.state !== "DISCONNECTED" ? open(existente.secret.refreshTokenCipher, aad(existente.id, "refresh")) : null;
  if (!refresh && !refreshAnterior) return { ok: false, code: "NO_REFRESH_TOKEN" };
  if (!refresh) {
    // Sem refresh novo: o anterior só é reaproveitado se renovar com o cliente atual. Nada é gravado antes.
    const conferido = await conferirRefreshAnterior(cfg.config, refreshAnterior!);
    if (conferido === "REJECTED") return { ok: false, code: "PREVIOUS_ACCESS_REJECTED" };
    if (conferido === "UNVERIFIED") return { ok: false, code: "PREVIOUS_ACCESS_UNVERIFIED" };
    if (conferido === "CONFIG") return { ok: false, code: "OAUTH_CONFIG_REJECTED" };
  }

  const granted = normalizeScopes(tok.scope);
  const missingFeatures = (st.features as GoogleFeature[]).filter((f) => !featureGranted(granted, f));
  const estado = missingFeatures.length ? ("INSUFFICIENT_SCOPE" as const) : ("ACTIVE" as const);
  const expira = new Date(now.getTime() + Math.max(60, Number(tok.expires_in) || 3600) * 1000);

  await prisma.$transaction(async (tx) => {
    const conn = existente
      ? await tx.contractIntegrationConnection.update({
          where: { id: existente.id },
          data: {
            state: estado, accountEmail: claims.email, accountSubject: claims.sub, grantedScopes: granted,
            accessTokenExpiresAt: expira, connectedById: p.userId, connectedAt: now, lastRefreshedAt: now,
            lastErrorCode: missingFeatures.length ? `MISSING_SCOPE:${missingFeatures.join(",")}` : null, lastErrorAt: missingFeatures.length ? now : null, disconnectedAt: null,
          },
        })
      : await tx.contractIntegrationConnection.create({
          data: {
            ownerId: p.ownerId, provider: PROVIDER, state: estado, accountEmail: claims.email, accountSubject: claims.sub,
            grantedScopes: granted, accessTokenExpiresAt: expira, connectedById: p.userId, connectedAt: now, lastRefreshedAt: now,
            lastErrorCode: missingFeatures.length ? `MISSING_SCOPE:${missingFeatures.join(",")}` : null, lastErrorAt: missingFeatures.length ? now : null,
          },
        });
    const segredo = {
      refreshTokenCipher: seal(refresh ?? refreshAnterior!, aad(conn.id, "refresh")),
      accessTokenCipher: seal(tok.access_token, aad(conn.id, "access")),
      keyId: activeKeyId(),
    };
    await tx.contractIntegrationSecret.upsert({
      where: { connectionId: conn.id },
      create: { ownerId: p.ownerId, connectionId: conn.id, ...segredo },
      update: segredo,
    });
    await auditUpdate(tx as any, "ContractIntegrationConnection", conn.id, { state: existente?.state ?? null, scopes: existente?.grantedScopes.join(" ") ?? null }, { state: estado, scopes: granted.join(" ") }, { ...actor, reason: "GOOGLE_CONNECTED" });
  });
  return { ok: true, state: estado, missingFeatures };
}

// ---------------------------------------------------------------------------
// Token de acesso (com renovação) e chamadas autenticadas
// ---------------------------------------------------------------------------

async function marcar(connectionId: string, state: "NEEDS_RECONNECT" | "INSUFFICIENT_SCOPE", code: string) {
  const antes = await prisma.contractIntegrationConnection.findFirst({ where: { id: connectionId }, select: { state: true } });
  await prisma.contractIntegrationConnection.updateMany({ where: { id: connectionId }, data: { state, lastErrorCode: code, lastErrorAt: new Date() } });
  if (antes && antes.state !== state) {
    await auditUpdate(prisma as any, "ContractIntegrationConnection", connectionId, { state: antes.state }, { state }, { origin: "JOB", reason: code });
  }
}

/** Token de acesso válido para o dono atual. Nunca sai do servidor. */
async function accessToken(opts: { force?: boolean; feature?: GoogleFeature } = {}): Promise<{ token: string; connectionId: string }> {
  const cfg = googleConfig();
  if (!cfg.ok) throw new GoogleError("NOT_CONFIGURED", cfg.missing.join(","));
  const c = await prisma.contractIntegrationConnection.findFirst({ where: { provider: PROVIDER }, include: { secret: true } });
  if (!c || c.state === "DISCONNECTED" || !c.secret?.refreshTokenCipher) throw new GoogleError("AUTH", "NOT_CONNECTED");
  // Sem laço: depois de um refresh recusado, só a reconexão destrava.
  if (c.state === "NEEDS_RECONNECT") throw new GoogleError("AUTH", c.lastErrorCode ?? "NEEDS_RECONNECT");
  if (opts.feature && !featureGranted(c.grantedScopes, opts.feature)) throw new GoogleError("INSUFFICIENT_SCOPE", `MISSING_SCOPE:${opts.feature}`);

  const now = Date.now();
  if (!opts.force && c.secret.accessTokenCipher && c.accessTokenExpiresAt && c.accessTokenExpiresAt.getTime() - now > 60_000) {
    return { token: open(c.secret.accessTokenCipher, aad(c.id, "access")), connectionId: c.id };
  }
  const refresh = open(c.secret.refreshTokenCipher, aad(c.id, "refresh"));
  let res: Response;
  try {
    res = await googleHttp(GOOGLE_ENDPOINTS.token, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ client_id: cfg.config.clientId, client_secret: cfg.config.clientSecret, refresh_token: refresh, grant_type: "refresh_token" }),
    });
  } catch (e) {
    throw networkError(e);
  }
  if (!res.ok) {
    let erro = "";
    try {
      erro = String(((await res.json()) as any)?.error ?? "");
    } catch {
      /* ignore */
    }
    // unauthorized_client: refresh de OUTRO cliente OAuth (ex.: cliente trocado sem reconectar) — mesma saída.
    if (REFRESH_INVALIDO.has(erro)) {
      await marcar(c.id, "NEEDS_RECONNECT", "TOKEN_REVOKED_OR_EXPIRED");
      throw new GoogleError("AUTH", "TOKEN_REVOKED_OR_EXPIRED", 400);
    }
    if (res.status >= 500 || res.status === 429) throw new GoogleError("TRANSIENT", `REFRESH_HTTP_${res.status}`, res.status);
    throw new GoogleError("AUTH", erro ? `REFRESH_${erro}`.slice(0, 60) : `REFRESH_HTTP_${res.status}`, res.status);
  }
  const tok: any = await res.json();
  const granted = tok.scope ? normalizeScopes(tok.scope) : c.grantedScopes;
  const data: any = {
    accessTokenExpiresAt: new Date(now + Math.max(60, Number(tok.expires_in) || 3600) * 1000),
    lastRefreshedAt: new Date(now),
    grantedScopes: granted,
  };
  await prisma.$transaction(async (tx) => {
    await tx.contractIntegrationConnection.update({ where: { id: c.id }, data });
    await tx.contractIntegrationSecret.update({
      where: { connectionId: c.id },
      data: {
        accessTokenCipher: seal(tok.access_token, aad(c.id, "access")),
        // Rotação da chave: re-cifra o refresh token com a chave atual.
        ...(needsReencrypt(c.secret!.refreshTokenCipher!) ? { refreshTokenCipher: seal(refresh, aad(c.id, "refresh")) } : {}),
        keyId: activeKeyId(),
      },
    });
  });
  return { token: tok.access_token, connectionId: c.id };
}

/**
 * Chamada autenticada ao Google. 401 → renova uma vez e repete (o pedido não
 * foi processado); 403 de permissão → INSUFFICIENT_SCOPE na conexão.
 */
export async function googleFetch(url: string, init: RequestInit & { feature: GoogleFeature }): Promise<Response> {
  const { feature, ...req } = init;
  let { token, connectionId } = await accessToken({ feature });
  for (let tentativa = 0; tentativa < 2; tentativa++) {
    let res: Response;
    try {
      res = await googleHttp(url, { ...req, headers: { ...(req.headers as Record<string, string>), authorization: `Bearer ${token}` } });
    } catch (e) {
      throw networkError(e);
    }
    if (res.ok) return res;
    const erro = await classifyGoogleResponse(res);
    if (erro.kind === "AUTH" && tentativa === 0) {
      ({ token, connectionId } = await accessToken({ force: true, feature }));
      continue;
    }
    if (erro.kind === "AUTH") await marcar(connectionId, "NEEDS_RECONNECT", "ACCESS_REJECTED");
    if (erro.kind === "INSUFFICIENT_SCOPE") await marcar(connectionId, "INSUFFICIENT_SCOPE", `MISSING_SCOPE:${feature}`);
    throw erro;
  }
  throw new GoogleError("AUTH", "ACCESS_REJECTED");
}

// ---------------------------------------------------------------------------
// Desconexão
// ---------------------------------------------------------------------------

/**
 * Revoga no Google (melhor esforço) e APAGA os tokens locais. Se o Google não
 * confirmar a revogação, os tokens locais somem mesmo assim e a tela avisa
 * para revogar em myaccount.google.com/permissions.
 */
export async function disconnectGoogle(actor: { userId: string; email: string }): Promise<{ ok: true; revokedAtGoogle: boolean } | { ok: false; error: string }> {
  const c = await prisma.contractIntegrationConnection.findFirst({ where: { provider: PROVIDER }, include: { secret: true } });
  if (!c || c.state === "DISCONNECTED") return { ok: false, error: "Nenhuma conta Google conectada." };
  let revogado = false;
  if (c.secret?.refreshTokenCipher) {
    try {
      const token = open(c.secret.refreshTokenCipher, aad(c.id, "refresh"));
      const res = await googleHttp(GOOGLE_ENDPOINTS.revoke, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token }),
      });
      // 400 invalid_token = já revogado no Google: o efeito desejado existe.
      revogado = res.ok || res.status === 400;
    } catch {
      revogado = false;
    }
  }
  await prisma.$transaction(async (tx) => {
    await tx.contractIntegrationSecret.deleteMany({ where: { connectionId: c.id } });
    await tx.contractIntegrationConnection.update({
      where: { id: c.id },
      data: { state: "DISCONNECTED", disconnectedAt: new Date(), accessTokenExpiresAt: null, grantedScopes: [], lastErrorCode: revogado ? null : "REVOKE_NOT_CONFIRMED" },
    });
    await auditUpdate(tx as any, "ContractIntegrationConnection", c.id, { state: c.state }, { state: "DISCONNECTED" }, {
      origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: revogado ? "GOOGLE_DISCONNECTED" : "GOOGLE_DISCONNECTED_REVOKE_NOT_CONFIRMED",
    });
  });
  return { ok: true, revokedAtGoogle: revogado };
}

/** Conexões pausadas (para o tick): pedem ação humana. */
export async function pausedConnectionCount(ownerId: string): Promise<number> {
  return prisma.contractIntegrationConnection.count({ where: { ownerId, state: { in: ["NEEDS_RECONNECT", "INSUFFICIENT_SCOPE"] } } });
}
