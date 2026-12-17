import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byTestId, byText, click, type, type MiniElement } from "./support/mini-dom";

/**
 * FLUXO "MODELO APROVADO" — componentes MONTADOS (react-dom/client + act sobre o DOM mínimo de teste; ações
 * simuladas) e funções puras. Dados fictícios. O DOM mínimo não faz layout: aqui se confere estrutura,
 * ordem, estados e o que é enviado ao servidor — não a aparência.
 */

installMiniDom();
const mocks = vi.hoisted(() => ({ approve: vi.fn(), authorize: vi.fn(), push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: mocks.push, refresh: mocks.refresh, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ href, children, ...p }: any) => createElement("a", { href, ...p }, children) };
});
vi.mock("@/lib/actions/contract-review", () => ({ approveVersionAction: mocks.approve }));
vi.mock("@/lib/actions/contract-templates", () => ({ generateContractFromTemplate: vi.fn() }));
vi.mock("@/lib/actions/contract-intake", () => ({ createClientFromIntakeAction: vi.fn() }));
// Preparação simplificada (04/11/2026): rascunho/busca no servidor — aqui só o que a tela chama.
vi.mock("@/lib/actions/contract-preparation", () => ({ saveGenerationDraftAction: vi.fn(async () => ({ ok: true, revision: 1, savedAt: new Date().toISOString() })), discardGenerationDraftAction: vi.fn(), searchClientsForContractAction: vi.fn(), clientForContractAction: vi.fn(), updateClientFromContractAction: vi.fn() }));
vi.mock("@/lib/actions/clicksign", () => {
  const nada = vi.fn();
  return {
    authorizeSendAction: mocks.authorize, archiveSignedAction: nada, cancelEnvelopeAction: nada, correctSignerAction: nada, observeNoticeAction: nada, reconcileSendStepAction: nada,
    requestInitialInviteAction: nada, resumeEnvelopeAction: nada, retryCollectAction: nada, sendReminderAction: nada, skipNotifyStepAction: nada, verifyCreateEnvelopeAction: nada,
  };
});

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let SimplePreview: typeof import("@/app/contratos/dossies/[caseId]/simple-preview").SimplePreview;
let ApproveContract: typeof import("@/app/contratos/dossies/[caseId]/approve-contract").ApproveContract;
let Sig: typeof import("@/app/contratos/dossies/[caseId]/signature-panel");

beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ SimplePreview } = await import("@/app/contratos/dossies/[caseId]/simple-preview"));
  ({ ApproveContract } = await import("@/app/contratos/dossies/[caseId]/approve-contract"));
  Sig = await import("@/app/contratos/dossies/[caseId]/signature-panel");
});
const act = async (fn: () => unknown) => {
  await (React as any).act(async () => {
    await fn();
  });
};
let roots: any[] = [];
async function montar(node: any) {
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
  for (const m of Object.values(mocks)) m.mockReset();
});
/** Ordem no documento: índice de cada elemento na varredura em profundidade. */
const ordem = (root: MiniElement, els: MiniElement[]) => { const todos = root.descendants(); return els.map((e) => todos.indexOf(e)); };

