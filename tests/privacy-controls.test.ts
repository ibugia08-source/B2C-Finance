import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runInNewContext } from "node:vm";
import { PRIVACY_POLICY, retentionReview, type RetentionInput } from "@/lib/privacy/policy";
import { choosePreferencePersistence, clearPreferences, getPreference, setPreference, preferencesAllowed, PREFERENCE_TTL, THEME_BOOTSTRAP } from "@/lib/privacy/browser-preferences";
import { savePendingChat, readPendingChat, clearAllPendingChats } from "@/lib/privacy/pending-chat";
function storage() { const data = new Map<string, string>(); return { data, get length() { return data.size; }, key: (i: number) => [...data.keys()][i] ?? null, getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => { data.set(k, v); }, removeItem: (k: string) => { data.delete(k); } }; }
const now = Date.UTC(2026, 9, 29);
let local: ReturnType<typeof storage>, session: ReturnType<typeof storage>;
beforeEach(() => { local = storage(); session = storage(); vi.stubGlobal("localStorage", local); vi.stubGlobal("sessionStorage", session); clearPreferences(); });
afterEach(() => { vi.unstubAllGlobals(); });
describe("preferências opcionais", () => {
  it("usa memória sem gravar até escolha explícita; ignora valor legado sem consentimento", () => {
    local.setItem("theme", "dark"); expect(getPreference("theme", now)).toBeNull();
    setPreference("theme", "light", now); expect(getPreference("theme", now)).toBe("light"); expect(local.getItem("theme")).toBe("dark");
  });
  it("expira em 180 dias sem renovar o prazo nas leituras", () => {
    choosePreferencePersistence(true, now); setPreference("theme", "dark", now);
    const raw = local.getItem("theme"); expect(getPreference("theme", now + 100)).toBe("dark"); expect(local.getItem("theme")).toBe(raw);
    expect(getPreference("theme", now + PREFERENCE_TTL)).toBeNull(); expect(preferencesAllowed(now + PREFERENCE_TTL)).toBe(false);
  });
  it("recusa remove só preferências conhecidas, não outros dados", () => {
    local.setItem("other", "preservar"); choosePreferencePersistence(true, now); setPreference("theme", "dark", now);
    choosePreferencePersistence(false, now); expect(getPreference("theme", now)).toBeNull(); expect(local.getItem("other")).toBe("preservar");
    setPreference("token", "never", now); expect(local.getItem("token")).toBeNull();
  });
  it("continua utilizável quando storage está bloqueado", () => {
    vi.stubGlobal("localStorage", { getItem: () => { throw Error(); }, setItem: () => { throw Error(); } });
    expect(choosePreferencePersistence(true, now)).toBe(false); setPreference("theme", "dark", now); expect(getPreference("theme", now)).toBe("dark");
  });
  it.each([0, PREFERENCE_TTL])("bootstrap e leitor concordam após %s ms", (delta) => {
    choosePreferencePersistence(true, now); setPreference("theme", "dark", now); const toggle = vi.fn();
    runInNewContext(THEME_BOOTSTRAP, { localStorage: local, Date: { now: () => now + delta }, window: { matchMedia: () => ({ matches: false }) }, document: { documentElement: { classList: { toggle }, removeAttribute: vi.fn() } } });
    expect(toggle).toHaveBeenCalledWith("dark", getPreference("theme", now + delta) === "dark");
  });
});
describe("mensagem pendente", () => {
  const p = { clientMessageId: "same-id", text: "Ajuste fictício", baseVersionId: "v1" };
  it("separa contas/dossiês e ignora registros antigos sem dono", () => {
    session.setItem("b2c-chat-pendente:c1", JSON.stringify(p)); expect(readPendingChat("u1", "c1", now)).toBeNull();
    savePendingChat("u1", "c1", p, now); expect(readPendingChat("u1", "c1", now)).toEqual(p);
    expect(readPendingChat("u2", "c1", now)).toBeNull(); expect(readPendingChat("u1", "c2", now)).toBeNull();
  });
  it("reenvio conserva id/prazo; em 24h não retorna pedido para repetir", () => {
    savePendingChat("u1", "c1", p, now); savePendingChat("u1", "c1", p, now + 3600_000);
    expect(readPendingChat("u1", "c1", now + 23 * 3600_000)?.clientMessageId).toBe("same-id");
    expect(readPendingChat("u1", "c1", now + 24 * 3600_000)).toBeNull();
  });
  it("logout limpa apenas mensagens locais", () => {
    savePendingChat("u1", "c1", p, now); session.setItem("other", "keep"); clearAllPendingChats();
    expect(readPendingChat("u1", "c1", now)).toBeNull(); expect(session.getItem("other")).toBe("keep");
  });
});
describe("retenção sem exclusão", () => {
  const base: RetentionInput = { category: "DRAFT", startsAt: new Date("2020-01-01Z"), signed: false, hasApproval: false, hasEnvelope: false, legalHold: false, relationshipsVerified: true };
  it.each(["signed", "hasApproval", "hasEnvelope"] as const)("protege %s mesmo após décadas", (flag) => {
    expect(retentionReview({ ...base, [flag]: true }, new Date("2060-01-01Z"))).toEqual({ status: "PROTECTED_CONTRACT_HISTORY", reviewAt: null, canDelete: false });
  });
  it("exige inventário/data confiável e respeita disputa", () => {
    expect(retentionReview({ ...base, relationshipsVerified: false }).status).toBe("INVENTORY_REQUIRED");
    expect(retentionReview({ ...base, startsAt: null }).status).toBe("START_DATE_REQUIRED");
    expect(retentionReview({ ...base, legalHold: true }).status).toBe("LEGAL_HOLD");
  });
  it("mês civil respeita fim do mês e nunca permite apagar", () => {
    expect(retentionReview({ ...base, category: "FORM", startsAt: new Date("2026-08-31T00:00:00Z") }, new Date("2027-03-01Z")).reviewAt?.toISOString()).toBe("2027-02-28T00:00:00.000Z");
    expect(retentionReview(base).canDelete).toBe(false); expect(PRIVACY_POLICY.deletionEnabled).toBe(false);
  });
});
