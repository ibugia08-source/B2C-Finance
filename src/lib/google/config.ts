import { secretBoxConfigured } from "@/lib/integrations/secret-box";

/**
 * CONFIGURAÇÃO DO GOOGLE (Etapa 3) — OAuth PRÓPRIO do Finance.
 * Nada aqui vem do conector Google deste chat: o acesso dele não vale para o
 * aplicativo. Guia de configuração: docs/contracts/ETAPA-3-GOOGLE.md.
 *
 * Permissões por FUNCIONALIDADE (autorização incremental: só se pede o que a
 * funcionalidade usa; `include_granted_scopes` soma às já concedidas):
 *  · identidade — openid + email: mostrar a conta conectada (sub estável);
 *  · forms — forms.body.readonly (ler perguntas) + forms.responses.readonly
 *    (ler respostas). Somente leitura; nada é alterado no formulário;
 *  · drive — drive.file (classificação "non-sensitive"): só arquivos/pastas
 *    que o Finance CRIOU ou que foram concedidos ao app. NÃO dá acesso ao
 *    acervo antigo nem garante acesso recursivo a uma pasta.
 * Escopos amplos de leitura do Drive (drive.readonly, drive.metadata.readonly)
 * são "restricted" (avaliação de segurança quando acessados por servidor, salvo
 * as exceções do Google: uso pessoal, teste, app interno) e NÃO são pedidos.
 * O acervo antigo entra pelo seletor oficial (Picker) com drive.file.
 */

export const GOOGLE_SCOPES = {
  openid: "openid",
  email: "email",
  formsBody: "https://www.googleapis.com/auth/forms.body.readonly",
  formsResponses: "https://www.googleapis.com/auth/forms.responses.readonly",
  driveFile: "https://www.googleapis.com/auth/drive.file",
} as const;

export const GOOGLE_FEATURES = {
  identity: { label: "Conta conectada", scopes: [GOOGLE_SCOPES.openid, GOOGLE_SCOPES.email] },
  forms: { label: "Google Forms (somente leitura)", scopes: [GOOGLE_SCOPES.formsBody, GOOGLE_SCOPES.formsResponses] },
  drive: { label: "Google Drive (arquivos do Finance)", scopes: [GOOGLE_SCOPES.driveFile] },
} as const;
export type GoogleFeature = keyof typeof GOOGLE_FEATURES;
export const REQUESTABLE_FEATURES: GoogleFeature[] = ["forms", "drive"];

/** Google devolve "email" às vezes como userinfo.email. */
const ALIAS: Record<string, string> = {
  "https://www.googleapis.com/auth/userinfo.email": GOOGLE_SCOPES.email,
};
export function normalizeScopes(scope: string | string[] | null | undefined): string[] {
  const list = Array.isArray(scope) ? scope : (scope ?? "").split(/\s+/);
  return [...new Set(list.filter(Boolean).map((s) => ALIAS[s] ?? s))].sort();
}

export function scopesFor(features: GoogleFeature[]): string[] {
  return normalizeScopes([...GOOGLE_FEATURES.identity.scopes, ...features.flatMap((f) => GOOGLE_FEATURES[f].scopes)]);
}

export function featureGranted(granted: string[], f: GoogleFeature): boolean {
  const g = new Set(normalizeScopes(granted));
  return GOOGLE_FEATURES[f].scopes.every((s) => g.has(s));
}

export type GoogleConfig = { clientId: string; clientSecret: string; redirectUri: string; pkce: boolean };

/**
 * Configuração ou o motivo de estar indisponível. Nenhum valor secreto sai
 * daqui para a tela — só a lista do que falta.
 */
export function googleConfig(env: Record<string, string | undefined> = process.env):
  | { ok: true; config: GoogleConfig }
  | { ok: false; missing: string[] } {
  const missing: string[] = [];
  const clientId = env.GOOGLE_OAUTH_CLIENT_ID?.trim();
  const clientSecret = env.GOOGLE_OAUTH_CLIENT_SECRET?.trim();
  const redirectUri = env.GOOGLE_OAUTH_REDIRECT_URI?.trim();
  if (!clientId) missing.push("GOOGLE_OAUTH_CLIENT_ID");
  if (!clientSecret) missing.push("GOOGLE_OAUTH_CLIENT_SECRET");
  if (!redirectUri) missing.push("GOOGLE_OAUTH_REDIRECT_URI");
  else if (!/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//.test(redirectUri)) missing.push("GOOGLE_OAUTH_REDIRECT_URI (https)");
  if (!secretBoxConfigured()) missing.push("CONTRACT_INTEGRATION_ENCRYPTION_KEY");
  if (missing.length) return { ok: false, missing };
  // PKCE (S256) ligado por padrão; GOOGLE_OAUTH_PKCE=0 desliga se o Google recusar para cliente web.
  return { ok: true, config: { clientId: clientId!, clientSecret: clientSecret!, redirectUri: redirectUri!, pkce: env.GOOGLE_OAUTH_PKCE !== "0" } };
}

export const GOOGLE_ENDPOINTS = {
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  revoke: "https://oauth2.googleapis.com/revoke",
  forms: "https://forms.googleapis.com/v1",
  drive: "https://www.googleapis.com/drive/v3",
  driveUpload: "https://www.googleapis.com/upload/drive/v3",
} as const;