describe("prévia e ajustes (montado)", () => {
  const base = { versionNumber: 3, approved: false, status: { text: "Pronto para conferir", problem: false }, pdfDownloadUrl: "/pdf?baixar=1", docxDownloadUrl: "/docx", pdfUnavailable: "PDF da v3 sendo preparado — a prévia aparece aqui sozinha.", detailsHref: "/detalhes" };
  it("PDF integral, confirmação junto do documento e chat ABAIXO; aviso curto de fonte substituída; sem painéis técnicos abertos", async () => {
    const el = await montar(React.createElement(SimplePreview, {
      ...base, fontWarnings: ["Fontes do modelo ausentes no conversor, substituídas no PDF: Arial → Liberation Sans (mesmas métricas)."], pdfUrl: "/pdf",
      chat: React.createElement("div", { "data-testid": "chat" }, "chat"), approve: React.createElement("div", { "data-testid": "aprovar" }, "aprovar"),
    }));
    const iframe = all(el, (e) => e.localName === "iframe")[0];
    expect(iframe.getAttribute("src")).toBe("/pdf");
    const [i, c, a] = ordem(el, [iframe, byTestId(el, "chat")!, byTestId(el, "aprovar")!]);
    expect(i < a && a < c).toBe(true);
    expect(byTestId(el, "aviso-fontes")!.textContent).toMatch(/Liberation Sans \(mesmas métricas\).*Não é bloqueio/);
    expect(all(el, (e) => e.localName === "details")).toHaveLength(0);
  });
  it("sem PDF desta versão: diz que está sendo preparado e não mostra outro PDF", async () => {
    const el = await montar(React.createElement(SimplePreview, { ...base, fontWarnings: [], pdfUrl: null, chat: null, approve: null }));
    expect(all(el, (e) => e.localName === "iframe")).toHaveLength(0);
    expect(byTestId(el, "pdf-indisponivel")!.textContent).toMatch(/v3 sendo preparado/);
  });
});

describe("Contrato revisado e aprovado (montado)", () => {
  const props = { caseId: "c1", versionId: "v1", versionNumber: 2, isCurrent: true, canApprove: true, eligible: true, pdfSha256: "a".repeat(64), fingerprint: "fp", approvedBy: null, reasons: [], signatureHref: "/assinatura", detailsHref: "/det" };
  it("um botão, sem justificativa; aprovado → vai para Envio e assinatura", async () => {
    mocks.approve.mockResolvedValueOnce({ ok: true, approvalId: "ap1" });
    const el = await montar(React.createElement(ApproveContract, props));
    expect(all(el, (e) => e.localName === "textarea")).toHaveLength(0);
    expect(all(el, (e) => e.localName === "button")).toHaveLength(1);
    await act(() => click(byText(el, "button", /Contrato revisado e aprovado/)));
    expect(mocks.approve).toHaveBeenCalledWith("c1", { versionId: "v1", expectedPdfSha256: "a".repeat(64), expectedFingerprint: "fp", partialCoverageAck: [] });
    expect(mocks.push).toHaveBeenCalledWith("/assinatura");
  });
  it("pendência técnica real aparece e trava; recusa do servidor é mostrada sem navegar", async () => {
    const el = await montar(React.createElement(ApproveContract, { ...props, eligible: false, reasons: [{ code: "PDF_MISSING", title: "Sem PDF renderizado e congelado.", details: [] }] }));
    expect(byTestId(el, "pendencias-tecnicas")!.textContent).toMatch(/Sem PDF/);
    expect(byText(el, "button", /Contrato revisado e aprovado/)!.hasAttribute("disabled")).toBe(true);
    const el2 = await montar(React.createElement(ApproveContract, props));
    mocks.approve.mockResolvedValueOnce({ ok: false, error: "O documento mudou desde que você abriu a tela." });
    await act(() => click(byText(el2, "button", /Contrato revisado e aprovado/)));
    expect(all(el2, (e) => e.getAttribute("role") === "alert")[0].textContent).toMatch(/mudou/);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(all(el2, (e) => e.localName === "a")).toHaveLength(0);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });
  it("duplo clique confirma só uma vez e mantém o botão ocupado até a resposta", async () => {
    let finish!: (r: unknown) => void;
    mocks.approve.mockImplementation(() => new Promise((r) => { finish = r; }));
    const el = await montar(React.createElement(ApproveContract, props));
    const b = byText(el, "button", /^Contrato revisado e aprovado$/)!;
    await act(() => { click(b); click(b); });
    expect(mocks.approve).toHaveBeenCalledTimes(1);
    expect(byText(el, "button", /^Confirmando…$/)!.hasAttribute("disabled")).toBe(true);
    expect(mocks.push).not.toHaveBeenCalled();
    await act(() => finish({ ok: true }));
    expect(mocks.push).toHaveBeenCalledWith("/assinatura");
  });
  it("novo PDF ainda ausente: confirma só depois que a mesma prévia recebe os hashes prontos", async () => {
    const el = await montar(React.createElement(ApproveContract, { ...props, eligible: false, pdfSha256: null, fingerprint: null, reasons: [{ code: "PDF_MISSING", title: "Preparando a prévia atualizada.", details: [] }] }));
    expect(byText(el, "button", /^Contrato revisado e aprovado$/)!.hasAttribute("disabled")).toBe(true);
    expect(all(el, (e) => e.localName === "a")).toHaveLength(0);
    expect(mocks.approve).not.toHaveBeenCalled();
  });
});

