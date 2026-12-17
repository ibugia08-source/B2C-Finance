import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byText, click, type MiniElement } from "./support/mini-dom";

/**
 * TELAS COM O DRIVE DESLIGADO E REANÁLISE SÓ NO RASCUNHO (31/10/2026) — componentes REAIS montados num DOM
 * mínimo de teste; ações do servidor simuladas; dados fictícios.
 *  · Drive desligado: aviso no lugar dos botões que consultariam ou mudariam o Drive (vincular, escolher,
 *    criar, arquivar, raiz, seletor, inventário, hash, verificar alteração). Listas e vínculos continuam
 *    visíveis; desvincular, confirmar/ignorar do acervo, PDF privado e conferência visual seguem.
 *  · "Analisar estrutura do arquivo" só no rascunho; envia o token do editor e avança só o token.
 */

installMiniDom();
const mocks = vi.hoisted(() => ({ reanalyze: vi.fn(), update: vi.fn(), confirmLegacy: vi.fn() }));
vi.mock("@/lib/actions/contract-integrations", () => {
  const nada = () => vi.fn(async () => ({ ok: true }));
  return {
    reanalyzeTemplateVersionAction: mocks.reanalyze,
    updateTemplateVersionDraftAction: mocks.update,
    publishTemplateVersionAction: nada(),
    archiveTemplateVersionAction: nada(),
    draftFromPublishedVersionAction: nada(),
    uploadTemplateVersionAction: nada(),
    archivePreviewAction: nada(),
    chooseHomonymFolderAction: nada(),
    createClientFolderAction: nada(),
    createTestArtifactAction: nada(),
    linkClientFolderAction: nada(),
    requestArchiveAction: nada(),
    unlinkClientFolderAction: nada(),
    confirmLegacyFileAction: mocks.confirmLegacy,
    ignoreLegacyFileAction: nada(),
    legacyHashAction: nada(),
    legacyInventoryAction: nada(),
    archiveVersionDocumentsAction: nada(),
    checkExternalChangeAction: nada(),
    googleDocsCopyAction: nada(),
    importExternalEditAction: nada(),
    renderVersionNowAction: nada(),
    versionArchivePreviewAction: nada(),
    visualCheckAction: nada(),
    activateIncrementalAction: nada(),
    configureDriveRootAction: nada(),
    configureFormAction: nada(),
    disconnectGoogleAction: nada(),
    pauseFormAction: nada(),
    resumeFormSyncAction: nada(),
    saveFormMappingAction: nada(),
    syncFormNowAction: nada(),
  };
});
// O botão real do seletor carrega bibliotecas do Google; aqui só importa SE ele aparece.
vi.mock("@/components/google-picker-button", async () => {
  const React = await import("react");
  return { GooglePickerButton: (p: { label: string }) => React.createElement("button", { "data-picker": "1" }, p.label) };
});

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let m: {
  FoldersPanel: typeof import("@/app/contratos/pastas/folders-panel").FoldersPanel;
  LegacyPanel: typeof import("@/app/contratos/acervo/legacy-panel").LegacyPanel;
  DocumentActions: typeof import("@/app/contratos/documentos/[versionId]/document-actions").DocumentActions;
  GooglePanel: typeof import("@/app/configuracoes/integracoes/google/google-panel").GooglePanel;
  TemplateVersions: typeof import("@/app/contratos/[id]/template-versions").TemplateVersions;
};
beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  m = {
    FoldersPanel: (await import("@/app/contratos/pastas/folders-panel")).FoldersPanel,
    LegacyPanel: (await import("@/app/contratos/acervo/legacy-panel")).LegacyPanel,
    DocumentActions: (await import("@/app/contratos/documentos/[versionId]/document-actions")).DocumentActions,
    GooglePanel: (await import("@/app/configuracoes/integracoes/google/google-panel")).GooglePanel,
    TemplateVersions: (await import("@/app/contratos/[id]/template-versions")).TemplateVersions,
  };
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
  for (const f of Object.values(mocks)) f.mockReset();
});
async function montar(type: any, props: any) {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(React.createElement(type, props)));
  roots.push(root);
  return el;
}
const botoes = (el: MiniElement) => all(el, (e) => e.localName === "button").map((b) => b.textContent.trim());
const AVISO = /arquivamento de contratos no Google Drive está desativado/;

