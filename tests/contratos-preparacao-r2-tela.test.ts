import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byId, byTestId, byText, click, choose, toggle, type, type MiniElement } from "./support/mini-dom";

/**
 * PREPARAÇÃO SIMPLIFICADA — cenários da revisão Root R1 no componente REAL (04/11/2026). DOM mínimo, relógio
 * controlado, ações do servidor SIMULADAS (com respostas penduradas/atrasadas/falhas), dados fictícios.
 *  1. fila do autosave: a edição mais recente é a que fica salva; nada é anunciado salvo antes da própria
 *     confirmação; "Tentar de novo" usa a mesma fila;
 *  2. identidade do cliente: retomada, escolha, "sem cliente" e criação usam o mesmo controle; resposta atrasada
 *     não substitui a mais nova; carregamento/erro bloqueiam a geração;
 *  3. atualização do cadastro presa à identidade do cliente;
 *  4. identidade da página (dossiê/modelo/versão publicada) e versão do modelo enviada na geração;
 *  5. trava da geração: duplo clique, rascunho bloqueado, exceção;
 *  6. lacunas do cadastro, foco das pendências, modalidades avulsa/personalizada, criação no manual, CEP.
 */
installMiniDom();
const m = vi.hoisted(() => ({ push: vi.fn(), gerar: vi.fn(), salvar: vi.fn(), descartar: vi.fn(), buscar: vi.fn(), clienteDe: vi.fn(), atualizar: vi.fn(), criar: vi.fn(), criarManual: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ href, children, ...p }: any) => createElement("a", { href, ...p }, children) };
});
vi.mock("@/lib/actions/contract-templates", () => ({ generateContractFromTemplate: m.gerar }));
vi.mock("@/lib/actions/contract-intake", () => ({ createClientFromIntakeAction: m.criar }));
vi.mock("@/lib/actions/contract-preparation", () => ({
  saveGenerationDraftAction: m.salvar, discardGenerationDraftAction: m.descartar, searchClientsForContractAction: m.buscar, clientForContractAction: m.clienteDe,
  updateClientFromContractAction: m.atualizar, createClientFromContractSheetAction: m.criarManual,
}));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let GenerateWizard: typeof import("@/app/contratos/[id]/gerar/generate-wizard").GenerateWizard;
let P: typeof import("@/lib/contracts/preparation");
beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ GenerateWizard } = await import("@/app/contratos/[id]/gerar/generate-wizard"));
  P = await import("@/lib/contracts/preparation");
});
const act = async (fn: () => unknown) => { await (React as any).act(async () => { await fn(); }); };
let roots: any[] = [];
async function mount(node: any) {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(node));
  roots.push(root);
  return el;
}
const rerender = (node: any) => act(() => roots[roots.length - 1].render(node));
afterEach(async () => {
  for (const r of roots) await act(() => r.unmount());
  roots = [];
  vi.useRealTimers();
  for (const f of Object.values(m)) f.mockReset();
});
const relogio = () => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
const avancar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
const pendurada = () => {
  let fim: (v: any) => void = () => {};
  let falha: (e: any) => void = () => {};
  const p = new Promise((r, j) => { fim = r; falha = j; });
  return { p, fim: (v: any) => act(() => fim(v)), falha: (e: any) => act(() => falha(e)) };
};

