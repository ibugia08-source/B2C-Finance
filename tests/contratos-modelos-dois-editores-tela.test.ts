import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byTestId, byText, click, choose, toggle, type, type MiniElement } from "./support/mini-dom";

/**
 * Detalhe do modelo MONTADO com os dois editores reais do mesmo rascunho (DOM mínimo de teste; ações do
 * servidor simuladas com a mesma conferência de `updatedAt` do servidor; dados fictícios). Falha vista em
 * produção (31/10/2026): Razão social salva no mapeamento voltava a Nome fantasia; "Salvar e publicar"
 * em Versões podia publicar o snapshot antigo.
 *  · mapeamento → revalida → Salvar e publicar: payload com client.legalName e o foro preservado;
 *  · Versões → revalida → Salvar mapeamento: tipo e texto fixo de Versões preservados no payload;
 *  · Salvar e publicar ENQUANTO o mapeamento ainda está no servidor: a tela manda o updatedAt antigo,
 *    o servidor recusa e nada é publicado (sem desfazer o mapeamento).
 */

installMiniDom();
const FORO = "Comarca de Cidade Fictícia Ômega/PI";
const LITERAL = "11444777000161";
const MUDOU = "O rascunho foi alterado depois que esta tela carregou (outra aba ou o outro editor desta página). Nada foi gravado: recarregue a página, confira e tente de novo.";
const srv = vi.hoisted(() => ({
  estado: null as any,
  relogio: 0,
  log: [] as any[],
  revalidar: () => {},
  segurar: null as null | Promise<void>, // atraso da resposta do mapeamento (requisição ainda em voo)
}));
const clone = (x: any) => JSON.parse(JSON.stringify(x));
const draft = () => srv.estado.versoes.find((v: any) => v.status === "DRAFT");
const tocar = (d: any) => { srv.relogio += 1000; d.updatedAt = new Date(Date.parse("2026-10-31T00:00:00.000Z") + srv.relogio).toISOString(); };
const recusa = (esperado: unknown) => { const d = draft(); return !d || esperado === "" || (typeof esperado === "string" && esperado !== d.updatedAt); };

vi.mock("@/lib/actions/contract-templates", () => ({
  updateTemplateVariables: async (fd: FormData) => {
    const vars = JSON.parse(String(fd.get("variables")));
    const esperado = String(fd.get("expectedDraftUpdatedAt"));
    srv.log.push({ acao: "mapeamento", variables: clone(vars), esperado });
    if (recusa(esperado)) return { ok: false, error: MUDOU };
    // Grava já (servidor), mas a resposta pode demorar (srv.segurar).
    const d = draft();
    const fixos = new Map(d.variables.map((v: any) => [v.rawName, v.fixedValue]));
    d.variables = vars.map((v: any) => (fixos.get(v.rawName) ? { ...v, fixedValue: fixos.get(v.rawName) } : v));
    tocar(d);
    if (srv.segurar) await srv.segurar;
    srv.revalidar();
    return { ok: true, id: "tpl-1", updatedAt: d.updatedAt, warning: "Salvo no rascunho v1. Publique a versão (Versões do modelo) para usar nos próximos contratos." };
  },
}));
vi.mock("@/lib/actions/contract-integrations", () => ({
  updateTemplateVersionDraftAction: async (id: string, patch: any, esperado?: string) => {
    srv.log.push({ acao: "rascunho", variables: clone(patch.variables), esperado });
    if (recusa(esperado)) return { ok: false, error: MUDOU, code: "DRAFT_CHANGED" };
    const d = draft();
    d.variables = clone(patch.variables);
    tocar(d);
    srv.revalidar();
    return { ok: true, updatedAt: d.updatedAt };
  },
  publishTemplateVersionAction: async (id: string, esperado?: string) => {
    srv.log.push({ acao: "publicar", esperado });
    if (recusa(esperado)) return { ok: false, error: MUDOU, code: "DRAFT_CHANGED" };
    const d = draft();
    d.status = "PUBLISHED";
    srv.estado.modelo = clone(d.variables);
    srv.revalidar();
    return { ok: true };
  },
  reanalyzeTemplateVersionAction: vi.fn(),
  archiveTemplateVersionAction: vi.fn(),
  draftFromPublishedVersionAction: vi.fn(),
  uploadTemplateVersionAction: vi.fn(),
}));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let VariablesEditor: typeof import("@/app/contratos/[id]/variables-editor").VariablesEditor;
let TemplateVersions: typeof import("@/app/contratos/[id]/template-versions").TemplateVersions;
let variaveisDoEditor: typeof import("@/app/contratos/[id]/variaveis-do-editor").variaveisDoEditor;
beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ VariablesEditor } = await import("@/app/contratos/[id]/variables-editor"));
  ({ TemplateVersions } = await import("@/app/contratos/[id]/template-versions"));
  ({ variaveisDoEditor } = await import("@/app/contratos/[id]/variaveis-do-editor"));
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
  srv.log = [];
  srv.segurar = null;
});

