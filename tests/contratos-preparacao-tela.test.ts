import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byId, byTestId, byText, click, choose, toggle, type, type MiniElement } from "./support/mini-dom";

/**
 * PREPARAÇÃO SIMPLIFICADA — tela montada e regras puras (04/11/2026). DOM mínimo, relógio controlado, ações do
 * servidor SIMULADAS, dados fictícios. Rascunho, conferência, pagamentos, busca, cadastro e geração.
 */
installMiniDom();
const m = vi.hoisted(() => ({ push: vi.fn(), gerar: vi.fn(), salvar: vi.fn(), descartar: vi.fn(), buscar: vi.fn(), clienteDe: vi.fn(), atualizar: vi.fn(), criar: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: m.push, refresh: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ href, children, ...p }: any) => createElement("a", { href, ...p }, children) };
});
vi.mock("@/lib/actions/contract-templates", () => ({ generateContractFromTemplate: m.gerar }));
vi.mock("@/lib/actions/contract-intake", () => ({ createClientFromIntakeAction: m.criar }));
vi.mock("@/lib/actions/contract-preparation", () => ({ saveGenerationDraftAction: m.salvar, discardGenerationDraftAction: m.descartar, searchClientsForContractAction: m.buscar, clientForContractAction: m.clienteDe, updateClientFromContractAction: m.atualizar }));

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
afterEach(async () => {
  for (const r of roots) await act(() => r.unmount());
  roots = [];
  vi.useRealTimers();
  for (const f of Object.values(m)) f.mockReset();
});
const avancar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

const PARTES = {
  company: { tradeName: "Fantasia Fictícia", legalName: "Empresa Fictícia LTDA", documentNumber: "11222333000181", email: "contato@ficticia.teste", phone: "", address: "Rua Fictícia, 10", postalCode: "40000000", city: "Salvador", state: "BA", segment: "" },
  representative: { name: "Pessoa Fictícia", cpf: "52998224725", email: "assinatura@ficticia.teste", phone: "", role: "sócia" },
};
const TEMPLATE = { id: "tpl-1", name: "Modelo Fictício", description: null, commercialType: "MRR", variables: [], blocks: [], templateVersion: 1 };
// O cadastro guarda o CEP junto do endereço (como a criação pela ficha grava): R2 compara com a mesma composição.
const CLIENTE = { id: "cli-1", name: "Cliente Fictício", legalName: "Empresa Fictícia LTDA", document: "11222333000181", email: "contato@ficticia.teste", phone: null, address: "Rua Fictícia, 10 — CEP 40000000", legalRepresentative: "Pessoa Fictícia", city: "Salvador", state: "BA", segment: null, paymentDay: null };
const CTX = { templateVersionId: "tv-1", templateVersion: 1, caseVersionNumber: 1, clientId: "cli-1" };
const caso = (over: any = {}) => ({ id: "case-1", title: "Contrato Fictício", origin: "INTERNAL", currentVersionNumber: 1, currentVersionId: "ver-1", parties: structuredClone(PARTES), terms: null, values: {}, ...over });
const wizard = (over: any = {}) => React.createElement(GenerateWizard, { template: TEMPLATE as any, clients: [CLIENTE], preselectedClientId: "cli-1", caseData: caso() as any, draftContext: CTX, permissions: { createClient: true, updateClient: true }, ...over });
const CONDICOES: Record<string, string> = { "ct-monthly": "1.000,00", "ct-start": "2026-11-01", "ct-duration": "3", "ct-first-due": "2026-11-10" };
async function preencher(el: MiniElement, campos = CONDICOES) { for (const [id, v] of Object.entries(campos)) await act(() => type(byId(el, id), v)); }
const salvoOk = (revision: number) => ({ ok: true, revision, savedAt: "2026-11-04T15:00:00.000Z" });

