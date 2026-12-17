/**
 * Configuração do worker de renderização (Etapa 4). Sem ela, a renderização
 * fica INDISPONÍVEL com mensagem clara — nunca cai num serviço público.
 *
 *  CONTRACT_RENDER_URL              base do worker privado (https, ou http://localhost em dev)
 *  CONTRACT_RENDER_TOKEN            Bearer que o Finance usa no worker (≥ 32)
 *  CONTRACT_RENDER_CALLBACK_SECRET  HMAC dos callbacks do worker (≥ 32)
 *  CONTRACT_RENDER_CALLBACK_ID      segmento opaco da URL do callback (≥ 16)
 */
export type RenderConfig = { url: string; token: string; callbackSecret: string; callbackId: string };

export function renderConfig(env: Record<string, string | undefined> = process.env): { ok: true; config: RenderConfig } | { ok: false; missing: string[] } {
  const url = env.CONTRACT_RENDER_URL?.trim().replace(/\/$/, "");
  const token = env.CONTRACT_RENDER_TOKEN?.trim();
  const callbackSecret = env.CONTRACT_RENDER_CALLBACK_SECRET?.trim();
  const callbackId = env.CONTRACT_RENDER_CALLBACK_ID?.trim();
  const missing: string[] = [];
  if (!url || !/^https:\/\/|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(url)) missing.push("CONTRACT_RENDER_URL");
  if (!token || token.length < 32) missing.push("CONTRACT_RENDER_TOKEN");
  if (!callbackSecret || callbackSecret.length < 32) missing.push("CONTRACT_RENDER_CALLBACK_SECRET");
  if (!callbackId || !/^[A-Za-z0-9_-]{16,80}$/.test(callbackId)) missing.push("CONTRACT_RENDER_CALLBACK_ID");
  return missing.length ? { ok: false, missing } : { ok: true, config: { url: url!, token: token!, callbackSecret: callbackSecret!, callbackId: callbackId! } };
}

export function renderConfigured(): boolean {
  return renderConfig().ok;
}
