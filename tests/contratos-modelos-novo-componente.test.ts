import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byTestId, byText, choose, click, type, type MiniElement } from "./support/mini-dom";

/**
 * NOVO MODELO — formulário MONTADO (react-dom/client + act sobre o DOM mínimo de teste). Ações do servidor
 * SIMULADAS com respostas controladas (resolvidas na ordem que o teste escolhe). Dados fictícios.
 *  · escolher o .docx analisa na hora (uma chamada, sem IA); a tabela mostra origem e o que precisa de
 *    configuração;
 *  · trocar o arquivo descarta análise E sugestão de IA tardias do arquivo anterior;
 *  · salvar envia o arquivo atual e o sha256 analisado; erros (arquivo trocado, exceção) são recuperáveis;
 *  · sugestão da IA não apaga o que a pessoa digitou (conflito fica visível); salvando, arquivo/cancelar travados.
 */

installMiniDom();

const mocks = vi.hoisted(() => ({ inspect: vi.fn(), create: vi.fn(), meta: vi.fn(), push: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("@/lib/actions/contract-templates", () => ({ inspectContractTemplateFile: mocks.inspect, createContractTemplate: mocks.create, extractTemplateMeta: mocks.meta }));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let NewTemplateForm: typeof import("@/app/contratos/template-upload-dialog").NewTemplateForm;

beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ NewTemplateForm } = await import("@/app/contratos/template-upload-dialog"));
});

const act = async (fn: () => unknown) => {
  await (React as any).act(async () => {
    await fn();
  });
};
let roots: any[] = [];
async function montar() {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  const salvo = vi.fn();
  await act(() => root.render(React.createElement(NewTemplateForm, { onSaved: salvo, onCancel: () => {} })));
  roots.push(root);
  return { el, salvo };
}
afterEach(async () => {
  for (const r of roots) await act(() => r.unmount());
  roots = [];
  for (const m of Object.values(mocks)) m.mockReset();
});

/** Promessa resolvida quando o teste quiser. */
function adiada<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const resumo = (nome: string, hash: string, vars: { rawName: string; status: string; fieldLabel?: string | null }[]) => ({
  ok: true,
  variables: [],
  warnings: [],
  summary: {
    fileHash: hash, fileName: nome, blocks: [], warnings: [], blockers: [], staticDocuments: [],
    needsConfig: vars.filter((v) => v.status.endsWith("PENDENTE") || v.status.endsWith("PENDENTES")).length,
    variables: vars.map((v) => ({ token: `{{${v.rawName}}}`, rawName: v.rawName, label: v.rawName, type: "text", field: null, fieldLabel: v.fieldLabel ?? null, family: null, status: v.status, note: "nota" })),
  },
});
const docxFile = (nome: string) => new File([new Uint8Array([80, 75, 3, 4])], nome);
async function escolher(el: MiniElement, f: File) {
  const input = all(el, (e) => e.localName === "input" && e.type === "file")[0];
  (input as any).files = [f];
  await act(() => input.dispatchEvent(new ((globalThis as any).window.Event)("change")));
}
/** O `action` do <form> como o Next o chama (React 18.3 da suíte não submete form por função). */
function acaoDoForm(el: MiniElement): (fd: FormData) => void {
  const f = all(el, (e) => e.localName === "form")[0];
  const k = Object.keys(f).find((x) => x.startsWith("__reactProps$"))!;
  return (f as any)[k].action;
}
const linhas = (el: MiniElement) => all(el, (e) => (e.getAttribute("data-testid") ?? "").startsWith("var-")).map((e) => e.getAttribute("data-testid"));