const VARS = () => [
  { originalToken: "{{Nome da empresa}}", rawName: "Nome da empresa", key: "nome_da_empresa", label: "Nome da empresa", type: "text", required: true, clientField: "client.name" },
  { originalToken: "{{Foro}}", rawName: "Foro", key: "foro", label: "Foro", type: "text", required: true, clientField: null },
];
function iniciar(comForo: boolean) {
  srv.relogio = 0;
  srv.estado = {
    modelo: VARS(),
    versoes: [{
      id: "ver-1", version: 1, status: "DRAFT", originalFileName: "m.docx", fileHash: "f".repeat(64), origin: "UPLOAD",
      createdAt: "2026-10-30T12:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z", publishedAt: null,
      variables: VARS().map((v) => (comForo && v.rawName === "Foro" ? { ...v, fixedValue: FORO } : v)), blocks: [], acknowledgedStatics: [],
      analysis: { staticDocuments: [LITERAL], blockers: [], warnings: [], structure: null, blockScan: { problems: [] } },
    }],
  };
}
/** Mesma árvore e chaves do page.tsx; cada revalidação entrega objetos novos. */
function Tela() {
  const [, setN] = React.useState(0);
  srv.revalidar = () => setN((n: number) => n + 1);
  const s = clone(srv.estado);
  const rascunho = s.versoes.find((v: any) => v.status === "DRAFT");
  return React.createElement("div", null,
    React.createElement(VariablesEditor, { templateId: "tpl-1", variables: variaveisDoEditor(s.modelo, rascunho?.variables), draftUpdatedAt: rascunho?.updatedAt ?? "" }),
    React.createElement(TemplateVersions, { templateId: "tpl-1", versions: s.versoes, canEdit: true }));
}
async function montar() {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(React.createElement(Tela)));
  roots.push(root);
  return el;
}
/** Linha do mapeamento (<tr>) e linha de Versões (<div>) de uma variável. */
const linhaMapa = (el: MiniElement, token: string) => all(el, (e) => e.localName === "tr" && all(e, (c) => c.localName === "code" && c.textContent === token).length > 0)[0];
const linhaVersao = (el: MiniElement, token: string) => all(el, (e) => e.localName === "div" && (e.firstChild as any)?.localName === "code" && (e.firstChild as any).textContent === token)[0];
const sel = (box: MiniElement) => all(box, (e) => e.localName === "select")[0];
const campo = (vars: any[], nome: string) => vars.find((v) => v.rawName === nome);

