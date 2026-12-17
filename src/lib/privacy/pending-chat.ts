import { PRIVACY_POLICY } from "./policy";
const PREFIX = "b2c-chat-pendente:";
const TTL = PRIVACY_POLICY.periods.pendingChatHours * 3_600_000;
export type PendingChat = { clientMessageId: string; text: string; baseVersionId: string | null };
const keyFor = (userId: string, caseId: string) => `${PREFIX}v2:${encodeURIComponent(userId)}:${encodeURIComponent(caseId)}`;
function readEntry(userId: string, caseId: string, now: number) {
  try {
    const e = JSON.parse(sessionStorage.getItem(keyFor(userId, caseId)) ?? "null");
    const p = e?.payload;
    if (!e || e.userId !== userId || e.caseId !== caseId || !Number.isFinite(e.expiresAt) || e.expiresAt <= now || e.expiresAt > now + TTL || !p || typeof p.text !== "string" || typeof p.clientMessageId !== "string" || !p.clientMessageId || !(p.baseVersionId === null || typeof p.baseVersionId === "string")) return null;
    return e as { payload: PendingChat; expiresAt: number };
  } catch { return null; }
}
export function readPendingChat(userId: string | undefined, caseId: string, now = Date.now()): PendingChat | null {
  return userId ? readEntry(userId, caseId, now)?.payload ?? null : null;
}
export function savePendingChat(userId: string | undefined, caseId: string, payload: PendingChat, now = Date.now()): void {
  if (!userId) return;
  const previous = readEntry(userId, caseId, now);
  // Reenvio conserva o prazo original e a mesma chave idempotente.
  const expiresAt = previous?.payload.clientMessageId === payload.clientMessageId ? previous.expiresAt : now + TTL;
  try { sessionStorage.setItem(keyFor(userId, caseId), JSON.stringify({ userId, caseId, payload, expiresAt })); } catch { /* envio não depende do storage */ }
}
export function clearPendingChat(userId: string | undefined, caseId: string): void {
  if (!userId) return;
  try { sessionStorage.removeItem(keyFor(userId, caseId)); } catch { /* */ }
}
export function clearAllPendingChats(): void {
  try {
    const keys = Array.from({ length: sessionStorage.length }, (_, i) => sessionStorage.key(i)).filter((k): k is string => !!k?.startsWith(PREFIX));
    for (const key of keys) sessionStorage.removeItem(key);
  } catch { /* logout continua mesmo sem storage */ }
}
