import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * REGISTRO DA REVISÃO FINAL (ai-result) — incidente da homologação, 21/10/2026.
 *
 * n8n 59337: a OpenAI respondeu, o Finance devolveu 500 ao registrar a revisão
 * final (P2028 "Transaction not found" em contractReviewRun.findFirst, 21,5 s);
 * a tarefa ficou LEASED, nenhuma revisão aceita, custo/usage não gravados.
 *
 * Reproduzido aqui com o banco de testes atrás de um proxy LOCAL de 420 ms por
 * ida (latência medida na homologação): mesma rota, 500 + P2028, ~23 s, tarefa
 * LEASED e zero execuções. A transação única (registro + estado do documento +
 * prontidão) passava dos 5 s padrão do Prisma.
 *
 * Provedor SIMULADO (a resposta "da OpenAI" passa pelos nós reais do workflow);
 * nenhuma chamada paga. Banco: SÓ o de testes (tests/support/db).
 */

vi.hoisted(() => {
  // O mesmo banco de testes, via proxy local com atraso (127.0.0.1:55433 → 127.0.0.1:55432).
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55433/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55433/b2c_finance_test";
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
/**
 * Barreiras (sem sleeps): `depoisDaValidacao` roda logo antes da prévia do
 * registro (contexto e saída já conferidos, recebimento já guardado);
 * `dentroDaTransacao*` roda DENTRO da transação do registro, depois de a
 * tarefa ser concluída e antes de gravar a execução — o commit ainda não houve.
 */
const falha = vi.hoisted(() => ({
  dentroDaTransacao: 0,
  depoisDaValidacao: null as null | (() => Promise<void>),
  dentroDaTransacaoAntesDoRegistro: null as null | (() => Promise<void>),
}));
const umaVez = (k: "depoisDaValidacao" | "dentroDaTransacaoAntesDoRegistro") => {
  const f = falha[k];
  falha[k] = null;
  return f;
};
vi.mock("@/lib/contract-review/agent-runs", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-review/agent-runs")>();
  return {
    ...real,
    previaDoRegistro: async (...a: Parameters<typeof real.previaDoRegistro>) => {
      await umaVez("depoisDaValidacao")?.();
      return real.previaDoRegistro(...a);
    },
    recordAgentRun: async (...a: Parameters<typeof real.recordAgentRun>) => {
      if (a[1].state === "COMPLETED") await umaVez("dentroDaTransacaoAntesDoRegistro")?.();
      // Simula a transação expirando no meio do registro (o erro que o Prisma lança).
      if (a[1].state === "COMPLETED" && falha.dentroDaTransacao > 0) {
        falha.dentroDaTransacao--;
        throw Object.assign(new Error("Transaction API error: Transaction not found."), { code: "P2028", name: "PrismaClientKnownRequestError" });
      }
      return real.recordAgentRun(...a);
    },
  };
});

import { createHash, randomBytes, randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { iniciarProxyComAtraso } from "./support/latency-proxy";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { partesTeste, termosRegressao, limparArquivos, versaoLegada } from "./support/contracts";
import { buildTemplateDocx, CNPJ_CONTRATADA_FICTICIA } from "./support/docx-fixtures";
import type { Principal } from "@/lib/auth/owner-scope";
import { criarIntegracao } from "@/lib/services/service-accounts";
import { enqueueTasks, recoverExpiredLeases, AUTOMATION_FLAG } from "@/lib/contract-automation/engine";
import { AI_RESULT_TX, MAX_REPROCESSOS, REPROCESSOS_POR_TICK, resultadoRecebido } from "@/lib/contract-automation/ai";
import { decideFinding, reviewReadiness, runDeterministicReview } from "@/lib/contract-review/runs";
import { reviewFingerprint } from "@/lib/contract-review/freshness";
import { addSource } from "@/lib/contract-review/sources";
import { createTemplateVersion, publishTemplateVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { putFile } from "@/lib/storage";
import type { ClauseBlock } from "@/lib/docx/blocks";
import * as claimRoute from "@/app/api/v1/contract-automation/tasks/claim/route";
import * as contextRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-context/route";
import * as resultRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-result/route";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const ATOR = { label: "teste", origin: "JOB" as const, actorId: null };
let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>;
let A: TestOwner;
let modelo: any;
let tokenIa = "";

const admin = (o: TestOwner): Principal => ({ kind: "user", origin: "UI", user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } });
async function post(h: any, path: string, body: unknown, id?: string) {
  const res = await h(
    new Request(`https://teste.local/api/v1/contract-automation${path}`, { method: "POST", headers: { authorization: `Bearer ${tokenIa}`, "content-type": "application/json", "idempotency-key": `k-${randomUUID()}`, "x-b2c-source": "n8n-contracts" }, body: JSON.stringify(body) }),
    id ? { params: { id } } : undefined
  );
  return { status: res.status, body: (await res.json()) as any };
}
const W = JSON.parse(readFileSync(join(process.cwd(), "integrations/n8n/contracts/02-agentes.json"), "utf8"));
const node = (nome: string, input: unknown, refs: Record<string, unknown> = {}) =>
  new Function("$input", "$", W.nodes.find((n: any) => n.name === nome).parameters.jsCode)({ first: () => ({ json: input }) }, (n: string) => ({ first: () => ({ json: refs[n] }) }));
const semEscopo = <T,>(f: () => Promise<T>) => runWithoutScope(f);

/** Versão com PDF e revisão determinística; revisão final enfileirada e RESERVADA com contexto entregue. */
async function finalReservada(achados: unknown[] = [], antesDaReserva?: (g: { caseId: string; versionId: string }) => Promise<void>) {
  const g0 = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato final", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: { "Cidade da assinatura": "Salvador" }, caseId: null, clauseChoices: { confidencialidade_reforcada: true }, actor: { id: A.id, email: A.email } }));
  if (!g0.ok) throw new Error(g0.error);
  // Revisão final de IA: política LEGADA → versão importada de edição externa.
  const g = { ...g0, versionId: await versaoLegada(g0), versionNumber: g0.versionNumber + 1 };
  const pdf = Buffer.from(`%PDF-1.4\n% ${g.versionId}\n`);
  const cam = `contract-render/${A.id}/${g.versionId}/t.pdf`;
  await putFile(cam, pdf, "application/pdf");
  await semEscopo(async () => prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { pdfPath: cam, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(A, () => runDeterministicReview(g.versionId, { id: A.id, label: A.email, origin: "UI" } as any));
  await semEscopo(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { documentState: "IN_REVIEW" } }));
  if (antesDaReserva) await antesDaReserva(g); // addSource já refaz a determinística
  await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "AI", kind: "final_reviewer", caseId: g.caseId, versionId: g.versionId, businessKey: `final_reviewer:${g.versionId}` }]));
  const c = await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: `e-${randomUUID()}`, leaseSeconds: 600 });
  const t = node("Validar tarefa IA", c.body)[0].json;
  const ctx = await post(contextRoute.POST, `/tasks/${t.id}/ai-context`, { protocolVersion: "1", leaseToken: t.leaseToken }, t.id);
  expect(ctx.status).toBe(200);
  const validado = node("Validar contexto e modelo", ctx.body)[0].json;
  const saida = { agent: "final_reviewer", baseVersionId: g.versionId, summary: "Revisão final.", sourcesUsed: [], extractedFields: [], findings: achados, changes: [], questions: [], limitations: [], readyForHumanReview: true };
  const resp = { statusCode: 200, body: { id: `resp_${randomUUID()}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(saida) }] }], usage: { input_tokens: 9000, output_tokens: 700, output_tokens_details: { reasoning_tokens: 100 } } } };
  const corpo = node("Interpretar resposta sem aprovar", resp, { "Validar tarefa IA": t, "Validar contexto e modelo": validado })[0].json;
  return { g, t, corpo };
}
const entregar = (taskId: string, corpo: unknown) => post(resultRoute.POST, `/tasks/${taskId}/ai-result`, corpo, taskId);
async function estado(taskId: string, versionId: string, caseId: string) {
  return semEscopo(async () => {
    const task = await prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: taskId } });
    const runs = await prisma.contractReviewRun.findMany({ where: { versionId, profile: "final_reviewer" } });
    const achados = await prisma.contractReviewFinding.count({ where: { runId: { in: runs.map((r) => r.id) } } });
    const kase = await prisma.contractCase.findUniqueOrThrow({ where: { id: caseId } });
    return { task, runs, achados, kase };
  });
}
const achado = (code: string) => ({ code, severity: "INFO", findingType: "wording_suggestion", category: "wording", target: "document", description: "Sugestão de redação.", evidence: [], impactB2C: "—", impactClient: "—", currentText: null, suggestedText: null, requiresHumanDecision: false });

beforeAll(async () => {
  proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55433 });
  A = await createOwner();
  const r = await criarIntegracao({ ownerId: A.id, principal: admin(A) }, { name: `n8n-${randomUUID().slice(0, 6)}`, scopes: ["contract_automation.claim_ai", "contract_automation.ai_context", "contract_automation.ai_result"], expiresInDays: null });
  if (!r.ok) throw new Error(r.error);
  tokenIa = r.token;
  await semEscopo(async () => {
    const ws = await prisma.workspace.create({ data: { name: "WS final", ownerId: A.id } });
    await prisma.featureFlag.create({ data: { workspaceId: ws.id, key: AUTOMATION_FLAG, enabled: true } });
  });
  const docx = buildTemplateDocx();
  const path = `test-contract-templates/${A.id}/${randomBytes(6).toString("hex")}.docx`;
  await putFile(path, docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const t = await asOwner(A, async () => prisma.contractTemplate.create({ data: { name: "Modelo final", status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "docx", fileSize: docx.length, fileHash: sha(docx), variables: [] } }));
  const v = await asOwner(A, () => createTemplateVersion({ template: t, buffer: docx, fileName: "modelo.docx", actor: { id: A.id, email: A.email } as any }));
  if (!v.ok) throw new Error(v.error);
  const row = await asOwner(A, async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: v.versionId } }));
// 25/10/2026: {{Foro}} é texto fixo da VERSÃO do modelo (mesmo texto de antes), não valor livre por contrato.
  await asOwner(A, () => updateTemplateVersionDraft(v.versionId, { blocks: (row.blocks as unknown as ClauseBlock[]).map((b) => ({ ...b, confirmed: true })), acknowledgedStatics: [CNPJ_CONTRATADA_FICTICIA], variables: (row.variables as any[]).map((x) => (x.rawName === "Foro" ? { ...x, fixedValue: "Salvador/BA" } : x)) }, { id: A.id, email: A.email } as any));
  await asOwner(A, () => publishTemplateVersion(v.versionId, { id: A.id, email: A.email } as any));
  modelo = await asOwner(A, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }));
}, 180_000);
afterEach(async () => {
  proxy.definirAtraso(0);
  falha.dentroDaTransacao = 0;
  falha.depoisDaValidacao = null;
  falha.dentroDaTransacaoAntesDoRegistro = null;
  delete process.env.CONTRACT_AI_MAX_CONCURRENCY;
  await semEscopo(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, state: { in: ["PENDING", "RETRY_SCHEDULED", "LEASED"] } }, data: { state: "CANCELED", leaseTokenHash: null, leaseExpiresAt: null } }));
});
afterAll(async () => {
  await semEscopo(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId: A.id } });
    if (ws) {
      await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
      await prisma.workspace.delete({ where: { id: ws.id } });
    }
  });
  await destroyOwner(A);
  await limparArquivos();
  await proxy.fechar();
}, 180_000);

describe("registro da revisão final com o banco lento", () => {
  it("REGRESSÃO: 420 ms por ida (homologação) → 200, COMPLETED, uma execução, estado do documento recalculado", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_1")]);
    proxy.definirAtraso(420);
    const r = await entregar(t.id, corpo);
    proxy.definirAtraso(0);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ taskState: "COMPLETED" });
    expect(r.body.data.nextStep).not.toBe("document_state_pending");
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task.state).toBe("COMPLETED");
    expect(e.runs).toHaveLength(1);
    expect(e.runs[0]).toMatchObject({ state: "COMPLETED", inputTokens: 9000, outputTokens: 700 });
    expect(e.runs[0].costMicros).toBeGreaterThan(0);
    expect(e.achados).toBe(1);
    expect(["IN_REVIEW", "CHANGES_REQUIRED", "READY_FOR_APPROVAL"]).toContain(e.kase.documentState);
    expect(e.kase.documentState).not.toBe("APPROVED"); // nunca aprova
    expect(AI_RESULT_TX.timeout).toBeGreaterThan(5_000);
  }, 300_000);
});

describe("falha no meio da transação, recebimento durável e reprocessamento", () => {
  it("transação expira no registro: rollback total (nada parcial, nada COMPLETED) e o resultado fica GUARDADO", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_2")]);
    falha.dentroDaTransacao = 1;
    const r = await entregar(t.id, corpo);
    expect(r.status).toBe(500);
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task.state).toBe("LEASED");
    expect(e.task.completedAt).toBeNull();
    expect(e.runs).toHaveLength(0);
    expect(e.achados).toBe(0);
    const guardado = resultadoRecebido(e.task.result)!;
    expect(guardado).toMatchObject({ contextHash: corpo.contextHash, responseId: corpo.responseId, providerStatus: "completed", reprocessos: 0 });
    expect(guardado.usage).toEqual(corpo.usage); // custo não se perde
    expect(JSON.stringify(e.task.result)).not.toContain(corpo.leaseToken); // nunca o token
  }, 120_000);

  it("reserva vencida com resultado guardado: a agenda REPROCESSA sem nova geração (mesmo contexto e tentativa) e conclui uma vez", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_3")]);
    falha.dentroDaTransacao = 1;
    expect((await entregar(t.id, corpo)).status).toBe(500);
    const antes = await estado(t.id, g.versionId, g.caseId);
    const depoisDoVencimento = new Date(antes.task.leaseExpiresAt!.getTime() + 1_000);
    expect(await asOwner(A, () => recoverExpiredLeases(A.id, depoisDoVencimento, ATOR))).toBe(1);
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task.state).toBe("COMPLETED");
    expect(e.task.attempt).toBe(antes.task.attempt); // nenhuma nova tentativa/geração
    expect(e.task.contextIssuedAt).toEqual(antes.task.contextIssuedAt); // nenhum novo contexto entregue
    expect(e.task.responseId).toBe(corpo.responseId);
    expect(e.runs).toHaveLength(1);
    expect(e.achados).toBe(1);
    // A entrega original, se repetida agora, não duplica nada.
    const de_novo = await entregar(t.id, corpo);
    expect(de_novo.status).toBe(200);
    expect(de_novo.body.data).toMatchObject({ taskState: "COMPLETED", duplicate: true });
    expect((await estado(t.id, g.versionId, g.caseId)).runs).toHaveLength(1);
  }, 120_000);

  it("reprocessamento com limite: falha persistente vira atenção humana com o resultado guardado e o custo registrado (não zero)", async () => {
    const { g, t, corpo } = await finalReservada();
    falha.dentroDaTransacao = 1 + MAX_REPROCESSOS;
    expect((await entregar(t.id, corpo)).status).toBe(500);
    let agora = new Date(Date.now() + 11 * 60_000);
    for (let i = 0; i < MAX_REPROCESSOS; i++) {
      await asOwner(A, () => recoverExpiredLeases(A.id, agora, ATOR));
      agora = new Date(agora.getTime() + 3 * 60_000);
    }
    await asOwner(A, () => recoverExpiredLeases(A.id, agora, ATOR));
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task.state).toBe("NEEDS_ATTENTION");
    expect(e.task.failureCode).toBe("AI_RESULT_UNPROCESSED");
    expect(resultadoRecebido(e.task.result)).toMatchObject({ reprocessos: MAX_REPROCESSOS });
    expect(e.runs.map((r) => [r.state, r.failureCodes])).toEqual([["FAILED", ["AI_RESULT_UNPROCESSED"]]]);
    expect(e.runs[0].costMicros).toBeGreaterThan(0);
  }, 180_000);
});

describe("reprocessamento por tick", () => {
  it("poucos por tick: três resultados guardados → dois no primeiro tick, o terceiro no seguinte; cada um uma vez", async () => {
    // Três reservas de IA ao mesmo tempo (a trava padrão de concorrência seguraria a 2ª).
    process.env.CONTRACT_AI_MAX_CONCURRENCY = "5";
    const casos = [];
    for (let i = 0; i < 3; i++) {
      const c = await finalReservada();
      falha.dentroDaTransacao = 1;
      expect((await entregar(c.t.id, c.corpo)).status).toBe(500);
      casos.push(c);
    }
    const vencido = new Date(Date.now() + 11 * 60_000);
    expect(await asOwner(A, () => recoverExpiredLeases(A.id, vencido, ATOR))).toBe(REPROCESSOS_POR_TICK);
    const estados1 = await Promise.all(casos.map((c) => estado(c.t.id, c.g.versionId, c.g.caseId)));
    expect(estados1.filter((e) => e.task.state === "COMPLETED")).toHaveLength(2);
    expect(estados1.filter((e) => e.task.state === "LEASED")).toHaveLength(1); // aguardando o próximo tick, resultado guardado
    expect(await asOwner(A, () => recoverExpiredLeases(A.id, new Date(vencido.getTime() + 60_000), ATOR))).toBe(1);
    const estados2 = await Promise.all(casos.map((c) => estado(c.t.id, c.g.versionId, c.g.caseId)));
    expect(estados2.map((e) => [e.task.state, e.runs.length])).toEqual([["COMPLETED", 1], ["COMPLETED", 1], ["COMPLETED", 1]]);
  }, 180_000);
});

describe("reentrega, concorrência e travas", () => {
  it("reentrega do MESMO resultado depois de concluído: 200 com o estado gravado; nada duplica", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_4")]);
    expect((await entregar(t.id, corpo)).status).toBe(200);
    const r2 = await entregar(t.id, corpo);
    expect(r2.status).toBe(200);
    expect(r2.body.data).toMatchObject({ taskState: "COMPLETED", duplicate: true });
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.runs).toHaveLength(1);
    expect(e.achados).toBe(1);
    // Nada mudou: a impressão do snapshot analisado É a atual e a revisão conta (controle positivo).
    expect(e.runs[0].reviewFingerprint).toBe(await asOwner(A, () => reviewFingerprint(g.versionId)));
    expect((await asOwner(A, () => reviewReadiness(g.versionId))).currentRunIds).toContain(e.runs[0].id);
    // Resultado DIFERENTE (outro responseId) para a tarefa concluída: recusado.
    const outro = await entregar(t.id, { ...corpo, responseId: `resp_${randomUUID()}` });
    expect(outro.status).toBe(409);
  }, 120_000);

  it("entregas concorrentes do mesmo resultado (banco lento): uma registra, a outra recebe o estado gravado; sem duplicar execução, achados ou custo", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_5"), achado("REDACAO_6")]);
    proxy.definirAtraso(150);
    const [a, b] = await Promise.all([entregar(t.id, corpo), entregar(t.id, corpo)]);
    proxy.definirAtraso(0);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.data.duplicate ?? false, b.body.data.duplicate ?? false].filter(Boolean)).toHaveLength(1);
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.runs).toHaveLength(1);
    expect(e.achados).toBe(2);
    const auditorias = await semEscopo(async () => prisma.auditLog.count({ where: { entityId: t.id, field: "state", newValue: "COMPLETED" } }));
    expect(auditorias).toBe(1);
  }, 300_000);

  it("lease substituído ou vencido: 409, nada é guardado nem registrado", async () => {
    const { g, t, corpo } = await finalReservada();
    const errado = await entregar(t.id, { ...corpo, leaseToken: "x".repeat(corpo.leaseToken.length) });
    expect(errado.status).toBe(409);
    expect(resultadoRecebido((await estado(t.id, g.versionId, g.caseId)).task.result)).toBeNull();
    const contexto = await entregar(t.id, { ...corpo, contextHash: "0".repeat(64) });
    expect(contexto.status).toBe(409);
    expect(resultadoRecebido((await estado(t.id, g.versionId, g.caseId)).task.result)).toBeNull();
    // Reserva vencida e recuperada sem resultado guardado: fica "resultado desconhecido", como antes.
    const vencida = new Date(Date.now() + 11 * 60_000);
    await asOwner(A, () => recoverExpiredLeases(A.id, vencida, ATOR));
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task).toMatchObject({ state: "NEEDS_ATTENTION", failureCode: "AI_RESULT_UNKNOWN" });
    expect((await entregar(t.id, corpo)).status).toBe(409); // tarde demais e sem registro anterior
  }, 120_000);

  it("versão ou contexto mudam durante o processamento: nada é aceito como concluído", async () => {
    // Contexto: uma PESSOA decide um achado determinístico depois da entrega do contexto (a situação entra no contexto).
    // (Rodar a revisão determinística de novo com o MESMO resultado não muda o contexto — e concluir é o certo.)
    const a = await finalReservada();
    const ultima = await semEscopo(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: a.g.versionId, kind: "DETERMINISTIC" }, orderBy: { createdAt: "desc" } }));
    const alvo = await semEscopo(async () => prisma.contractReviewFinding.findFirstOrThrow({ where: { runId: ultima.id, waivable: true, status: "OPEN" } }));
    const dec = await asOwner(A, () => decideFinding(alvo.id, { status: "CONFIRMED", note: "Conferido pela equipe no ensaio de teste." }, { id: A.id, label: A.email, origin: "UI" } as any));
    expect(dec.ok).toBe(true);
    const ra = await entregar(a.t.id, a.corpo);
    expect(ra.status).toBe(200);
    expect(ra.body.data.taskState).not.toBe("COMPLETED");
    const ea = await estado(a.t.id, a.g.versionId, a.g.caseId);
    expect(ea.runs.map((r) => [r.state, r.failureCodes])).toEqual([["STALE", ["CONTEXT_CHANGED"]]]);
    // Versão substituída depois da entrega do contexto.
    const b = await finalReservada();
    await semEscopo(async () => prisma.contractDocumentVersion.update({ where: { id: b.g.versionId }, data: { status: "SUPERSEDED", supersededAt: new Date() } }));
    const rb = await entregar(b.t.id, b.corpo);
    expect(rb.status).toBe(409);
    const eb = await estado(b.t.id, b.g.versionId, b.g.caseId);
    expect(eb.task.state).toBe("STALE");
    expect(eb.runs.map((r) => r.state)).toEqual(["STALE"]);
  }, 180_000);
});

// ---------------------------------------------------------------------------
// Revisão de integração (21/10/2026): a revisão só vale para o que ela VIU, e
// mesmo responseId/contextHash com conteúdo diferente não é reentrega.
// ---------------------------------------------------------------------------

const PESSOA = () => ({ id: A.id, label: A.email, origin: "UI" as const });
const novaProposta = (caseId: string, rotulo: string) =>
  asOwner(A, async () => {
    const x = await addSource(caseId, { type: "PROPOSAL", label: rotulo, text: `${rotulo}: escopo ampliado, precisa de nova revisão.` } as any, PESSOA() as any, { accepted: true });
    expect(x.ok).toBe(true);
  });

/** A revisão final desta versão NÃO conta como atual: impressão do snapshot analisado, prontidão não a inclui, documento não avança. */
async function naoContaComoAtual(versionId: string, caseId: string, fingerprintAnalisado: string | null) {
  const atual = await asOwner(A, () => reviewFingerprint(versionId));
  expect(atual).not.toBe(fingerprintAnalisado);
  const runs = await semEscopo(async () => prisma.contractReviewRun.findMany({ where: { versionId, profile: "final_reviewer" } }));
  expect(runs.some((r) => r.state === "COMPLETED" && r.reviewFingerprint === atual)).toBe(false);
  const pronto = await asOwner(A, () => reviewReadiness(versionId));
  expect(pronto.fingerprint).toBe(atual);
  expect(pronto.agentRuns.find((a) => a.profile === "final_reviewer")?.fresh ?? false).toBe(false);
  for (const r of runs) expect(pronto.currentRunIds).not.toContain(r.id);
  const kase = await semEscopo(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: caseId } }));
  expect(kase.documentState).toBe("IN_REVIEW"); // nem CHANGES_REQUIRED nem READY_FOR_APPROVAL
  return runs;
}

describe("atualidade: a revisão final só vale para as fontes que analisou", () => {
  it("proposta nova ANTES da validação do contexto: contexto mudou → STALE, nada concluído", async () => {
    const { g, t, corpo } = await finalReservada();
    const analisado = await asOwner(A, () => reviewFingerprint(g.versionId));
    await novaProposta(g.caseId, "Proposta antes da validação");
    const r = await entregar(t.id, corpo);
    expect(r.status).toBe(200);
    expect(r.body.data.taskState).not.toBe("COMPLETED");
    const runs = await naoContaComoAtual(g.versionId, g.caseId, analisado);
    expect(runs.map((x) => [x.state, x.failureCodes])).toEqual([["STALE", ["CONTEXT_CHANGED"]]]);
  }, 120_000);

  it("proposta nova DEPOIS da validação (barreira antes da prévia): conclui com a impressão do que viu e NÃO conta como atual", async () => {
    const { g, t, corpo } = await finalReservada();
    const analisado = await asOwner(A, () => reviewFingerprint(g.versionId));
    let rodou = false;
    falha.depoisDaValidacao = async () => {
      await novaProposta(g.caseId, "Proposta depois da validação");
      rodou = true;
    };
    const r = await entregar(t.id, corpo);
    expect(rodou).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body.data.taskState).toBe("COMPLETED");
    const runs = await naoContaComoAtual(g.versionId, g.caseId, analisado);
    expect(runs.map((x) => [x.state, x.reviewFingerprint])).toEqual([["COMPLETED", analisado]]); // carimbo do snapshot analisado
  }, 120_000);

  it("proposta nova ENTRE a preparação e o commit (barreira dentro da transação): idem, sem P2028 e sem carimbo novo", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_7")]);
    const analisado = await asOwner(A, () => reviewFingerprint(g.versionId));
    let rodou = false;
    falha.dentroDaTransacaoAntesDoRegistro = async () => {
      await novaProposta(g.caseId, "Proposta durante a transação"); // outra conexão: commita antes do registro
      rodou = true;
    };
    const r = await entregar(t.id, corpo);
    expect(rodou).toBe(true);
    expect(r.status).toBe(200);
    expect(r.body.data.taskState).toBe("COMPLETED");
    const runs = await naoContaComoAtual(g.versionId, g.caseId, analisado);
    expect(runs.map((x) => [x.state, x.reviewFingerprint])).toEqual([["COMPLETED", analisado]]);
  }, 120_000);

  it("aceite de proposta EXISTENTE depois da entrega, antes de refazer as verificações (o contexto não muda): vale a impressão da ENTREGA", async () => {
    // setAcceptedProposal grava o aceite e SÓ DEPOIS refaz a determinística: nessa janela o contexto do
    // modelo é idêntico (o aceite não está nele), mas a impressão digital atual já é outra.
    let propostaId = "";
    const { g, t, corpo } = await finalReservada([], async (v) => {
      const x = await asOwner(A, () => addSource(v.caseId, { type: "PROPOSAL", label: "Proposta ainda não aceita", text: "Proposta comercial em análise pela equipe." } as any, PESSOA() as any));
      expect(x.ok).toBe(true);
      propostaId = (x as { sourceId: string }).sourceId;
    });
    const analisado = await asOwner(A, () => reviewFingerprint(g.versionId));
    await semEscopo(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { acceptedProposalSourceId: propostaId } }));
    const r = await entregar(t.id, corpo);
    expect(r.status).toBe(200);
    expect(r.body.data.taskState).toBe("COMPLETED"); // o contexto confere: o modelo viu exatamente isto
    const runs = await naoContaComoAtual(g.versionId, g.caseId, analisado);
    expect(runs.map((x) => [x.state, x.reviewFingerprint])).toEqual([["COMPLETED", analisado]]);
  }, 120_000);

  it("fonte nova DEPOIS de uma revisão final atual: o documento sai de pronto e volta para revisão", async () => {
    const { g, t, corpo } = await finalReservada();
    expect((await entregar(t.id, corpo)).status).toBe(200);
    const antes = await semEscopo(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }));
    expect(antes.documentState).toBe("READY_FOR_APPROVAL"); // controle: revisão atual, sem bloqueios
    const analisado = await asOwner(A, () => reviewFingerprint(g.versionId));
    await novaProposta(g.caseId, "Proposta depois da revisão final"); // a determinística roda de novo e recalcula o estado
    await naoContaComoAtual(g.versionId, g.caseId, analisado);
  }, 120_000);
});

/** Mesmo JSON com as chaves em ordem inversa (em todos os níveis). */
const invertido = (x: unknown): unknown =>
  Array.isArray(x) ? x.map(invertido) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x as object).reverse().map(([k, v]) => [k, invertido(v)])) : x;

describe("identidade do resultado: mesmos ids com conteúdo diferente é conflito", () => {
  it("depois de COMPLETED: mesmo resultado (chaves em outra ordem) → 200 duplicate; summary ou usage diferente → 409; o aceito fica", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_8")]);
    expect((await entregar(t.id, corpo)).status).toBe(200);
    const custo = (await estado(t.id, g.versionId, g.caseId)).runs[0].costMicros;
    const mesmo = await entregar(t.id, invertido(corpo));
    expect(mesmo.status).toBe(200);
    expect(mesmo.body.data).toMatchObject({ taskState: "COMPLETED", duplicate: true });
    for (const divergente of [
      { ...corpo, output: { ...corpo.output, summary: "OUTRO conteúdo entregue com os mesmos ids" } },
      { ...corpo, usage: { ...corpo.usage, output_tokens: corpo.usage.output_tokens + 1 } },
    ]) {
      const r = await entregar(t.id, divergente);
      expect(r.status).toBe(409);
      expect(r.body.error.code).toBe("result_conflict");
      expect(r.body.data?.duplicate).toBeUndefined();
    }
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.runs).toHaveLength(1);
    expect(e.achados).toBe(1);
    expect(e.runs[0].costMicros).toBe(custo);
    expect((e.task.result as any).summary).toBe(corpo.output.summary);
    expect(e.task.usage).toEqual(corpo.usage);
    expect(await semEscopo(async () => prisma.auditLog.count({ where: { entityId: t.id, field: "state", newValue: "COMPLETED" } }))).toBe(1);
  }, 120_000);

  it("divergente DURANTE o recebimento (antes da conclusão): 409 sem sobrescrever o guardado; o primeiro conclui", async () => {
    const { g, t, corpo } = await finalReservada();
    const divergente = { ...corpo, output: { ...corpo.output, summary: "Divergente durante o processamento" } };
    let durante: Awaited<ReturnType<typeof entregar>> | null = null;
    let guardadoDurante: unknown = null;
    falha.depoisDaValidacao = async () => {
      durante = await entregar(t.id, divergente); // mesma reserva, tarefa ainda LEASED com o recebimento guardado
      guardadoDurante = resultadoRecebido((await estado(t.id, g.versionId, g.caseId)).task.result);
    };
    const r = await entregar(t.id, corpo);
    expect(durante!.status).toBe(409);
    expect(durante!.body.error.code).toBe("result_conflict");
    expect(guardadoDurante).toMatchObject({ responseId: corpo.responseId, output: { summary: corpo.output.summary } });
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ taskState: "COMPLETED" });
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.runs).toHaveLength(1);
    expect(e.runs[0].summary).toBe(corpo.output.summary);
    // Encerrada: guarda só a marca do aceito, não a saída bruta recebida.
    expect(resultadoRecebido(e.task.result)).toBeNull();
    expect((e.task.result as any).registrado).toMatchObject({ responseId: corpo.responseId, contextHash: corpo.contextHash });
  }, 120_000);

  it("entregas CONCORRENTES divergentes (banco lento): uma conclui, a outra 409; nada é substituído nem duplicado", async () => {
    const { g, t, corpo } = await finalReservada([achado("REDACAO_9")]);
    const divergente = { ...corpo, output: { ...corpo.output, summary: "Concorrente divergente" } };
    proxy.definirAtraso(150);
    const [a, b] = await Promise.all([entregar(t.id, corpo), entregar(t.id, divergente)]);
    proxy.definirAtraso(0);
    const status = [a.status, b.status].sort();
    expect(status).toEqual([200, 409]);
    const venceu = a.status === 200 ? corpo : divergente;
    const perdeu = a.status === 200 ? b : a;
    expect(perdeu.body.error.code).toBe("result_conflict");
    expect((a.status === 200 ? a : b).body.data.duplicate).toBeUndefined();
    const e = await estado(t.id, g.versionId, g.caseId);
    expect(e.task.state).toBe("COMPLETED");
    expect(e.runs).toHaveLength(1);
    expect(e.runs[0].summary).toBe(venceu.output.summary);
    expect((e.task.result as any).summary).toBe(venceu.output.summary);
    expect(e.achados).toBe(1);
    expect(await semEscopo(async () => prisma.auditLog.count({ where: { entityId: t.id, field: "state", newValue: "COMPLETED" } }))).toBe(1);
  }, 300_000);
});