const PARTES = {
  company: { tradeName: "Fantasia Fictícia", legalName: "Empresa Fictícia LTDA", documentNumber: "11222333000181", email: "contato@ficticia.teste", phone: "", address: "Rua Fictícia, 10", postalCode: "40000000", city: "Salvador", state: "BA", segment: "" },
  representative: { name: "Pessoa Fictícia", cpf: "52998224725", email: "assinatura@ficticia.teste", phone: "", role: "sócia" },
};
const TEMPLATE = { id: "tpl-1", name: "Modelo Fictício", description: null, commercialType: "MRR", variables: [], blocks: [], templateVersion: 1 };
const CLIENTE = { id: "cli-1", name: "Fantasia Fictícia", legalName: "Empresa Fictícia LTDA", document: "11222333000181", email: "contato@ficticia.teste", phone: null, address: "Rua Fictícia, 10 — CEP 40000000", legalRepresentative: "Pessoa Fictícia", city: "Salvador", state: "BA", segment: null, paymentDay: null };
const CLI_B = { id: "cli-b", name: "Cliente B Fictício", legalName: "B Fictícia LTDA", document: "45723174000110", email: "b@ficticio.teste", phone: null, address: "Av. B, 2", legalRepresentative: "Pessoa B", city: "Recife", state: "PE", segment: null, paymentDay: null };
const CLI_C = { ...CLI_B, id: "cli-c", name: "Cliente C Fictício", legalName: "C Fictícia LTDA", document: "11444777000161", legalRepresentative: "Pessoa C" };
const CTX = { templateVersionId: "tv-1", templateVersion: 1, caseVersionNumber: 1, clientId: "cli-1" };
const caso = (over: any = {}) => ({ id: "case-1", title: "Contrato Fictício", origin: "INTERNAL", currentVersionNumber: 1, currentVersionId: "ver-1", parties: structuredClone(PARTES), terms: null, values: {}, ...over });
const props = (over: any = {}) => ({ template: TEMPLATE as any, clients: [CLIENTE], preselectedClientId: "cli-1", caseData: caso() as any, draftContext: CTX, permissions: { createClient: true, updateClient: true }, ...over });
const wizard = (over: any = {}) => React.createElement(GenerateWizard, props(over));
const CONDICOES: Record<string, string> = { "ct-monthly": "1.000,00", "ct-start": "2026-11-01", "ct-duration": "3", "ct-first-due": "2026-11-10" };
async function preencher(el: MiniElement, campos = CONDICOES) { for (const [id, v] of Object.entries(campos)) await act(() => type(byId(el, id), v)); }
const salvoOk = (revision: number) => ({ ok: true, revision, savedAt: "2026-11-04T15:00:00.000Z" });
const estado = (el: MiniElement) => byTestId(el, "estado-rascunho")!.textContent;
const botaoGerar = (el: MiniElement) => byText(el, "button", /Gerar e visualizar|Gerando/)!;
const espera = () => act(async () => { await new Promise((r) => setTimeout(r, 5)); });
const dadosDoRascunho = (over: any = {}) => ({
  v: 1, clientId: "cli-b", skipClient: false, parties: { ...structuredClone(PARTES), company: { ...PARTES.company, tradeName: "Ficha do Rascunho", legalName: "Rascunho LTDA" } },
  form: { ...P.formFromTerms(null, "MRR"), monthly: "2.000,00", startDate: "2026-12-01", durationValue: "6", endDate: "2027-05-31", firstDueDate: "2026-12-10" },
  personalized: false, schedule: [], values: {}, clauseChoices: {}, name: "Do rascunho", reason: "", ...over,
});
const comRascunho = (data: any, over: any = {}) => ({ draft: { revision: 4, draft: { data, savedAt: "2026-11-04T12:00:00.000Z", context: { ...CTX, clientId: data.clientId }, stale: [] } }, ...over });

describe("R1·1 fila do autosave", () => {
  it("duas esperas atrás de uma gravação pendurada: a edição FINAL é a gravada (coalescida), não a intermediária", async () => {
    relogio();
    const a = pendurada();
    m.salvar.mockImplementationOnce(() => a.p).mockResolvedValue(salvoOk(2));
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-monthly"), "1.000,00"));
    await avancar(1300);
    await act(() => type(byId(el, "ct-duration"), "6"));
    await avancar(1300);
    await act(() => type(byId(el, "ct-duration"), "9"));
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalledTimes(1);
    await a.fim(salvoOk(1));
    await avancar(10);
    const ultima = m.salvar.mock.calls[m.salvar.mock.calls.length - 1][0];
    expect(ultima.data.form.durationValue).toBe("9");
    expect(ultima.expectedRevision).toBe(1);
    expect(estado(el)).toMatch(/Rascunho salvo às/);
  });

  it("edição feita durante a gravação não é anunciada como salva pela resposta da gravação anterior", async () => {
    relogio();
    const a = pendurada();
    const b = pendurada();
    m.salvar.mockImplementationOnce(() => a.p).mockImplementationOnce(() => b.p);
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-monthly"), "1.000,00"));
    await avancar(1300);
    await act(() => type(byId(el, "ct-duration"), "6"));
    await a.fim(salvoOk(1));
    expect(estado(el)).not.toMatch(/Rascunho salvo/);
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalledTimes(2);
    expect(estado(el)).toMatch(/Salvando/);
    await b.fim(salvoOk(2));
    expect(estado(el)).toMatch(/Rascunho salvo às/);
  });

  it("Tentar de novo usa a mesma fila: com a nova tentativa em voo, o autosave seguinte espera (nada em paralelo)", async () => {
    relogio();
    const h = pendurada();
    m.salvar.mockResolvedValueOnce({ ok: false, code: "FALHA", error: "Sem conexão com o servidor." }).mockImplementationOnce(() => h.p).mockResolvedValue(salvoOk(2));
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-monthly"), "1.000,00"));
    await avancar(1300);
    expect(estado(el)).toMatch(/Rascunho não salvo/);
    await act(() => type(byId(el, "ct-duration"), "6"));
    await act(() => click(byText(byTestId(el, "estado-rascunho")!, "button", /Tentar de novo/)));
    expect(m.salvar).toHaveBeenCalledTimes(2);
    await avancar(1300); // o autosave da edição dispara com a nova tentativa ainda pendurada
    expect(m.salvar).toHaveBeenCalledTimes(2);
    await h.fim(salvoOk(1));
    await avancar(10);
    expect(m.salvar.mock.calls[m.salvar.mock.calls.length - 1][0]).toMatchObject({ expectedRevision: 1, data: { form: { durationValue: "6" } } });
    expect(estado(el)).toMatch(/Rascunho salvo às/);
  });
});

