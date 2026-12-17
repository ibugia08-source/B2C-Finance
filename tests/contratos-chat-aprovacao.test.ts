import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "crypto";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos, docx as docxDe, versaoLegada } from "./support/contracts";
import type { Principal } from "@/lib/auth/owner-scope";

/**
 * ETAPA 6 — CHAT, COMPARAÇÃO DE VERSÕES E APROVAÇÃO HUMANA (aceite).
 * Banco de testes local e dados sintéticos. O provedor do chat e as respostas
 * do editor são SIMULADOS (nada vai a provedor de IA). Isto valida o
 * encanamento e as travas — não a qualidade de um modelo real.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { criarIntegracao } from "@/lib/services/service-accounts";
import { enqueueTasks } from "@/lib/contract-automation/engine";
import { AGENT_CHAT_PROMPT } from "@/lib/contract-automation/agent-assets.generated";
import { classifyIntent } from "@/lib/contract-chat/intent";
import { setChatProviderForTests, type ChatProvider, type ChatRequest } from "@/lib/contract-chat/provider";
import { listMessages, retryAnswer, sendMessage, streamAnswer, ChatError } from "@/lib/contract-chat/service";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, reviewReadiness, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion, findingPolicy, recordCoverageReview } from "@/lib/contract-review/approval";
import { applyChangeSets, restoreVersion, missingDecisions, upgradeToCurrentTemplate } from "@/lib/contract-review/changes";
import { createTemplateVersion, publishTemplateVersion } from "@/lib/contracts/template-versions";
import { importUploadedDocx } from "@/lib/contract-integrations/version-documents";
import { addSource, replaceSource } from "@/lib/contract-review/sources";
import { diffVersions } from "@/lib/contract-review/diff";
import { caseSpend } from "@/lib/contract-review/spend";
import { commercialNumbers, nonEditableReason, paragraphEditProblems, paragraphTraits } from "@/lib/docx/paragraph-edit";
import { getFile, putFile } from "@/lib/storage";
import PizZip from "pizzip";
import * as claimRoute from "@/app/api/v1/contract-automation/tasks/claim/route";
import * as contextRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-context/route";
import * as resultRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-result/route";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

const MODELO_CHAT = [
  "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, com endereço em {{Endereço}}, representada por {{Representante legal}}, CPF {{CPF}}.",
  "CLÁUSULA PRIMEIRA — DO OBJETO",
  "1.1 Gestão de campanhas de tráfego pago no Meta Ads e no Google Ads.",
  "1.2 Integração das campanhas com o CRM do cliente, com envio diário de leads.",
  "1.3 Criação de materiais para anúncios, posts orgânicos e e-mail marketing.",
  "CLÁUSULA SEGUNDA — DO PRAZO",
  "2.1 O contrato vigora de {{Data de início}} a {{Data de término}}, sem renovação automática.",
  "CLÁUSULA TERCEIRA — DAS OBRIGAÇÕES DA CONTRATANTE",
  "3.1 Fornecer acesso às contas de anúncios.",
  "3.2 Aprovar os anúncios em tempo hábil.",
  "3.3 Manter os pagamentos em dia.",
  "3.4 A CONTRATANTE deverá fornecer, de forma tempestiva, completa e organizada, todos os acessos, materiais, aprovações, informações e documentos que vierem a ser solicitados pela CONTRATADA para a adequada execução dos serviços, ficando desde já ciente de que eventuais atrasos no fornecimento suspenderão os prazos de entrega da CONTRATADA pelo mesmo período do atraso.",
  "CLÁUSULA QUARTA — DO PREÇO",
  "4.1 Pelos serviços, a CONTRATANTE pagará o valor total de R$ {{Valor total}}, em {{Quantidade de parcelas}} parcelas de R$ {{Valor da parcela}}.",
  "CLÁUSULA QUINTA — DAS COMUNICAÇÕES",
  "5.1 As comunicações entre as partes serão feitas por e-mail e WhatsApp, simultaneamente.",
];

let A: TestOwner;
let B: TestOwner;
let tokenIa = "";
let modelo: any;
const ator = () => ({ id: A.id, label: A.email, canEdit: true });
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const aprovador = (o: TestOwner) => ({ ...pessoa(o), canApprove: true });
const novoId = () => `c${randomUUID().replace(/-/g, "")}`;

const admin = (o: TestOwner): Principal => ({ kind: "user", origin: "UI", user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } });
type H = (req: Request, route?: any) => Promise<Response>;
async function post(h: H, path: string, body: unknown, id?: string) {
  const res = await h(
    new Request(`https://teste.local/api/v1/contract-automation${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${tokenIa}`, "content-type": "application/json", "idempotency-key": `k-${randomUUID()}`, "x-b2c-source": "n8n-contracts" },
      body: JSON.stringify(body),
    }),
    id ? { params: { id } } : undefined
  );
  return { status: res.status, body: (await res.json()) as any };
}
const W_IA = JSON.parse(readFileSync(join(process.cwd(), "integrations/n8n/contracts/02-agentes.json"), "utf8"));
function node(nome: string, input: unknown, refs: Record<string, unknown> = {}) {
  const code = W_IA.nodes.find((n: any) => n.name === nome).parameters.jsCode;
  return new Function("$input", "$", code)({ first: () => ({ json: input }) }, (n: string) => ({ first: () => ({ json: refs[n] }) }));
}
async function reservar(kind: string, versionId: string) {
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, channel: "AI", state: { in: ["PENDING", "RETRY_SCHEDULED"] }, NOT: { kind, versionId } }, data: { state: "CANCELED" } }));
  const c = await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: `e-${randomUUID()}`, leaseSeconds: 600 });
  const t = node("Validar tarefa IA", c.body)[0].json;
  expect(t.kind).toBe(kind);
  const ctx = await post(contextRoute.POST, `/tasks/${t.id}/ai-context`, { protocolVersion: "1", leaseToken: t.leaseToken }, t.id);
  expect(ctx.status).toBe(200);
  const validado = node("Validar contexto e modelo", ctx.body)[0].json;
  return { t, ctx, validado, payload: JSON.parse(ctx.body.data.request.input[0].content) };
}
async function responder(r: Awaited<ReturnType<typeof reservar>>, out: unknown) {
  const resp = { statusCode: 200, body: { id: `resp_${randomUUID()}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(out) }] }], usage: { input_tokens: 9000, output_tokens: 900 } } };
  const corpo = node("Interpretar resposta sem aprovar", resp, { "Validar tarefa IA": r.t, "Validar contexto e modelo": r.validado })[0].json;
  return post(resultRoute.POST, `/tasks/${r.t.id}/ai-result`, corpo, r.t.id);
}
function saida(kind: string, versionId: string | null, extras: Record<string, unknown> = {}) {
  return { agent: kind, baseVersionId: versionId, summary: "Ajuste preparado.", sourcesUsed: [], extractedFields: [], findings: [], changes: [], questions: [], limitations: [], readyForHumanReview: true, ...extras };
}
const trecho = (payload: any, re: RegExp) => payload.fontes.find((f: any) => f.tipo === "DOCUMENT").trechos.find((x: any) => re.test(x.texto));
const campo = (targetId: string, before: string | null, after: string | null, materialImpact = "price") => ({ targetType: "FIELD", targetId, operation: "replace", beforeValue: before, afterValue: after, reason: "Pedido explícito no chat.", sourceIds: [], materialImpact });
const paragrafo = (t: { local: string; texto: string }, after: string | null, materialImpact = "scope") => ({ targetType: "PARAGRAPH", targetId: `paragraph:${t.local}`, operation: after === null ? "remove" : "replace", beforeValue: t.texto, afterValue: after, reason: "Pedido explícito no chat.", sourceIds: [], materialImpact });

async function gerar(over: { caseId?: string; legado?: boolean } = {}) {
  const r = await asOwner(A, () =>
    generateCaseDocument({ template: modelo, name: "Contrato — Cliente Chat", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: over.caseId ?? null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } })
  );
  if (!r.ok) throw new Error(r.error);
  // `legado`: aprovação com revisores obrigatórios/decisões por achado — política LEGADA (versão importada de edição externa). Sem ele (chat, versões): documento do fluxo "modelo aprovado".
  if (!over.legado) return r;
  return { ...r, versionId: await versaoLegada(r), versionNumber: r.versionNumber + 1 };
}
async function registrarPdf(versionId: string) {
  const pdf = Buffer.from(`%PDF-1.4\n% chat ${versionId}\n`);
  const caminho = `contract-render/${A.id}/${versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(A, () => runDeterministicReview(versionId, pessoa(A)));
}
/** Decide INDIVIDUALMENTE cada achado aceitável que ainda pede decisão (nunca "aceitar todos" na tela). */
async function decidirAceitaveis(versionId: string) {
  const e = await asOwner(A, () => approvalEligibility(versionId));
  for (const f of e!.findings.filter((x) => x.policy === "ACCEPT_WITH_JUSTIFICATION" && x.status === "OPEN")) {
    expect(await asOwner(A, () => decideFinding(f.id, { status: "WAIVED", note: `Conferido: ${f.code} não impede este contrato.` }, pessoa(A)))).toEqual({ ok: true });
  }
}
/** Editor completo: mensagem do chat → tarefa → resposta simulada pelos nós do workflow → mensagem atualizada. */
async function editar(caseId: string, versionId: string, texto: string, montar: (payload: any) => Record<string, unknown>) {
  const env = await asOwner(A, () => sendMessage(caseId, { clientMessageId: novoId(), text: texto, baseVersionId: versionId }, ator()));
  expect(env.message.intent).toBe("EDIT");
  expect(env.message.state).toBe("QUEUED");
  const r = await reservar("editor", versionId);
  expect(r.payload.pedidoDoUsuario).toBe(texto);
  const res = await responder(r, saida("editor", versionId, montar(r.payload)));
  const msg = await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env.message.id } }));
  return { msg, res, payload: r.payload, task: r.t };
}
async function versaoAtual(caseId: string) {
  return runWithoutScope(async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { caseId, status: { not: "SUPERSEDED" } }, include: { terms: { include: { schedule: { orderBy: { sequence: "asc" } } } } } }));
}
/**
 * Conteúdo de um DOCX armazenado: entrada → sha256 do conteúdo (sem as datas do ZIP).
 * O ZIP guarda a data de cada entrada com resolução de 2 s; regenerar o mesmo
 * documento em outro instante muda o arquivo binário, não o conteúdo.
 */
