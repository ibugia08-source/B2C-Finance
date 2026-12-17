import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, click } from "./support/mini-dom";
installMiniDom();
const nav = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
let React: typeof import("react"), ReactDOM: typeof import("react-dom/client"), ReviewLive: typeof import("@/app/contratos/dossies/[caseId]/review-live").ReviewLive;
let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
beforeAll(async () => { React = await import("react"); ReactDOM = await import("react-dom/client"); ({ ReviewLive } = await import("@/app/contratos/dossies/[caseId]/review-live")); });
const act = async (fn: () => unknown) => (React as any).act(async () => { await fn(); });
const initial = { versionId: "version123", currentVersionId: "version123", hasPdf: false, pdfSha256: null, steps: [{ key: "pdf", state: "running" as const }], complete: false };
async function mount(accelerateRender = true, inicial: any = initial) {
  vi.useFakeTimers(); nav.refresh.mockClear();
  const el = document.createElement("div"); document.body.appendChild(el); root = ReactDOM.createRoot(el);
  await act(() => root!.render(React.createElement(ReviewLive, { caseId: "case123", initial: inicial, accelerateRender })));
  return el;
}
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; vi.useRealTimers(); vi.unstubAllGlobals(); });
describe("acompanhamento da conversão", () => {
  it("PDF pronto aguarda a verificação da versão; só encerra quando a aprovação está pronta", async () => {
    let finish: ((r: Response) => void) | null = null;
    const waiting = { ...initial, hasPdf: true, pdfSha256: "pdf", complete: true, steps: [{ key: "pdf", state: "done" }], approvalStatus: "WAITING" };
    const fetcher = vi.fn()
      .mockImplementationOnce(() => new Promise<Response>((r) => { finish = r; }))
      .mockResolvedValueOnce(Response.json({ state: "READY" }))
      .mockResolvedValueOnce(Response.json(waiting))
      .mockResolvedValueOnce(Response.json({ ...waiting, approvalStatus: "READY" }));
    vi.stubGlobal("fetch", fetcher);
    const el = await mount();
    await act(() => vi.advanceTimersByTimeAsync(3000)); expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(20000)); expect(fetcher).toHaveBeenCalledTimes(1);
    await act(() => finish!(Response.json({ state: "PENDING" })));
    await act(() => vi.advanceTimersByTimeAsync(5000));
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(fetcher.mock.calls[2][0]).toContain("/progresso?");
    expect(el.textContent).not.toContain("Revisão automática concluída");
    expect(nav.refresh).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(8000));
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3][0]).toContain("/progresso?");
    expect(el.textContent).toContain("Revisão automática concluída");
    expect(nav.refresh).toHaveBeenCalledTimes(2);
    await act(() => vi.advanceTimersByTimeAsync(120000)); expect(fetcher).toHaveBeenCalledTimes(4);
  });
  it("negação de acesso para o acompanhamento antes de nova leitura/efeito", async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 403 })); vi.stubGlobal("fetch", fetcher);
    await mount(); await act(() => vi.advanceTimersByTimeAsync(3000)); await act(() => vi.advanceTimersByTimeAsync(120000));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(nav.refresh).not.toHaveBeenCalled();
  });
  it("sem permissão de acelerar mantém apenas GET de leitura", async () => {
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ...initial, hasPdf: true, complete: true, steps: [{ key: "pdf", state: "done" }] })); vi.stubGlobal("fetch", fetcher);
    await mount(false); await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0][0]).toContain("/progresso?"); expect(fetcher.mock.calls[0][1].method).toBeUndefined();
  });
  it("sem PDF e nada em andamento, a tela não some: oferece “Verificar agora”, que faz só uma leitura", async () => {
    const parado = { ...initial, steps: [{ key: "pdf", state: "problem" as const }], approvalStatus: "BLOCKED" as const };
    const fetcher = vi.fn().mockResolvedValue(Response.json({ ...parado, hasPdf: true, pdfSha256: "pdf", complete: true, steps: [{ key: "pdf", state: "done" }], approvalStatus: "READY" }));
    vi.stubGlobal("fetch", fetcher);
    const el = await mount(false, parado);
    await act(() => vi.advanceTimersByTimeAsync(60000));
    expect(fetcher).not.toHaveBeenCalled();
    expect(el.textContent).toContain("Verificar agora");
    const botao = (el as any).descendants().find((b: any) => b.localName === "button" && b.textContent === "Verificar agora");
    await act(() => click(botao));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(fetcher).toHaveBeenCalledTimes(1); expect(fetcher.mock.calls[0][0]).toContain("/progresso?"); expect(fetcher.mock.calls[0][1].method).toBeUndefined();
    expect(nav.refresh).toHaveBeenCalledTimes(1);
  });
});
