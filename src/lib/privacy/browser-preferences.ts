import { PRIVACY_POLICY } from "./policy";

export const PREFERENCE_KEYS = ["theme", "clientes:columns:v2", "b2c:clientes:agrupar", "b2c:cobrancas:saude", "b2c-drp-recent"] as const;
export const PREFERENCE_CHOICE_KEY = "b2c:preferencias:escolha:v1";
export const PREFERENCE_TTL = PRIVACY_POLICY.periods.browserPreferenceDays * 86_400_000;
type Entry = { value: string; expiresAt: number };
const memory = new Map<string, Entry>();
function validEntry(raw: string | null, now: number): Entry | null {
  try {
    const e = JSON.parse(raw ?? "null");
    return e && typeof e.value === "string" && Number.isFinite(e.expiresAt) && e.expiresAt > now && e.expiresAt <= now + PREFERENCE_TTL ? e : null;
  } catch { return null; }
}
export function preferencesAllowed(now = Date.now()): boolean {
  try { return validEntry(localStorage.getItem(PREFERENCE_CHOICE_KEY), now)?.value === "yes"; } catch { return false; }
}
export function getPreference(key: string, now = Date.now()): string | null {
  if (!(PREFERENCE_KEYS as readonly string[]).includes(key)) return null;
  // Memória permite usar a opção durante esta navegação sem persistência opcional.
  const current = memory.get(key);
  if (current && current.expiresAt > now && current.expiresAt <= now + PREFERENCE_TTL) return current.value;
  try { return preferencesAllowed(now) ? validEntry(localStorage.getItem(key), now)?.value ?? null : null; } catch { return null; }
}
export function setPreference(key: string, value: string, now = Date.now()): void {
  if (!(PREFERENCE_KEYS as readonly string[]).includes(key)) return;
  memory.set(key, { value, expiresAt: now + PREFERENCE_TTL });
  if (!preferencesAllowed(now)) return;
  try { localStorage.setItem(key, JSON.stringify({ value, expiresAt: now + PREFERENCE_TTL })); } catch { /* continua em memória */ }
}
/** Só chamado por gesto explícito. Não toca em cookies, contratos, sessão ou outros aplicativos. */
export function clearPreferences(): void {
  memory.clear();
  for (const key of PREFERENCE_KEYS) { try { localStorage.removeItem(key); } catch { /* navegador indisponível */ } }
}
export function choosePreferencePersistence(enabled: boolean, now = Date.now()): boolean {
  try {
    localStorage.setItem(PREFERENCE_CHOICE_KEY, JSON.stringify({ value: enabled ? "yes" : "no", expiresAt: now + PREFERENCE_TTL }));
    if (!enabled) clearPreferences();
    return true;
  } catch { return false; }
}
/** Mesmo formato/limite do leitor, executado antes da pintura. Não modifica armazenamento. */
export const THEME_BOOTSTRAP = `(function(){var t='system';try{var n=Date.now(),read=function(k){var e=JSON.parse(localStorage.getItem(k)||'null');return e&&typeof e.value==='string'&&Number.isFinite(e.expiresAt)&&e.expiresAt>n&&e.expiresAt<=n+${PREFERENCE_TTL}?e.value:null;};if(read('${PREFERENCE_CHOICE_KEY}')==='yes')t=read('theme')||'system';}catch(e){}var d=t==='dark'||(t==='system'&&window.matchMedia('(prefers-color-scheme: dark)').matches);document.documentElement.classList.toggle('dark',d);document.documentElement.removeAttribute('data-accent');})();`;
