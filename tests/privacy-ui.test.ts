import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { installMiniDom, all, byText, click, toggle, type MiniElement } from "./support/mini-dom";
import { preferencesAllowed, setPreference, getPreference, clearPreferences } from "@/lib/privacy/browser-preferences";
import { readPendingChat, savePendingChat } from "@/lib/privacy/pending-chat";
installMiniDom();
let React: typeof import("react"), DOM: typeof import("react-dom/client"), Controls: typeof import("@/components/browser-privacy-controls").BrowserPrivacyControls, Session: typeof import("@/components/privacy-session").PrivacySession;
let root: ReturnType<typeof DOM.createRoot> | null = null, el: MiniElement;
const act = async (f: () => unknown) => (React as any).act(async () => { await f(); });
beforeAll(async () => { React = await import("react"); DOM = await import("react-dom/client"); ({ BrowserPrivacyControls: Controls } = await import("@/components/browser-privacy-controls")); ({ PrivacySession: Session } = await import("@/components/privacy-session")); });
function storage() { const d = new Map<string, string>(); return { get length() { return d.size; }, key: (i: number) => [...d.keys()][i] ?? null, getItem: (k: string) => d.get(k) ?? null, setItem: (k: string, v: string) => { d.set(k, v); }, removeItem: (k: string) => { d.delete(k); } }; }
async function mount(child: any) {
  vi.stubGlobal("localStorage", storage()); vi.stubGlobal("sessionStorage", storage()); clearPreferences();
  el = document.createElement("div") as any; document.body.appendChild(el as any); root = DOM.createRoot(el as any);
  await act(() => root!.render(child));
}
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; vi.unstubAllGlobals(); });
it("pessoa habilita persistência opcional, limpa e revoga pela tela", async () => {
  await mount(React.createElement(Controls)); expect(preferencesAllowed()).toBe(false);
  const input = all(el, (e) => e.localName === "input")[0];
  await act(() => toggle(input)); expect(preferencesAllowed()).toBe(true); expect(el.textContent).toContain("180 dias");
  setPreference("theme", "dark"); await act(() => click(byText(el, "button", /^Limpar preferências salvas$/)!)); expect(getPreference("theme")).toBeNull();
  await act(() => toggle(input)); expect(preferencesAllowed()).toBe(false); expect(el.textContent).toContain("Preferências salvas removidas");
});
it("troca de conta e logout removem somente mensagens pendentes da aba", async () => {
  await mount(React.createElement(Session, { userId: "u1" }));
  const p = { text: "Fixture", clientMessageId: "id-fixo", baseVersionId: "v1" }; savePendingChat("u1", "c1", p);
  await act(() => root!.render(React.createElement(Session, { userId: "u1" }))); expect(readPendingChat("u1", "c1")).toEqual(p);
  await act(() => root!.render(React.createElement(Session, { userId: "u2" }))); expect(readPendingChat("u1", "c1")).toBeNull();
  savePendingChat("u2", "c1", p); await act(() => root!.render(React.createElement(Session, { userId: null }))); expect(readPendingChat("u2", "c1")).toBeNull();
});