async function conteudoDocx(v: { docxPath: string | null }) {
  const buf = await getFile(v.docxPath!);
  const zip = new PizZip(buf);
  const entradas = Object.fromEntries(Object.values(zip.files).filter((f) => !f.dir).map((f) => [f.name, sha(Buffer.from(f.asUint8Array()))]));
  return { sha256: sha(buf), entradas };
}
async function contagemVersoes(caseId: string) {
  return runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId } }));
}
async function soMudou(fromId: string, toId: string, campos: string[], locais: string[]) {
  const d = await asOwner(A, () => diffVersions(fromId, toId));
  expect(d).not.toBeNull();
  expect([...new Set(d!.fields.map((f) => f.field))].sort()).toEqual([...campos].sort());
  expect(d!.paragraphs.map((p) => p.location).sort()).toEqual([...locais].sort());
  return d!;
}

function provedor(eventos: (req: ChatRequest) => AsyncGenerator<any>): ChatProvider & { chamadas: ChatRequest[] } {
  const chamadas: ChatRequest[] = [];
  return { name: "teste", chamadas, stream: (req) => { chamadas.push(req); return eventos(req); } };
}

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  const r = await criarIntegracao({ ownerId: A.id, principal: admin(A) }, { name: `n8n-${randomUUID().slice(0, 6)}`, scopes: ["contract_automation.claim_ai", "contract_automation.ai_context", "contract_automation.ai_result"], expiresInDays: null });
  if (!r.ok) throw new Error(r.error);
  tokenIa = r.token;
  modelo = await criarModelo(A, MODELO_CHAT);
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
});
afterEach(async () => {
  setChatProviderForTests(null);
  for (const k of ["CONTRACT_AI_PRICES_JSON", "CONTRACT_AI_MAX_CALLS_PER_CASE", "CONTRACT_AI_BUDGET_USD_PER_CASE", "CONTRACT_AI_MAX_SOURCE_CHARS"]) delete process.env[k];
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, state: { in: ["PENDING", "RETRY_SCHEDULED", "LEASED"] } }, data: { state: "CANCELED", leaseTokenHash: null, leaseExpiresAt: null } }));
});
afterAll(async () => {
  delete process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS;
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

// ===========================================================================

describe("pedido: pergunta × edição (classificação determinística)", () => {
  it.each([
    ["O total dos três meses é R$ 3.000.", "EDIT"],
    ["Contrato de um mês sem renovação automática.", "EDIT"],
    ["Comunicação por qualquer um dos canais.", "EDIT"],
    ["Reduza a cláusula 3.4.", "EDIT"],
    ["Reduza a cláusula 3.4 sem perder o sentido", "EDIT"],
    ["Somente Meta Ads.", "EDIT"],
    ["Retire a integração CRM.", "EDIT"],
    ["Os materiais serão apenas para anúncios.", "EDIT"],
    ["Essa cláusula está rigorosa?", "QUESTION"],
    ["A cláusula 3.4 está rigorosa", "QUESTION"],
    ["O que você sugere para a rescisão", "QUESTION"],
    // Homologação, 21/10/2026: pedido explícito de NÃO alterar ia para o editor (^sem).
    ["Sem alterar este documento fictício de homologação, responda em até duas frases: qual é o valor total e o período da prestação? Cite os trechos correspondentes.", "QUESTION"],
    ["Sem alterar este documento, explique a cláusula de rescisão.", "QUESTION"],
    ["Não modifique o contrato; apenas informe o prazo de vigência.", "QUESTION"],
    ["Qual é o valor total? Cite os trechos correspondentes.", "QUESTION"],
    ["Explique a cláusula 3.4. Depois cite onde ela aparece.", "QUESTION"],
    ["Não altere nada, só me diga se a multa está alta.", "QUESTION"],
    // Negação/condição que PEDE mudança continua edição.
    ["Sem renovação automática.", "EDIT"],
    ["Não inclua cláusula de multa.", "EDIT"],
    ["Reduza a cláusula 3.4, mas não mude o prazo.", "EDIT"],
    ["Reduza a cláusula 3.4 pois está rigorosa.", "EDIT"],
    ["Altere o foro para Salvador. Não altere mais nada no documento.", "EDIT"],
    // Edição misturada com pergunta: ambígua → responde sem mudar nada.
    ["Reduza a cláusula 3.4. Faz sentido?", "QUESTION"],
    ["Não mude o prazo.", "QUESTION"],
  ])("%s → %s", (t, esperado) => expect(classifyIntent(t)).toBe(esperado));

  it("consulta explícita do ensaio: não enfileira editor nem cria versão; vira resposta consultiva", async () => {
    const g = await gerar();
    const texto = "Sem alterar este documento fictício de homologação, responda em até duas frases: qual é o valor total e o período da prestação? Cite os trechos correspondentes.";
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: texto, baseVersionId: g.versionId }, ator()));
    expect(env.message).toMatchObject({ intent: "QUESTION", state: "COMPLETED", taskId: null });
    expect(env.reply).toMatchObject({ role: "ASSISTANT", state: "PENDING" });
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { caseId: g.caseId, kind: "editor" } }))).toBe(0);
    expect(await contagemVersoes(g.caseId)).toBe(1);
    // Pedido real de edição continua indo para o editor.
    const edicao = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Sem renovação automática.", baseVersionId: g.versionId }, ator()));
    expect(edicao.message.intent).toBe("EDIT");
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { caseId: g.caseId, kind: "editor" } }))).toBe(1);
  });
});