describe("R1·2 identidade do cliente em retomada, escolha, sem cliente e falha", () => {
  it("pré-selecionado A + retomar rascunho 'sem cliente': A sai do estado e da geração", async () => {
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho({ clientId: null, skipClient: true })) }));
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Fantasia Fictícia/);
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    expect(byTestId(el, "cliente-vinculado")).toBeNull();
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-9" });
    await act(() => click(botaoGerar(el)));
    expect((m.gerar.mock.calls[0][0] as FormData).has("clientId")).toBe(false);
  });

  it("retomar B (leitura pendurada) e depois escolher C: a resposta de B não substitui C", async () => {
    const lerB = pendurada();
    m.clienteDe.mockImplementationOnce(() => lerB.p).mockResolvedValueOnce({ ok: true, client: CLI_C });
    m.buscar.mockResolvedValue({ ok: true, items: [{ id: "cli-c", name: "Cliente C Fictício", legalName: null, document: CLI_C.document, city: null, state: null }], page: 0, hasMore: false });
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho()) }));
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    const trocar = byText(el, "button", /Trocar cliente/);
    if (trocar) await act(() => click(trocar));
    const busca = byTestId(el, "busca-cliente")!;
    await act(() => type(all(busca, (e) => e.localName === "input")[0], "Cliente C"));
    await act(() => click(byText(busca, "button", /^Buscar$/)));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /Cliente C Fictício/)));
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Cliente C/);
    await lerB.fim({ ok: true, client: CLI_B });
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Cliente C/);
  });

  it("retomar B com A pré-selecionado: até B carregar, a geração fica bloqueada (nunca cliente A com a ficha de B)", async () => {
    const lerB = pendurada();
    m.clienteDe.mockImplementationOnce(() => lerB.p);
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho()) }));
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    expect(byTestId(el, "cliente-vinculado")?.textContent ?? "").not.toMatch(/Fantasia Fictícia/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(true);
    expect(byTestId(el, "pendencias")!.textContent).toMatch(/Carregando o cliente/);
    await lerB.fim({ ok: true, client: CLI_B });
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Cliente B/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(false);
  });

  it("falha ao carregar o cliente do rascunho: erro explícito e geração bloqueada", async () => {
    m.clienteDe.mockResolvedValueOnce({ ok: false, error: "Cliente não encontrado." });
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho()) }));
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    expect(byTestId(el, "pendencias")!.textContent).toMatch(/Não foi possível carregar o cliente/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(true);
  });

  it("escolher A pendurado e marcar 'Sem cliente': a resposta de A é ignorada", async () => {
    const lerA = pendurada();
    m.clienteDe.mockImplementationOnce(() => lerA.p);
    const el = await mount(wizard({ clients: [], preselectedClientId: null, caseData: caso({ origin: "FORM" }), draftContext: { ...CTX, clientId: null }, candidates: [{ id: "cli-1", name: "Fantasia Fictícia", legalName: null, document: "11222333000181", city: null, state: null, by: "document" }] }));
    await act(() => click(byText(el, "button", /Vincular a este cliente/)));
    const semCliente = all(el, (e) => e.localName === "input" && e.type === "checkbox" && /Sem cliente/.test((e.parentNode as MiniElement).textContent))[0];
    await act(() => toggle(semCliente));
    await lerA.fim({ ok: true, client: CLIENTE });
    expect(byTestId(el, "cliente-vinculado")).toBeNull();
    expect(byTestId(el, "resumo-conferencia")?.textContent ?? "").not.toMatch(/Cliente\s*Fantasia/);
  });
});

