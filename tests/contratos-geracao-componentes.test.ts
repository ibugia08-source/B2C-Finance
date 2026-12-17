import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byId, byTestId, byText, click, choose, fieldByLabel, toggle, type, type MiniElement } from "./support/mini-dom";

/**
 * COMPONENTES MONTADOS da geração/revisão (26/10/2026) — react-dom/client + act sobre um DOM mínimo de teste
 * (sem jsdom no projeto), relógio controlado, ações do servidor e fetch SIMULADOS. Dados fictícios.
 *  1. assistente: dados revisados no painel "Criar cliente com os dados do formulário" chegam às partes e às
 *     condições comerciais da geração; CEP/CPF/e-mail de assinatura do formulário preservados; divergência
 *     com ficha gravada vira decisão; repetição `alreadyLinked` usa o cadastro existente;
 *  2. painel: exceção/falha da criação não derruba a tela, mantém o rascunho, libera o botão e não repete;
 *  3. ReviewLive: PDF ausente → pronto com refresh sem apagar o rascunho do chat; requisição pendurada
 *     abortada pelo prazo próprio; relógio global de 10 min vence mesmo com consulta pendurada; erro terminal;
 *     desmontagem; troca da versão atual.
 */

installMiniDom();

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  push: vi.fn(),
  criarCliente: vi.fn(),
  gerar: vi.fn(),
  clienteDe: vi.fn(),
  salvar: vi.fn(),
}));
// Router com identidade NOVA a cada render (de propósito): o componente não pode depender dela.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: mocks.push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ href, children, ...p }: any) => createElement("a", { href, ...p }, children) };
});
vi.mock("@/lib/actions/contract-intake", () => ({ createClientFromIntakeAction: mocks.criarCliente }));
vi.mock("@/lib/actions/contract-templates", () => ({ generateContractFromTemplate: mocks.gerar }));
vi.mock("@/lib/actions/contract-preparation", () => ({ saveGenerationDraftAction: mocks.salvar, discardGenerationDraftAction: vi.fn(), searchClientsForContractAction: vi.fn(), clientForContractAction: mocks.clienteDe, updateClientFromContractAction: vi.fn() }));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let GenerateWizard: typeof import("@/app/contratos/[id]/gerar/generate-wizard").GenerateWizard;
let ReviewLive: typeof import("@/app/contratos/dossies/[caseId]/review-live").ReviewLive;
let live: typeof import("@/lib/contracts/live-refresh");

beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ GenerateWizard } = await import("@/app/contratos/[id]/gerar/generate-wizard"));
  ({ ReviewLive } = await import("@/app/contratos/dossies/[caseId]/review-live"));
  live = await import("@/lib/contracts/live-refresh");
});

const act = async (fn: () => unknown) => {
  await (React as any).act(async () => {
    await fn();
  });
};

let roots: { root: any; el: MiniElement }[] = [];
async function mount(node: any) {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(node));
  roots.push({ root, el });
  return { el, root };
}
afterEach(async () => {
  for (const r of roots) await act(() => r.root.unmount());
  roots = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  mocks.refresh.mockReset();
  mocks.push.mockReset();
  mocks.criarCliente.mockReset();
  mocks.gerar.mockReset();
  mocks.clienteDe.mockReset();
  mocks.salvar.mockReset();
});

// ===========================================================================
// 1–2. Assistente + painel do cliente a partir do formulário
// ===========================================================================

const FORMS_PARTES = {
  company: { tradeName: "Fantasia do Formulário", legalName: "Razão do Formulário LTDA", documentNumber: "11222333000181", email: "contato@formulario.teste", phone: "7130000000", address: "Rua Fictícia, 10", postalCode: "40000000", city: "Cidade Fictícia", state: "BA", segment: "Segmento Fictício" },
  representative: { name: "Pessoa do Formulário", cpf: "52998224725", email: "assinatura@formulario.teste", phone: "71999990000", role: "sócia administradora" },
};
const TEMPLATE = { id: "tpl-1", name: "Modelo Fictício", description: null, commercialType: null, variables: [], blocks: [], templateVersion: 1 };
const caso = (terms: any = null) => ({ id: "case-forms-1", title: "Forms — Empresa Fictícia", origin: "FORM", currentVersionNumber: 0, parties: structuredClone(FORMS_PARTES), terms, values: {} });