describe("Envio e assinatura simples (montado)", () => {
  const plano = () => ({
    environment: "sandbox", deadlineAt: new Date(Date.now() + 10 * 864e5).toISOString(), remindInterval: 3, subject: "Assinatura do contrato", message: "Olá!", locale: "pt-BR", autoClose: true, blockAfterRefusal: true, partialPolicy: "canceled",
    signers: [
      { partyRole: "CONTRATANTE", name: "Pessoa Contratante", email: "contratante@teste.local", qualification: "party", auth: "email", group: 1 },
      { partyRole: "CONTRATADA", name: "Pessoa Agência", email: "agencia@teste.local", qualification: "party", auth: "email", group: 1 },
    ],
  });
  const props = (over: any = {}) => ({ caseId: "c1", versionId: "v1", versionNumber: 2, isCurrent: true, approved: true, pdfSha256: "b".repeat(64), connected: true, canSend: true, canCancel: true, suggested: plano() as any, testRecipients: ["@teste.local"], serviceTerm: "01/11/2026 a 31/01/2027", envelopes: [], inviteMode: "UNVERIFIED" as const, simple: true, ...over });
  it("adiciona testemunha (witness), remove opcional, mostra resumo e envia o plano exato num único botão; pendência do convite dita", async () => {
    const el = await montar(React.createElement(Sig.SignaturePanel, props()));
    const form = byTestId(el, "envio-simples")!;
    expect(all(form, (e) => e.localName === "input" && e.type === "checkbox")).toHaveLength(0);
    await act(() => click(byText(form, "button", /\+ Testemunha/)));
    await act(() => click(byText(form, "button", /\+ Outro signatário/)));
    const linhas = () => all(form, (e) => (e.getAttribute("data-testid") ?? "").startsWith("signatario-"));
    expect(linhas()).toHaveLength(4);
    const campo = (i: number, rot: string) => all(linhas()[i], (e) => e.getAttribute("aria-label") === rot)[0];
    await act(() => type(campo(2, "Nome"), "Testemunha Fictícia"));
    await act(() => type(campo(2, "E-mail"), "testemunha@teste.local"));
    await act(() => click(byText(linhas()[3], "button", /Remover/)));
    expect(linhas()).toHaveLength(3);
    expect(byTestId(form, "resumo-envio")!.textContent).toMatch(/Testemunha: Testemunha Fictícia <testemunha@teste.local> · Assinar como testemunha/);
    expect(byTestId(form, "resumo-envio")!.textContent).toMatch(/solicitação de assinatura fica PENDENTE/);
    mocks.authorize.mockResolvedValueOnce({ ok: true, envelopeId: "e1", steps: 6 });
    await act(() => click(byText(form, "button", /Enviar para assinatura/)));
    const enviado = mocks.authorize.mock.calls[0][1];
    expect(enviado.plan.signers.map((s: any) => [s.partyRole, s.qualification])).toEqual([["CONTRATANTE", "party"], ["CONTRATADA", "party"], ["TESTEMUNHA", "witness"]]);
    expect(enviado.plan.subject).toBe("Assinatura do contrato");
    expect(enviado.expectedPdfSha256).toBe("b".repeat(64));
    // Nenhum rótulo de estado diz "Enviado" (o aviso do resumo cita a palavra entre aspas de propósito).
    expect(all(el, (e) => e.childNodes.length === 1 && e.textContent.trim() === "Enviado")).toHaveLength(0);
  });
  it("produção é explícita mesmo sem plano, e o botão identifica convites reais", async () => {
    const empty = await montar(React.createElement(Sig.SignaturePanel, props({ environment: "production", suggested: null })));
    expect(empty.textContent).toContain("Ambiente: production");
    const el = await montar(React.createElement(Sig.SignaturePanel, props({ environment: "production", suggested: { ...plano(), environment: "production" }, inviteMode: "NOTIFY" })));
    const form = byTestId(el, "envio-simples")!;
    expect(byTestId(form, "resumo-envio")!.textContent).toContain("Produção — convites reais serão enviados");
    expect(byText(form, "button", /^Enviar convites reais$/)).toBeTruthy();
    expect(mocks.authorize).not.toHaveBeenCalled();
  });
  it("signatário sem e-mail trava o envio; contratante e B2C não podem ser removidos", async () => {
    const el = await montar(React.createElement(Sig.SignaturePanel, props()));
    const form = byTestId(el, "envio-simples")!;
    expect(all(form, (e) => e.localName === "button" && /Remover/.test(e.textContent))).toHaveLength(0);
    await act(() => click(byText(form, "button", /\+ Testemunha/)));
    expect(byText(form, "button", /Enviar para assinatura/)!.hasAttribute("disabled")).toBe(true);
  });
  it("envelope ativado com convite pendente: rótulo diz a pendência, não 'Enviado'", async () => {
    const env = {
      id: "env1", state: "SENT", step: "INVITE_PENDING", environment: "sandbox", marker: "m", externalEnvelopeId: "x", externalDocumentId: "y", sentPdfSha256: "b".repeat(64), activatedAt: new Date().toISOString(), notifiedAt: null, completedAt: null,
      deadlineAt: new Date().toISOString(), partialPolicy: "canceled", archiveState: "NOT_READY", archiveError: null, attentionReason: null, authorizedBy: "pessoa", authorizedAt: new Date().toISOString(), authorizationState: "ACTIVE", versionNumber: 2,
      signers: [], tasks: [], correction: null, invite: null, events: [], signedArtifact: null, evidenceArtifact: null, eventsLogArtifact: null, notices: [],
    };
    const el = await montar(React.createElement(Sig.EnvelopeCard, { e: env as any, caseId: "c1", canSend: true, canCancel: true }));
    expect(el.textContent).toMatch(/Ativado — solicitação de assinatura pendente/);
    const completed = await montar(React.createElement(Sig.SignaturePanel, props({ envelopes: [{ ...env, state: "COMPLETED", step: "DONE", completedAt: new Date().toISOString() }] })));
    expect(completed.textContent).toContain("Concluído");
    expect(completed.textContent).not.toContain("Pendência: a documentação lista ativar");
    expect(byTestId(completed, "envio-simples")).toBeNull();

  });
});