describe("chat: perguntas com resposta progressiva", () => {
  it("pergunta: resposta progressiva pelo servidor, prompt e contexto corretos, custo registrado; contrato intocado", async () => {
    const g = await gerar();
    const p = provedor(async function* () {
      yield { type: "delta", text: "A cláusula 3.4 é " };
      yield { type: "delta", text: "abrangente (corpo §12)." };
      yield { type: "done", status: "completed", usage: { input_tokens: 4000, output_tokens: 200 }, responseId: "resp_q" };
    });
    setChatProviderForTests(p);
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Essa cláusula 3.4 está rigorosa?", baseVersionId: g.versionId }, ator()));
    expect(env.message.intent).toBe("QUESTION");
    expect(env.reply!.state).toBe("PENDING");
    const deltas: string[] = [];
    const estados: string[] = [];
    await asOwner(A, () => streamAnswer(env.reply!.id, { delta: (t) => deltas.push(t), state: (s) => estados.push(s) }));
    expect(deltas.join("")).toBe("A cláusula 3.4 é abrangente (corpo §12).");
    expect(estados.at(-1)).toBe("COMPLETED");
    const req = p.chamadas[0];
    expect(req).toMatchObject({ store: false, stream: true, instructions: AGENT_CHAT_PROMPT, model: "gpt-6.1-sol" });
    expect(JSON.stringify(req)).not.toMatch(/11\.222\.333\/0001-81|11222333000181|529\.982\.247-25|52998224725/);
    expect(JSON.parse(req.input[0].content).pedidoDoUsuario).toBe("Essa cláusula 3.4 está rigorosa?");
    const m = await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env.reply!.id } }));
    expect(m).toMatchObject({ state: "COMPLETED", provider: "teste", inputTokens: 4000, outputTokens: 200, costMicros: 4000 * 2 + 200 * 10 });
    expect(m.estimatedCostMicros).toBeGreaterThan(0);
    expect(await contagemVersoes(g.caseId)).toBe(1); // pergunta não altera
  });

  it("mensagem duplicada e página recarregada: o mesmo clientMessageId devolve a MESMA mensagem — nada repetido", async () => {
    const g = await gerar();
    const id = novoId();
    const [a, b] = await Promise.all([
      asOwner(A, () => sendMessage(g.caseId, { clientMessageId: id, text: "Retire a integração CRM.", baseVersionId: g.versionId }, ator())),
      asOwner(A, () => sendMessage(g.caseId, { clientMessageId: id, text: "Retire a integração CRM.", baseVersionId: g.versionId }, ator())),
    ]);
    expect(a.message.id).toBe(b.message.id);
    const c = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: id, text: "Retire a integração CRM.", baseVersionId: g.versionId }, ator()));
    expect(c).toMatchObject({ duplicate: true });
    expect(c.message.id).toBe(a.message.id);
    const [msgs, tarefas] = await runWithoutScope(async () => [
      await prisma.contractMessage.count({ where: { caseId: g.caseId, clientMessageId: id } }),
      await prisma.contractAutomationTask.count({ where: { caseId: g.caseId, kind: "editor" } }),
    ] as const);
    expect([msgs, tarefas]).toEqual([1, 1]);
  });

  it("stream interrompido: texto fica provisório (INTERRUPTED), nunca repetido sozinho; segunda conexão acompanha sem chamar de novo", async () => {
    const g = await gerar();
    let liberar!: () => void;
    const segura = new Promise<void>((r) => (liberar = r));
    const p = provedor(async function* () {
      yield { type: "delta", text: "Parcial…" };
      await segura;
      yield { type: "error", code: "STREAM_INTERRUPTED" };
    });
    setChatProviderForTests(p);
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Como está a rescisão?", baseVersionId: g.versionId }, ator()));
    const primeira = asOwner(A, () => streamAnswer(env.reply!.id, { delta: () => {}, state: () => {} }));
    await new Promise((r) => setTimeout(r, 150));
    const visto: string[] = [];
    const segunda = asOwner(A, () => streamAnswer(env.reply!.id, { delta: (t) => visto.push(t), state: (s) => visto.push(`#${s}`) }));
    await new Promise((r) => setTimeout(r, 200));
    liberar();
    await Promise.all([primeira, segunda]);
    expect(p.chamadas).toHaveLength(1);
    expect(visto.at(-1)).toBe("#INTERRUPTED");
    const m = await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env.reply!.id } }));
    expect(m).toMatchObject({ state: "INTERRUPTED", content: "Parcial…" });
    expect(await contagemVersoes(g.caseId)).toBe(1);
    // Nova tentativa só por pedido explícito: nova mensagem, a interrompida fica no histórico.
    const n = await asOwner(A, () => retryAnswer(m.id));
    expect(n.state).toBe("PENDING");
    expect(n.id).not.toBe(m.id);
  });

  it("sem provedor configurado: indisponível, sem resposta inventada", async () => {
    const g = await gerar();
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Essa cláusula está rigorosa?", baseVersionId: g.versionId }, ator()));
    await asOwner(A, () => streamAnswer(env.reply!.id, { delta: () => {}, state: () => {} }));
    const m = await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env.reply!.id } }));
    expect(m).toMatchObject({ state: "FAILED", failureCode: "CHAT_NOT_CONFIGURED" });
    expect(m.content).toMatch(/Nenhuma resposta foi inventada/);
  });

  it("versão mudou: envio com versão-base antiga → 409, nada registrado", async () => {
    const g = await gerar();
    const g2 = await gerar({ caseId: g.caseId });
    const erro = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Somente Meta Ads.", baseVersionId: g.versionId }, ator())).catch((e) => e);
    expect(erro).toBeInstanceOf(ChatError);
    expect(erro).toMatchObject({ status: 409, code: "stale_version", data: { currentVersionId: g2.versionId } });
    expect(await runWithoutScope(async () => prisma.contractMessage.count({ where: { caseId: g.caseId } }))).toBe(0);
  });

  it("isolamento: outro dono não vê nem escreve na conversa", async () => {
    const g = await gerar();
    await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Essa cláusula está rigorosa?", baseVersionId: g.versionId }, ator()));
    expect(await asOwner(B, () => listMessages(g.caseId))).toEqual([]);
    const erro = await asOwner(B, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Somente Meta Ads.", baseVersionId: g.versionId }, { id: B.id, label: B.email, canEdit: true })).catch((e) => e);
    expect(erro).toMatchObject({ status: 404 });
  });
});

