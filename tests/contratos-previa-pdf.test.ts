import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, all, byTestId, byText, click, type MiniElement } from "./support/mini-dom";

/**
 * PRÉVIA EM PDF (27/10/2026, ensaio de UX). Na homologação, a área do PDF ficava vazia (about:blank) com a tela
 * dizendo "Pronto para conferir". Medido com sessão válida: a rota devolvia 200, application/pdf, bytes íntegros,
 * em 2–4 s; a página do dossiê levava ~23 s para terminar. O defeito comprovado é da tela: o iframe não tinha
 * estado — enquanto a rota responde, se ela erra ou se o navegador baixa PDFs, a área fica em branco, sem aviso.
 *  1. rota com PDF REAL de fixture (renderizado pelo pipeline), sessão, permissão, dono e hash: prévia inline e
 *     download com os MESMOS bytes; "Tentar de novo" (parâmetro extra) serve o mesmo arquivo; falha de
 *     armazenamento → 503 com texto (não exceção) e log só com código seguro (segredo fictício do provedor
 *     não vaza); hash divergente → 409; nada muda no banco.
 *  2. PdfPreview montado: carregando → pronto só com application/pdf; about:blank ignorado; frame nulo,
 *     inacessível ou sem tipo → "não confirmado" (nunca pronto); erro da rota → mensagem + "Tentar de novo";
 *     demora → aviso; navegador sem visualizador → links, sem ser sobrescrito; frame que carregou antes da
 *     hidratação; chat continua abaixo do PDF.
 * Banco de testes local e dados fictícios.
 */

const estado = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => estado.viewer }));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
// Armazenamento real (disco local de teste), exceto um caminho que simula a falha do PROVEDOR com texto sensível.
const SEGREDO = "sk-FICTICIO-segredo-0000";
vi.mock("@/lib/storage", async (orig) => {
  const real = await orig<typeof import("@/lib/storage")>();
  return {
    ...real,
    getFile: async (p: string) => {
      if (p.includes("falha-provedor")) throw new Error(`Supabase Storage: arquivo não encontrado (500 {"message":"token ${SEGREDO} inválido para ${p}"})`);
      return real.getFile(p);
    },
  };
});

import { createHash } from "crypto";
import { readFileSync } from "fs";
import path from "path";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { putFile, removeFile } from "@/lib/storage";
import { GET as arquivoDaVersao } from "@/app/api/contratos/documentos/[versionId]/arquivo/route";

const sha = (b: Buffer | Uint8Array) => createHash("sha256").update(b).digest("hex");
const FIXTURE = readFileSync(path.join(process.cwd(), "docs/contracts/homologacao-etapa-4/3-meses-3-parcelas.pdf"));
const viewer = (o: TestOwner, role = "ADMIN") => ({ id: o.id, name: role, email: o.email, role, personId: null, workspaceOwnerId: null, permissions: [] });
let A: TestOwner;
let B: TestOwner;
const gravados: string[] = [];

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
});
afterAll(async () => {
  for (const f of gravados) await removeFile(f).catch(() => undefined);
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

async function versaoComPdfReal(nome = "previa.pdf") {
  const modelo = await criarModelo(A);
  const r = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — Prévia Fictícia", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!r.ok) throw new Error(r.error);
  const caminho = `contract-render/${A.id}/${r.versionId}/${nome}`;
  await putFile(caminho, FIXTURE, "application/pdf");
  gravados.push(caminho);
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: r.versionId }, data: { pdfPath: caminho, pdfHash: sha(FIXTURE), renderer: "teste" } }));
  return { ...r, caminho };
}
const pedir = (o: TestOwner, versionId: string, qs: string) =>
  asOwner(o, () => arquivoDaVersao(new NextRequest(`http://local/api/contratos/documentos/${versionId}/arquivo?${qs}`), { params: Promise.resolve({ versionId }) }));