describe("R1·3 atualizar cadastro presa ao cliente", () => {
  const comDiferenca = () => wizard({ caseData: caso({ parties: { ...structuredClone(PARTES), company: { ...PARTES.company, legalName: "Razão Corrigida LTDA" } } }) });
  async function abrirAtualizar(el: MiniElement) {
    await act(() => click(byText(byTestId(el, "atualizar-cadastro")!, "button", /Atualizar também o cadastro/)));
    const box = byTestId(el, "atualizar-cadastro")!;
    await act(() => toggle(all(box, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    return box;
  }
  async function trocarPara(el: MiniElement, c: any) {
    m.buscar.mockResolvedValue({ ok: true, items: [{ id: c.id, name: c.name, legalName: null, document: c.document, city: null, state: null }], page: 0, hasMore: false });
    m.clienteDe.mockResolvedValueOnce({ ok: true, client: c });
    await act(() => click(byText(el, "button", /Trocar cliente/)));
    const busca = byTestId(el, "busca-cliente")!;
    await act(() => type(all(busca, (e) => e.localName === "input")[0], c.name));
    await act(() => click(byText(busca, "button", /^Buscar$/)));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", new RegExp(c.name))));
  }

  it("sucesso que chega depois de trocar para B não aparece em B nem vira a base de comparação de B", async () => {
    const upd = pendurada();
    m.atualizar.mockImplementationOnce(() => upd.p);
    const el = await mount(comDiferenca());
    const box = await abrirAtualizar(el);
    await act(() => click(byText(box, "button", /^Atualizar cadastro$/)));
    await trocarPara(el, CLI_B);
    await upd.fim({ ok: true, clientId: "cli-1", changed: ["legalName"] });
    expect(el.textContent).not.toMatch(/Cadastro do cliente atualizado/);
    expect(byTestId(el, "atualizar-cadastro")).toBeNull(); // ficha de B = cadastro de B
  });

  it("conflito e releitura do cadastro A que chegam depois de trocar para B são ignorados", async () => {
    const lerA = pendurada();
    m.atualizar.mockResolvedValueOnce({ ok: false, code: "CONFLITO", error: "O cadastro foi alterado depois que esta tela abriu.", current: { legalName: "Outra LTDA" } });
    m.clienteDe.mockImplementationOnce(() => lerA.p);
    const el = await mount(comDiferenca());
    const box = await abrirAtualizar(el);
    await act(() => click(byText(box, "button", /^Atualizar cadastro$/)));
    await trocarPara(el, CLI_B);
    await lerA.fim({ ok: true, client: { ...CLIENTE, legalName: "Outra LTDA" } });
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Cliente B/);
    expect(byTestId(el, "atualizar-cadastro")).toBeNull();
    expect(el.textContent).not.toMatch(/Outra LTDA/);
  });

  it("atualização em voo: segundo clique não dispara outra chamada", async () => {
    const upd = pendurada();
    m.atualizar.mockImplementationOnce(() => upd.p);
    const el = await mount(comDiferenca());
    const box = await abrirAtualizar(el);
    const botao = byText(box, "button", /^Atualizar cadastro$|Atualizando/)!;
    await act(() => { click(botao); click(botao); });
    expect(m.atualizar).toHaveBeenCalledTimes(1);
    await upd.fim({ ok: true, clientId: "cli-1", changed: ["legalName"] });
  });
});

describe("R1·4 identidade da página e versão do modelo na geração", () => {
  it("navegar do dossiê A para o B (mesmo segmento) recomeça a tela: nada do A sobra no B", async () => {
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-name"), "Editado no A"));
    await act(() => type(byId(el, "ct-monthly"), "4.444,00"));
    await rerender(wizard({ caseData: caso({ id: "case-2", title: "Contrato B", currentVersionId: "ver-b" }), draftContext: { ...CTX } }));
    expect(byId(el, "ct-name")!.value).toBe("Contrato B");
    expect(byId(el, "ct-monthly")!.value).toBe("");
  });

  it("versão publicada nova no refresh: a tela recomeça sobre a v2 (não valida o estado da v1)", async () => {
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-name"), "Editado na v1"));
    await rerender(wizard({ template: { ...TEMPLATE, templateVersion: 2 }, draftContext: { ...CTX, templateVersionId: "tv-2", templateVersion: 2 } }));
    expect(byId(el, "ct-name")!.value).toBe("Contrato Fictício");
  });

  it("refresh do mesmo dossiê com o cliente recém-vinculado NÃO recomeça a tela", async () => {
    const semVinculo = { clients: [], preselectedClientId: null, caseData: caso({ origin: "FORM" }), draftContext: { ...CTX, clientId: null } };
    const el = await mount(wizard(semVinculo));
    await act(() => type(byId(el, "ct-name"), "Mantido"));
    // Depois de criar/vincular o cliente, a página do MESMO dossiê volta com o cliente: a tela não recomeça.
    await rerender(wizard({ ...semVinculo, clients: [{ ...CLIENTE }], preselectedClientId: "cli-1", draftContext: { ...CTX, clientId: "cli-1" } }));
    expect(byId(el, "ct-name")!.value).toBe("Mantido");
  });

  it("a geração envia a versão publicada conferida (o servidor recusa se outra foi publicada)", async () => {
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    const el = await mount(wizard());
    await preencher(el);
    await act(() => click(botaoGerar(el)));
    expect((m.gerar.mock.calls[0][0] as FormData).get("expectedTemplateVersionId")).toBe("tv-1");
  });
});

describe("R1·5 trava da geração", () => {
  it("duplo clique enquanto espera a gravação em voo: uma geração só", async () => {
    relogio();
    const a = pendurada();
    m.salvar.mockImplementationOnce(() => a.p);
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    const el = await mount(wizard());
    await preencher(el);
    await avancar(1300);
    await act(() => { click(botaoGerar(el)); click(botaoGerar(el)); });
    await a.fim(salvoOk(3));
    await avancar(10);
    expect(m.gerar).toHaveBeenCalledTimes(1);
  });

  it("rascunho bloqueado (outra aba): o botão de gerar fica desabilitado e diz por quê", async () => {
    relogio();
    m.salvar.mockResolvedValueOnce({ ok: false, code: "CONFLICT", error: "O rascunho foi alterado em outra aba ou já foi usado para gerar. Recarregue para continuar." });
    const el = await mount(wizard());
    await preencher(el);
    await avancar(1300);
    expect(estado(el)).toMatch(/outra aba/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(true);
  });

  it("exceção/transporte na geração: a tela não cai, diz que o resultado é incerto e não reenvia sozinha", async () => {
    m.gerar.mockRejectedValueOnce(new Error("fetch failed"));
    const el = await mount(wizard());
    await preencher(el);
    await act(() => click(botaoGerar(el)));
    await espera();
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0]?.textContent ?? "").toMatch(/Não foi possível confirmar se a versão foi gerada/);
    expect(m.gerar).toHaveBeenCalledTimes(1);
    expect(m.push).not.toHaveBeenCalled();
    expect(botaoGerar(el).textContent).toMatch(/Gerar e visualizar/);
  });
});

describe("R1·6 lacunas, foco, modalidades, criação no manual e CEP", () => {
  it("vincular: lacuna da ficha que o cadastro tem vira 'Usar do cadastro' (sem redigitar)", async () => {
    m.clienteDe.mockResolvedValueOnce({ ok: true, client: { ...CLIENTE, phone: "71 3333-0000" } });
    const semFone = { ...structuredClone(PARTES), company: { ...PARTES.company, email: "", phone: "" } };
    const el = await mount(wizard({ clients: [], preselectedClientId: null, caseData: caso({ origin: "FORM", parties: semFone }), draftContext: { ...CTX, clientId: null }, candidates: [{ id: "cli-1", name: "Fantasia Fictícia", legalName: null, document: "11222333000181", city: null, state: null, by: "document" }] }));
    await act(() => click(byText(el, "button", /Vincular a este cliente/)));
    const dif = byTestId(el, "diferencas-cadastro")!;
    expect(dif.textContent).toMatch(/E-mail de contato da empresa: contrato \(vazio\) · cadastro contato@ficticia\.teste/);
    const linha = all(dif, (e) => e.localName === "li" && /E-mail de contato/.test(e.textContent))[0];
    await act(() => click(byText(linha, "button", /Usar do cadastro/)));
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/contato@ficticia\.teste/);
  });

  it("dossiê já vinculado com divergências: as fontes aparecem para conferir ao abrir", async () => {
    const el = await mount(wizard({ caseData: caso({ parties: { ...structuredClone(PARTES), company: { ...PARTES.company, legalName: "Razão Antiga LTDA" } } }) }));
    expect(byTestId(el, "diferencas-cadastro")!.textContent).toMatch(/Razão social: contrato Razão Antiga LTDA · cadastro Empresa Fictícia LTDA/);
  });

  it("pendência de variável derivada aponta o campo da ficha e abre 'Mais campos'", async () => {
    const tpl = { ...TEMPLATE, variables: [{ rawName: "cep", originalToken: "{{CEP}}", label: "CEP do contratante", type: "TEXT", required: true, key: "cep", clientField: "client.postalCode" }] };
    const el = await mount(wizard({ template: tpl, caseData: caso({ parties: { ...structuredClone(PARTES), company: { ...PARTES.company, postalCode: "" } } }) }));
    await preencher(el);
    await act(() => click(byText(byTestId(el, "pendencias")!, "button", /CEP do contratante/)));
    await espera();
    expect((globalThis as any).document.activeElement).toBe(byId(el, "ct-company-postalCode"));
  });

  it("pendência de campo dentro de 'Mais opções' abre o recolhido antes de focar", async () => {
    const tpl = { ...TEMPLATE, variables: [{ rawName: "assinatura", originalToken: "{{Data de assinatura}}", label: "Data de assinatura do contrato", type: "DATE", required: true, key: "data_assinatura", clientField: "contract.signatureDate" }] };
    const el = await mount(wizard({ template: tpl }));
    await preencher(el);
    await act(() => click(byText(byTestId(el, "pendencias")!, "button", /Data de assinatura do contrato/)));
    await espera();
    const campo = byId(el, "ct-signature")!;
    let d: any = campo.parentNode;
    while (d && d.localName !== "details") d = d.parentNode;
    expect(d?.hasAttribute("open")).toBe(true);
    expect((globalThis as any).document.activeElement).toBe(campo);
  });

  it("modalidade avulsa: não parece TCV; caminho explícito em Personalizar com total e parcelas", async () => {
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    const el = await mount(wizard());
    await act(() => choose(byId(el, "ct-modality"), "ONE_TIME"));
    await preencher(el, { "ct-start": "2026-11-01", "ct-duration": "2", "ct-first-due": "2026-11-10" });
    expect(byTestId(el, "pagamento-usual")!.textContent).not.toMatch(/pagamento único|à vista/i);
    expect(byTestId(el, "pendencias")!.textContent).toMatch(/Personalizar pagamentos/);
    await act(() => click(byText(el, "button", /Personalizar pagamentos/)));
    await preencher(el, { "ct-total": "2.000,00", "ct-installments": "2" });
    await act(() => click(botaoGerar(el)));
    expect(JSON.parse(String((m.gerar.mock.calls[0][0] as FormData).get("terms")))).toMatchObject({ modality: "ONE_TIME", totalCents: 200_000, installmentCount: 2, upfrontPayment: false });
  });

  it("contrato manual: criar cliente pela MESMA ficha (sem comercial, sem caso) e vincular à tela", async () => {
    m.criarManual.mockResolvedValueOnce({ ok: false, code: "RESULTADO_INCERTO", error: "Não foi possível confirmar se o cliente foi criado. Use “Tentar de novo” nesta mesma confirmação." })
      .mockResolvedValueOnce({ ok: true, clientId: "cli-n", name: "Fantasia Fictícia", alreadyLinked: true, client: { ...CLIENTE, id: "cli-n" } });
    const el = await mount(wizard({ caseData: null, clients: [], preselectedClientId: null, draftContext: { ...CTX, caseVersionNumber: null, clientId: null } }));
    await act(() => click(byText(el, "button", /Editar informações/)));
    await act(() => type(byId(el, "ct-company-tradeName"), "Fantasia Fictícia"));
    await act(() => type(byId(el, "ct-company-documentNumber"), "11222333000181"));
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar cliente com estes dados/)));
    await act(() => toggle(all(byTestId(el, "criar-cliente")!, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar e vincular|Criar cliente/)));
    expect(m.criarManual).toHaveBeenCalledTimes(1);
    expect(byTestId(el, "criar-cliente")!.textContent).toMatch(/Não foi possível confirmar se o cliente foi criado/);
    // Resultado incerto: a repetição é da MESMA tentativa (o servidor devolve o já criado, sem duplicar).
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Tentar de novo/)));
    expect(m.criarManual).toHaveBeenCalledTimes(2);
    expect(typeof m.criarManual.mock.calls[0][0].attemptId).toBe("string");
    expect(m.criarManual.mock.calls[1][0].attemptId).toBe(m.criarManual.mock.calls[0][0].attemptId);
    expect(m.criarManual.mock.calls[0][0]).toMatchObject({ confirmed: true, name: "Fantasia Fictícia", document: "11222333000181", modality: null, monthlyValue: null, paymentDay: null });
    expect(m.criarManual.mock.calls[0][0].caseId).toBeUndefined();
    expect(m.criar).not.toHaveBeenCalled();
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Fantasia Fictícia/);
    // O fluxo sem cliente continua disponível no manual.
    await act(() => roots.pop().unmount());
    const el2 = await mount(wizard({ caseData: null, clients: [], preselectedClientId: null }));
    expect(el2.textContent).toMatch(/Sem cliente por enquanto/);
  });

  it("CEP: o cadastro guarda o CEP junto do endereço; a comparação usa a mesma composição e 'Usar do cadastro' separa o CEP", () => {
    const p = structuredClone(PARTES);
    expect(P.clientDiff({ ...CLIENTE, address: "Rua Fictícia, 10 — CEP 40000000" } as any, p as any).map((x) => x.field)).not.toContain("address");
    const out = P.clientDiff({ ...CLIENTE, address: "Rua Fictícia, 10" } as any, p as any).find((x) => x.field === "address");
    expect(out?.contrato).toBe("Rua Fictícia, 10 — CEP 40000000");
    const n = P.partiesWithClientValue(p as any, "address", "Av. Nova, 5 — CEP 41000000");
    expect(n.company).toMatchObject({ address: "Av. Nova, 5", postalCode: "41000000" });
    expect(P.draftStaleReasons({ templateVersionId: "a", templateVersion: 1, caseVersionNumber: 1, clientId: null }, { templateVersionId: "a", templateVersion: 1, caseVersionNumber: 1, clientId: "c1" }).join()).toMatch(/vinculado a um cliente/);
  });
});