describe("chat: pedidos de edição de aceite (editor simulado)", () => {
  it("“O total dos três meses é R$ 3.000.” → nova versão com total, mensalidade, parcelas e texto coerentes; nada mais muda", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "O total dos três meses é R$ 3.000.", () => ({ changes: [campo("terms.totalCents", "390000", "300000")] }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    expect(v2.id).toBe(msg.resultVersionId);
    expect(v2.origin).toBe("CHAT_EDIT");
    expect(v2.terms).toMatchObject({ totalCents: 300000, monthlyCents: 100000, installmentCount: 3 });
    expect(v2.terms.schedule.map((s) => s.amountCents)).toEqual([100000, 100000, 100000]);
    expect((v2.filledVariables as any)["Valor total"]).toBe("3.000,00");
    const d = await soMudou(g.versionId, v2.id, ["terms.totalCents", "terms.monthlyCents", "terms.schedule", "variables.Valor total", "variables.Valor da parcela"], ["corpo §14"]);
    expect(d.fields.find((f) => f.field === "terms.totalCents")).toMatchObject({ before: "R$ 3.900,00", after: "R$ 3.000,00", impact: "price" });
    const resp = await runWithoutScope(async () => prisma.contractMessage.findFirstOrThrow({ where: { replyToId: msg.id } }));
    expect(resp.content).toMatch(/Criei a versão v2/);
    expect((resp.details as any).impacts).toEqual(["preço"]);
    // A versão-base continua intacta.
    const v1 = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId }, include: { terms: true } }));
    expect(v1).toMatchObject({ status: "SUPERSEDED" });
    expect(v1.terms.totalCents).toBe(390000);
  });

  it("“Contrato de um mês sem renovação automática.” → pergunta término e preço (nada inventado); com a resposta, aplica", async () => {
    const g = await gerar();
    const a = await editar(g.caseId, g.versionId, "Contrato de um mês sem renovação automática.", () => ({ changes: [campo("terms.durationValue", "3", "1", "term")] }));
    expect(a.msg.state).toBe("NEEDS_INPUT");
    expect((a.msg.questions as string[]).join(" ")).toMatch(/nova data de término.*14\/11\/2026/);
    expect((a.msg.questions as string[]).join(" ")).toMatch(/preço total muda/);
    expect(await contagemVersoes(g.caseId)).toBe(1);
    // A pessoa responde; o editor recebe a conversa anterior e propõe tudo.
    const b = await editar(g.caseId, g.versionId, "Término em 14/11/2026, valor total R$ 1.300 em parcela única.", (payload) => {
      expect(JSON.stringify(payload.conversaAnterior)).toMatch(/um mês sem renovação/);
      return {
        changes: [
          campo("terms.durationValue", "3", "1", "term"),
          campo("terms.endDate", "2027-01-14", "2026-11-14", "term"),
          campo("terms.totalCents", "390000", "130000"),
          campo("terms.installmentCount", "3", "1"),
        ],
      };
    });
    expect(b.msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    expect(v2.terms).toMatchObject({ durationValue: 1, totalCents: 130000, installmentCount: 1, renewalPolicy: "NONE" });
    expect(v2.terms.endDate.toISOString().slice(0, 10)).toBe("2026-11-14");
    expect(v2.terms.schedule.map((s) => s.amountCents)).toEqual([130000]);
    // Regras sobre a versão nova: sem divergência de parcelas, prazo ou renovação.
    const run = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: v2.id, kind: "DETERMINISTIC" }, include: { findings: true } }));
    expect(run.findings.map((f) => f.code)).not.toEqual(expect.arrayContaining(["INSTALLMENTS_TEXT_MISMATCH"]));
    expect(run.findings.filter((f) => /INSTALLMENTS|END_MISMATCH|RENEWAL|TERM_VALUE/.test(f.code))).toEqual([]);
  });

  it("decisões ausentes nunca são inventadas (regra pura)", () => {
    const t = termosRegressao();
    expect(missingDecisions(t, [{ targetType: "FIELD", targetId: "terms.installmentCount", operation: "replace", beforeValue: "3", afterValue: "2" }])[0]).toMatch(/parcelas/);
    expect(missingDecisions(t, [{ targetType: "FIELD", targetId: "terms.totalCents", operation: "replace", beforeValue: "390000", afterValue: "100000" }])[0]).toMatch(/não se divide igualmente/);
    expect(missingDecisions(t, [{ targetType: "FIELD", targetId: "terms.totalCents", operation: "replace", beforeValue: "390000", afterValue: "300000" }])).toEqual([]);
  });

  it("“Comunicação por qualquer um dos canais.” → só o parágrafo 5.1 muda; a regra de canais conjuntos some", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "Comunicação por qualquer um dos canais.", (p) => ({
      changes: [paragrafo(trecho(p, /^5\.1/), "5.1 As comunicações entre as partes poderão ser feitas por qualquer um dos canais escritos previstos: e-mail ou WhatsApp.", "none")],
    }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    const d = await soMudou(g.versionId, v2.id, [], ["corpo §16"]);
    expect(d.paragraphs[0].words!.some((w) => w.op === "+" && /qualquer/.test(w.text))).toBe(true);
    const run = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: v2.id, kind: "DETERMINISTIC" }, include: { findings: true } }));
    expect(run.findings.map((f) => f.code)).not.toContain("COMMUNICATION_JOINT_CHANNELS");
  });

  it("“Reduza a cláusula 3.4.” → texto menor no mesmo parágrafo, estilo preservado; número novo no texto é recusado", async () => {
    const g = await gerar();
    // Tentativa inválida: redação que inventa prazo ("2 dias") → recusada, nada aplicado.
    const ruim = await editar(g.caseId, g.versionId, "Reduza a cláusula 3.4.", (p) => ({
      changes: [paragrafo(trecho(p, /^3\.4/), "3.4 A CONTRATANTE fornecerá em até 2 dias os acessos e materiais solicitados.", "liability")],
    }));
    expect(ruim.res.body.data.taskState).not.toBe("COMPLETED");
    expect(ruim.msg.state).not.toBe("APPLIED");
    const rejeitada = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { taskId: ruim.task.id } }));
    expect(rejeitada.failureCodes).toContain("TEXT_EDIT_NEW_NUMBER");
    expect(await contagemVersoes(g.caseId)).toBe(1);

    const novo = "3.4 A CONTRATANTE fornecerá a tempo os acessos, materiais, aprovações e informações solicitados; atrasos suspendem os prazos da CONTRATADA pelo mesmo período.";
    const { msg } = await editar(g.caseId, g.versionId, "Reduza a cláusula 3.4 sem perder o sentido", (p) => ({ changes: [paragrafo(trecho(p, /^3\.4/), novo, "liability")] }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    const d = await soMudou(g.versionId, v2.id, [], ["corpo §12"]);
    expect(d.paragraphs[0].after).toBe(novo);
    expect(d.paragraphs[0].after.length).toBeLessThan(d.paragraphs[0].before.length);
    expect(v2.textOverrides).toEqual([expect.objectContaining({ location: "corpo §12", after: novo, clause: expect.stringMatching(/TERCEIRA/) })]);
  });

  it("“Somente Meta Ads.” → escopo e TODOS os trechos de Google Ads ajustados; plataforma não contratada some", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "Somente Meta Ads.", (p) => ({
      changes: [campo("terms.scope", "Meta Ads, Google Ads", "Meta Ads", "scope"), paragrafo(trecho(p, /^1\.1/), "1.1 Gestão de campanhas de tráfego pago no Meta Ads.")],
    }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    expect(v2.terms.scope).toEqual(["Meta Ads"]);
    await soMudou(g.versionId, v2.id, ["terms.scope"], ["corpo §3"]);
    const run = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: v2.id, kind: "DETERMINISTIC" }, include: { findings: true } }));
    expect(run.findings.map((f) => f.code)).not.toContain("PLATFORM_NOT_CONTRACTED");
  });

  it("“Retire a integração CRM.” → parágrafo 1.2 retirado; condição de CRM some; resto intacto", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "Retire a integração CRM.", (p) => ({ changes: [paragrafo(trecho(p, /^1\.2/), null)] }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    const d = await soMudou(g.versionId, v2.id, [], ["corpo §4"]);
    expect(d.paragraphs[0].kind).toBe("removed");
    const run = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: v2.id, kind: "DETERMINISTIC" }, include: { findings: true } }));
    expect(run.findings.some((f) => f.code === "SPECIFIC_CONDITION_WITHOUT_SOURCE" && /CRM/.test(f.description))).toBe(false);
  });

  it("“Os materiais serão apenas para anúncios.” → só o 1.3 muda", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "Os materiais serão apenas para anúncios.", (p) => ({ changes: [paragrafo(trecho(p, /^1\.3/), "1.3 Criação de materiais exclusivamente para os anúncios das campanhas.")] }));
    expect(msg.state).toBe("APPLIED");
    await soMudou(g.versionId, (await versaoAtual(g.caseId)).id, [], ["corpo §5"]);
  });

  it("opinião do editor (sem alteração) não muda nada; ambiguidade gera pergunta objetiva", async () => {
    const g = await gerar();
    const { msg } = await editar(g.caseId, g.versionId, "Ajuste a multa de rescisão.", () => ({ questions: ["Qual percentual ou valor de multa você quer?"] }));
    expect(msg.state).toBe("NEEDS_INPUT");
    expect(await contagemVersoes(g.caseId)).toBe(1);
  });

  it("travas da edição de texto: número novo, marcação, título e dado pessoal novo são recusados", () => {
    expect(paragraphEditProblems("3.4 A parte fornecerá acessos.", "3.4 A parte fornecerá acessos em 5 dias.")).toContain("TEXT_EDIT_NEW_NUMBER");
    expect(paragraphEditProblems("Texto.", "Texto {{CPF}}.")).toContain("TEXT_EDIT_MARKUP");
    expect(paragraphEditProblems("CLÁUSULA QUARTA — DO PREÇO", "CLÁUSULA QUARTA — DOS VALORES")).toContain("TEXT_EDIT_HEADING");
    expect(paragraphEditProblems("Contato: [EMAIL].", "Contato: [EMAIL] e [CPF].")).toContain("TEXT_EDIT_PERSONAL_DATA");
    expect(paragraphEditProblems("Contato: [EMAIL] e [CPF].", "Contato: [EMAIL].")).toEqual([]);
  });
});

