import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, click } from "./support/mini-dom";
installMiniDom();

/**
 * TELA DO RESULTADO DO ENVIO e TRAVA DO BOTÃO DE ENVIO (04/11/2026), montadas com relógio controlado e fetch
 * simulado. Nenhum servidor, banco ou Clicksign: só o comportamento do componente real.
 */
const nav = vi.hoisted(() => ({ push: vi.fn(), refresh: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => nav }));
// next/link precisa de globais de navegador ausentes no mini-DOM; aqui ele vira o <a> que já renderiza.
vi.mock("next/link", async () => {
  const R = await import("react");
  return { default: ({ href, children, prefetch: _p, ...rest }: any) => R.createElement("a", { href: String(href), ...rest }, children) };
});
// O painel importa as ações de servidor; aqui elas não existem (nenhuma é chamada pelo teste).
vi.mock("@/lib/actions/clicksign", () => new Proxy({}, { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : vi.fn()) }));

let React: typeof import("react"), ReactDOM: typeof import("react-dom/client");
let SendResultView: typeof import("@/app/contratos/dossies/[caseId]/envio/[envelopeId]/send-result-view").SendResultView;
let useEnvio: typeof import("@/app/contratos/dossies/[caseId]/signature-panel").useEnvio;
let derive: typeof import("@/lib/clicksign/send-result-core").deriveSendResult;
let LIVE: typeof import("@/lib/contracts/live-refresh");
let root: ReturnType<typeof import("react-dom/client").createRoot> | null = null;
beforeAll(async () => {
  React = await import("react"); ReactDOM = await import("react-dom/client");
  ({ SendResultView } = await import("@/app/contratos/dossies/[caseId]/envio/[envelopeId]/send-result-view"));
  ({ useEnvio } = await import("@/app/contratos/dossies/[caseId]/signature-panel"));
  ({ deriveSendResult: derive } = await import("@/lib/clicksign/send-result-core"));
  LIVE = await import("@/lib/contracts/live-refresh");
});
const act = async (fn: () => unknown) => (React as any).act(async () => { await fn(); });
afterEach(async () => { if (root) await act(() => root!.unmount()); root = null; vi.useRealTimers(); vi.unstubAllGlobals(); nav.push.mockClear(); });