describe("funções puras do fluxo", () => {
  it("edição por runs: tab, br, vários runs, duas mudanças com trecho formatado no meio; recusa sem reconstruir", async () => {
    const { minimalRunEdit } = await import("@/lib/docx/paragraph-edit");
    const { paragraphs } = await import("@/lib/docx/ooxml");
    const R = (rpr: string, t: string) => `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ""}<w:t xml:space="preserve">${t}</w:t></w:r>`;
    const texto = (x: string) => paragraphs(x + "</w:p>")[0];
    const p1 = `<w:p>${R("", "Vencimento Dia 15")}<w:r><w:tab/></w:r>${R("<w:i/>", "após o início")}`;
    const o1 = minimalRunEdit(p1, "Vencimento Dia 10 após o início")!;
    expect(o1).toContain("<w:r><w:tab/></w:r>");
    expect(o1).toContain(`<w:rPr><w:i/></w:rPr><w:t xml:space="preserve">após o início</w:t>`);
    expect(texto(o1)).toBe("Vencimento Dia 10 após o início");
    const p2 = `<w:p>${R("", "Até o dia 15, ")}${R("<w:b/>", "conforme a cláusula 3")}${R("", ", em boleto &amp; pix.")}`;
    const o2 = minimalRunEdit(p2, "Até o dia 10, conforme a cláusula 3, em pix.")!;
    expect(o2).toContain(`<w:rPr><w:b/></w:rPr><w:t xml:space="preserve">conforme a cláusula 3</w:t>`);
    expect(texto(o2)).toBe("Até o dia 10, conforme a cláusula 3, em pix.");
    const p3 = `<w:p>${R("", "Linha um")}<w:r><w:br/></w:r>${R("", "linha dois")}`;
    expect(minimalRunEdit(p3, "Linha unica")).toBeNull(); // apagar a quebra não é preservável → recusa
    const o4 = minimalRunEdit(p3, "Linha um linha dois e três")!;
    expect(o4).toContain("<w:br/>");
    expect(texto(o4)).toBe("Linha um linha dois e três");
  });

  it("chat natural: cortesia com ou sem '?' é pedido; possibilidade, opinião, explicação e 'não altere' são perguntas", async () => {
    const { classifyIntent } = await import("@/lib/contract-chat/intent");
    for (const t of ["Pode alterar o vencimento para dia 10?", "Pode alterar o vencimento para dia 10", "Você poderia alterar o vencimento para dia 10", "Altere o vencimento para dia 10?"]) expect(classifyIntent(t), t).toBe("EDIT");
    for (const t of ["É possível alterar o vencimento para dia 10?", "Dá para mudar o vencimento?", "Posso alterar depois?", "Você acha que devo alterar o vencimento?", "Pode me explicar a cláusula de renovação?", "Não altere o documento, só diga o vencimento", "Pode alterar o vencimento? Acha que é melhor dia 10?"]) expect(classifyIntent(t), t).toBe("QUESTION");
  });

  it("progresso simples: preparar PDF → verificações → pronto para conferir, sem revisores", async () => {
    const { deriveReviewProgress } = await import("@/lib/contracts/review-progress");
    const base = { renderConfigured: true, readiness: "READY_FOR_HUMAN_REVIEW", aiTasks: [], automationEnabled: false, documentState: "IN_REVIEW", policy: "MODELO_APROVADO" as const };
    const semPdf = deriveReviewProgress({ ...base, hasPdf: false, renderJob: { state: "SUBMITTED", failureCode: null } });
    expect(semPdf.steps.map((s) => [s.key, s.state])).toEqual([["documento", "done"], ["pdf", "running"], ["verificacoes", "done"], ["conferir", "pending"]]);
    const pronto = deriveReviewProgress({ ...base, hasPdf: true, renderJob: null });
    expect(pronto.complete).toBe(true);
    expect(pronto.steps.some((s) => /revisor|IA/i.test(s.label))).toBe(false);
    const falhou = deriveReviewProgress({ ...base, hasPdf: false, renderJob: { state: "FAILED", failureCode: "CONVERSION_FAILED" } });
    expect(falhou.problems.join()).toMatch(/CONVERSION_FAILED/);
  });

  it("fontes: o worker diz a substituta e se é equivalente métrico; o Finance grava sem esconder a ausência", async () => {
    const { fontReport } = await import("../workers/document-renderer/src/convert.mjs" as any);
    const r = fontReport(["Arial", "Calibri", "Fonte Corporativa X"], { installed: () => ({ families: ["Liberation Sans", "Carlito", "DejaVu Sans"], exact: true }), match: (f: string) => ({ Arial: "Liberation Sans", Calibri: "Carlito" } as Record<string, string>)[f] ?? "DejaVu Sans" });
    expect(r.missing).toEqual(["Arial", "Calibri", "Fonte Corporativa X"]);
    expect(r.substitutes).toEqual([
      { family: "Arial", substitute: "Liberation Sans", metricCompatible: true },
      { family: "Calibri", substitute: "Carlito", metricCompatible: true },
      { family: "Fonte Corporativa X", substitute: "DejaVu Sans", metricCompatible: false },
    ]);
    const { fontesAusentes } = await import("@/lib/contract-render/finance");
    expect(fontesAusentes(r)).toEqual(["Arial → Liberation Sans (mesmas métricas)", "Calibri → Carlito (mesmas métricas)", "Fonte Corporativa X → DejaVu Sans (substituta sem equivalência de métricas)"]);
    expect(fontesAusentes({ missing: ["Arial"] })).toEqual(["Arial"]); // worker antigo: só o nome
  });

  it("fontes com nome parecido não mascaram a falta da família original", async () => {
    const { fontReport } = await import("../workers/document-renderer/src/convert.mjs" as any);
    const report = fontReport(["Arial", "Calibri"], { installed: () => ({ families: ["Arial Narrow", "Calibri Light", "Liberation Sans", "Carlito"], exact: true }), match: (f: string) => f === "Arial" ? "Liberation Sans" : "Carlito" });
    expect(report.missing).toEqual(["Arial", "Calibri"]);
    expect(report.substitutes.every((x: any) => x.metricCompatible)).toBe(true);
  });

  it("plano Clicksign: testemunha assina como witness (lista oficial v3); witness só para testemunha", async () => {
    const { validatePlan, qualificationFor } = await import("@/lib/clicksign/plan");
    expect([qualificationFor("TESTEMUNHA"), qualificationFor("CONTRATANTE"), qualificationFor("OUTRO")]).toEqual(["witness", "party", "sign"]);
    const env = process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
    process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.local";
    const p = (signers: any[]) => ({ environment: "sandbox", deadlineAt: new Date(Date.now() + 10 * 864e5).toISOString(), remindInterval: 3, subject: "s", message: "m", locale: "pt-BR", autoClose: true, blockAfterRefusal: true, partialPolicy: "canceled", signers }) as any;
    const c = { partyRole: "CONTRATANTE", name: "Pessoa Contratante", email: "c@teste.local", qualification: "party", auth: "email", group: 1 };
    const b = { partyRole: "CONTRATADA", name: "Pessoa Agência", email: "b@teste.local", qualification: "party", auth: "email", group: 1 };
    expect(validatePlan(p([c, b, { partyRole: "TESTEMUNHA", name: "Testemunha Fictícia", email: "t@teste.local", qualification: "witness", auth: "email", group: 1 }]))).toEqual([]);
    expect(validatePlan(p([c, b, { partyRole: "TESTEMUNHA", name: "Testemunha Fictícia", email: "t@teste.local", qualification: "party", auth: "email", group: 1 }])).join()).toMatch(/assina como testemunha/);
    expect(validatePlan(p([{ ...c, qualification: "witness" }, b])).join()).toMatch(/Só a testemunha/);
    expect(validatePlan(p([c, b]))).toEqual([]); // sem exigência de "exatamente duas" pessoas além das partes
    process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = env;
  });

  it("central: rascunho do modelo aprovado com PDF é 'Pronto para conferir' mesmo com estado antigo de revisor", async () => {
    const { caseSituation } = await import("@/lib/contracts/journey");
    const s = caseSituation({ documentState: "CHANGES_REQUIRED", signatureState: "NOT_SENT", current: { versionNumber: 2, status: "DRAFT", hasPdf: true, policy: "MODELO_APROVADO" }, envelope: null, files: null, activeApproval: false });
    expect(s).toMatchObject({ stage: "revisao", label: "Pronto para conferir", next: "Conferir e aprovar" });
    const legado = caseSituation({ documentState: "CHANGES_REQUIRED", signatureState: "NOT_SENT", current: { versionNumber: 2, status: "DRAFT", hasPdf: true, policy: "LEGADO" }, envelope: null, files: null, activeApproval: false });
    expect(legado.label).toBe("Revisão com impedimentos");
  });
});