describe("concorrência e versões", () => {
  it("duas edições simultâneas sobre a mesma versão: uma vira nova versão, a outra CONFLITO — nada sobre versão diferente", async () => {
    const g = await gerar();
    const a = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Retire a integração CRM.", baseVersionId: g.versionId }, ator()));
    const b = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Somente Meta Ads.", baseVersionId: g.versionId }, ator()));
    // Os dois editores recebem o contexto da v1 ao mesmo tempo (duas execuções do n8n).
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, channel: "AI", state: "PENDING", NOT: { kind: "editor" } }, data: { state: "CANCELED" } }));
    const claim = () => post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: `e-${randomUUID()}`, leaseSeconds: 600 });
    const tarefas = [(await claim()).body.data.task, (await claim()).body.data.task];
    const ctxs = await Promise.all(tarefas.map((t) => post(contextRoute.POST, `/tasks/${t.id}/ai-context`, { protocolVersion: "1", leaseToken: t.leaseToken }, t.id)));
    const resultados = [];
    for (let i = 0; i < 2; i++) {
      const t = tarefas[i];
      const payload = JSON.parse(ctxs[i].body.data.request.input[0].content);
      const ehCrm = /CRM/.test(payload.pedidoDoUsuario);
      const out = saida("editor", g.versionId, { changes: ehCrm ? [paragrafo(trecho(payload, /^1\.2/), null)] : [paragrafo(trecho(payload, /^1\.1/), "1.1 Gestão de campanhas de tráfego pago no Meta Ads.")] });
      const validado = node("Validar contexto e modelo", ctxs[i].body)[0].json;
      resultados.push(await responder({ t, ctx: ctxs[i], validado, payload } as any, out));
    }
    expect(resultados.map((r) => r.status).sort()).toEqual([200, 409]); // o segundo vê versão substituída
    const estados = await runWithoutScope(async () => (await prisma.contractMessage.findMany({ where: { id: { in: [a.message.id, b.message.id] } } })).map((m) => m.state).sort());
    expect(estados).toEqual(["APPLIED", "STALE"]);
    expect(await contagemVersoes(g.caseId)).toBe(2);
  });

  it("aplicação concorrente das mesmas propostas: exatamente uma versão nova; a outra recebe conflito", async () => {
    const g = await gerar();
    const r = await editar(g.caseId, g.versionId, "Ajuste a multa de rescisão.", () => ({ questions: ["?"] }));
    void r;
    const base = await versaoAtual(g.caseId);
    // Duas pessoas aplicando ao mesmo tempo, com a mesma versão-base.
    const run = await runWithoutScope(async () => prisma.contractReviewRun.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: base.id, kind: "AGENT", profile: "drafter", state: "COMPLETED", inputHash: "x" } }));
    const mk = (after: string) => runWithoutScope(async () => prisma.contractChangeSet.create({ data: { ownerId: A.id, caseId: g.caseId, baseVersionId: base.id, runId: run.id, agent: "drafter", targetType: "FIELD", targetId: "terms.totalCents", operation: "replace", beforeValue: "390000", afterValue: after, reason: "x", materialImpact: "price" } }));
    const [c1, c2] = [await mk("300000"), await mk("360000")];
    const rs = await Promise.all([
      asOwner(A, () => applyChangeSets([c1.id], "Aplicar total de 3 mil por decisão.", pessoa(A))),
      asOwner(A, () => applyChangeSets([c2.id], "Aplicar total de 3,6 mil por decisão.", pessoa(A))),
    ]);
    expect(rs.filter((x) => x.ok)).toHaveLength(1);
    expect(rs.find((x) => !x.ok)).toMatchObject({ ok: false });
    expect(await contagemVersoes(g.caseId)).toBe(2);
  });

  it("restaurar versão anterior: NOVA versão com o conteúdo antigo; anteriores e PDFs preservados", async () => {
    const g = await gerar();
    await registrarPdf(g.versionId);
    const v1 = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }));
    await editar(g.caseId, g.versionId, "O total dos três meses é R$ 3.000.", () => ({ changes: [campo("terms.totalCents", "390000", "300000")] }));
    const v2 = await versaoAtual(g.caseId);
    expect(await asOwner(A, () => restoreVersion(g.versionId, "curta", pessoa(A), v2.id))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => restoreVersion(g.versionId, "Voltar ao preço original negociado.", pessoa(A), g.versionId))).toMatchObject({ ok: false, code: "CONFLICT" });
    const r = await asOwner(A, () => restoreVersion(g.versionId, "Voltar ao preço original negociado.", pessoa(A), v2.id));
    expect(r).toMatchObject({ ok: true, versionNumber: 3 });
    const v3 = await versaoAtual(g.caseId);
    expect(v3).toMatchObject({ origin: "RESTORE" });
    expect(v3.terms.totalCents).toBe(390000);
    await soMudou(v1.id, v3.id, [], []);
    const v1depois = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }));
    expect(v1depois).toMatchObject({ docxHash: v1.docxHash, pdfHash: v1.pdfHash, pdfPath: v1.pdfPath });
  });
});

