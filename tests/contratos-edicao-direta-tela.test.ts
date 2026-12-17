import { beforeAll, afterEach, it, expect, vi } from "vitest";
import { installMiniDom, all, byText, click, type, MiniElement } from "./support/mini-dom";
installMiniDom();
Object.assign(MiniElement.prototype, { scrollIntoView() {} });
const mocks = vi.hoisted(() => ({ replace: vi.fn(), push: vi.fn(), approve: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => mocks }));
vi.mock("@/lib/actions/contract-review", () => ({ approveVersionAction: mocks.approve }));
let React: typeof import("react"), DOM: typeof import("react-dom/client"), Editor: typeof import("@/app/contratos/dossies/[caseId]/editable-document").EditableDocument, Boundary: typeof import("@/app/contratos/dossies/[caseId]/document-edit-context").DocumentEditingBoundary, Approve: typeof import("@/app/contratos/dossies/[caseId]/approve-contract").ApproveContract;
let root: ReturnType<typeof DOM.createRoot> | null = null, el: MiniElement;
const act = async (fn: () => unknown) => (React as any).act(async () => { await fn(); });
const view = { versionId: "v1", caseId: "c1", docxHash: "a".repeat(64), pdfHash: "b".repeat(64), approved: false, pages: [{ page: 1, width: 600, height: 800, boxes: [{ text: "Payment due day 25.", x: 30, y: 40, width: 200, height: 15, location: "corpo §1" }] }], targets: [{ text: "Payment due day 25.", label: "Payment", location: "corpo §1" }] };
const props = { versionId: "v1", caseId: "c1", src: "/pdf", downloadUrl: "/pdf?baixar=1", title: "Contrato" };
const approval = { caseId: "c1", versionId: "v1", versionNumber: 1, isCurrent: true, canApprove: true, eligible: true, pdfSha256: "b".repeat(64), fingerprint: "fp", approvedBy: null, reasons: [], signatureHref: "/assinatura", detailsHref: "/det" };
beforeAll(async () => { React = await import("react"); DOM = await import("react-dom/client"); ({ EditableDocument: Editor } = await import("@/app/contratos/dossies/[caseId]/editable-document")); ({ DocumentEditingBoundary: Boundary } = await import("@/app/contratos/dossies/[caseId]/document-edit-context")); ({ ApproveContract: Approve } = await import("@/app/contratos/dossies/[caseId]/approve-contract")); });
async function mount(approved = false) { el = document.createElement("div") as any; document.body.appendChild(el as any); root = DOM.createRoot(el as any); await act(() => root!.render(React.createElement(Boundary, null, React.createElement(Editor, props), React.createElement(Approve, { ...approval, approvedBy: approved ? "Pessoa" : null })))); }
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; vi.useRealTimers(); vi.unstubAllGlobals(); Object.values(mocks).forEach((m) => m.mockReset()); });
const target = () => all(el, (e) => (e.getAttribute("aria-label") ?? "").startsWith("Editar trecho:"))[0];
const input = () => all(el, (e) => e.localName === "textarea")[0];
it("clique no texto abre o trecho no documento; cancelar não faz POST e libera aprovação", async () => {
  const fetcher = vi.fn().mockResolvedValue(Response.json(view)); vi.stubGlobal("fetch", fetcher); await mount();
  const image = all(el, (e) => e.localName === "img")[0]; expect(image.getAttribute("src")).toBe("/api/contratos/documentos/v1/arquivo?tipo=pagina&n=1");
  await act(() => click(target())); expect(input().value).toBe("Payment due day 25.");
  expect(byText(el, "button", /^Contrato revisado e aprovado$/)!.hasAttribute("disabled")).toBe(true);
  await act(() => type(input(), "Payment due day 10.")); await act(() => click(byText(el, "button", /^Cancelar$/)!));
  expect(all(el, (e) => e.getAttribute("role") === "dialog")).toHaveLength(0);
  expect(byText(el, "button", /^Contrato revisado e aprovado$/)!.hasAttribute("disabled")).toBe(false); expect(fetcher).toHaveBeenCalledTimes(1); expect(mocks.approve).not.toHaveBeenCalled();
});
it("salva exatamente o trecho com hashes; duplo clique não repete; navega à nova prévia e mantém aprovação bloqueada", async () => {
  let finish!: (r: Response) => void;
  const fetcher = vi.fn().mockImplementation((_url, opts) => opts.method === "POST" ? new Promise<Response>((r) => { finish = r; }) : Promise.resolve(Response.json(view))); vi.stubGlobal("fetch", fetcher); await mount(); await act(() => click(target())); await act(() => type(input(), "Payment due day 10."));
  const button = byText(el, "button", /^Salvar ajuste$/)!; await act(() => { click(button); click(button); });
  expect(fetcher.mock.calls.filter(([, o]) => o.method === "POST")).toHaveLength(1);
  const sent = JSON.parse(fetcher.mock.calls[1][1].body); expect(sent).toMatchObject({ expectedPdfHash: view.pdfHash, expectedDocxHash: view.docxHash, location: "corpo §1", before: "Payment due day 25.", after: "Payment due day 10." });
  await act(() => finish(Response.json({ versionId: "v2", caseId: "c1" })));
  expect(mocks.replace).toHaveBeenCalledWith("/contratos/dossies/c1?v=v2&etapa=revisao", { scroll: false }); expect(byText(el, "button", /^Contrato revisado e aprovado$/)!.hasAttribute("disabled")).toBe(true); expect(mocks.approve).not.toHaveBeenCalled();
});
it("falha conserva o rascunho e repete a MESMA tentativa após perda da resposta", async () => {
  const fetcher = vi.fn().mockImplementation((_url, o) => Promise.resolve(o.method === "POST" ? Response.json({ error: "Confira a versão antes de repetir." }, { status: 503 }) : Response.json(view))); vi.stubGlobal("fetch", fetcher); await mount(); await act(() => click(target())); await act(() => type(input(), "Payment due day 10."));
  await act(() => click(byText(el, "button", /^Salvar ajuste$/)!)); expect(input().value).toBe("Payment due day 10."); expect(el.textContent).toContain("Confira a versão");
  await act(() => click(byText(el, "button", /^Salvar ajuste$/)!)); const posts = fetcher.mock.calls.filter(([, o]) => o.method === "POST"); expect(JSON.parse(posts[0][1].body).requestId).toBe(JSON.parse(posts[1][1].body).requestId); expect(mocks.replace).not.toHaveBeenCalled();
});
it("modelo aprovado: não permite ir ao envio com ajuste não salvo", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ ...view, approved: true }))); await mount(true); expect(byText(el, "a", /Ir para envio/)).toBeTruthy(); await act(() => click(target())); expect(byText(el, "a", /Ir para envio/)).toBeNull(); expect(el.textContent).toContain("Salve ou cancele");
});
it("preparação indisponível mantém PDF visível, sem edição enganosa", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: "Aguarde as páginas." }, { status: 409 }))); await mount(); expect(target()).toBeUndefined(); expect(all(el, (e) => e.localName === "iframe")[0].getAttribute("src")).toBe("/pdf"); expect(el.textContent).toContain("Aguarde as páginas");
});
it("resultado do chat não troca a versão por baixo do texto aberto; cancelar retoma o acompanhamento", async () => {
  vi.useFakeTimers();
  const { DossierChat } = await import("@/app/contratos/dossies/[caseId]/dossier-chat");
  const message = { id: "m1", role: "USER" as const, intent: "EDIT", content: "Ajuste o prazo", state: "QUEUED", baseVersionId: "v1", resultVersionId: null, createdAt: "2026-10-27T00:00:00Z", questions: [], authorLabel: null, replyToId: null, details: null, failureCode: null, clientMessageId: null, provider: null, model: null, costMicros: null, estimatedCostMicros: null, inputTokens: null, outputTokens: null };
  vi.stubGlobal("sessionStorage", { getItem: () => null, setItem() {}, removeItem() {} });
  vi.stubGlobal("fetch", vi.fn().mockImplementation((url) => Promise.resolve(Response.json(String(url).endsWith("/chat") ? { data: { currentVersionId: "v2", messages: [{ ...message, state: "APPLIED", resultVersionId: "v2" }] } } : view))));
  el = document.createElement("div") as any; document.body.appendChild(el as any); root = DOM.createRoot(el as any);
  await act(() => root!.render(React.createElement(Boundary, null, React.createElement(Editor, props), React.createElement(DossierChat, { caseId: "c1", openVersionId: "v1", currentVersionId: "v1", initial: [message], canEdit: true, followEdits: true }))));
  await act(() => click(target())); await act(() => type(input(), "Meu ajuste em andamento."));
  await act(() => vi.advanceTimersByTimeAsync(3000)); expect(mocks.replace).not.toHaveBeenCalled(); expect(input().value).toBe("Meu ajuste em andamento.");
  expect(all(el, (e) => e.localName === "textarea" && e.getAttribute("id") === "chat-texto")[0].hasAttribute("disabled")).toBe(true);
  await act(() => click(byText(el, "button", /^Cancelar$/)!)); expect(mocks.replace).toHaveBeenCalledTimes(1);
});