const fotografia = (caseId: string, versionId: string) =>
  runWithoutScope(async () => ({
    caso: await prisma.contractCase.findUniqueOrThrow({ where: { id: caseId }, select: { documentState: true, signatureState: true, updatedAt: true } }),
    versao: await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId }, select: { status: true, pdfHash: true, pdfPath: true, docxHash: true } }),
    aprovacoes: await prisma.contractApproval.count({ where: { caseId } }),
    envelopes: await prisma.contractSignatureEnvelope.count({ where: { caseId } }),
  }));

describe("rota do PDF com arquivo real de fixture", () => {
  it("prévia inline e download: mesmos bytes do arquivo real, hash conferido, cabeçalhos privados; nada muda no banco", async () => {
    expect(FIXTURE.subarray(0, 8).toString("latin1")).toBe("%PDF-1.7");
    const r = await versaoComPdfReal();
    const antes = await fotografia(r.caseId!, r.versionId!);
    estado.viewer = viewer(A);

    const inline = await pedir(A, r.versionId!, "tipo=pdf");
    expect(inline.status).toBe(200);
    expect(inline.headers.get("content-type")).toBe("application/pdf");
    expect(inline.headers.get("content-disposition")).toBe('inline; filename="contrato-v001-RASCUNHO.pdf"');
    expect(inline.headers.get("cache-control")).toBe("private, no-store");
    expect(inline.headers.get("content-length")).toBe(String(FIXTURE.length));
    const bytesInline = Buffer.from(await inline.arrayBuffer());
    expect(sha(bytesInline)).toBe(sha(FIXTURE));
    expect(bytesInline.subarray(-6).toString("latin1")).toMatch(/%%EOF/);

    const baixar = await pedir(A, r.versionId!, "tipo=pdf&baixar=1");
    expect(baixar.status).toBe(200);
    expect(baixar.headers.get("content-disposition")).toBe('attachment; filename="contrato-v001-RASCUNHO.pdf"');
    expect(sha(Buffer.from(await baixar.arrayBuffer()))).toBe(sha(FIXTURE));

    // "Tentar de novo" da prévia acrescenta um parâmetro: mesma rota, mesmas proteções, mesmo arquivo.
    const retry = await pedir(A, r.versionId!, "tipo=pdf&tentativa=2");
    expect(retry.status).toBe(200);
    expect(sha(Buffer.from(await retry.arrayBuffer()))).toBe(sha(FIXTURE));

    expect(await fotografia(r.caseId!, r.versionId!)).toEqual(antes);
  });

  it("sem sessão 401, sem permissão 403, outro dono 404 — com e sem o parâmetro de nova tentativa", async () => {
    const r = await versaoComPdfReal();
    for (const qs of ["tipo=pdf", "tipo=pdf&tentativa=1", "tipo=pdf&baixar=1"]) {
      estado.viewer = null;
      expect((await pedir(A, r.versionId!, qs)).status).toBe(401);
      estado.viewer = viewer(A, "LEITURA");
      expect((await pedir(A, r.versionId!, qs)).status).toBe(403);
      estado.viewer = viewer(B);
      const outro = await pedir(B, r.versionId!, qs);
      expect(outro.status).toBe(404);
      expect(await outro.text()).toBe("Não encontrado.");
    }
  });

  it("arquivo guardado diferente do hash → 409 (nunca serve); hash registrado intacto", async () => {
    const r = await versaoComPdfReal();
    const adulterado = Buffer.concat([FIXTURE, Buffer.from("\n% alterado\n")]);
    await putFile(r.caminho, adulterado, "application/pdf");
    estado.viewer = viewer(A);
    const res = await pedir(A, r.versionId!, "tipo=pdf");
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(await res.text()).toMatch(/não confere com o hash registrado/);
    const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId! }, select: { pdfHash: true } }));
    expect(v.pdfHash).toBe(sha(FIXTURE));
  });

  it("falha do armazenamento → 503 com texto legível pela prévia (antes: exceção não tratada); log só com código seguro", async () => {
    const r = await versaoComPdfReal();
    await removeFile(r.caminho); // arquivo sumiu do disco: ENOENT, cuja mensagem traz o caminho completo
    estado.viewer = viewer(A);
    const erros = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await pedir(A, r.versionId!, "tipo=pdf");
    expect(res.status).toBe(503);
    expect(res.headers.get("content-type")).toMatch(/^text\/plain/);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("Não foi possível ler o arquivo no armazenamento agora. Tente de novo.");
    const logs = erros.mock.calls.map((c) => c.map(String).join(" "));
    expect(logs).toEqual([`[contratos/arquivo] leitura do armazenamento falhou (versionId=${r.versionId}, tipo=pdf, code=ENOENT)`]);
    erros.mockRestore();
  });

  it("falha do PROVEDOR com token e caminho na mensagem: nada disso vai ao log nem à resposta", async () => {
    // PDF de versão é imutável (gatilho do banco): o caminho "do provedor que falha" é gravado já na criação.
    const r = await versaoComPdfReal(`falha-provedor-${SEGREDO}.pdf`);
    estado.viewer = viewer(A);
    const erros = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await pedir(A, r.versionId!, "tipo=pdf");
    expect(res.status).toBe(503);
    const corpo = await res.text();
    const logs = erros.mock.calls.map((c) => c.map((x) => (typeof x === "string" ? x : JSON.stringify(x) ?? String(x))).join(" "));
    erros.mockRestore();
    expect(logs).toEqual([`[contratos/arquivo] leitura do armazenamento falhou (versionId=${r.versionId}, tipo=pdf, code=Error)`]);
    for (const texto of [...logs, corpo]) {
      expect(texto).not.toContain(SEGREDO);
      expect(texto).not.toContain("contract-render/");
      expect(texto).not.toMatch(/Supabase|token|message/);
    }
  });
});