describe("aprovação humana", () => {
  async function prontaParaAprovar(opts: { legado?: boolean } = { legado: true }) {
    const g = await gerar({ legado: opts.legado });
    await registrarPdf(g.versionId);
    await decidirAceitaveis(g.versionId);
    return g;
  }

  it("estados separados e pendências explícitas: sem PDF, dado essencial ausente e achado sem decisão aparecem um a um", async () => {
    const g = await gerar({ legado: true });
    let e = await asOwner(A, () => approvalEligibility(g.versionId));
    expect(e!.eligible).toBe(false);
    expect(e!.reasons.map((r) => r.code)).toEqual(expect.arrayContaining(["PDF_MISSING", "INTEGRITY", "FINDINGS_UNDECIDED"]));
    expect(e!.reasons.find((r) => r.code === "FINDINGS_UNDECIDED")!.details.length).toBeGreaterThan(0); // nada de alerta genérico
    // Dado essencial ausente (CPF do representante): exige correção, não pode ser dispensado.
    const semCpf = partesTeste();
    semCpf.representative.cpf = "";
    const semVarCpf = await criarModelo(A, MODELO_CHAT.map((p, i) => (i === 0 ? "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, com endereço em {{Endereço}}, representada por {{Representante legal}}." : p)));
    const g2a = await asOwner(A, () => generateCaseDocument({ template: semVarCpf, name: "Sem CPF", clientId: null, parties: semCpf, terms: termosRegressao(), freeValues: {}, actor: { id: A.id, email: A.email } }));
    if (!g2a.ok) throw new Error(g2a.error);
    const g2 = { ...g2a, versionId: await versaoLegada(g2a) }; // política LEGADA (dado essencial por achado)
    await registrarPdf(g2.versionId);
    e = await asOwner(A, () => approvalEligibility(g2.versionId));
    const essencial = e!.reasons.find((r) => r.code === "ESSENTIAL_DATA_MISSING")!;
    expect(essencial.details.join(" ")).toMatch(/CPF do representante/);
    const f = e!.findings.find((x) => x.code === "PARTY_FIELD_MISSING" && /CPF/.test(x.description))!;
    expect(f.policy).toBe("FIX_REQUIRED");
    expect(await asOwner(A, () => decideFinding(f.id, { status: "WAIVED", note: "Vamos seguir sem o CPF mesmo." }, pessoa(A)))).toMatchObject({ ok: false });
    expect(findingPolicy({ severity: "INFO", waivable: true, blocksHumanReview: false })).toBe("INFORMATIVE");
  });

  it("aprova a versão exata (PDF, ficha, fontes, revisões); agente/API/sem permissão/outro dono não aprovam; decidir achado não aprova", async () => {
    const g = await prontaParaAprovar();
    const kase0 = await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }));
    expect(kase0.documentState).not.toBe("APPROVED");
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e.eligible).toBe(true);
    const ent = { versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] };
    expect(await asOwner(A, () => approveVersion(ent, { ...pessoa(A), origin: "API" as any, canApprove: true }))).toMatchObject({ ok: false, status: 403 });
    expect(await asOwner(A, () => approveVersion(ent, { ...pessoa(A), canApprove: false }))).toMatchObject({ ok: false, status: 403 });
    expect(await asOwner(B, () => approveVersion(ent, aprovador(B)))).toMatchObject({ ok: false, status: 404 });
    expect(await asOwner(A, () => approveVersion({ ...ent, expectedPdfSha256: "0".repeat(64) }, aprovador(A)))).toMatchObject({ ok: false, status: 409 });
    const ok = await asOwner(A, () => approveVersion(ent, aprovador(A)));
    expect(ok).toMatchObject({ ok: true });
    const ap = await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }));
    const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }));
    expect(ap).toMatchObject({ state: "ACTIVE", versionId: g.versionId, pdfSha256: v.pdfHash, docxSha256: v.docxHash, approvedById: A.id, reviewFingerprint: e.fingerprint });
    expect((ap.acceptedFindings as any[]).length).toBeGreaterThan(0);
    expect(v.status).toBe("APPROVED");
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }))).documentState).toBe("APPROVED");
    expect(await asOwner(A, () => approveVersion(ent, aprovador(A)))).toMatchObject({ ok: false, status: 409 }); // já aprovada
    // Conteúdo da aprovação é imutável; só revogação.
    await expect(runWithoutScope(async () => prisma.contractApproval.update({ where: { id: ap.id }, data: { note: "outra" } }))).rejects.toThrow(/revogada|imutável/);
    // Nenhuma rota da API de automação aprova.
    const rotas: string[] = [];
    const varrer = (d: string) => readdirSync(d).forEach((n) => (statSync(join(d, n)).isDirectory() ? varrer(join(d, n)) : rotas.push(join(d, n))));
    varrer(join(process.cwd(), "src/app/api/v1"));
    expect(rotas.filter((f) => /approve|aprova/i.test(f) || /approveVersion/.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  it("fonte nova depois da revisão/aprovação: aprovação revogada, revisão de agente desatualizada, regras rodadas de novo", async () => {
    process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "commercial_reviewer";
    const g = await prontaParaAprovar();
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "AI", kind: "commercial_reviewer", caseId: g.caseId, versionId: g.versionId, businessKey: `commercial_reviewer:${g.versionId}` }]));
    const r = await reservar("commercial_reviewer", g.versionId);
    expect((await responder(r, saida("commercial_reviewer", g.versionId))).body.data.taskState).toBe("COMPLETED");
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e.eligible).toBe(true);
    await asOwner(A, () => approveVersion({ versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, aprovador(A)));
    const detAntes = await runWithoutScope(async () => prisma.contractReviewRun.count({ where: { versionId: g.versionId, kind: "DETERMINISTIC" } }));

    const s = await asOwner(A, () => addSource(g.caseId, { type: "MEETING", label: "Reunião de 15/10", text: "Cliente confirmou só Meta Ads." }, pessoa(A)));
    expect(s.ok).toBe(true);
    const ap = await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }));
    expect(ap).toMatchObject({ state: "REVOKED", revokedReason: "SOURCE_CHANGED" });
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }))).status).toBe("DRAFT");
    expect(await runWithoutScope(async () => prisma.contractReviewRun.count({ where: { versionId: g.versionId, kind: "DETERMINISTIC" } }))).toBe(detAntes + 1);
    const pronto = await asOwner(A, () => reviewReadiness(g.versionId));
    expect(pronto.state).not.toBe("OUTDATED"); // regras já reavaliadas com a fonte nova
    expect(pronto.agentRuns.find((x) => x.profile === "commercial_reviewer")!.fresh).toBe(false);
    const e2 = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e2.reasons.map((x) => x.code)).toContain("REQUIRED_REVIEW_OUTDATED");
    // Substituir a fonte também: histórico preservado.
    const novo = await asOwner(A, () => replaceSource(s.ok ? s.sourceId : "", { type: "MEETING", label: "Reunião de 15/10 (corrigida)", text: "Cliente confirmou só Meta Ads e sem CRM." }, "Ata corrigida", pessoa(A)));
    expect(novo.ok).toBe(true);
    const fontes = await runWithoutScope(async () => prisma.contractSource.findMany({ where: { caseId: g.caseId }, orderBy: { createdAt: "asc" } }));
    expect(fontes.map((f) => !!f.supersededAt)).toEqual([true, false]);
    await expect(runWithoutScope(async () => prisma.contractSource.update({ where: { id: fontes[1].id }, data: { extractedText: "trocado" } }))).rejects.toThrow(/imutável/);
  });

  it("contexto parcial: trechos não analisados identificados; ciência genérica não basta; exige revisão humana complementar registrada", async () => {
    process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "commercial_reviewer";
    process.env.CONTRACT_AI_MAX_SOURCE_CHARS = "2000";
    const g = await prontaParaAprovar();
    const fonte = await asOwner(A, () => addSource(g.caseId, { type: "MEETING", label: "Transcrição longa", text: Array.from({ length: 80 }, (_, i) => `Linha ${i} da reunião sobre escopo e entregáveis.`).join("\n") }, pessoa(A)));
    await decidirAceitaveis(g.versionId);
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "AI", kind: "commercial_reviewer", caseId: g.caseId, versionId: g.versionId, businessKey: `commercial_reviewer:${g.versionId}` }]));
    const r = await reservar("commercial_reviewer", g.versionId);
    await responder(r, saida("commercial_reviewer", g.versionId, { limitations: ["Transcrição analisada em parte."] }));
    let e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e.partialRuns).toHaveLength(1);
    // Fonte e trecho não analisados aparecem identificados (quanto foi lido e a partir de onde faltou).
    const gap = e.coverageGaps.find((x) => x.label === "Transcrição longa")!;
    expect(gap).toMatchObject({ runId: e.partialRuns[0].id, kind: "SOURCE", review: null });
    expect(gap.analyzedChars).toBeLessThan(gap.totalChars);
    expect(gap.firstOmittedLocation).toBeTruthy();
    expect(e.reasons.find((x) => x.code === "PARTIAL_COVERAGE_UNREVIEWED")!.details.join(" ")).toMatch(/Transcrição longa.*analisados [\d.]+ de [\d.]+ caracteres/);
    const ent = { versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] as string[] };
    expect(await asOwner(A, () => approveVersion(ent, aprovador(A)))).toMatchObject({ ok: false, status: 422 });
    // A ciência genérica da Etapa 6 não substitui a revisão.
    expect(await asOwner(A, () => approveVersion({ ...ent, partialCoverageAck: [e.partialRuns[0].id] }, aprovador(A)))).toMatchObject({ ok: false, status: 422 });
    // Revisão complementar: pessoa na tela, nota substantiva.
    expect(await asOwner(A, () => recordCoverageReview(gap.runId, gap.sourceId, "ciente", pessoa(A)))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => recordCoverageReview(gap.runId, gap.sourceId, "Li as linhas 40 a 79 da transcrição: nada muda escopo, preço ou prazo.", { ...pessoa(A), origin: "API" as any }))).toMatchObject({ ok: false });
    for (const x of e.coverageGaps) {
      expect(await asOwner(A, () => recordCoverageReview(x.runId, x.sourceId, `Conferi o trecho a partir de ${x.firstOmittedLocation}: nada muda escopo, preço ou prazo.`, pessoa(A)))).toEqual({ ok: true });
    }
    e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e.coverageGaps.every((x) => x.review)).toBe(true);
    expect(await asOwner(A, () => approveVersion({ ...ent, expectedFingerprint: e.fingerprint! }, aprovador(A)))).toMatchObject({ ok: true });
    const ap = await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }));
    expect((ap.partialCoverageAck as string[]).sort()).toEqual(e.coverageGaps.map((x) => x.review!.id).sort());
    expect(fonte).toBeTruthy();
  });

  it("aprovação concorrente com edição: nunca sobra aprovação vigente numa versão substituída", async () => {
    for (let i = 0; i < 3; i++) {
      // Concorrência aprovação × edição vale para os dois fluxos; aqui, o padrão ("modelo aprovado").
      const g = await prontaParaAprovar({ legado: false });
      const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
      const run = await runWithoutScope(async () => prisma.contractReviewRun.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, kind: "AGENT", profile: "drafter", state: "COMPLETED", inputHash: "x" } }));
      const cs = await runWithoutScope(async () => prisma.contractChangeSet.create({ data: { ownerId: A.id, caseId: g.caseId, baseVersionId: g.versionId, runId: run.id, agent: "drafter", targetType: "FIELD", targetId: "terms.totalCents", operation: "replace", beforeValue: "390000", afterValue: "300000", reason: "x", materialImpact: "price" } }));
      await Promise.all([
        asOwner(A, () => approveVersion({ versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, aprovador(A))),
        asOwner(A, () => applyChangeSets([cs.id], "Ajustar total por decisão registrada.", pessoa(A))),
      ]);
      const vigentes = await runWithoutScope(async () => prisma.contractApproval.findMany({ where: { caseId: g.caseId, state: "ACTIVE" }, include: { version: { select: { status: true } } } }));
      expect(vigentes.filter((x) => x.version.status === "SUPERSEDED")).toEqual([]);
      expect(await contagemVersoes(g.caseId)).toBe(2);
    }
  });

  it("decisão mudada depois da aprovação revoga a aprovação", async () => {
    const g = await prontaParaAprovar();
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    await asOwner(A, () => approveVersion({ versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, aprovador(A)));
    const aceito = e.findings.find((f) => f.status === "WAIVED")!;
    await asOwner(A, () => decideFinding(aceito.id, { status: "OPEN", note: "" }, pessoa(A)));
    expect((await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }))).revokedReason).toBe("DECISION_CHANGED");
  });
});

describe("limites e custo", () => {
  it("modelo sem preço: chamada bloqueada (custo desconhecido, nunca zero)", async () => {
    process.env.CONTRACT_AI_PRICES_JSON = JSON.stringify({ fonte: "teste", consultadoEm: "2026-10-15", modelos: {} });
    const g = await gerar({ legado: true });
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "AI", kind: "commercial_reviewer", caseId: g.caseId, versionId: g.versionId, businessKey: `commercial_reviewer:${g.versionId}` }]));
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, channel: "AI", state: "PENDING", NOT: { kind: "commercial_reviewer", versionId: g.versionId } }, data: { state: "CANCELED" } }));
    const c = await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: `e-${randomUUID()}`, leaseSeconds: 600 });
    const t = c.body.data.task;
    const ctx = await post(contextRoute.POST, `/tasks/${t.id}/ai-context`, { protocolVersion: "1", leaseToken: t.leaseToken }, t.id);
    expect(ctx.status).toBe(422);
    expect((await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }))).failureCode).toBe("AI_PRICE_UNKNOWN");
  });

  it("limite de chamadas por dossiê e orçamento valem também para o chat; estimado × conhecido", async () => {
    const g = await gerar({ legado: true });
    setChatProviderForTests(provedor(async function* () {
      yield { type: "delta", text: "ok" };
      yield { type: "done", status: "completed", usage: null, responseId: null };
    }));
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Essa cláusula está rigorosa?", baseVersionId: g.versionId }, ator()));
    await asOwner(A, () => streamAnswer(env.reply!.id, { delta: () => {}, state: () => {} }));
    const gasto = await asOwner(A, () => caseSpend(g.caseId));
    expect(gasto).toMatchObject({ calls: 1, unknownCalls: 1, knownMicros: 0, priceDate: "2026-10-15" }); // sem usage: desconhecido, não zero
    process.env.CONTRACT_AI_MAX_CALLS_PER_CASE = "1";
    const env2 = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "E a rescisão está equilibrada?", baseVersionId: g.versionId }, ator()));
    await asOwner(A, () => streamAnswer(env2.reply!.id, { delta: () => {}, state: () => {} }));
    expect((await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env2.reply!.id } })))).toMatchObject({ state: "FAILED", failureCode: "AI_CALL_LIMIT" });
    delete process.env.CONTRACT_AI_MAX_CALLS_PER_CASE;
    process.env.CONTRACT_AI_BUDGET_USD_PER_CASE = "0.0001";
    const env3 = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: "Qual o risco da cláusula 3.4?", baseVersionId: g.versionId }, ator()));
    await asOwner(A, () => streamAnswer(env3.reply!.id, { delta: () => {}, state: () => {} }));
    expect((await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: env3.reply!.id } })))).toMatchObject({ state: "FAILED", failureCode: "AI_BUDGET_EXCEEDED" });
  });
});