describe("rascunho no servidor: Salvando/Salvo/Erro, revisão e uma gravação por vez", () => {
  it("salva depois de uma pausa, com a revisão conhecida; a seguinte usa a revisão nova; nada no navegador", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const ls = { setItem: vi.fn(), getItem: vi.fn(), removeItem: vi.fn() };
    vi.stubGlobal("localStorage", ls);
    vi.stubGlobal("sessionStorage", ls);
    m.salvar.mockResolvedValueOnce(salvoOk(1)).mockResolvedValueOnce(salvoOk(2));
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-monthly"), "1.000,00"));
    expect(m.salvar).not.toHaveBeenCalled();
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalledTimes(1);
    expect(m.salvar.mock.calls[0][0]).toMatchObject({ caseId: "case-1", templateId: "tpl-1", expectedRevision: 0, context: { templateVersionId: "tv-1", caseVersionNumber: 1, clientId: "cli-1" }, data: { v: 1, clientId: "cli-1", form: { monthly: "1.000,00" } } });
    expect(byTestId(el, "estado-rascunho")!.textContent).toMatch(/Rascunho salvo às/);
    await act(() => type(byId(el, "ct-duration"), "3"));
    await avancar(1300);
    expect(m.salvar.mock.calls[1][0].expectedRevision).toBe(1);
    expect(ls.setItem).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("gravação pendurada: a próxima espera; conflito (outra aba) para de salvar e diz por quê", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let fim: ((v: any) => void) | null = null;
    m.salvar.mockImplementationOnce(() => new Promise((r) => { fim = r; })).mockResolvedValueOnce({ ok: false, code: "CONFLICT", error: "O rascunho foi alterado em outra aba ou já foi usado para gerar. Recarregue para continuar." });
    const el = await mount(wizard());
    await act(() => type(byId(el, "ct-monthly"), "1.000,00"));
    await avancar(1300);
    expect(byTestId(el, "estado-rascunho")!.textContent).toMatch(/Salvando/);
    await act(() => type(byId(el, "ct-duration"), "6"));
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalledTimes(1); // uma por vez
    await act(() => fim!(salvoOk(1)));
    await avancar(10);
    expect(m.salvar).toHaveBeenCalledTimes(2);
    expect(m.salvar.mock.calls[1][0].expectedRevision).toBe(1);
    expect(byTestId(el, "estado-rascunho")!.textContent).toMatch(/outra aba/);
    await act(() => type(byId(el, "ct-duration"), "9"));
    await avancar(5000);
    expect(m.salvar).toHaveBeenCalledTimes(2);
  });

  it("rascunho salvo: retomada explícita; enquanto não decide, nada é salvo nem gerado; obsoleto só pode ser descartado", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const data = { v: 1, clientId: "cli-1", skipClient: false, parties: PARTES, form: { ...P.formFromTerms(null, "MRR"), monthly: "2.000,00", startDate: "2026-12-01", durationValue: "6", endDate: "2027-05-31", firstDueDate: "2026-12-10" }, personalized: false, schedule: [], values: {}, clauseChoices: {}, name: "Do rascunho", reason: "" };
    const el = await mount(wizard({ draft: { revision: 4, draft: { data, savedAt: "2026-11-04T12:00:00.000Z", context: CTX, stale: [] } } }));
    expect(byTestId(el, "rascunho-salvo")).not.toBeNull();
    await act(() => type(byId(el, "ct-monthly"), "9,00"));
    await avancar(5000);
    expect(m.salvar).not.toHaveBeenCalled();
    expect(byText(el, "button", /Gerar e visualizar/)!.hasAttribute("disabled")).toBe(true);
    await act(() => click(byText(el, "button", /Retomar rascunho/)));
    expect(byId(el, "ct-monthly")!.value).toBe("2.000,00");
    expect(byId(el, "ct-name")!.value).toBe("Do rascunho");
    m.salvar.mockResolvedValueOnce(salvoOk(5));
    await act(() => type(byId(el, "ct-duration"), "12"));
    await avancar(1300);
    expect(m.salvar.mock.calls[0][0].expectedRevision).toBe(4);
    await act(() => roots.pop().unmount());
    const el2 = await mount(wizard({ draft: { revision: 4, draft: { data, savedAt: "2026-11-04T12:00:00.000Z", context: { ...CTX, templateVersionId: "tv-0" }, stale: ["o modelo mudou de versão publicada (rascunho na v1, agora v2)"] } } }));
    expect(byTestId(el2, "rascunho-salvo")!.textContent).toMatch(/Não pode ser retomado: o modelo mudou de versão publicada/);
    expect(byText(el2, "button", /Retomar rascunho/)).toBeNull();
    m.descartar.mockResolvedValueOnce({ ok: true, revision: 5 });
    await act(() => click(byText(el2, "button", /Descartar rascunho/)));
    expect(m.descartar.mock.calls[0][0]).toEqual({ caseId: "case-1", templateId: "tpl-1", expectedRevision: 4 });
    expect(byTestId(el2, "rascunho-salvo")).toBeNull();
  });
});