const base = (over: any = {}, env: any = {}) => derive({
  envelope: { id: "env1", state: "SENT", environment: "sandbox", marker: "B2C-SINTETICO", externalEnvelopeId: null, createdAt: "2026-11-04T12:00:00Z", activatedAt: "2026-11-04T12:02:00Z", notifiedAt: "2026-11-04T12:03:00Z", completedAt: null, canceledAt: null, refusedAt: null, deadlineAt: "2026-11-19T12:29:00Z", deadlineEventAt: null, ...env },
  caseId: "case1", versionId: "ver1", versionNumber: 1, client: "Cliente Sintético", caseTitle: "Contrato", template: "Modelo sintético",
  signers: [{ id: "s1", name: "Pessoa Sintética", email: "pessoa@exemplo.test", partyRole: "CONTRATANTE", state: "PENDING", externalSignerId: "x1", signedAt: null, refusedAt: null }],
  invite: "ACCEPTED", inviteNotice: { origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED" }, inviteAccepted: [], notifyActive: false, inviteObservedAt: null,
  tasks: [], ...over,
}, { canViewPdf: true, canSend: false });
const SENT = () => base();
const PENDING = () => base({ invite: "QUEUED", inviteNotice: null, notifyActive: true, tasks: [{ kind: "clicksign_notify", businessKey: "cs_notify:env1", state: "PENDING", failureClass: null, failureCode: null }] }, { notifiedAt: null });
const UNCERTAIN = () => base({ invite: "UNCERTAIN" }, { notifiedAt: null });

async function montar(el: any) {
  vi.useFakeTimers();
  const div = document.createElement("div"); document.body.appendChild(div); root = ReactDOM.createRoot(div);
  await act(() => root!.render(el));
  return div as any;
}
const botao = (el: any, texto: string) => el.descendants().find((b: any) => b.localName === "button" && b.textContent === texto);
const view = (initial: any, envelopeId = "env1") => React.createElement(SendResultView, { key: `case1:${envelopeId}`, caseId: "case1", envelopeId, initial });

describe("acompanhamento do resultado (só leitura, limitado)", () => {
  it("uma consulta por vez (GET), para ao concluir e não consulta mais", async () => {
    let resolver: ((r: Response) => void) | null = null;
    const f = vi.fn().mockImplementationOnce(() => new Promise<Response>((r) => { resolver = r; }));
    vi.stubGlobal("fetch", f);
    const el = await montar(view(PENDING()));
    expect(el.textContent).toContain("Enviando para assinatura");
    await act(() => vi.advanceTimersByTimeAsync(3000));
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][0]).toBe("/api/contratos/dossies/case1/envio/env1");
    expect(f.mock.calls[0][1].method).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(f).toHaveBeenCalledTimes(1); // pendurada: nenhuma 2ª em paralelo
    await act(() => resolver!(Response.json(SENT())));
    expect(el.textContent).toContain("Contrato enviado com sucesso");
    await act(() => vi.advanceTimersByTimeAsync(LIVE.LIVE_MAX_MS));
    expect(f).toHaveBeenCalledTimes(1);
  });

  it("resposta tardia depois do limite global não sobrescreve a tela (abort ignorado)", async () => {
    let resolver: ((r: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(() => new Promise<Response>((r) => { resolver = r; })));
    const el = await montar(view(PENDING()));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await act(() => vi.advanceTimersByTimeAsync(LIVE.LIVE_MAX_MS));
    expect(el.textContent).toContain("O acompanhamento automático terminou");
    await act(() => resolver!(Response.json(SENT())));
    expect(el.textContent).not.toContain("Contrato enviado com sucesso");
    expect(el.textContent).toContain("Enviando para assinatura");
    expect(botao(el, "Verificar envio")).toBeTruthy();
  });

  it("troca de envelope: estado novo; a resposta atrasada do envelope anterior é descartada", async () => {
    let resolver: ((r: Response) => void) | null = null;
    vi.stubGlobal("fetch", vi.fn().mockImplementationOnce(() => new Promise<Response>((r) => { resolver = r; })).mockResolvedValue(Response.json(UNCERTAIN())));
    const el = await montar(view(PENDING(), "env1"));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    const outro = base({}, { id: "env2", state: "CANCELED", canceledAt: "2026-11-04T13:00:00Z" });
    await act(() => root!.render(view(outro, "env2")));
    expect(el.textContent).toContain("Envio cancelado");
    await act(() => resolver!(Response.json(SENT())));
    expect(el.textContent).toContain("Envio cancelado");
    expect(el.textContent).not.toContain("Contrato enviado com sucesso");
  });

  it("incerto: não consulta sozinho; “Verificar envio” faz UMA leitura do MESMO envelope e para", async () => {
    const f = vi.fn().mockResolvedValue(Response.json(UNCERTAIN()));
    vi.stubGlobal("fetch", f);
    const el = await montar(view(UNCERTAIN()));
    expect(el.textContent).toContain("Envio sem confirmação");
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(f).not.toHaveBeenCalled();
    await act(() => click(botao(el, "Verificar envio")));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(f).toHaveBeenCalledTimes(1);
    expect(f.mock.calls[0][1].method).toBeUndefined();
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(f).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain("Verificado às");
  });

  it("3 erros seguidos param com orientação; acesso negado para na hora; falha ao consultar não vira falha do envio", async () => {
    const f = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", f);
    const el = await montar(view(PENDING()));
    for (const ms of [3000, 5000, 8000]) await act(() => vi.advanceTimersByTimeAsync(ms));
    expect(f).toHaveBeenCalledTimes(3);
    expect(el.textContent).toContain("Não foi possível consultar o envio agora");
    expect(el.textContent).not.toContain("Não foi possível enviar o contrato");
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(f).toHaveBeenCalledTimes(3);
    await act(() => root!.unmount()); root = null;
    const g = vi.fn().mockResolvedValue(new Response(null, { status: 403 }));
    vi.stubGlobal("fetch", g);
    const el2 = await montar(view(PENDING(), "env3"));
    await act(() => vi.advanceTimersByTimeAsync(3000));
    await act(() => vi.advanceTimersByTimeAsync(120_000));
    expect(g).toHaveBeenCalledTimes(1);
    expect(el2.textContent).toContain("A sessão expirou");
  });

  it("layout aprovado: título, cliente/modelo/versão, datas no fuso operacional, prazo e botões", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const el = await montar(view(SENT()));
    const t = el.textContent;
    for (const s of ["Contrato enviado com sucesso", "O recebimento do e-mail ainda não foi confirmado.", "Cliente Sintético", "Modelo sintético", "v1", "Enviado em", "04/11/2026 às 09:03", "Prazo para assinatura", "19/11/2026 às 09:29", "Destinatários e assinaturas", "Convite enviado", "Aguardando assinatura", "Acompanhar assinaturas", "Voltar aos contratos", "Visualizar contrato", "Detalhes do envio"]) expect(t).toContain(s);
    // Celular (portão visual 04/11): nome e e-mail do destinatário nunca são cortados com reticências.
    const linhas = el.descendants().filter((n: any) => n.localName === "li").flatMap((li: any) => [li, ...li.descendants()]);
    expect(linhas.some((n: any) => /\btruncate\b/.test(n.getAttribute?.("class") ?? ""))).toBe(false);
    expect(linhas.some((n: any) => /\bbreak-all\b/.test(n.getAttribute?.("class") ?? "") && n.textContent === "pessoa@exemplo.test")).toBe(true);
  });
});