// ===========================================================================
// Correções da Etapa 6 (pedidas na Etapa 7)
// ===========================================================================

describe("correções da Etapa 6", () => {
  it("restaurar usa o modelo e a versão do modelo ORIGINAIS mesmo com modelo novo publicado; atualizar para o modelo atual é ação separada", async () => {
    const m = await criarModelo(A, MODELO_CHAT);
    const r1 = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — Restauração fiel", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } }));
    if (!r1.ok) throw new Error(r1.error);
    await registrarPdf(r1.versionId);
    const v1 = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r1.versionId } }));
    expect(v1.templateVersionId).toBeTruthy();
    // Publica uma versão NOVA do modelo, com texto diferente.
    const novo = [...MODELO_CHAT, "CLÁUSULA SEXTA — DO FORO", "6.1 Fica eleito o foro de Salvador/BA."];
    const tv = await asOwner(A, () => createTemplateVersion({ template: m, buffer: docxDe(novo), fileName: "modelo-v2.docx", actor: { id: A.id, email: A.email } }));
    if (!tv.ok) throw new Error(tv.error);
    const pub = await asOwner(A, () => publishTemplateVersion(tv.versionId, { id: A.id, email: A.email }));
    expect(pub).toMatchObject({ ok: true });
    await editar(r1.caseId, v1.id, "O total dos três meses é R$ 3.000.", () => ({ changes: [campo("terms.totalCents", "390000", "300000")] }));
    const v2 = await versaoAtual(r1.caseId);
    // Garante datas de ZIP diferentes (resolução de 2 s): antes, o teste falhava ao acaso quando o
    // relógio cruzava esse limite, porque exigia o MESMO hash binário de um DOCX regenerado.
    await new Promise((r) => setTimeout(r, 2_100));
    const rr = await asOwner(A, () => restoreVersion(v1.id, "Voltar à proposta original assinada.", pessoa(A), v2.id));
    expect(rr).toMatchObject({ ok: true });
    const v3 = await versaoAtual(r1.caseId);
    expect(v3).toMatchObject({ origin: "RESTORE", templateVersionId: v1.templateVersionId, templateFileHash: v1.templateFileHash });
    // Restauração FIEL: mesmas entradas, com conteúdo idêntico byte a byte (só as datas do ZIP podem mudar).
    const c1 = await conteudoDocx(v1);
    const c2 = await conteudoDocx(v2);
    const c3 = await conteudoDocx(v3);
    expect(c3.entradas).toEqual(c1.entradas);
    // Integridade: o original armazenado ainda é o registrado; o novo arquivo tem o PRÓPRIO hash (nada reaproveitado).
    expect(c1.sha256).toBe(v1.docxHash);
    expect(c3.sha256).toBe(v3.docxHash);
    // A comparação detecta alteração real: a v2 editada difere no corpo do documento.
    expect(c2.entradas["word/document.xml"]).not.toBe(c1.entradas["word/document.xml"]);
    // Anteriores e seus PDFs preservados.
    expect(await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: v1.id } }))).toMatchObject({ pdfHash: v1.pdfHash, pdfPath: v1.pdfPath, docxHash: v1.docxHash });
    // Atualizar para o modelo atual: ação separada, nova versão candidata com o modelo publicado.
    expect(await asOwner(A, () => upgradeToCurrentTemplate(r1.caseId, "curta", pessoa(A), v3.id))).toMatchObject({ ok: false });
    const up = await asOwner(A, () => upgradeToCurrentTemplate(r1.caseId, "Adotar a cláusula de foro do modelo novo.", pessoa(A), v3.id));
    expect(up).toMatchObject({ ok: true });
    const v4 = await versaoAtual(r1.caseId);
    expect(v4).toMatchObject({ origin: "TEMPLATE_UPGRADE", templateVersionId: tv.versionId });
    const d = await asOwner(A, () => diffVersions(v3.id, v4.id));
    expect(d!.paragraphs.some((p) => /foro de Salvador/.test(p.after ?? ""))).toBe(true);
    expect(await asOwner(A, () => upgradeToCurrentTemplate(r1.caseId, "Adotar o modelo publicado de novo.", pessoa(A), v4.id))).toMatchObject({ ok: false, error: expect.stringMatching(/já usa/) });
  });

  it("DOCX editado fora (upload) vira nova versão; restaurar versão sem modelo de origem é bloqueado com explicação", async () => {
    const g = await gerar();
    expect(await asOwner(A, () => importUploadedDocx(g.caseId, Buffer.from("x"), "contrato.pdf", g.versionId, { userId: A.id, email: A.email }))).toMatchObject({ ok: false });
    const editado = docxDe(["CONTRATANTE: Ótica Teste LTDA.", "Texto ajustado no Word, com tabela refeita à mão."]);
    const r = await asOwner(A, () => importUploadedDocx(g.caseId, editado, "contrato-editado.docx", g.versionId, { userId: A.id, email: A.email }));
    expect(r).toMatchObject({ ok: true });
    const v2 = await versaoAtual(g.caseId);
    expect(v2.origin).toBe("EXTERNAL_EDIT");
    expect(v2.docxHash).toBe(sha(editado));
    // Concorrência: base antiga → conflito.
    expect(await asOwner(A, () => importUploadedDocx(g.caseId, editado, "de-novo.docx", g.versionId, { userId: A.id, email: A.email }))).toMatchObject({ ok: false });
    await editar(g.caseId, v2.id, "O total dos três meses é R$ 3.000.", () => ({ changes: [campo("terms.totalCents", "390000", "300000")] })).catch(() => null);
    const atual = await versaoAtual(g.caseId);
    const rr = await asOwner(A, () => restoreVersion(v2.id, "Voltar à versão editada no Word.", pessoa(A), atual.id));
    expect(rr).toMatchObject({ ok: false, error: expect.stringMatching(/edição externa|importe/i) });
  });

  it("edição pedida em tabela: limitação explicada, nada aplicado, mensagem não vira 'edição concluída'", async () => {
    const tabela = '</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t xml:space="preserve">Tabela de entregas: 4 posts por semana.</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:r><w:t xml:space="preserve">Fim da tabela.';
    const m = await criarModelo(A, [...MODELO_CHAT, tabela]);
    const r1 = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — Tabela", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } }));
    if (!r1.ok) throw new Error(r1.error);
    const antes = await contagemVersoes(r1.caseId);
    const { msg, payload, res, task } = await editar(r1.caseId, r1.versionId, "Reescreva a tabela de entregas de forma mais direta.", (pl) => {
      const t = trecho(pl, /Tabela de entregas/);
      return { changes: [paragrafo(t, "Entregas: 4 posts por semana.")] };
    });
    const t = trecho(payload, /Tabela de entregas/);
    expect(res.status).toBe(200);
    expect((await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: task.id } }))).state).toBe("COMPLETED");
    expect(t.editavel).toBe(false);
    expect(String(t.limite)).toMatch(/tabela/);
    expect(msg.state).toBe("FAILED");
    expect(msg.failureCode).toBe("EDIT_NOT_SUPPORTED");
    const resposta = await runWithoutScope(async () => prisma.contractMessage.findFirst({ where: { caseId: r1.caseId, role: "ASSISTANT" }, orderBy: { createdAt: "desc" } }));
    expect(resposta?.content ?? "").toMatch(/Baixe o DOCX|importe/i);
    expect(await contagemVersoes(r1.caseId)).toBe(antes);
  });

  it("números estruturais (cláusula, item, referência) × números comerciais (preço, prazo, quantidade)", () => {
    expect(commercialNumbers("CLÁUSULA 3.4 — conforme item 2.1 e cláusula quinta")).toEqual([]);
    expect(commercialNumbers("pagará R$ 5.000,00 em 3 parcelas")).not.toEqual([]);
    expect(paragraphEditProblems("3.4 A CONTRATANTE deverá fornecer acessos.", "3.5 A CONTRATANTE fornecerá acessos, conforme item 2.1.")).not.toContain("TEXT_EDIT_NEW_NUMBER");
    expect(paragraphEditProblems("3.4 A CONTRATANTE deverá fornecer acessos.", "3.4 A CONTRATANTE fornecerá acessos em 5 dias, sob multa de R$ 500.")).toContain("TEXT_EDIT_NEW_NUMBER");
    const xml = '<w:body><w:p><w:r><w:t>a</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>b</w:t></w:r></w:p></w:tc></w:tr></w:tbl><w:p><w:pPr><w:numPr><w:ilvl w:val="0"/></w:numPr></w:pPr><w:r><w:t>c</w:t></w:r></w:p><w:p><w:r><w:txbxContent><w:p><w:r><w:t>d</w:t></w:r></w:p></w:txbxContent></w:r></w:p></w:body>';
    const tr = paragraphTraits(xml);
    expect(nonEditableReason(tr[0])).toBeNull();
    expect(nonEditableReason(tr[1])).toMatch(/tabela/);
    expect(tr[2].autoNumbered).toBe(true);
    expect(nonEditableReason(tr[2])).toBeNull(); // numeração automática: texto editável, número é do Word
    expect(tr.slice(3).some((x) => nonEditableReason(x)?.match(/caixa de texto/))).toBe(true);
  });
});