describe("gerar: consome o rascunho certo, espera a gravação em voo e ignora respostas atrasadas", () => {
  it("gravação pendurada ao clicar em Gerar: espera, envia base + revisão da gravação; depois nada é salvo", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let fim: ((v: any) => void) | null = null;
    m.salvar.mockImplementationOnce(() => new Promise((r) => { fim = r; }));
    m.gerar.mockResolvedValue({ ok: true, id: "doc-1", caseId: "case-1", versionId: "ver-2" });
    const el = await mount(wizard());
    await preencher(el);
    await avancar(1300);
    expect(m.salvar).toHaveBeenCalledTimes(1);
    await act(() => click(byText(el, "button", /Gerar e visualizar/)));
    expect(m.gerar).not.toHaveBeenCalled(); // espera a gravação em voo
    await act(() => fim!(salvoOk(3)));
    await avancar(10);
    expect(m.gerar).toHaveBeenCalledTimes(1);
    const fd = m.gerar.mock.calls[0][0] as FormData;
    expect(fd.get("draftRevision")).toBe("3");
    expect(fd.get("baseVersionId")).toBe("ver-1");
    expect(JSON.parse(String(fd.get("terms")))).toMatchObject({ monthlyCents: 100_000, totalCents: 300_000, installmentCount: 3 });
    expect(m.push).toHaveBeenCalledWith("/contratos/dossies/case-1?etapa=revisao");
    await act(() => type(byId(el, "ct-monthly"), "5,00"));
    await avancar(5000);
    expect(m.salvar).toHaveBeenCalledTimes(1);
  });

  it("conflito na geração (outra aba): nada navega; a tela para de salvar e manda recarregar", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    m.gerar.mockResolvedValue({ ok: false, conflict: true, error: "O rascunho desta preparação mudou em outra aba (ou já foi usado). Nenhuma versão foi gravada: recarregue e confira antes de gerar." });
    const el = await mount(wizard());
    await preencher(el);
    m.salvar.mockReset();
    await act(() => click(byText(el, "button", /Gerar e visualizar/)));
    await avancar(10);
    expect(m.push).not.toHaveBeenCalled();
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/mudou em outra aba/);
    await act(() => type(byId(el, "ct-monthly"), "7,00"));
    await avancar(5000);
    expect(m.salvar).not.toHaveBeenCalled();
  });
});

describe("conferência única e acionável", () => {
  it("sem duplicatas, bloqueios antes de alertas; cada item leva ao campo (abrindo a edição quando preciso)", async () => {
    const el = await mount(wizard({ caseData: caso({ parties: { ...structuredClone(PARTES), company: { ...PARTES.company, documentNumber: "11222333000100" } } }) as any }));
    const pend = () => byTestId(el, "pendencias")!;
    expect(pend().textContent).toMatch(/Informe a mensalidade/);
    await act(() => click(byText(pend(), "button", /Informe a mensalidade/)));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect((globalThis as any).document.activeElement).toBe(byId(el, "ct-monthly"));
    await preencher(el);
    const textos = all(pend(), (e) => e.localName === "button").map((b) => b.textContent);
    expect(new Set(textos).size).toBe(textos.length);
    const doc = all(pend(), (e) => e.localName === "button" && /CNPJ/.test(e.textContent))[0];
    expect(doc).toBeTruthy();
    expect(byTestId(el, "ficha-edicao")).toBeNull();
    await act(() => click(doc));
    await act(async () => { await new Promise((r) => setTimeout(r, 5)); });
    expect(byTestId(el, "ficha-edicao")).not.toBeNull();
    expect((globalThis as any).document.activeElement).toBe(byId(el, "ct-company-documentNumber"));
    expect(byText(el, "button", /Gerar e visualizar/)!.hasAttribute("disabled")).toBe(true);
    // Preenchimento técnico do modelo fica recolhido.
    expect(byTestId(el, "preenchimento-do-modelo")!.localName).toBe("details");
  });
});