describe("R2 parcial: geração congela a preparação; autosave pausa enquanto a identidade do cliente se resolve", () => {
  it("durante a geração (esperando a gravação em voo e o servidor) a preparação fica travada e diz por quê; recusa destrava", async () => {
    relogio();
    const a = pendurada();
    const g = pendurada();
    m.salvar.mockImplementationOnce(() => a.p).mockResolvedValue(salvoOk(4));
    m.gerar.mockImplementationOnce(() => g.p);
    const el = await mount(wizard());
    await preencher(el);
    await avancar(1300);
    await act(() => click(botaoGerar(el)));
    const prep = byTestId(el, "preparacao")!;
    expect(prep.localName).toBe("fieldset");
    expect(prep.hasAttribute("disabled")).toBe(true);
    expect(prep.getAttribute("aria-busy")).toBe("true");
    expect(byTestId(el, "gerando")!.textContent).toMatch(/ficha fica travada/);
    // Todo campo e ação da ficha está dentro do conjunto travado (nada editável escapa da geração).
    expect(all(el, (e) => ["input", "select", "button"].includes(e.localName)).every((e) => { let n: any = e; while (n && n !== prep) n = n.parentNode; return n === prep; })).toBe(true);
    await a.fim(salvoOk(3));
    await avancar(10);
    await g.fim({ ok: false, error: "Recusado pelo servidor (sintético)." });
    expect(byTestId(el, "preparacao")!.hasAttribute("disabled")).toBe(false);
    expect(byTestId(el, "gerando")).toBeNull();
  });

  it("retomar B com leitura pendurada além do debounce: nada é gravado sem o vínculo; quando B carrega, grava com B", async () => {
    relogio();
    const lerB = pendurada();
    m.clienteDe.mockImplementationOnce(() => lerB.p);
    m.salvar.mockResolvedValue(salvoOk(5));
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho()) }));
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    await act(() => type(byId(el, "ct-name"), "Editado com B carregando"));
    await avancar(4000);
    expect(m.salvar).not.toHaveBeenCalled();
    await lerB.fim({ ok: true, client: CLI_B });
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalled();
    expect(m.salvar.mock.calls.every((c: any[]) => c[0].data.clientId === "cli-b" && c[0].context.clientId === "cli-b")).toBe(true);
    expect(m.salvar.mock.calls[m.salvar.mock.calls.length - 1][0].data.name).toBe("Editado com B carregando");
  });

  it("leitura de B recusada: continua sem gravar até a pessoa decidir; 'Sem cliente' explícito volta a gravar (sem vínculo)", async () => {
    relogio();
    m.clienteDe.mockResolvedValueOnce({ ok: false, error: "Cliente não encontrado." });
    m.salvar.mockResolvedValue(salvoOk(5));
    const el = await mount(wizard({ caseData: null, ...comRascunho(dadosDoRascunho()) }));
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    await act(() => type(byId(el, "ct-name"), "Depois da recusa"));
    await avancar(4000);
    expect(m.salvar).not.toHaveBeenCalled();
    const semCliente = all(el, (e) => e.localName === "input" && e.type === "checkbox" && /Sem cliente/.test((e.parentNode as MiniElement).textContent))[0];
    await act(() => toggle(semCliente));
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalled();
    expect(m.salvar.mock.calls[m.salvar.mock.calls.length - 1][0].data).toMatchObject({ clientId: null, skipClient: true, name: "Depois da recusa" });
  });
});