/** O servidor simulado grava o que recebeu e devolve o cadastro canônico (como o serviço real lê do banco). */
function servidorQueGrava(over: Record<string, unknown> = {}, alreadyLinked = false) {
  mocks.criarCliente.mockImplementation(async (i: any) => {
    const client = {
      id: "cli-novo", name: i.name, legalName: i.legalName, document: i.document, email: i.email, phone: i.phone, address: i.address, city: i.city, state: i.state,
      legalRepresentative: i.legalRepresentative, segment: null, modality: i.modality, monthlyValue: i.monthlyValue, totalContractValue: i.totalContractValue,
      contractMonths: i.contractMonths, paymentDay: i.paymentDay, startedAt: i.startedAt, ...over,
    };
    return { ok: true, clientId: client.id, name: client.name, alreadyLinked, client };
  });
}
const CANDIDATO_DOC = [{ id: "cli-doc", name: "Cadastro Pelo Documento", legalName: "Razão Do Cadastro LTDA", document: "11.222.333/0001-81", city: null, state: null, by: "document" }];
const PERM = { createClient: true, updateClient: true };
const montarForms = (over: any = {}) => mount(React.createElement(GenerateWizard, { template: TEMPLATE as any, clients: [], preselectedClientId: null, caseData: caso(over.terms ?? null) as any, candidates: over.candidates ?? [], permissions: PERM }));
async function criarPelaFicha(el: MiniElement) {
  await act(() => click(byText(el, "button", /Criar cliente com estes dados/)));
  const criar = byText(el, "button", /^Criar e vincular$/)!;
  expect(criar.hasAttribute("disabled")).toBe(true); // sem confirmação
  await act(() => toggle(all(byTestId(el, "criar-cliente")!, (e) => e.localName === "input" && e.type === "checkbox")[0]));
  expect(criar.hasAttribute("disabled")).toBe(false);
  return criar;
}
async function irAteGerar(el: MiniElement, preencher: Record<string, string>) {
  for (const [id, valor] of Object.entries(preencher)) await act(() => type(byId(el, id), valor));
  mocks.gerar.mockResolvedValue({ ok: true, id: "doc-1", caseId: "case-forms-1", versionId: "v-1" });
  await act(() => click(byText(el, "button", /Gerar e visualizar/)));
  expect(mocks.gerar).toHaveBeenCalledTimes(1);
  const fd = mocks.gerar.mock.calls[0][0] as FormData;
  return { fd, parties: JSON.parse(String(fd.get("parties"))), terms: JSON.parse(String(fd.get("terms"))) };
}
const CONDICOES = { "ct-monthly": "1.500,00", "ct-start": "2026-11-01", "ct-duration": "12", "ct-first-due": "2026-11-10" };