describe("pagamentos: usual derivado, exceções em Personalizar", () => {
  it("TCV: total e vigência → parcela única antecipada; MRR em dias não vira meses (pede personalizar)", async () => {
    const el = await mount(wizard());
    await act(() => choose(byId(el, "ct-modality"), "TCV"));
    await preencher(el, { "ct-total": "9.000,00", "ct-start": "2026-11-01", "ct-duration": "6", "ct-first-due": "2026-11-05" });
    expect(byTestId(el, "pagamento-usual")!.textContent).toMatch(/Pagamento único de R\$\s9\.000,00/);
    m.gerar.mockResolvedValue({ ok: true, id: "d", caseId: "case-1" });
    await act(() => click(byText(el, "button", /Gerar e visualizar/)));
    expect(JSON.parse(String((m.gerar.mock.calls[0][0] as FormData).get("terms")))).toMatchObject({ modality: "TCV", totalCents: 900_000, installmentCount: 1, upfrontPayment: true });
    await act(() => roots.pop().unmount());
    const el2 = await mount(wizard());
    await preencher(el2, { "ct-monthly": "1.000,00", "ct-start": "2026-11-01", "ct-duration": "90", "ct-first-due": "2026-11-10" });
    await act(() => choose(byId(el2, "ct-duration-unit"), "DAY"));
    expect(byTestId(el2, "pendencias")!.textContent).toMatch(/Prazo em dias não vira meses/);
    await act(() => click(byText(el2, "button", /Personalizar pagamentos/)));
    expect(byTestId(el2, "pagamento-personalizado")).not.toBeNull();
    await preencher(el2, { "ct-total": "3.000,00", "ct-installments": "3" });
    expect(byTestId(el2, "pendencias")?.textContent ?? "").not.toMatch(/Prazo em dias/);
  });

  it("ficha gravada fora do usual abre personalizada (sem recalcular); Recalcular pelo usual é explícito", async () => {
    const gravada = { modality: "MRR", totalCents: 250_000, monthlyCents: 100_000, installmentCount: 2, upfrontPayment: false, signatureDate: null, startDate: "2026-11-01", durationValue: 3, durationUnit: "MONTH", endDate: "2027-01-31", dueDay: null, businessDayRule: "NONE", renewalPolicy: "NONE", renewalNoticeDays: null, paymentMethods: [], schedule: [{ sequence: 1, amountCents: 125_000, originalDueDate: "2026-11-10", adjustedDueDate: "2026-11-10" }, { sequence: 2, amountCents: 125_000, originalDueDate: "2026-12-10", adjustedDueDate: "2026-12-10" }] };
    const el = await mount(wizard({ caseData: caso({ terms: gravada }) as any }));
    expect(byTestId(el, "pagamento-personalizado")).not.toBeNull();
    expect(byId(el, "ct-total")!.value).toBe("2.500,00");
    expect(byId(el, "ct-installments")!.value).toBe("2");
    await act(() => click(byText(el, "button", /Recalcular pelo usual/)));
    expect(byTestId(el, "pagamento-usual")!.textContent).toMatch(/3 mensalidade\(s\) de R\$\s1\.000,00 — total R\$\s3\.000,00/);
  });

  it("regras puras: centavos exatos, TCV, dias, personalizado preserva; datas de assinatura e início independentes", () => {
    const f = { ...P.formFromTerms(null, "MRR"), monthly: "333,33", durationValue: "3", startDate: "2026-01-31", endDate: "2026-04-30" };
    expect(P.paymentPlan(f, false).form).toMatchObject({ total: "999,99", installmentCount: "3" });
    expect(P.paymentPlan({ ...f, durationUnit: "DAY" }, false).manualNeeded).toMatch(/dias não vira meses/);
    expect(P.paymentPlan({ ...f, modality: "TCV", total: "1.000,00" }, false).form).toMatchObject({ installmentCount: "1", upfrontPayment: true });
    expect(P.paymentPlan({ ...f, total: "5,00", installmentCount: "7" }, true).form).toMatchObject({ total: "5,00", installmentCount: "7" });
    const t = P.termsFromForm({ ...P.paymentPlan(f, false).form, signatureDate: "2026-01-20", firstDueDate: "2026-02-05" }, []);
    expect(t).toMatchObject({ signatureDate: "2026-01-20", startDate: "2026-01-31", totalCents: 99_999 });
  });
});