describe("R2 contexto: vínculo do dossiê mudado em OUTRA aba × vínculo próprio", () => {
  const formSemVinculo = () => ({ clients: [], preselectedClientId: null, caseData: caso({ origin: "FORM" }), draftContext: { ...CTX, clientId: null } });

  it("outra aba vincula B sem mudar a versão: o refresh não aplica a ficha antiga ao cliente B — geração bloqueada até recarregar", async () => {
    const el = await mount(wizard(formSemVinculo()));
    await act(() => type(byId(el, "ct-name"), "Ficha desta aba"));
    await preencher(el);
    await rerender(wizard({ ...formSemVinculo(), clients: [CLI_B], preselectedClientId: "cli-b", draftContext: { ...CTX, clientId: "cli-b" } }));
    expect(byTestId(el, "pendencias")!.textContent).toMatch(/vinculado a outro cliente em outra aba/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(true);
  });

  it("vínculo PRÓPRIO (criar pela ficha) e o refresh com ele: nada é bloqueado e as condições ficam", async () => {
    m.criar.mockResolvedValueOnce({ ok: true, clientId: "cli-1", name: "Fantasia Fictícia", alreadyLinked: false, client: CLIENTE });
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    const el = await mount(wizard(formSemVinculo()));
    await preencher(el);
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar cliente com estes dados/)));
    await act(() => toggle(all(byTestId(el, "criar-cliente")!, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar e vincular/)));
    await rerender(wizard({ ...formSemVinculo(), clients: [CLIENTE], preselectedClientId: "cli-1", draftContext: { ...CTX, clientId: "cli-1" } }));
    expect(byId(el, "ct-monthly")!.value).toBe("1.000,00");
    expect(byTestId(el, "pendencias")?.textContent ?? "").not.toMatch(/outra aba/);
    await act(() => click(botaoGerar(el)));
    expect((m.gerar.mock.calls[0][0] as FormData).get("expectedCaseClientId")).toBe("cli-1");
  });

  it("a geração manda o vínculo que a tela viu (vazio = sem vínculo); Trocar explícito continua possível", async () => {
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    m.buscar.mockResolvedValue({ ok: true, items: [{ id: "cli-b", name: CLI_B.name, legalName: null, document: CLI_B.document, city: null, state: null }], page: 0, hasMore: false });
    m.clienteDe.mockResolvedValueOnce({ ok: true, client: CLI_B });
    const el = await mount(wizard());
    await preencher(el);
    await act(() => click(byText(el, "button", /Trocar cliente/)));
    await act(() => type(all(byTestId(el, "busca-cliente")!, (e) => e.localName === "input")[0], "Cliente B"));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /^Buscar$/)));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /Cliente B Fictício/)));
    await act(() => click(botaoGerar(el)));
    const fd = m.gerar.mock.calls[0][0] as FormData;
    expect(fd.get("clientId")).toBe("cli-b");
    expect(fd.get("expectedCaseClientId")).toBe("cli-1");
  });

  it("vínculo PRÓPRIO e geração IMEDIATA, sem refresh (props ainda com o vínculo anterior): sem bloqueio, ficha mantida, vínculo novo enviado", async () => {
    m.criar.mockResolvedValueOnce({ ok: true, clientId: "cli-1", name: "Fantasia Fictícia", alreadyLinked: false, client: CLIENTE });
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-1" });
    const el = await mount(wizard(formSemVinculo()));
    await preencher(el);
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar cliente com estes dados/)));
    await act(() => toggle(all(byTestId(el, "criar-cliente")!, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    await act(() => click(byText(byTestId(el, "criar-cliente")!, "button", /Criar e vincular/)));
    expect(byTestId(el, "pendencias")?.textContent ?? "").not.toMatch(/outra aba/);
    expect(byId(el, "ct-monthly")!.value).toBe("1.000,00");
    await act(() => click(botaoGerar(el)));
    expect(m.gerar).toHaveBeenCalledTimes(1);
    expect((m.gerar.mock.calls[0][0] as FormData).get("expectedCaseClientId")).toBe("cli-1");
  });

  it("mudança EXTERNA B→sem vínculo também bloqueia (outra pessoa desvinculou)", async () => {
    const el = await mount(wizard());
    await rerender(wizard({ draftContext: { ...CTX, clientId: null } }));
    expect(byTestId(el, "pendencias")!.textContent).toMatch(/vinculado a outro cliente em outra aba|vínculo deste contrato mudou/);
    expect(botaoGerar(el).hasAttribute("disabled")).toBe(true);
  });
});

