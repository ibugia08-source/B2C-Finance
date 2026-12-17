import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byTestId, byText, click, toggle, type MiniElement } from "./support/mini-dom";

/**
 * Tela de VERSÕES do modelo montada (DOM mínimo de teste; ações do servidor simuladas; dados fictícios):
 *  · CPF/CNPJ escrito no texto do modelo aparece como INFORMAÇÃO (não "confirme para publicar");
 *  · "Salvar e publicar" grava o que está na tela (inclusive a marcação opcional) ANTES de publicar — o que
 *    explicava "bloqueia mesmo com a caixa marcada": antes, Publicar ignorava o que não tinha sido salvo;
 *  · falha ao salvar não publica.
 */

installMiniDom();
const mocks = vi.hoisted(() => ({ update: vi.fn(), publish: vi.fn() }));
vi.mock("@/lib/actions/contract-integrations", () => ({
  updateTemplateVersionDraftAction: mocks.update,
  publishTemplateVersionAction: mocks.publish,
  reanalyzeTemplateVersionAction: vi.fn(),
  archiveTemplateVersionAction: vi.fn(),
  draftFromPublishedVersionAction: vi.fn(),
  uploadTemplateVersionAction: vi.fn(),
}));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let TemplateVersions: typeof import("@/app/contratos/[id]/template-versions").TemplateVersions;
beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ TemplateVersions } = await import("@/app/contratos/[id]/template-versions"));
});
const act = async (fn: () => unknown) => {
  await (React as any).act(async () => {
    await fn();
  });
};
let roots: any[] = [];
afterEach(async () => {
  for (const r of roots) await act(() => r.unmount());
  roots = [];
  mocks.update.mockReset();
  mocks.publish.mockReset();
});

const LITERAL = "11444777000161";
const versao = {
  id: "ver-1", version: 1, status: "DRAFT" as const, originalFileName: "m.docx", fileHash: "f".repeat(64), origin: "UPLOAD",
  createdAt: "2026-10-26T12:00:00.000Z", updatedAt: "2026-10-26T12:00:00.000Z", publishedAt: null,
  variables: [{ originalToken: "{{CNPJ da empresa}}", rawName: "CNPJ da empresa", key: "cnpj_da_empresa", label: "CNPJ da empresa", type: "document" as const, required: true, clientField: "client.document" }],
  blocks: [], acknowledgedStatics: [],
  analysis: { staticDocuments: [LITERAL], blockers: [], warnings: [], structure: null, blockScan: { problems: [] } },
};
async function montar() {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(React.createElement(TemplateVersions, { templateId: "tpl-1", versions: [versao as any], canEdit: true })));
  roots.push(root);
  return el;
}

describe("tela de versões: documento literal informativo e publicar o que está na tela", () => {
  it("CNPJ do texto fixo é informação (não pede confirmação); Salvar e publicar salva e depois publica, sem marcação obrigatória", async () => {
    const el = await montar();
    const info = byTestId(el, "documentos-fixos-versao")!;
    expect(info.textContent).toMatch(/Ficam exatamente como estão no DOCX.*Não precisa confirmar para publicar/);
    expect(info.textContent).not.toMatch(/confirme que é dado fixo/);
    mocks.update.mockResolvedValueOnce({ ok: true, updatedAt: "2026-10-26T12:00:01.000Z" });
    mocks.publish.mockResolvedValueOnce({ ok: true });
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    expect(mocks.update).toHaveBeenCalledTimes(1);
    // Salva com o updatedAt que a tela recebeu e publica exatamente a gravação que acabou de fazer.
    expect(mocks.update.mock.calls[0]).toEqual(["ver-1", { blocks: [], variables: versao.variables, acknowledgedStatics: [] }, versao.updatedAt]);
    expect(mocks.publish).toHaveBeenCalledWith("ver-1", "2026-10-26T12:00:01.000Z");
    expect(mocks.update.mock.invocationCallOrder[0]).toBeLessThan(mocks.publish.mock.invocationCallOrder[0]);
    expect(all(el, (e) => e.getAttribute("role") === "status")[0].textContent).toMatch(/Publicada/);
  });

  it("marcação opcional feita na tela vai junto ao publicar; falha ao salvar não publica", async () => {
    const el = await montar();
    await act(() => toggle(all(byTestId(el, "documentos-fixos-versao")!, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    mocks.update.mockResolvedValueOnce({ ok: false, error: "Só rascunho pode ser ajustado — crie uma nova versão." });
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    expect(mocks.update.mock.calls[0][1]).toMatchObject({ acknowledgedStatics: [LITERAL] });
    expect(mocks.publish).not.toHaveBeenCalled();
    expect(el.textContent).toMatch(/Só rascunho pode ser ajustado/);
  });
});
