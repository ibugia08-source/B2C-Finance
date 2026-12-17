import { beforeAll, afterEach, it, expect, vi } from "vitest";
import { installMiniDom, all, byText, click, type, type MiniElement } from "./support/mini-dom";
import { backTarget, recordVisit, internalLocation, parentLocation } from "@/lib/navigation/back-navigation";
installMiniDom();
const nav = vi.hoisted(() => ({ path: "/dashboard", query: "", replace: vi.fn() }));
vi.mock("next/navigation", () => ({ usePathname: () => nav.path, useSearchParams: () => new URLSearchParams(nav.query), useRouter: () => nav }));
let React: typeof import("react"), DOM: typeof import("react-dom/client"), Back: typeof import("@/components/global-back-button").GlobalBackButton, Editor: typeof import("@/app/contratos/dossies/[caseId]/editable-document").EditableDocument;
let root: ReturnType<typeof DOM.createRoot> | null = null, el: MiniElement;
const listeners = new Map<string, Set<EventListener>>();
const act = async (fn: () => unknown) => (React as any).act(async () => { await fn(); });
beforeAll(async () => { React = await import("react"); DOM = await import("react-dom/client"); ({ GlobalBackButton: Back } = await import("@/components/global-back-button")); ({ EditableDocument: Editor } = await import("@/app/contratos/dossies/[caseId]/editable-document")); });
async function mount(extra?: any) {
  const win = { ...window, addEventListener: (k: string, f: EventListener) => { if (!listeners.has(k)) listeners.set(k, new Set()); listeners.get(k)!.add(f); }, removeEventListener: (k: string, f: EventListener) => listeners.get(k)?.delete(f), dispatchEvent: (e: Event) => { listeners.get(e.type)?.forEach((f) => f(e)); return !e.defaultPrevented; } };
  vi.stubGlobal("window", win); el = document.createElement("div") as any; document.body.appendChild(el as any); root = DOM.createRoot(el as any);
  await act(() => root!.render(React.createElement(React.Fragment, null, React.createElement(Back), extra)));
}
async function route(path: string, query = "") { nav.path = path; nav.query = query; await act(() => root!.render(React.createElement(Back))); }
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; listeners.clear(); nav.replace.mockReset(); nav.path = "/dashboard"; nav.query = ""; vi.unstubAllGlobals(); });
it.each(["https://outside.invalid", "//outside.invalid", "/\\outside.invalid", "/api/secret", "/login", "/f/cliente", "/relatorios/clientes/pdf"])("não guarda nem retorna para destino externo/público/exportação: %s", (v) => expect(internalLocation(v)).toBeNull());
it("mantém filtros, acompanha ida e volta e limita o histórico em memória", () => {
  let t = recordVisit([], "/contratos?busca=teste"); t = recordVisit(t, "/contratos/respostas"); t = recordVisit(t, "/contratos/respostas/r1");
  expect(backTarget(t, "/contratos/respostas/r1")).toBe("/contratos/respostas");
  t = recordVisit(t, "/contratos/respostas"); expect(backTarget(t, "/contratos/respostas")).toBe("/contratos?busca=teste");
  for (let i = 0; i < 60; i++) t = recordVisit(t, `/clientes?pagina=${i}`); expect(t).toHaveLength(40);
});
it.each([["/contratos/dossies/c1", "/contratos"], ["/contratos/respostas/r1", "/contratos/respostas"], ["/contratos/m1/gerar", "/contratos/m1"], ["/clientes/c1/contratos", "/clientes/c1"], ["/configuracoes/integracoes/google", "/configuracoes/integracoes"], ["/relatorios/clientes", "/relatorios"], ["/receitas", "/dashboard"]])("entrada direta em %s volta para %s", (p, target) => expect(parentLocation(p)).toBe(target));
it("um botão em navegação entre áreas volta à tela interna anterior com os filtros", async () => {
  await mount(); expect(byText(el, "button", /^Voltar$/)!.hasAttribute("disabled")).toBe(true);
  await route("/clientes", "pagina=2"); await route("/contratos"); await route("/configuracoes/integracoes/google");
  await act(() => click(byText(el, "button", /^Voltar$/)!)); expect(nav.replace).toHaveBeenLastCalledWith("/contratos", { scroll: true });
  await route("/contratos"); await act(() => click(byText(el, "button", /^Voltar$/)!)); expect(nav.replace).toHaveBeenLastCalledWith("/clientes?pagina=2", { scroll: true });
});
it("entrada direta tem retorno útil e clique repetido não repete navegação", async () => {
  nav.path = "/contratos/dossies/c1"; await mount(); const b = byText(el, "button", /^Voltar$/)!;
  await act(() => { click(b); click(b); }); expect(nav.replace).toHaveBeenCalledTimes(1); expect(nav.replace).toHaveBeenCalledWith("/contratos", { scroll: true });
});
it("detalhes de pessoas e rotina retornam à área da plataforma", () => {
  expect(parentLocation("/pessoas/p1")).toBe("/pessoas");
  expect(parentLocation("/rotina/semana")).toBe("/rotina");
  expect(parentLocation("/fechamento/fotografia")).toBe("/fechamento");
});
it("ajuste no documento não salvo impede Voltar e mantém o rascunho", async () => {
  nav.path = "/contratos/dossies/c1";
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ versionId: "v1", caseId: "c1", pdfHash: "a".repeat(64), docxHash: "b".repeat(64), pages: [{ page: 1, width: 600, height: 800, boxes: [{ location: "corpo §1", text: "Texto original", x: 50, y: 50, width: 120, height: 15 }] }], targets: [{ location: "corpo §1", text: "Texto original", label: "Texto" }] })));
  await mount(React.createElement(Editor, { versionId: "v1", caseId: "c1", src: "/pdf", title: "Contrato", downloadUrl: null }));
  await act(() => click(all(el, (e) => e.getAttribute("aria-label") === "Editar trecho: Texto original")[0]));
  await act(() => type(all(el, (e) => e.localName === "textarea")[0], "Meu texto ainda não salvo"));
  await act(() => click(byText(el, "button", /^Voltar$/)!)); expect(nav.replace).not.toHaveBeenCalled(); expect(el.textContent).toContain("Salve ou cancele"); expect(all(el, (e) => e.localName === "textarea")[0].value).toBe("Meu texto ainda não salvo");
  await act(() => click(byText(el, "button", /^Cancelar$/)!)); await act(() => click(byText(el, "button", /^Voltar$/)!)); expect(nav.replace).toHaveBeenCalledTimes(1);
});