describe("Pastas dos clientes", () => {
  const rows = [
    { clientId: "c1", clientName: "Cliente Sem Pasta", folder: null, artifacts: [] },
    { clientId: "c2", clientName: "Cliente Homônimo", folder: { state: "NEEDS_CHOICE", folderId: null, folderName: "CONTRATO CLIENTE HOMÔNIMO", origin: "CREATED", candidates: [{ id: "pasta-a", name: "x" }], permissions: [], lastErrorCode: null }, artifacts: [] },
    { clientId: "c3", clientName: "Cliente Vinculado", folder: { state: "ACTIVE", folderId: "pasta-c3", folderName: "CONTRATO CLIENTE VINCULADO", origin: "LINKED", candidates: [], permissions: [], lastErrorCode: null }, artifacts: [{ id: "a1", fileName: "contrato.pdf", role: "APPROVED", archiveState: "NOT_REQUESTED", driveFileId: null, lastErrorCode: null }] },
  ];
  const DRIVE = [/^Vincular pasta$/, /^Usar esta$/, /criar nova/, /^Criar “CONTRATO/, /Arquivar no Drive/, /Escolher (outra )?pasta no Drive/];
  it("desligado: aviso, sem ações do Drive; vínculos, arquivos e desvincular continuam", async () => {
    const el = await montar(m.FoldersPanel, { rows, canEdit: true, homologation: true, driveLigado: false });
    expect(el.textContent).toMatch(AVISO);
    for (const re of DRIVE) expect(botoes(el).some((b) => re.test(b)), String(re)).toBe(false);
    expect(botoes(el)).toEqual(expect.arrayContaining(["Desvincular", "Gerar arquivo de teste"]));
    for (const t of ["Cliente Sem Pasta", "CONTRATO CLIENTE HOMÔNIMO", "CONTRATO CLIENTE VINCULADO", "contrato.pdf"]) expect(el.textContent).toContain(t);
  });
  it("ligado de propósito: as mesmas ações aparecem", async () => {
    const el = await montar(m.FoldersPanel, { rows, canEdit: true, homologation: true, driveLigado: true });
    expect(el.textContent).not.toMatch(AVISO);
    for (const re of DRIVE) expect(botoes(el).some((b) => re.test(b)), String(re)).toBe(true);
  });
});

describe("Acervo", () => {
  const files = [{ id: "f1", name: "CONTRATO ANTIGO.pdf", kind: "PDF", parentFolderName: "CONTRATO ANTIGO", parentFolderId: "pasta-antiga", sizeBytes: 10, hash: null, modifiedTime: null, status: "DISCOVERED", candidates: [], confirmedClientId: null }];
  const props = { canEdit: true, imp: { state: "RUNNING", filesFound: 1, foldersScanned: 1, pending: 2, lastErrorCode: null, accessMode: "drive.file" }, files, clients: [{ id: "c1", name: "Cliente" }] };
  it("desligado: sem inventário, seletor, hash nem 'usar a pasta'; confirmar só o cliente e ignorar seguem", async () => {
    const el = await montar(m.LegacyPanel, { ...props, driveLigado: false });
    expect(el.textContent).toMatch(AVISO);
    expect(botoes(el).some((b) => /inventário|Selecionar pastas|Calcular hash/.test(b))).toBe(false);
    expect(el.textContent).not.toMatch(/usar a pasta deste arquivo/);
    expect(botoes(el)).toEqual(expect.arrayContaining(["Confirmar", "Ignorar"]));
    expect(el.textContent).toContain("CONTRATO ANTIGO.pdf");
  });
  it("ligado: inventário, seletor, hash e 'usar a pasta' aparecem", async () => {
    const el = await montar(m.LegacyPanel, { ...props, driveLigado: true });
    expect(botoes(el)).toEqual(expect.arrayContaining(["Continuar inventário", "Selecionar pastas/arquivos antigos no Drive…", "Calcular hash"]));
    expect(el.textContent).toMatch(/usar a pasta deste arquivo/);
  });
});