describe("botão de envio: trava síncrona, incerto não destrava, navegação ao resultado", () => {
  function Harness({ fn }: { fn: () => Promise<any> }) {
    const { msg, busy, locked, enviar, conferirHref } = useEnvio("case1");
    return React.createElement("div", null,
      React.createElement("button", { type: "button", disabled: busy || locked, onClick: () => enviar(fn) }, busy ? "Enviando…" : locked ? "Conferir antes de repetir" : "Enviar para assinatura"),
      msg ? React.createElement("p", null, msg.text) : null,
      locked ? React.createElement("a", { href: conferirHref }, "Recarregar e conferir o envio") : null);
  }
  const enviarBtn = (el: any) => el.descendants().find((b: any) => b.localName === "button");
  // Dispara o clique ignorando `disabled` (simula o 2º clique antes de o React re-renderizar).
  const clicarForcado = (el: any) => { const b = enviarBtn(el); const d = b.getAttribute("disabled"); b.removeAttribute("disabled"); click(b); if (d !== null) b.setAttribute("disabled", d); };

  it("duplo clique concorrente: UMA chamada; envelope gravado → resultado do MESMO envelope", async () => {
    let resolver: ((r: any) => void) | null = null;
    const fn = vi.fn(() => new Promise((r) => { resolver = r; }));
    const el = await montar(React.createElement(Harness, { fn }));
    await act(() => { clicarForcado(el); clicarForcado(el); });
    expect(fn).toHaveBeenCalledTimes(1);
    expect(enviarBtn(el).textContent).toBe("Enviando…");
    await act(() => resolver!({ ok: true, envelopeId: "env9", steps: 3 }));
    expect(nav.push).toHaveBeenCalledWith("/contratos/dossies/case1/envio/env9");
    await act(() => clicarForcado(el));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("falha depois do registro (SEND_STEPS_UNCERTAIN com envelope) também vai ao resultado", async () => {
    const fn = vi.fn().mockResolvedValue({ ok: false, code: "SEND_STEPS_UNCERTAIN", envelopeId: "env7", error: "x" });
    const el = await montar(React.createElement(Harness, { fn }));
    await act(() => click(enviarBtn(el)));
    expect(nav.push).toHaveBeenCalledWith("/contratos/dossies/case1/envio/env7");
  });

  it.each([
    ["SEND_AUTH_FAILED (resolvido)", () => Promise.resolve({ ok: false, status: 503, code: "SEND_AUTH_FAILED", error: "Não foi possível confirmar se a autorização de envio foi registrada." })],
    ["SEND_AUTH_CONFLICT (resolvido)", () => Promise.resolve({ ok: false, status: 409, code: "SEND_AUTH_CONFLICT", error: "Outra alteração deste dossiê aconteceu ao mesmo tempo." })],
    ["exceção de transporte", () => Promise.reject(new Error("rede"))],
  ])("incerto sem envelope — %s: continua travado, rótulo de conferência e link seguro; nada repetido", async (_n, impl) => {
    const fn = vi.fn(impl as () => Promise<any>);
    const el = await montar(React.createElement(Harness, { fn }));
    await act(() => click(enviarBtn(el)));
    expect(nav.push).not.toHaveBeenCalled();
    expect(enviarBtn(el).textContent).toBe("Conferir antes de repetir");
    expect(enviarBtn(el).hasAttribute("disabled")).toBe(true);
    expect(el.textContent).toContain("Recarregar e conferir o envio");
    await act(() => clicarForcado(el));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("recusa COMPROVADA antes do registro (validação/banco sem gravar): destrava para corrigir e tentar de novo", async () => {
    const fn = vi.fn()
      .mockResolvedValueOnce({ ok: false, status: 422, error: "Informe o e-mail de quem assina." })
      .mockResolvedValueOnce({ ok: false, status: 503, code: "SEND_AUTH_DB_TIMEOUT", error: "O banco demorou demais e a autorização de envio NÃO foi registrada." });
    const el = await montar(React.createElement(Harness, { fn }));
    await act(() => click(enviarBtn(el)));
    expect(el.textContent).toContain("Informe o e-mail de quem assina.");
    expect(enviarBtn(el).textContent).toBe("Enviar para assinatura");
    await act(() => click(enviarBtn(el)));
    expect(fn).toHaveBeenCalledTimes(2);
    expect(enviarBtn(el).hasAttribute("disabled")).toBe(false);
  });
});