describe("cliente: busca sob demanda, troca sem contaminação e atualização separada do cadastro", () => {
  it("busca atrasada não substitui a mais nova; escolher outro cliente refaz a ficha e limpa os campos cadastrais", async () => {
    let primeira: ((v: any) => void) | null = null;
    m.buscar.mockImplementationOnce(() => new Promise((r) => { primeira = r; })).mockResolvedValueOnce({ ok: true, items: [{ id: "cli-2", name: "Cliente Novo Fictício", legalName: null, document: "99888777000166", city: null, state: null }], page: 0, hasMore: false });
    m.clienteDe.mockResolvedValue({ ok: true, client: { id: "cli-2", name: "Cliente Novo Fictício", legalName: "Novo LTDA", document: "99888777000166", email: "novo@ficticio.teste", phone: null, address: "Av. Nova, 1", legalRepresentative: "Pessoa Nova", city: "Recife", state: "PE", segment: null, paymentDay: null } });
    const tpl = { ...TEMPLATE, variables: [{ rawName: "nome_cliente_livre", originalToken: "{{Nome do cliente}}", label: "Nome do cliente", type: "TEXT", required: false, field: "client_name_free" }] };
    const el = await mount(wizard({ template: tpl }));
    await act(() => click(byText(el, "button", /Trocar cliente/)));
    await act(() => type(all(byTestId(el, "busca-cliente")!, (e) => e.localName === "input")[0], "Antigo"));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /^Buscar$/)));
    await act(() => type(all(byTestId(el, "busca-cliente")!, (e) => e.localName === "input")[0], "Novo"));
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /^Buscar$/)));
    expect(byTestId(el, "busca-cliente")!.textContent).toMatch(/Cliente Novo Fictício/);
    await act(() => primeira!({ ok: true, items: [{ id: "cli-velho", name: "Resultado Atrasado", legalName: null, document: null, city: null, state: null }], page: 0, hasMore: false }));
    expect(byTestId(el, "busca-cliente")!.textContent).not.toMatch(/Resultado Atrasado/);
    await act(() => click(byText(byTestId(el, "busca-cliente")!, "button", /Cliente Novo Fictício/)));
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Cliente Novo Fictício/);
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Novo LTDA/);
    expect(byTestId(el, "ficha-resumo")!.textContent).not.toMatch(/Empresa Fictícia LTDA|Pessoa Fictícia|assinatura@ficticia/);
    expect(byTestId(el, "aviso-cliente")!.textContent).toMatch(/Cliente trocado/);
    expect(byTestId(el, "origem-ficha")!.textContent).toMatch(/Dados da ficha: cadastro do cliente “Cliente Novo Fictício”\./);
  });

  it("atualizar cadastro é separado: antes/depois, escolha explícita; conflito mostra o atual e nada muda no contrato", async () => {
    m.atualizar.mockResolvedValueOnce({ ok: false, code: "CONFLITO", error: "O cadastro foi alterado depois que esta tela abriu. Nada foi gravado: confira os valores atuais.", current: { legalName: "Mudou Em Outra Tela LTDA" } });
    m.clienteDe.mockResolvedValue({ ok: true, client: { ...CLIENTE, name: "Fantasia Fictícia", legalName: "Mudou Em Outra Tela LTDA" } });
    const el = await mount(wizard({ clients: [{ ...CLIENTE, name: "Fantasia Fictícia" }] }));
    expect(byTestId(el, "atualizar-cadastro")).toBeNull(); // ficha igual ao cadastro
    await act(() => click(byText(el, "button", /Editar informações/)));
    expect(byTestId(el, "origem-ficha")!.textContent).toMatch(/versão anterior deste contrato\.$/);
    await act(() => type(byId(el, "ct-company-legalName"), "Razão Corrigida LTDA"));
    expect(byTestId(el, "origem-ficha")!.textContent).toMatch(/com correções feitas neste contrato/);
    await act(() => click(byText(byTestId(el, "atualizar-cadastro")!, "button", /Atualizar também o cadastro/)));
    const box = byTestId(el, "atualizar-cadastro")!;
    expect(box.textContent).toMatch(/Razão social: Empresa Fictícia LTDA → Razão Corrigida LTDA/);
    expect(byText(box, "button", /^Atualizar cadastro$/)!.hasAttribute("disabled")).toBe(true);
    await act(() => toggle(all(box, (e) => e.localName === "input" && e.type === "checkbox")[0]));
    await act(() => click(byText(box, "button", /^Atualizar cadastro$/)));
    expect(m.atualizar.mock.calls[0][0]).toEqual({ clientId: "cli-1", caseId: "case-1", changes: [{ field: "legalName", from: "Empresa Fictícia LTDA", to: "Razão Corrigida LTDA" }] });
    expect(byTestId(el, "atualizar-cadastro")!.textContent).toMatch(/alterado depois.*Mudou Em Outra Tela LTDA/);
    expect(byId(el, "ct-company-legalName")!.value).toBe("Razão Corrigida LTDA"); // o contrato segue com a correção
    expect(m.gerar).not.toHaveBeenCalled();
  });

  it("sem permissão de cadastro: nem criar nem atualizar aparecem (o servidor também recusa)", async () => {
    const el = await mount(wizard({ permissions: { createClient: false, updateClient: false } }));
    await act(() => click(byText(el, "button", /Editar informações/)));
    await act(() => type(byId(el, "ct-company-legalName"), "Outra Razão LTDA"));
    expect(byTestId(el, "atualizar-cadastro")).toBeNull();
    expect(byTestId(el, "criar-cliente")).toBeNull();
  });
});

describe("regras puras da ficha", () => {
  it("diferenças: vazio não apaga; documento/UF/e-mail normalizados; criação sem comercial e com CEP no endereço", () => {
    const p = structuredClone(PARTES);
    p.company.phone = "";
    const d = P.clientDiff({ name: "Fantasia Fictícia", legalName: "Outra LTDA", document: "11.222.333/0001-81", email: "CONTATO@ficticia.teste", phone: "7100000000", address: "Rua Fictícia, 10 — CEP 40000000", city: "Salvador", state: "ba", legalRepresentative: "Pessoa Fictícia" }, p as any);
    expect(d.map((x) => x.field)).toEqual(["legalName"]);
    const i = P.intakeInputFromParties("case-1", p as any, { confirmed: true });
    expect(i).toMatchObject({ address: "Rua Fictícia, 10 — CEP 40000000", modality: null, monthlyValue: null, paymentDay: null, startedAt: null, legalRepresentative: "Pessoa Fictícia" });
    expect(P.draftStaleReasons({ templateVersionId: "a", templateVersion: 1, caseVersionNumber: 1, clientId: "c1" }, { templateVersionId: "b", templateVersion: 1, caseVersionNumber: 2, clientId: "c2" })).toHaveLength(3);
  });
});