describe("novo modelo montado: análise automática, arquivo trocado e salvar", () => {
  it("escolher o .docx analisa na hora (1 chamada, sem IA); tabela com origem e pendências", async () => {
    mocks.inspect.mockResolvedValueOnce(resumo("a.docx", "a".repeat(64), [
      { rawName: "Razão social", status: "MAPEADA", fieldLabel: "Empresa · Razão social" },
      { rawName: "Observação", status: "LIVRE" },
      { rawName: "Foro", status: "TEXTO_FIXO_PENDENTE" },
    ]));
    const { el } = await montar();
    await escolher(el, docxFile("a.docx"));
    expect(mocks.inspect).toHaveBeenCalledTimes(1);
    expect((mocks.inspect.mock.calls[0][0] as FormData).get("file")).toMatchObject({ name: "a.docx" });
    expect(mocks.meta).not.toHaveBeenCalled();
    expect(linhas(el)).toEqual(["var-Razão social", "var-Observação", "var-Foro"]);
    expect(byTestId(el, "var-Razão social")!.textContent).toMatch(/Empresa · Razão social.*Pronta/);
    expect(byTestId(el, "var-Observação")!.textContent).toMatch(/Preenchida em cada contrato/);
    expect(byTestId(el, "var-Foro")!.textContent).toMatch(/Texto fixo do modelo \(a definir na versão\).*Precisa de configuração/);
    expect(byTestId(el, "analise-pendencias")!.textContent).toMatch(/1 item\(ns\) precisa/);
  });

  it("trocar o arquivo com a análise anterior ainda em voo: resposta tardia do arquivo antigo é descartada", async () => {
    const a = adiada<any>();
    const b = adiada<any>();
    mocks.inspect.mockReturnValueOnce(a.promise).mockReturnValueOnce(b.promise);
    const { el } = await montar();
    await escolher(el, docxFile("a.docx"));
    await escolher(el, docxFile("b.docx"));
    await act(() => b.resolve(resumo("b.docx", "b".repeat(64), [{ rawName: "Só do B", status: "LIVRE" }])));
    await act(() => a.resolve(resumo("a.docx", "a".repeat(64), [{ rawName: "Só do A", status: "LIVRE" }])));
    expect(linhas(el)).toEqual(["var-Só do B"]);
    expect(byTestId(el, "analise-modelo")!.textContent).toMatch(/b\.docx/);
  });

  it("sugestão de IA (só por clique) que chega depois de trocar o DOCX é descartada", async () => {
    const ia = adiada<any>();
    mocks.inspect
      .mockResolvedValueOnce(resumo("a.docx", "a".repeat(64), [{ rawName: "X", status: "LIVRE" }]))
      .mockResolvedValueOnce(resumo("b.docx", "b".repeat(64), [{ rawName: "Y", status: "LIVRE" }]));
    mocks.meta.mockReturnValueOnce(ia.promise);
    const { el } = await montar();
    await escolher(el, docxFile("a.docx"));
    await act(() => click(byText(el, "button", /sugerir dados comerciais com IA/)));
    expect(mocks.meta).toHaveBeenCalledTimes(1);
    await escolher(el, docxFile("b.docx"));
    await act(() => ia.resolve({ ok: true, data: { commercialType: "TCV", billingModel: "UPFRONT", durationType: "ANNUAL", durationMonths: 12, monthlyAmount: null, totalAmount: 9999, defaultDueDay: null, includedServices: ["Serviço do A"] } }));
    expect(el.textContent).not.toMatch(/Campos preenchidos pela IA/);
    const tipo = all(el, (e) => e.localName === "select" && e.getAttribute("name") === "commercialType")[0];
    expect(tipo.value).toBe("");
    expect(all(el, (e) => e.getAttribute("name") === "includedServices")[0].value).toBe("");
    expect(linhas(el)).toEqual(["var-Y"]);
  });

  it("salvar envia o arquivo ATUAL e o hash analisado; arquivo trocado/exceção: mensagem, botão liberado, nada repetido; depois salva", async () => {
    mocks.inspect.mockResolvedValueOnce(resumo("b.docx", "b".repeat(64), [{ rawName: "Y", status: "LIVRE" }]));
    const { el, salvo } = await montar();
    await escolher(el, docxFile("b.docx"));
    const fd = () => { const f = new FormData(); f.set("name", "Modelo fictício"); return f; };
    mocks.create.mockResolvedValueOnce({ ok: false, code: "ARQUIVO_TROCADO", error: "O arquivo enviado não é o que foi analisado." });
    await act(() => acaoDoForm(el)(fd()));
    const enviado = mocks.create.mock.calls[0][0] as FormData;
    expect(enviado.get("expectedFileHash")).toBe("b".repeat(64));
    expect(enviado.get("file")).toMatchObject({ name: "b.docx" });
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/não é o que foi analisado/);
    expect(byText(el, "button", /Salvar como rascunho/)!.hasAttribute("disabled")).toBe(false);
    mocks.create.mockRejectedValueOnce(new Error("Prisma: violates constraint xyz"));
    await act(() => acaoDoForm(el)(fd()));
    const alerta = all(el, (e) => e.getAttribute("role") === "alert")[0].textContent;
    expect(alerta).toMatch(/Não foi possível confirmar se o modelo foi salvo/);
    expect(alerta).not.toMatch(/Prisma|constraint/);
    expect(mocks.create).toHaveBeenCalledTimes(2);
    expect(salvo).not.toHaveBeenCalled();
    mocks.create.mockResolvedValueOnce({ ok: true, id: "tpl-novo", versionId: "v1" });
    await act(() => acaoDoForm(el)(fd()));
    expect(salvo).toHaveBeenCalledWith("tpl-novo");
  });

  it("erro na análise é recuperável (tentar de novo); arquivo que não é .docx nem chega ao servidor", async () => {
    mocks.inspect.mockResolvedValueOnce({ ok: false, error: "Arquivo inválido — envie um .docx (Word) válido." })
      .mockResolvedValueOnce(resumo("c.docx", "c".repeat(64), [{ rawName: "Z", status: "LIVRE" }]));
    const { el } = await montar();
    await escolher(el, docxFile("c.docx"));
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/Arquivo inválido/);
    await act(() => click(byText(el, "button", /Tentar analisar de novo/)));
    expect(linhas(el)).toEqual(["var-Z"]);
    await escolher(el, docxFile("planilha.xlsx"));
    expect(mocks.inspect).toHaveBeenCalledTimes(2);
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/\.docx/);
    expect(byTestId(el, "analise-modelo")).toBeNull();
  });

  it("sugestão da IA NÃO remonta o formulário: nome/descrição ficam; campo digitado com outro valor é preservado e a sugestão aparece; vazios recebem e ficam marcados", async () => {
    const ia = adiada<any>();
    mocks.inspect.mockResolvedValueOnce(resumo("a.docx", "a".repeat(64), [{ rawName: "X", status: "LIVRE" }]));
    mocks.meta.mockReturnValueOnce(ia.promise);
    const { el } = await montar();
    await escolher(el, docxFile("a.docx"));
    const campo = (n: string) => all(el, (e) => e.getAttribute("name") === n)[0];
    await act(() => type(campo("name"), "Modelo digitado à mão"));
    await act(() => type(campo("description"), "Descrição digitada"));
    await act(() => choose(campo("commercialType"), "MRR"));
    await act(() => type(campo("monthlyAmount"), "1.500,00"));
    const nomeAntes = campo("name");
    await act(() => click(byText(el, "button", /sugerir dados comerciais com IA/)));
    await act(() => ia.resolve({ ok: true, data: { commercialType: "TCV", billingModel: "MONTHLY", durationType: null, durationMonths: 12, monthlyAmount: 1200, totalAmount: null, defaultDueDay: 10, includedServices: ["Tráfego pago"] } }));
    // Mesmo elemento (não remontou) e valores digitados intactos.
    // Comparação booleana: falhar com toBe imprimiria o grafo inteiro do DOM de teste.
    expect(campo("name") === nomeAntes).toBe(true);
    expect(campo("name").value).toBe("Modelo digitado à mão");
    expect(campo("description").value).toBe("Descrição digitada");
    // Conflitos: mantido o que a pessoa digitou, sugestão visível.
    expect(campo("commercialType").value).toBe("MRR");
    expect(byTestId(el, "conflito-commercialType")!.textContent).toMatch(/IA sugeriu “TCV.*mantido o que você digitou/);
    expect(campo("monthlyAmount").value).toBe("1.500,00");
    expect(byTestId(el, "conflito-monthlyAmount")!.textContent).toMatch(/1200,00/);
    // Vazios recebem a sugestão, marcados.
    expect(campo("durationMonths").value).toBe("12");
    expect(byTestId(el, "sugerido-durationMonths")).not.toBeNull();
    expect(campo("billingModel").value).toBe("MONTHLY");
    expect(campo("includedServices").value).toBe("Tráfego pago");
    expect(campo("defaultDueDay").value).toBe("10");
    // A pessoa decide usar uma sugestão em conflito.
    await act(() => click(byText(byTestId(el, "conflito-monthlyAmount")!, "button", /Usar sugestão/)));
    expect(campo("monthlyAmount").value).toBe("1200,00");
    expect(byTestId(el, "conflito-monthlyAmount")).toBeNull();
    // Trocar o arquivo tira só as sugestões não mexidas; o digitado fica.
    mocks.inspect.mockResolvedValueOnce(resumo("b.docx", "b".repeat(64), [{ rawName: "Y", status: "LIVRE" }]));
    await escolher(el, docxFile("b.docx"));
    expect(campo("name").value).toBe("Modelo digitado à mão");
    expect(campo("monthlyAmount").value).toBe("1200,00");
    expect(campo("durationMonths").value).toBe("");
    expect(campo("includedServices").value).toBe("");
  });

  it("salvando: arquivo, cancelar e IA travados; tentativa de trocar o arquivo é ignorada; o sucesso navega para o modelo do arquivo salvo", async () => {
    const criacao = adiada<any>();
    mocks.inspect.mockResolvedValueOnce(resumo("a.docx", "a".repeat(64), [{ rawName: "X", status: "LIVRE" }]));
    mocks.create.mockReturnValueOnce(criacao.promise);
    const busy = vi.fn();
    const el = (globalThis as any).document.createElement("div") as MiniElement;
    (globalThis as any).document.body.appendChild(el);
    const root = ReactDOM.createRoot(el as any);
    const salvo = vi.fn();
    await act(() => root.render(React.createElement(NewTemplateForm, { onSaved: salvo, onCancel: () => {}, onBusyChange: busy })));
    roots.push(root);
    await escolher(el, docxFile("a.docx"));
    const f = new FormData();
    f.set("name", "Modelo fictício");
    await act(() => { acaoDoForm(el)(f); });
    const input = all(el, (e) => e.localName === "input" && e.type === "file")[0];
    expect(input.hasAttribute("disabled")).toBe(true);
    expect(byText(el, "button", /^Cancelar/)!.hasAttribute("disabled")).toBe(true);
    expect(byText(el, "button", /sugerir dados comerciais com IA/)!.hasAttribute("disabled")).toBe(true);
    expect(byText(el, "button", /Salvando/)).not.toBeNull();
    expect(busy).toHaveBeenLastCalledWith(true);
    // Mesmo que um evento de troca chegue (ex.: navegador/automação), ele é ignorado enquanto salva.
    await escolher(el, docxFile("b.docx"));
    expect(mocks.inspect).toHaveBeenCalledTimes(1);
    expect(byTestId(el, "analise-modelo")!.textContent).toMatch(/a\.docx/);
    await act(() => criacao.resolve({ ok: true, id: "tpl-a", versionId: "v1" }));
    expect((mocks.create.mock.calls[0][0] as FormData).get("file")).toMatchObject({ name: "a.docx" });
    expect(salvo).toHaveBeenCalledWith("tpl-a");
    expect(busy).toHaveBeenLastCalledWith(false);
    expect(input.hasAttribute("disabled")).toBe(false);
  });
});