// ===========================================================================
// 2. PdfPreview montado (react-dom/client + mini-DOM)
// ===========================================================================

installMiniDom();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let PdfPreview: typeof import("@/app/contratos/dossies/[caseId]/pdf-preview").PdfPreview;
let SimplePreview: typeof import("@/app/contratos/dossies/[caseId]/simple-preview").SimplePreview;
beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ PdfPreview } = await import("@/app/contratos/dossies/[caseId]/pdf-preview"));
  ({ SimplePreview } = await import("@/app/contratos/dossies/[caseId]/simple-preview"));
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
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const SRC = "/api/contratos/documentos/v-1/arquivo?tipo=pdf";
const iframe = (el: MiniElement) => all(el, (e) => e.localName === "iframe")[0] ?? null;
const fase = (el: MiniElement) => (byTestId(el, "pdf-area") ?? byTestId(el, "pdf-sem-visualizador"))!.getAttribute("data-fase");
/** O navegador terminou de carregar o frame (mesma origem): tipo e texto do documento, depois `load`. */
async function carregar(f: MiniElement, doc: { contentType: string; texto?: string }) {
  (f as any).contentDocument = { readyState: "complete", URL: "http://localhost" + f.getAttribute("src"), contentType: doc.contentType, body: { textContent: doc.texto ?? "" } };
  const Ev = (globalThis as any).window.Event;
  await act(() => f.dispatchEvent(new Ev("load", { bubbles: false })));
}
const props = { src: SRC, title: "PDF da versão 1", downloadUrl: `${SRC}&baixar=1` };