describe("modelo aprovado (26/10/2026): chat ponta a ponta com o editor simulado", () => {
  it("localização antes do verbo cria uma edição versionada, sem aprovação ou envio", async () => {
    const m = await criarModelo(A, MODELO_CHAT);
    const g = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — localização", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } }));
    if (!g.ok) throw new Error(g.error);
    const { msg } = await editar(g.caseId, g.versionId, "No contrato, altere o dia de vencimento para dia 10.", () => ({ changes: [campo("terms.dueDay", "25", "10", "term")] }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    expect(v2.id).toBe(msg.resultVersionId);
    expect(v2.id).not.toBe(g.versionId);
    expect(v2.terms.dueDay).toBe(10);
    const counts = await runWithoutScope(async () => ({
      approvals: await prisma.contractApproval.count({ where: { caseId: g.caseId } }),
      envelopes: await prisma.contractSignatureEnvelope.count({ where: { caseId: g.caseId } }),
    }));
    expect(counts).toEqual({ approvals: 0, envelopes: 0 });
  });
  it("'Pode alterar o vencimento para dia 10?' → pedido (EDIT) → contexto e resultado simulados do editor → nova versão com ficha e texto, sem revisores", async () => {
    const m = await criarModelo(A, [...MODELO_CHAT, "Vencimento todo dia {{Dia de vencimento}} de cada mês."]);
    const g = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — dia 10", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } }));
    if (!g.ok) throw new Error(g.error);
    const { msg } = await editar(g.caseId, g.versionId, "Pode alterar o vencimento para dia 10?", () => ({ changes: [campo("terms.dueDay", "25", "10", "term")] }));
    expect(msg.state).toBe("APPLIED");
    const v2 = await versaoAtual(g.caseId);
    expect(v2.id).toBe(msg.resultVersionId);
    expect(v2.terms.dueDay).toBe(10);
    expect(v2.terms.schedule.map((s) => new Date(s.originalDueDate).getUTCDate())).toEqual([10, 10, 10]);
    const textoV2 = partTextsDe(await getFile(v2.docxPath!));
    expect(textoV2).toMatch(/Vencimento todo dia 10 de cada mês\./);
    const revisores = await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { caseId: g.caseId, kind: { in: ["commercial_reviewer", "risk_reviewer", "final_reviewer"] } } }));
    expect(revisores).toBe(0);
  });
});

describe("failureCode da mensagem (27/10/2026): recusa recuperável não deixa erro atual; falha definitiva mantém o código", () => {
  const PEDIDO = "Pode alterar o vencimento para dia 10?";
  // Recusa real da homologação: beforeValue que não é o valor atual (o validador continua estrito).
  const recusada = () => ({ changes: [campo("terms.dueDay", "15", "10", "term")] });
  async function liberarNovaTentativa(taskId: string) {
    // Simula só a passagem do tempo até o availableAt da nova tentativa (política da fila intacta).
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: taskId }, data: { availableAt: new Date() } }));
  }
  const mensagem = (id: string) => runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id } }));
  const tarefa = (id: string) => runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id } }));

  async function primeiraRecusa() {
    const m = await criarModelo(A, [...MODELO_CHAT, "Vencimento todo dia {{Dia de vencimento}} de cada mês."]);
    const g = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — recusa recuperável", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, termsExtras: { scope: ["Meta Ads", "Google Ads"] }, actor: { id: A.id, email: A.email } }));
    if (!g.ok) throw new Error(g.error);
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: novoId(), text: PEDIDO, baseVersionId: g.versionId }, ator()));
    const r1 = await reservar("editor", g.versionId);
    await responder(r1, saida("editor", g.versionId, recusada()));
    const t1 = await tarefa(r1.t.id);
    expect(t1.state).toBe("RETRY_SCHEDULED");
    expect(t1.failureCode).toBe("BEFORE_VALUE_MISMATCH");
    return { g, env, taskId: r1.t.id };
  }

  it("1ª resposta recusada (BEFORE_VALUE_MISMATCH) → nova tentativa aceita → APPLIED sem erro atual; histórico da recusa preservado", async () => {
    const { g, env, taskId } = await primeiraRecusa();
    // Enquanto a nova tentativa espera: na fila, sem erro atual na mensagem (o código fica na tarefa).
    const naFila = await mensagem(env.message.id);
    expect(naFila.state).toBe("QUEUED");
    expect(naFila.failureCode).toBeNull();

    await liberarNovaTentativa(taskId);
    const r2 = await reservar("editor", g.versionId);
    expect(r2.t.id).toBe(taskId);
    // A correção recebida pela 2ª tentativa continua só com códigos e caminhos (nada relaxado).
    expect(r2.payload.correcao.problemas).toEqual([expect.objectContaining({ codigo: "BEFORE_VALUE_MISMATCH", caminho: "changes[0]" })]);
    await responder(r2, saida("editor", g.versionId, { changes: [campo("terms.dueDay", "25", "10", "term")] }));

    const msg = await mensagem(env.message.id);
    expect(msg.state).toBe("APPLIED");
    expect(msg.failureCode).toBeNull();
    const v2 = await versaoAtual(g.caseId);
    expect(msg.resultVersionId).toBe(v2.id);
    expect(v2.terms.dueDay).toBe(10);
    const t = await tarefa(taskId);
    expect(t.state).toBe("COMPLETED");
    expect(t.attempt).toBe(2);
    // Auditoria das tentativas intacta: a recusa continua registrada na trilha da tarefa.
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractAutomationTask", entityId: taskId }, orderBy: { createdAt: "asc" }, select: { newValue: true, reason: true } }));
    expect(trilha.some((a) => a.reason === "BEFORE_VALUE_MISMATCH")).toBe(true);
    expect(trilha.at(-1)?.newValue).toMatch(/COMPLETED/);
    // Resposta ao usuário: a versão criada, sem mensagem de erro.
    const resposta = await runWithoutScope(async () => prisma.contractMessage.findFirstOrThrow({ where: { replyToId: env.message.id, role: "ASSISTANT" }, orderBy: { createdAt: "desc" } }));
    expect(resposta.content).toMatch(/^Criei a versão v2\./);
    expect(resposta.failureCode).toBeNull();
  });

  it("recusas até esgotar as tentativas → falha definitiva: mensagem FAILED com o código e resposta dizendo que nada foi aplicado", async () => {
    const { g, env, taskId } = await primeiraRecusa();
    for (let i = 2; i <= 3; i++) {
      await liberarNovaTentativa(taskId);
      const r = await reservar("editor", g.versionId);
      await responder(r, saida("editor", g.versionId, recusada()));
    }
    const t = await tarefa(taskId);
    expect(t.state).toBe("NEEDS_ATTENTION");
    expect(t.failureCode).toBe("BEFORE_VALUE_MISMATCH");
    const msg = await mensagem(env.message.id);
    expect(msg.state).toBe("FAILED");
    expect(msg.failureCode).toBe("BEFORE_VALUE_MISMATCH");
    expect(msg.resultVersionId).toBeNull();
    const resposta = await runWithoutScope(async () => prisma.contractMessage.findFirstOrThrow({ where: { replyToId: env.message.id, role: "ASSISTANT" }, orderBy: { createdAt: "desc" } }));
    expect(resposta.content).toMatch(/O editor não devolveu uma alteração válida \(BEFORE_VALUE_MISMATCH\)\. Nada foi aplicado/);
    expect((await versaoAtual(g.caseId)).id).toBe(g.versionId);
  });
});

function partTextsDe(buf: Buffer): string {
  return new PizZip(buf).file("word/document.xml")!.asText().replace(/<[^>]+>/g, "");
}