describe("contratante: uma ficha, criação e vínculo explícitos (Forms)", () => {
  it("criar cliente usa a MESMA ficha, sem comercial; a ficha (CEP, CPF, e-mail de assinatura) segue intacta para a geração", async () => {
    servidorQueGrava();
    const { el } = await montarForms();
    // Resumo da ficha, sem formulário duplicado de cadastro.
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Fantasia do Formulário.*Razão do Formulário LTDA/);
    expect(byTestId(el, "ficha-edicao")).toBeNull();
    expect(byTestId(el, "origem-ficha")!.textContent).toMatch(/Dados da ficha: resposta do formulário\./);
    const criar = await criarPelaFicha(el);
    await act(() => click(criar));
    const enviado = mocks.criarCliente.mock.calls[0][0];
    expect(enviado).toMatchObject({ caseId: "case-forms-1", confirmed: true, name: "Fantasia do Formulário", legalName: "Razão do Formulário LTDA", document: "11222333000181", email: "contato@formulario.teste", address: "Rua Fictícia, 10 — CEP 40000000", legalRepresentative: "Pessoa do Formulário" });
    // Comercial é do contrato: nada vai para o cadastro.
    expect(enviado).toMatchObject({ modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null, paymentDay: null, startedAt: null });
    expect(byTestId(el, "cliente-vinculado")!.textContent).toMatch(/Fantasia do Formulário/);
    expect(byTestId(el, "diferencas-cadastro")).toBeNull();
    const g = await irAteGerar(el, CONDICOES);
    expect(g.fd.get("clientId")).toBe("cli-novo");
    expect(g.fd.get("caseId")).toBe("case-forms-1");
    expect(g.parties).toEqual(FORMS_PARTES);
    expect(g.terms).toMatchObject({ modality: "MRR", monthlyCents: 150_000, totalCents: 1_800_000, installmentCount: 12, durationValue: 12, durationUnit: "MONTH", startDate: "2026-11-01", endDate: "2027-10-31" });
  });

  it("candidato pelo documento: vincular é explícito, a ficha do contrato continua; diferenças decididas item a item", async () => {
    mocks.clienteDe.mockResolvedValue({ ok: true, client: { id: "cli-doc", name: "Cadastro Pelo Documento", legalName: "Razão Do Cadastro LTDA", document: "11.222.333/0001-81", email: null, phone: null, address: null, legalRepresentative: null, city: "Salvador", state: "BA", segment: null, paymentDay: null, modality: null } });
    const { el } = await montarForms({ candidates: CANDIDATO_DOC });
    expect(byTestId(el, "candidatos")!.textContent).toMatch(/Cadastro Pelo Documento · mesmo CNPJ\/CPF/);
    await act(() => click(byText(el, "button", /Vincular a este cliente/)));
    expect(mocks.clienteDe).toHaveBeenCalledWith("cli-doc");
    expect(mocks.criarCliente).not.toHaveBeenCalled();
    const dif = byTestId(el, "diferencas-cadastro")!;
    expect(dif.textContent).toMatch(/Razão social: contrato Razão do Formulário LTDA · cadastro Razão Do Cadastro LTDA/);
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Razão do Formulário LTDA/); // nada trocado sozinho
    const linha = (re: RegExp) => all(dif, (e) => e.localName === "li" && re.test(e.textContent))[0];
    await act(() => click(byText(linha(/Razão social/), "button", /Usar do cadastro/)));
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Razão Do Cadastro LTDA/);
    await act(() => click(byText(linha(/Nome fantasia/), "button", /Manter a do contrato/)));
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Fantasia do Formulário/);
    const g = await irAteGerar(el, CONDICOES);
    expect(g.fd.get("clientId")).toBe("cli-doc");
    expect(g.parties.company).toMatchObject({ legalName: "Razão Do Cadastro LTDA", tradeName: "Fantasia do Formulário", postalCode: "40000000" });
    expect(g.parties.representative).toEqual(FORMS_PARTES.representative);
  });

  it("repetição alreadyLinked: o cadastro existente NÃO sobrescreve a ficha — diferenças aparecem para decidir", async () => {
    servidorQueGrava({ id: "cli-existente", name: "Cadastro Existente", legalName: "Razão Já Cadastrada LTDA", legalRepresentative: "Pessoa Cadastrada", email: null }, true);
    const { el } = await montarForms();
    const criar = await criarPelaFicha(el);
    await act(() => click(criar));
    expect(byTestId(el, "aviso-cliente")!.textContent).toMatch(/já estava vinculado a “Cadastro Existente”.*não foi alterada/);
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Razão do Formulário LTDA/);
    expect(byTestId(el, "diferencas-cadastro")!.textContent).toMatch(/Representante legal: contrato Pessoa do Formulário · cadastro Pessoa Cadastrada/);
  });

  it("cadastro com metadados comerciais: ficha gravada não muda sozinha — decisão item a item, rotulada como do contrato", async () => {
    mocks.clienteDe.mockResolvedValue({ ok: true, client: { id: "cli-doc", name: "Fantasia do Formulário", legalName: "Razão do Formulário LTDA", document: "11222333000181", email: "contato@formulario.teste", phone: "7130000000", address: "Rua Fictícia, 10", legalRepresentative: "Pessoa do Formulário", city: "Salvador", state: "BA", segment: null, paymentDay: 10, modality: "MRR", monthlyValue: 1500, totalContractValue: null, contractMonths: 12, startedAt: null } });
    const fichaGravada = { modality: "MRR", totalCents: 780_000, monthlyCents: 130_000, installmentCount: 6, upfrontPayment: false, signatureDate: null, startDate: "2026-11-01", durationValue: 6, durationUnit: "MONTH", endDate: "2027-04-30", dueDay: 5, businessDayRule: "NONE", renewalPolicy: "NONE", renewalNoticeDays: null, paymentMethods: [], schedule: [] };
    const { el } = await montarForms({ terms: fichaGravada, candidates: CANDIDATO_DOC });
    await act(() => click(byText(el, "button", /Vincular a este cliente/)));
    const box = byTestId(el, "decisoes-do-cadastro")!;
    expect(box.textContent).toMatch(/Mensalidade \(R\$\): contrato 1\.300,00 · cadastro 1\.500,00/);
    expect(box.textContent).toMatch(/Prazo: contrato 6 mês\(es\) · cadastro 12 mês\(es\)/);
    const linha = (re: RegExp) => all(box, (e) => e.localName === "li" && re.test(e.textContent))[0];
    await act(() => click(byText(linha(/Prazo/), "button", /Manter a do contrato/)));
    expect(byId(el, "ct-duration")!.value).toBe("6");
    expect(byTestId(el, "decisoes-do-cadastro")!.textContent).not.toMatch(/Prazo/);
  });

  it("falha na criação: mensagem segura, ficha intacta, botão liberado, 1 chamada; depois FALHA_SEM_GRAVAR; depois sucesso", async () => {
    const { el } = await montarForms();
    const criar = await criarPelaFicha(el);
    mocks.criarCliente.mockRejectedValueOnce(new Error('relation "Client" violates constraint pessoa@teste'));
    await act(() => click(criar));
    const alerta = all(el, (e) => e.getAttribute("role") === "alert")[0];
    expect(alerta.textContent).toMatch(/Não foi possível confirmar se o cliente foi criado.*Nada é repetido automaticamente/);
    expect(alerta.textContent).not.toMatch(/relation|constraint|pessoa@teste/);
    expect(byTestId(el, "ficha-resumo")!.textContent).toMatch(/Razão do Formulário LTDA/);
    expect(criar.hasAttribute("disabled")).toBe(false);
    expect(mocks.criarCliente).toHaveBeenCalledTimes(1);
    mocks.criarCliente.mockResolvedValueOnce({ ok: false, code: "FALHA_SEM_GRAVAR", error: "Não foi possível criar o cliente agora. Nada foi gravado — os dados continuam na tela; tente de novo." });
    await act(() => click(criar));
    expect(all(el, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/Nada foi gravado/);
    servidorQueGrava();
    await act(() => click(criar));
    expect(mocks.criarCliente).toHaveBeenCalledTimes(3);
    expect(byTestId(el, "cliente-vinculado")).not.toBeNull();
  });
});