describe("PdfPreview: nunca uma área vazia", () => {
  it.each([null, { readyState: "complete", URL: "http://localhost" + SRC, contentType: "application/pdf" }])(
    "visualizador sem evento load: aviso nunca cobre o frame, que permanece montado e utilizável",
    async (documento) => {
      vi.useFakeTimers();
      const el = await montar(React.createElement(PdfPreview, { ...props, slowAfterMs: 20_000 }));
      const f = iframe(el)!;
      (f as any).contentDocument = documento;
      // Chrome pode exibir o plugin sem entregar load ao React. Não simular esse evento.
      expect(byTestId(el, "pdf-estado")!.getAttribute("class")).not.toMatch(/absolute|inset-0/);
      await act(() => vi.advanceTimersByTimeAsync(20_001));
      expect(fase(el)).toBe("slow");
      expect(iframe(el)).toBe(f);
      expect(f.getAttribute("class")).not.toMatch(/invisible|hidden/);
      expect(byTestId(el, "pdf-estado")!.getAttribute("class")).not.toMatch(/absolute|inset-0/);
      expect(byText(el, "a", /Abrir o PDF em nova aba/)!.getAttribute("href")).toBe(SRC);
      expect(byText(el, "button", /Tentar de novo/)).not.toBeNull();
    },
  );

  it("carregando → pronto: aviso de carregamento até o load; depois o documento sem sobreposição", async () => {
    const el = await montar(React.createElement(PdfPreview, props));
    expect(iframe(el)!.getAttribute("src")).toBe(SRC);
    expect(fase(el)).toBe("loading");
    expect(byTestId(el, "pdf-estado")!.getAttribute("role")).toBe("status");
    expect(byTestId(el, "pdf-estado")!.textContent).toMatch(/Carregando o PDF…/);
    await carregar(iframe(el)!, { contentType: "application/pdf" });
    expect(fase(el)).toBe("ready");
    expect(byTestId(el, "pdf-estado")).toBeNull();
    expect(iframe(el)!.getAttribute("class")).not.toMatch(/invisible/);
  });

  it("erro da rota (texto) → mensagem da rota + Tentar de novo, que recarrega a MESMA rota com parâmetro novo", async () => {
    const el = await montar(React.createElement(PdfPreview, props));
    await carregar(iframe(el)!, { contentType: "text/plain", texto: "Não foi possível ler o arquivo no armazenamento agora. Tente de novo." });
    expect(fase(el)).toBe("error");
    const alerta = byTestId(el, "pdf-estado")!;
    expect(alerta.getAttribute("role")).toBe("alert");
    expect(alerta.textContent).toMatch(/Não foi possível exibir o PDF: Não foi possível ler o arquivo no armazenamento agora/);
    expect(byText(el, "a", /Baixar PDF/)!.getAttribute("href")).toBe(`${SRC}&baixar=1`);
    await act(() => click(byText(el, "button", /Tentar de novo/)));
    expect(fase(el)).toBe("loading");
    expect(iframe(el)!.getAttribute("src")).toBe(`${SRC}&tentativa=1`);
    await carregar(iframe(el)!, { contentType: "application/pdf" });
    expect(fase(el)).toBe("ready");
  });

  it("demorando além do prazo → aviso e Tentar de novo; a carga em curso ainda pode terminar", async () => {
    vi.useFakeTimers();
    const el = await montar(React.createElement(PdfPreview, { ...props, slowAfterMs: 20_000 }));
    await act(() => vi.advanceTimersByTimeAsync(19_000));
    expect(fase(el)).toBe("loading");
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(fase(el)).toBe("slow");
    expect(byTestId(el, "pdf-estado")!.textContent).toMatch(/Não foi possível confirmar.*tente de novo/i);
    expect(byText(el, "button", /Tentar de novo/)).not.toBeNull();
    await carregar(iframe(el)!, { contentType: "application/pdf" });
    expect(fase(el)).toBe("ready");
  });

  it("load do about:blank inicial é ignorado: continua carregando", async () => {
    const el = await montar(React.createElement(PdfPreview, props));
    const f = iframe(el)!;
    (f as any).contentDocument = { readyState: "complete", URL: "about:blank", contentType: "text/html", body: { textContent: "" } };
    const Ev = (globalThis as any).window.Event;
    await act(() => f.dispatchEvent(new Ev("load", { bubbles: false })));
    expect(fase(el)).toBe("loading");
    expect(byTestId(el, "pdf-estado")!.textContent).toMatch(/Carregando o PDF…/);
  });

  it.each([
    ["contentDocument nulo", (f: any) => { f.contentDocument = null; }],
    ["contentDocument inacessível (lança)", (f: any) => { Object.defineProperty(f, "contentDocument", { configurable: true, get() { throw new Error("SecurityError"); } }); }],
    ["tipo do documento vazio", (f: any) => { f.contentDocument = { readyState: "complete", URL: "http://localhost" + SRC, contentType: "", body: null }; }],
  ])("%s no load → NÃO é dado como pronto: aviso de não confirmado, frame à vista, Tentar de novo", async (_n, preparar) => {
    const el = await montar(React.createElement(PdfPreview, props));
    const f = iframe(el)!;
    preparar(f);
    const Ev = (globalThis as any).window.Event;
    await act(() => f.dispatchEvent(new Ev("load", { bubbles: false })));
    expect(fase(el)).toBe("unverified");
    expect(byTestId(el, "pdf-estado")).toBeNull(); // sem cobertura: se o PDF estiver lá, a pessoa vê
    expect(byTestId(el, "pdf-nao-confirmado")!.textContent).toMatch(/Não foi possível confirmar que o PDF carregou/);
    expect(byText(el, "a", /Abrir o PDF em nova aba/)).not.toBeNull();
    await act(() => click(byText(el, "button", /Tentar de novo/)));
    expect(fase(el)).toBe("loading");
    expect(iframe(el)!.getAttribute("src")).toBe(`${SRC}&tentativa=1`);
  });

  it("sem visualizador não é sobrescrito pela verificação de montagem nem por load tardio", async () => {
    vi.stubGlobal("navigator", { pdfViewerEnabled: false });
    const doc = (globalThis as any).document;
    const criar = doc.createElement;
    const frames: any[] = [];
    doc.createElement = (t: string) => {
      const e = criar(t);
      if (t === "iframe") {
        e.contentDocument = { readyState: "complete", URL: "http://localhost" + SRC, contentType: "application/pdf", body: { textContent: "" } };
        frames.push(e);
      }
      return e;
    };
    try {
      const el = await montar(React.createElement(PdfPreview, props));
      expect(fase(el)).toBe("no-viewer");
      const Ev = (globalThis as any).window.Event;
      for (const f of frames) await act(() => f.dispatchEvent(new Ev("load", { bubbles: false })));
      expect(fase(el)).toBe("no-viewer");
      expect(iframe(el)).toBeNull();
    } finally {
      doc.createElement = criar;
    }
  });

  it("navegador que baixa PDFs em vez de exibir → links de abrir/baixar, sem iframe vazio", async () => {
    vi.stubGlobal("navigator", { pdfViewerEnabled: false });
    const el = await montar(React.createElement(PdfPreview, props));
    expect(iframe(el)).toBeNull();
    expect(byTestId(el, "pdf-sem-visualizador")!.textContent).toMatch(/configurado para baixar PDFs/);
    expect(byText(el, "a", /Abrir o PDF em nova aba/)!.getAttribute("href")).toBe(SRC);
    expect(byText(el, "a", /Baixar PDF/)!.getAttribute("href")).toBe(`${SRC}&baixar=1`);
  });

  it("frame que terminou ANTES da hidratação (sem load para o React) é reconhecido na montagem", async () => {
    const doc = (globalThis as any).document;
    const criar = doc.createElement;
    doc.createElement = (t: string) => {
      const e = criar(t);
      if (t === "iframe") e.contentDocument = { readyState: "complete", URL: "http://localhost" + SRC, contentType: "application/pdf", body: { textContent: "" } };
      return e;
    };
    try {
      const el = await montar(React.createElement(PdfPreview, props));
      expect(fase(el)).toBe("ready");
    } finally {
      doc.createElement = criar;
    }
  });

  it("na prévia simples: PDF com estado, aprovação junto da prévia e chat ABAIXO", async () => {
    const el = await montar(React.createElement(SimplePreview, {
      versionNumber: 1, approved: false, status: { text: "Pronto para conferir", problem: false }, fontWarnings: [], pdfUrl: SRC,
      pdfDownloadUrl: `${SRC}&baixar=1`, docxDownloadUrl: null, pdfUnavailable: "", detailsHref: "/d",
      chat: React.createElement("div", { "data-testid": "chat" }, "chat"), approve: React.createElement("div", { "data-testid": "aprovar" }, "aprovar"),
    }));
    const todos = el.descendants();
    const [a, i, c, ap] = [byTestId(el, "pdf-area")!, iframe(el)!, byTestId(el, "chat")!, byTestId(el, "aprovar")!].map((x) => todos.indexOf(x));
    expect(a >= 0 && a < i && i < ap && ap < c).toBe(true);
    expect(byTestId(el, "pdf-estado")!.textContent).toMatch(/Carregando o PDF…/);
  });
});