describe("Documento da versão", () => {
  const props = { versionId: "v1", hasPdf: false, superseded: false, signed: false, hasClientFolder: true, artifacts: [{ id: "a1", fileName: "contrato (Google Docs)", format: "GOOGLE_DOC", archiveState: "SYNCED", driveFileId: "doc-1", visualCheckState: "PENDING", lastErrorCode: null }] };
  it("desligado: sem arquivar, cópia Google Docs nem verificar alteração; PDF privado e conferência visual seguem", async () => {
    const el = await montar(m.DocumentActions, { ...props, driveLigado: false });
    expect(el.textContent).toMatch(AVISO);
    expect(botoes(el).some((b) => /Arquivar DOCX\/PDF|cópia editável|Verificar alteração/.test(b))).toBe(false);
    expect(botoes(el)).toEqual(expect.arrayContaining(["Gerar PDF (worker privado)", "Layout conferido", "Layout diferente"]));
    expect(el.textContent).toContain("contrato (Google Docs)");
  });
  it("ligado: arquivar, cópia e verificar alteração aparecem", async () => {
    const el = await montar(m.DocumentActions, { ...props, driveLigado: true });
    expect(botoes(el)).toEqual(expect.arrayContaining(["Arquivar DOCX/PDF no Drive…", "Preparar cópia editável no Google Docs…", "Verificar alteração no Drive"]));
  });
});

describe("Integrações → Google: pasta raiz", () => {
  const status = { configured: true, missingConfig: [], state: "ACTIVE", accountEmail: "contratos@b2c.test", grantedScopes: [], features: { identity: true, forms: true, drive: true }, connectedAt: null, lastRefreshedAt: null, lastErrorCode: null };
  const props = {
    ambiente: "staging", gerencia: true, status, featureLabels: { identity: "Identidade", forms: "Forms", drive: "Drive" }, fieldOptions: [], forms: [],
    root: { folderId: "raiz-1", name: "CONTRATOS — HOMOLOGAÇÃO", environment: "HOMOLOGATION", canAddChildren: true, validatedAt: "2026-10-25T12:00:00.000Z", permissions: [], lastErrorCode: null },
    health: { leaseSecret: "dedicated" },
  };
  it("desligado: raiz existente continua exibida; sem 'Validar e salvar' nem seletor", async () => {
    const el = await montar(m.GooglePanel, { ...props, driveLigado: false });
    expect(el.textContent).toMatch(AVISO);
    expect(botoes(el).some((b) => /Validar e salvar|Escolher no Google Drive/.test(b))).toBe(false);
    expect(el.textContent).toContain("CONTRATOS — HOMOLOGAÇÃO");
  });
  it("ligado: configurar a raiz aparece", async () => {
    const el = await montar(m.GooglePanel, { ...props, driveLigado: true });
    expect(botoes(el)).toEqual(expect.arrayContaining(["Validar e salvar", "Escolher no Google Drive…"]));
  });
});

describe("Versões do modelo: reanálise", () => {
  const base = {
    id: "ver-1", version: 1, originalFileName: "m.docx", fileHash: "f".repeat(64), origin: "LEGACY_BACKFILL",
    createdAt: "2026-10-26T12:00:00.000Z", updatedAt: "2026-10-26T12:00:00.000Z", publishedAt: null,
    variables: [{ originalToken: "{{Nome}}", rawName: "Nome", key: "nome", label: "Nome", type: "text" as const, required: true }],
    blocks: [], acknowledgedStatics: [],
    analysis: { staticDocuments: [], blockers: [], warnings: [], blockScan: { problems: [] } },
  };
  it("publicada/arquivada sem estrutura: o botão não aparece", async () => {
    for (const status of ["PUBLISHED", "ARCHIVED"]) {
      const el = await montar(m.TemplateVersions, { templateId: "tpl-1", versions: [{ ...base, status }], canEdit: true });
      expect(botoes(el).some((b) => /Analisar estrutura/.test(b)), status).toBe(false);
    }
  });
  it("rascunho: envia o token do editor; depois, salvar usa o token devolvido (conteúdo da tela intacto)", async () => {
    const el = await montar(m.TemplateVersions, { templateId: "tpl-1", versions: [{ ...base, status: "DRAFT" }], canEdit: true });
    mocks.reanalyze.mockResolvedValueOnce({ ok: true, updatedAt: "2026-10-26T12:00:05.000Z" });
    await act(() => click(byText(el, "button", /Analisar estrutura/)));
    expect(mocks.reanalyze).toHaveBeenCalledWith("ver-1", base.updatedAt);
    mocks.update.mockResolvedValueOnce({ ok: true, updatedAt: "2026-10-26T12:00:06.000Z" });
    await act(() => click(byText(el, "button", /^Salvar$|Salvar ajustes|Salvar rascunho/)));
    expect(mocks.update).toHaveBeenCalledWith("ver-1", { blocks: [], variables: base.variables, acknowledgedStatics: [] }, "2026-10-26T12:00:05.000Z");
  });
});