describe("R2 fechamento: CEP guardado no endereço do cadastro e pendência de pagamento manual", () => {
  const COM_CEP = { ...CLIENTE, address: "Rua Fictícia, 10 — CEP 40000000" };
  it("cliente inicial com CEP no endereço: ficha separa; corrigir o CEP sai com UM CEP (cadastro, criação e geração)", async () => {
    m.gerar.mockResolvedValue({ ok: true, caseId: "case-9" });
    const el = await mount(wizard({ caseData: null, clients: [COM_CEP], draftContext: { ...CTX, caseVersionNumber: null } }));
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Rua Fictícia, 10 · CEP 40000000/);
    expect((byTestId(el, "ficha-resumo")!.textContent.match(/CEP/g) ?? []).length).toBe(1);
    await act(() => click(byText(el, "button", /Editar informações/)));
    expect(byId(el, "ct-company-address")!.value).toBe("Rua Fictícia, 10");
    await act(() => click(byText(el, "button", /Mais campos/)));
    expect(byId(el, "ct-company-postalCode")!.value).toBe("40000000");
    expect(byTestId(el, "atualizar-cadastro")).toBeNull(); // mesma composição = sem diferença
    await act(() => type(byId(el, "ct-company-postalCode"), "41000000"));
    await act(() => click(byText(byTestId(el, "atualizar-cadastro")!, "button", /Atualizar também o cadastro/)));
    expect(byTestId(el, "atualizar-cadastro")!.textContent).toMatch(/Endereço: Rua Fictícia, 10 — CEP 40000000 → Rua Fictícia, 10 — CEP 41000000/);
    expect(byTestId(el, "atualizar-cadastro")!.textContent).not.toMatch(/CEP \d+ — CEP/);
    await preencher(el);
    await act(() => click(botaoGerar(el)));
    expect(JSON.parse(String((m.gerar.mock.calls[0][0] as FormData).get("parties"))).company).toMatchObject({ address: "Rua Fictícia, 10", postalCode: "41000000" });
  });

  it("trocar para cliente com CEP no endereço: ficha separa, variável {{CEP}} preenchida", async () => {
    const tpl = { ...TEMPLATE, variables: [{ rawName: "cep", originalToken: "{{CEP}}", label: "CEP do contratante", type: "TEXT", required: true, key: "cep", clientField: "client.postalCode" }] };
    m.buscar.mockResolvedValue({ ok: true, items: [{ id: "cli-b", name: CLI_B.name, legalName: null, document: CLI_B.document, city: null, state: null }], page: 0, hasMore: false });
    m.clienteDe.mockResolvedValueOnce({ ok: true, client: { ...CLI_B, address: "Av. B, 2 — CEP 50000-000" } });
    const el = await mount(wizard({ template: tpl }));
    await act(() => click(byText(el, "button", /Trocar cliente/)));
    await act(() => type(all(byTestId(el, "busca-cliente")!, (e) => e.localName === "input")[0], "Cliente B"));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /^Buscar$/)));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /Cliente B Fictício/)));
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Av\. B, 2 · CEP 50000000/);
    await preencher(el);
    expect(byTestId(el, "pendencias")?.textContent ?? "").not.toMatch(/CEP do contratante/);
  });

  it("pendência de pagamento manual (avulsa e MRR em dias): o clique abre Personalizar e foca o preço total", async () => {
    const el = await mount(wizard());
    await act(() => choose(byId(el, "ct-modality"), "ONE_TIME"));
    await preencher(el, { "ct-start": "2026-11-01", "ct-duration": "2", "ct-first-due": "2026-11-10" });
    await act(() => click(byText(byTestId(el, "pendencias")!, "button", /Personalizar pagamentos/)));
    await espera();
    expect(byTestId(el, "pagamento-personalizado")).not.toBeNull();
    expect((globalThis as any).document.activeElement).toBe(byId(el, "ct-total"));
    await act(() => roots.pop().unmount());
    const el2 = await mount(wizard());
    await preencher(el2, { "ct-monthly": "1.000,00", "ct-start": "2026-11-01", "ct-duration": "90", "ct-first-due": "2026-11-10" });
    await act(() => choose(byId(el2, "ct-duration-unit"), "DAY"));
    await act(() => click(byText(byTestId(el2, "pendencias")!, "button", /Prazo em dias/)));
    await espera();
    expect((globalThis as any).document.activeElement).toBe(byId(el2, "ct-total"));
  });
});