describe("detalhe do modelo: dois editores do mesmo rascunho", () => {
  it("mapeamento → revalida → Salvar e publicar: publica Razão social com o foro", async () => {
    iniciar(true);
    const el = await montar();
    await act(() => choose(sel(linhaMapa(el, "{{Nome da empresa}}")), "client.legalName"));
    await act(() => click(byText(el, "button", /Salvar mapeamento/)));
    expect(el.textContent).toMatch(/Salvo no rascunho v1/);
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    expect(srv.log.map((l) => l.acao)).toEqual(["mapeamento", "rascunho", "publicar"]);
    const salvo = srv.log[1].variables;
    expect(campo(salvo, "Nome da empresa").clientField).toBe("client.legalName");
    expect(campo(salvo, "Foro").fixedValue).toBe(FORO);
    expect(srv.log[1].esperado).toBe("2026-10-31T00:00:01.000Z"); // updatedAt revalidado, não o da carga
    expect(campo(srv.estado.modelo, "Nome da empresa").clientField).toBe("client.legalName");
    expect(el.textContent).toMatch(/Salvo no rascunho v1/); // sem remontar: a confirmação continua
  });

  it("Versões → revalida → Salvar mapeamento: tipo e texto fixo salvos em Versões vão no payload", async () => {
    iniciar(false);
    const el = await montar();
    await act(() => choose(sel(linhaVersao(el, "{{Foro}}")), "long_text"));
    const fixo = all(linhaVersao(el, "{{Foro}}"), (e) => e.localName === "input")[0];
    await act(() => type(fixo, FORO));
    await act(() => click(byText(el, "button", /Salvar rascunho/)));
    await act(() => choose(sel(linhaMapa(el, "{{Nome da empresa}}")), "client.legalName"));
    await act(() => click(byText(el, "button", /Salvar mapeamento/)));
    expect(srv.log.map((l) => [l.acao, l.esperado])).toEqual([["rascunho", "2026-10-31T00:00:00.000Z"], ["mapeamento", "2026-10-31T00:00:01.000Z"]]);
    const m = srv.log[1].variables;
    expect(campo(m, "Foro")).toMatchObject({ type: "long_text", fixedValue: FORO });
    expect(campo(m, "Nome da empresa").clientField).toBe("client.legalName");
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    expect(campo(srv.log[2].variables, "Nome da empresa").clientField).toBe("client.legalName");
    expect(campo(srv.log[2].variables, "Foro")).toMatchObject({ type: "long_text", fixedValue: FORO });
    expect(srv.estado.versoes[0].status).toBe("PUBLISHED");
  });

  it("Salvar e publicar com o mapeamento ainda em voo: updatedAt antigo, servidor recusa, nada publicado", async () => {
    iniciar(true);
    const el = await montar();
    let soltar!: () => void;
    srv.segurar = new Promise<void>((r) => (soltar = r));
    await act(() => choose(sel(linhaMapa(el, "{{Nome da empresa}}")), "client.legalName"));
    // Clique no mapeamento SEM esperar a resposta; o botão de Versões continua habilitado.
    click(byText(el, "button", /Salvar mapeamento/));
    const publicar = byText(el, "button", /Salvar e publicar/)!;
    expect(publicar.getAttribute("disabled")).toBeNull();
    await act(() => click(publicar));
    expect(srv.log.map((l) => [l.acao, l.esperado])).toEqual([["mapeamento", "2026-10-31T00:00:00.000Z"], ["rascunho", "2026-10-31T00:00:00.000Z"]]);
    expect(campo(srv.log[1].variables, "Nome da empresa").clientField).toBe("client.name"); // snapshot antigo...
    expect(srv.estado.versoes[0].status).toBe("DRAFT"); // ...recusado: nada publicado
    expect(campo(srv.estado.versoes[0].variables, "Nome da empresa").clientField).toBe("client.legalName"); // mapeamento intacto
    expect(el.textContent).toMatch(/recarregue a página/);
    await act(async () => { soltar(); await Promise.resolve(); });
    expect(srv.log.some((l) => l.acao === "publicar")).toBe(false);
  });

  it("gravação mais nova vinda de fora (outra aba marcou o documento fixo) e Versões sem edição: token novo chega JUNTO com as marcações novas", async () => {
    iniciar(true);
    const el = await montar();
    // Outra aba grava ack no servidor; esta tela só vê ao revalidar (aqui, pelo Salvar mapeamento).
    const d = draft();
    d.acknowledgedStatics = [LITERAL];
    tocar(d);
    await act(() => choose(sel(linhaMapa(el, "{{Nome da empresa}}")), "client.legalName"));
    await act(() => click(byText(el, "button", /Salvar mapeamento/)));
    // O mapeamento foi recusado (a tela estava atrás); recarregar = remontar com o estado do servidor.
    expect(srv.log[0]).toMatchObject({ acao: "mapeamento", esperado: "2026-10-31T00:00:00.000Z" });
    expect(el.textContent).toMatch(/recarregue a página/);
    srv.revalidar();
    await act(async () => {});
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    const r = srv.log.find((l) => l.acao === "rascunho")!;
    expect(r.esperado).toBe("2026-10-31T00:00:01.000Z");
    expect(srv.log.find((l) => l.acao === "publicar")).toBeTruthy();
    expect(srv.estado.versoes[0].acknowledgedStatics).toEqual([LITERAL]); // não apagou a marcação da outra aba
  });

  it("Versões COM edição pendente quando o mapeamento salva: mantém o token antigo e o servidor recusa (sem conteúdo antigo com token novo)", async () => {
    iniciar(true);
    const el = await montar();
    const caixa = all(byTestId(el, "documentos-fixos-versao")!, (e) => e.localName === "input" && e.type === "checkbox")[0];
    await act(() => toggle(caixa)); // edição local não salva em Versões
    await act(() => choose(sel(linhaMapa(el, "{{Nome da empresa}}")), "client.legalName"));
    await act(() => click(byText(el, "button", /Salvar mapeamento/)));
    expect(srv.log[0]).toMatchObject({ acao: "mapeamento" });
    await act(() => click(byText(el, "button", /Salvar e publicar/)));
    const r = srv.log[1];
    expect(r).toMatchObject({ acao: "rascunho", esperado: "2026-10-31T00:00:00.000Z" }); // token da carga, não o novo
    expect(campo(r.variables, "Nome da empresa").clientField).toBe("client.name");
    expect(srv.log.some((l) => l.acao === "publicar")).toBe(false);
    expect(campo(draft().variables, "Nome da empresa").clientField).toBe("client.legalName");
    expect(el.textContent).toMatch(/recarregue a página/);
  });
});