describe("Dados e modelo em página única (montado)", () => {
  const tpl = (over: any = {}) => ({ id: "t1", name: "Modelo Revisado Fictício", description: null, commercialType: "MRR", variables: [], blocks: [], templateVersion: 1, defaults: { monthlyAmount: 1200, totalAmount: null, durationMonths: 6, defaultDueDay: 15 }, ...over });
  it("uma ação 'Gerar e visualizar', três blocos na mesma etapa, sugestão do modelo com origem e renovação 'conforme o texto do modelo'", async () => {
    const { GenerateWizard } = await import("@/app/contratos/[id]/gerar/generate-wizard");
    const el = await montar(React.createElement(GenerateWizard, { template: tpl() as any, clients: [], preselectedClientId: null, caseData: null }));
    expect(byTestId(el, "dados-e-modelo")).not.toBeNull();
    for (const h of ["1. Contratante", "2. Condições do contrato", "3. Conferência"]) expect(byText(el, "h2", new RegExp(`^${h.replace(".", "\\.")}$`))).not.toBeNull();
    expect(byText(el, "h3", /^Campos deste modelo$/)).toBeNull(); // nada a preencher neste modelo
    expect(byText(el, "button", /^Continuar/)).toBeNull();
    expect(byTestId(el, "falta-ficha")).not.toBeNull();
    const campo = (re: RegExp) => all(el, (e) => e.localName === "label" && re.test(e.textContent))[0].parentNode!.descendants().find((x) => x.localName === "input")!;
    // MRR usual: mensalidade (sugerida pelo modelo), início, prazo e 1º vencimento bastam — total e parcelas derivam.
    expect(campo(/^Mensalidade/).value).toBe("1.200,00");
    await act(() => type(campo(/^Início da prestação/), "2026-11-01"));
    await act(() => type(campo(/^1º vencimento/), "2026-11-15"));
    expect(byTestId(el, "falta-ficha")).toBeNull();
    expect(byTestId(el, "pagamento-usual")!.textContent).toMatch(/6 mensalidade\(s\) de R\$\s1\.200,00 — total R\$\s7\.200,00/);
    expect(all(el, (e) => e.localName === "button" && /Gerar e visualizar/.test(e.textContent))).toHaveLength(1);
    expect(byTestId(el, "sugestao-do-modelo")!.textContent).toMatch(/Modelo Revisado Fictício.*mensalidade R\$ 1\.200,00.*prazo 6 mês\(es\).*vencimento dia 15/);
    expect(byTestId(el, "renovacao-do-modelo")).not.toBeNull();
    expect(all(el, (e) => e.localName === "select" && /Sem renovação/.test(e.textContent))).toHaveLength(0);
  });
  it("ficha já gravada: nada é sobrescrito pela sugestão do modelo; renovação aparece quando uma cláusula depende dela", async () => {
    const { GenerateWizard } = await import("@/app/contratos/[id]/gerar/generate-wizard");
    const { termsOf } = { termsOf: () => ({ modality: "MRR", totalCents: 300000, monthlyCents: 100000, installmentCount: 3, upfrontPayment: false, signatureDate: null, startDate: "2026-11-01", durationValue: 3, durationUnit: "MONTH", endDate: "2027-01-31", dueDay: 5, businessDayRule: "NONE", renewalPolicy: "NONE", renewalNoticeDays: null, paymentMethods: [], schedule: [] }) };
    const caso = { id: "c1", title: "Caso", origin: "INTERNAL", currentVersionNumber: 1, parties: null, terms: termsOf(), values: {} };
    const renov = [{ id: "renovacao", label: "Renovação", parent: null, numbered: false, condition: { type: "TERMS", rule: "RENEWAL_AUTOMATIC" }, confirmed: true }];
    const el = await montar(React.createElement(GenerateWizard, { template: tpl({ blocks: renov }) as any, clients: [], preselectedClientId: null, caseData: caso as any }));
    expect(byTestId(el, "sugestao-do-modelo")).toBeNull();
    expect(all(el, (e) => e.localName === "label" && /^Mensalidade/.test(e.textContent))[0].parentNode!.descendants().find((x) => x.localName === "input")!.value).toBe("1.000,00");
    expect(byTestId(el, "renovacao-do-modelo")).toBeNull();
    expect(all(el, (e) => e.localName === "select" && /Sem renovação/.test(e.textContent))).toHaveLength(1);
  });
});
