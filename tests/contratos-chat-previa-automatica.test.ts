import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byText, click, type, MiniElement } from "./support/mini-dom";
installMiniDom();
Object.assign(MiniElement.prototype, { scrollIntoView() {} });
const nav = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
let React: typeof import("react"), ReactDOM: typeof import("react-dom/client"), Chat: typeof import("@/app/contratos/dossies/[caseId]/dossier-chat").DossierChat;
let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
let el: MiniElement;
beforeAll(async () => { React = await import("react"); ReactDOM = await import("react-dom/client"); ({ DossierChat: Chat } = await import("@/app/contratos/dossies/[caseId]/dossier-chat")); });
const act = async (fn: () => unknown) => (React as any).act(async () => { await fn(); });
const msg = (over: any = {}) => ({ id: "edit1", role: "USER", intent: "EDIT", content: "Altere o vencimento", state: "QUEUED", baseVersionId: "v1", resultVersionId: null, createdAt: "2026-10-27T10:00:00Z", questions: [], ...over });
const applied = (over: any = {}) => msg({ state: "APPLIED", resultVersionId: "v2", ...over });
const response = (messages = [applied()], currentVersionId = "v2") => Response.json({ data: { messages, currentVersionId } });
const props = (over: any = {}) => ({ caseId: "case1", openVersionId: "v1", currentVersionId: "v1", initial: [msg()], canEdit: true, followEdits: true, ...over });
async function mount(over: any = {}) {
  vi.useFakeTimers(); nav.replace.mockReset();
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem: vi.fn(), removeItem: vi.fn() });
  el = document.createElement("div") as any; document.body.appendChild(el as any); root = ReactDOM.createRoot(el as any);
  await act(() => root!.render(React.createElement(Chat, props(over))));
}
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("prévia segue a edição aplicada no chat", () => {
  it("abre o resultado atual uma vez, sem criar outro pedido, aprovar ou enviar", async () => {
    const fetcher = vi.fn().mockResolvedValue(response()); vi.stubGlobal("fetch", fetcher);
    await mount(); await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(nav.replace).toHaveBeenCalledWith("/contratos/dossies/case1?v=v2&etapa=revisao", { scroll: false });
    expect(el.textContent).toContain("Atualizando a prévia para a nova versão");
    expect(el.textContent).not.toContain("abra a versão atual");
    await act(() => vi.advanceTimersByTimeAsync(15000));
    expect(nav.replace).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls.every(([url, init]) => url.endsWith("/chat") && !init.method)).toBe(true);
  });
  it.each(["FAILED", "NEEDS_INPUT", "PROPOSED", "CONFLICT"])("%s não troca o PDF", async (state) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([applied({ state })])));
    await mount(); await act(() => vi.advanceTimersByTimeAsync(3000)); expect(nav.replace).not.toHaveBeenCalled();
  });
  it("não salta para resultado histórico nem para resultado que já deixou de ser atual", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response([applied()], "v3")));
    await mount(); await act(() => vi.advanceTimersByTimeAsync(3000)); expect(nav.replace).not.toHaveBeenCalled();
  });
  it("versão antiga aberta deliberadamente não acompanha mudanças", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response()));
    await mount({ followEdits: false }); await act(() => vi.advanceTimersByTimeAsync(3000)); expect(nav.replace).not.toHaveBeenCalled();
  });
  it("abrir o histórico de edição já aplicada não provoca navegação", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    await mount({ initial: [applied()] }); await act(() => vi.advanceTimersByTimeAsync(9000));
    expect(nav.replace).not.toHaveBeenCalled(); expect(fetcher).not.toHaveBeenCalled();
  });
  it("pergunta pendente não navega mesmo que uma resposta contenha resultVersionId", async () => {
    const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
    await mount({ initial: [msg({ intent: "ASK", state: "COMPLETED", resultVersionId: "v2" })] }); await act(() => vi.advanceTimersByTimeAsync(9000));
    expect(nav.replace).not.toHaveBeenCalled();
  });
  it("leitura lenta é serial e repetições do resultado não causam loop", async () => {
    let finish!: (r: Response) => void;
    const fetcher = vi.fn().mockImplementationOnce(() => new Promise<Response>((r) => { finish = r; })).mockImplementation(() => Promise.resolve(response())); vi.stubGlobal("fetch", fetcher);
    await mount(); await act(() => vi.advanceTimersByTimeAsync(9000)); expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => finish(response())); expect(nav.replace).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(9000)); expect(nav.replace).toHaveBeenCalledTimes(1);
  });
  it("ignora leitura que termina depois que a pessoa abriu outra versão", async () => {
    let finish!: (r: Response) => void; vi.stubGlobal("fetch", vi.fn().mockImplementation(() => new Promise<Response>((r) => { finish = r; })));
    await mount(); await act(() => vi.advanceTimersByTimeAsync(3000));
    await act(() => root!.render(React.createElement(Chat, props({ openVersionId: "v0", followEdits: false }))));
    await act(() => finish(response())); expect(nav.replace).not.toHaveBeenCalled();
  });
  it("segue edição concluída antes do primeiro GET e preserva texto digitado na troca de versão", async () => {
    const fetcher = vi.fn().mockImplementation((_url, init) => init.method === "POST" ? Promise.resolve(Response.json({ data: { message: applied(), reply: null } })) : Promise.resolve(response())); vi.stubGlobal("fetch", fetcher);
    await mount({ initial: [] });
    await act(() => type(all(el, (e) => e.localName === "textarea")[0], "Altere o vencimento para 18"));
    await act(() => click(byText(el, "button", /^Enviar$/)!)); expect(nav.replace).toHaveBeenCalledTimes(1);
    await act(() => type(all(el, (e) => e.localName === "textarea")[0], "Rascunho da próxima pergunta"));
    await act(() => root!.render(React.createElement(Chat, props({ openVersionId: "v2", currentVersionId: "v2", initial: [applied()] }))));
    expect((all(el, (e) => e.localName === "textarea")[0] as any).value).toBe("Rascunho da próxima pergunta");
    expect(fetcher.mock.calls.filter(([, init]) => init.method === "POST")).toHaveLength(1);
  });
});