// ===========================================================================
// 3. ReviewLive montado
// ===========================================================================

const SNAP = (o: Partial<import("@/lib/contracts/live-refresh").LiveSnapshot> = {}) => ({
  versionId: "v1", currentVersionId: "v1", hasPdf: false, pdfSha256: null, complete: false,
  steps: [{ key: "pdf", state: "running" }, { key: "agentes", state: "running" }], ...o,
}) as any;

/** "Chat" irmão com rascunho controlado: um refresh do Next não pode apagá-lo. */
function ChatRascunho() {
  const [t, setT] = React.useState("");
  return React.createElement("textarea", { "data-testid": "chat", value: t, onChange: (e: any) => setT(e.target.value) });
}
const tela = () => React.createElement("div", null, React.createElement(ReviewLive, { caseId: "case-1", initial: SNAP() }), React.createElement(ChatRascunho));
const status = (el: MiniElement) => byTestId(el, "revisao-viva")?.textContent ?? "";

it("PDF pronto antes da elegibilidade: continua consultando e atualiza o botão na própria prévia", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  const initial = SNAP({ hasPdf: true, pdfSha256: "hash", complete: true, steps: [{ key: "pdf", state: "done" }], approvalStatus: "WAITING" });
  const f = fetchSimulado((n) => ({ status: 200, body: { ...initial, approvalStatus: n === 1 ? "WAITING" : "READY" } }));
  const { el } = await mount(React.createElement(ReviewLive, { caseId: "case-1", initial }));
  await avancar(3000); expect(f.fn).toHaveBeenCalledTimes(1); expect(mocks.refresh).not.toHaveBeenCalled();
  await avancar(5000); expect(mocks.refresh).toHaveBeenCalledTimes(1); expect(mocks.push).not.toHaveBeenCalled(); expect(status(el)).toMatch(/concluída/);
  await avancar(30000); expect(f.fn).toHaveBeenCalledTimes(2);
});

type Req = { url: string; signal: AbortSignal; aborted: boolean };
function fetchSimulado(responder: (n: number, req: Req) => "hang" | { status: number; body?: unknown }) {
  const reqs: Req[] = [];
  let emVoo = 0;
  let maxEmVoo = 0;
  const fn = vi.fn((url: string, init: RequestInit) => {
    const req: Req = { url, signal: init.signal!, aborted: false };
    reqs.push(req);
    emVoo++;
    maxEmVoo = Math.max(maxEmVoo, emVoo);
    const fim = () => { emVoo--; };
    return new Promise((res, rej) => {
      req.signal.addEventListener("abort", () => { req.aborted = true; fim(); rej(Object.assign(new Error("aborted"), { name: "AbortError" })); });
      const r = responder(reqs.length, req);
      if (r === "hang") return;
      fim();
      res({ ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body });
    });
  });
  vi.stubGlobal("fetch", fn);
  return { fn, reqs, maxEmVoo: () => maxEmVoo };
}
const avancar = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

describe("ReviewLive montado (relógio controlado, fetch simulado)", () => {
  it("PDF ausente → pronto: um refresh, rascunho do chat intacto, uma consulta por vez, para ao concluir; rota só de leitura (GET)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fetchSimulado((n) => ({ status: 200, body: n === 1 ? SNAP({ hasPdf: true, pdfSha256: "abc", steps: [{ key: "pdf", state: "done" }, { key: "agentes", state: "running" }] }) : n === 2 ? SNAP({ hasPdf: true, pdfSha256: "abc", steps: [{ key: "pdf", state: "done" }, { key: "agentes", state: "running" }] }) : SNAP({ hasPdf: true, pdfSha256: "abc", complete: true, steps: [{ key: "pdf", state: "done" }, { key: "agentes", state: "done" }] }) }));
    const { el } = await mount(tela());
    expect(status(el)).toMatch(/Acompanhando/);
    await act(() => type(byTestId(el, "chat"), "rascunho da pergunta ao chat"));
    await avancar(2_999);
    expect(f.fn).not.toHaveBeenCalled();
    await avancar(1);
    expect(f.fn).toHaveBeenCalledTimes(1);
    expect(f.reqs[0].url).toBe("/api/contratos/dossies/case-1/progresso?v=v1");
    expect((f.fn.mock.calls[0][1] as RequestInit).method ?? "GET").toBe("GET");
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(byTestId(el, "chat")!.value).toBe("rascunho da pergunta ao chat");
    await avancar(live.LIVE_DELAYS_MS[1]); // mesmo retrato: sem novo refresh
    expect(f.fn).toHaveBeenCalledTimes(2);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    await avancar(live.LIVE_DELAYS_MS[2]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(status(el)).toMatch(/Revisão automática concluída/);
    await avancar(10 * 60_000);
    expect(f.fn).toHaveBeenCalledTimes(3);
    expect(f.maxEmVoo()).toBe(1);
    expect(byTestId(el, "chat")!.value).toBe("rascunho da pergunta ao chat");
  });

  it("requisição pendurada: abortada no prazo próprio (15 s), nunca duas ao mesmo tempo; 3 seguidas → mensagem recuperável; “Verificar agora” retoma", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fetchSimulado(() => "hang");
    const { el } = await mount(tela());
    await avancar(3_000);
    expect(f.fn).toHaveBeenCalledTimes(1);
    await avancar(live.LIVE_REQUEST_TIMEOUT_MS - 1);
    expect(f.reqs[0].aborted).toBe(false);
    expect(f.fn).toHaveBeenCalledTimes(1);
    await avancar(1);
    expect(f.reqs[0].aborted).toBe(true);
    expect(status(el)).toMatch(/Acompanhando/);
    await avancar(live.LIVE_DELAYS_MS[1] + live.LIVE_REQUEST_TIMEOUT_MS);
    await avancar(live.LIVE_DELAYS_MS[2] + live.LIVE_REQUEST_TIMEOUT_MS);
    expect(f.fn).toHaveBeenCalledTimes(3);
    expect(f.maxEmVoo()).toBe(1);
    expect(status(el)).toMatch(/3 tentativas sem resposta ou com erro/);
    await avancar(60_000);
    expect(f.fn).toHaveBeenCalledTimes(3);
    await act(() => click(byText(el, "button", /Verificar agora/)));
    expect(status(el)).toMatch(/Acompanhando/);
    await avancar(3_000);
    expect(f.fn).toHaveBeenCalledTimes(4);
  });

  it("relógio global de 10 min vence com uma consulta PENDURADA (e a aborta) no instante do limite, sem esperar o prazo dela", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const t0 = Date.now();
    let pendurouEm = 0;
    const f = fetchSimulado(() => {
      // Consultas em 3 s, 8 s, 16 s… +30 s: a de 589 s é a primeira na janela e fica pendurada.
      if (Date.now() - t0 >= live.LIVE_MAX_MS - 15_000) { pendurouEm ||= Date.now() - t0; return "hang"; }
      return { status: 200, body: SNAP() };
    });
    const { el } = await mount(tela());
    await avancar(live.LIVE_MAX_MS - 1);
    expect(status(el)).toMatch(/Acompanhando/);
    expect(pendurouEm).toBeGreaterThan(0);
    const ultima = f.reqs[f.reqs.length - 1];
    expect(ultima.aborted).toBe(false); // pendurada há menos de 15 s
    await avancar(1);
    expect(status(el)).toMatch(/10 minutos/);
    expect(ultima.aborted).toBe(true);
  });

  it("erro terminal (401/403/404): para na hora, sem insistir nem oferecer repetir", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fetchSimulado(() => ({ status: 401, body: { error: "Não autenticado." } }));
    const { el } = await mount(tela());
    await avancar(3_000);
    expect(status(el)).toMatch(/sessão expirou/i);
    expect(byText(el, "button", /Verificar agora/)).toBeNull();
    await avancar(10 * 60_000);
    expect(f.fn).toHaveBeenCalledTimes(1);
  });

  it("desmontar (troca de aba/versão) com consulta em voo: aborta e não agenda mais nada", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fetchSimulado(() => "hang");
    const { root } = await mount(tela());
    await avancar(3_000);
    expect(f.fn).toHaveBeenCalledTimes(1);
    await act(() => root.unmount());
    roots = roots.filter((r) => r.root !== root);
    expect(f.reqs[0].aborted).toBe(true);
    await avancar(20 * 60_000);
    expect(f.fn).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("troca da versão ATUAL: refresh (assinatura inclui a atual), para e oferece abrir a versão atual", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    fetchSimulado(() => ({ status: 200, body: SNAP({ currentVersionId: "v2" }) }));
    const { el } = await mount(tela());
    await avancar(3_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(status(el)).toMatch(/Outra versão passou a ser a atual/);
    const link = byText(el, "a", /Abrir a versão atual/)!;
    expect(link.getAttribute("href")).toBe("/contratos/dossies/case-1?v=v2&etapa=revisao");
    expect(byText(el, "button", /Verificar agora/)).toBeNull();
    expect(live.snapshotSignature(SNAP())).not.toBe(live.snapshotSignature(SNAP({ currentVersionId: "v2" })));
  });

  it("nada em andamento ao abrir: não consulta", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const f = fetchSimulado(() => ({ status: 200, body: SNAP() }));
    const { el } = await mount(React.createElement(ReviewLive, { caseId: "case-1", initial: SNAP({ steps: [{ key: "pdf", state: "done" }] }) }));
    await avancar(60_000);
    expect(f.fn).not.toHaveBeenCalled();
    expect(byTestId(el, "revisao-viva")).toBeNull();
  });
});
