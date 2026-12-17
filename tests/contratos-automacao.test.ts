// Fila e pipeline dos REVISORES de IA: só existem no fluxo LEGADO (contract-review/policy). As versões daqui
// são do importada de edição externa de modelos (support/contracts: versaoLegada).
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "crypto";
import { readFileSync } from "fs";
import { join } from "path";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersaoLegada as gerarVersao, limparArquivos } from "./support/contracts";
import type { Principal } from "@/lib/auth/owner-scope";

/**
 * ETAPA 2 — FILA, API E AUDITORIA DA AUTOMAÇÃO DE CONTRATOS.
 * Route Handlers reais, tokens reais de conta de serviço, banco de testes
 * local. Provedores só por adaptadores SIMULADOS (nada de Google, Clicksign
 * ou OpenAI). Os nós Code dos workflows n8n rodam contra as respostas reais.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { criarIntegracao } from "@/lib/services/service-accounts";
import { parseApiScopes } from "@/lib/api/scopes";
import { setOperationAdapterForTests, type OperationOutcome } from "@/lib/contract-automation/adapters";
import { claimSpecificTask, enqueueTasks, AUTOMATION_FLAG } from "@/lib/contract-automation/engine";
import { receiveProviderEvent } from "@/lib/contract-automation/inbox";
import { resolveReconciliation, retryAttentionTask } from "@/lib/contract-automation/attention";
import { runDeterministicReview } from "@/lib/contract-review/runs";
import { putFile } from "@/lib/storage";
import { createHash } from "crypto";
import * as tickRoute from "@/app/api/v1/contract-automation/tick/route";
import * as claimRoute from "@/app/api/v1/contract-automation/tasks/claim/route";
import * as contextRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-context/route";
import * as resultRoute from "@/app/api/v1/contract-automation/tasks/[id]/ai-result/route";
import * as executeRoute from "@/app/api/v1/contract-automation/tasks/[id]/execute/route";

let A: TestOwner;
let B: TestOwner;
const tokens = { agenda: "", ia: "", ops: "", outroDono: "" };
let template: any;

const admin = (o: TestOwner): Principal => ({
  kind: "user", origin: "UI",
  user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null },
});
async function credencial(o: TestOwner, scopes: string[]) {
  const r = await criarIntegracao({ ownerId: o.id, principal: admin(o) }, { name: `n8n-${randomUUID().slice(0, 6)}`, scopes, expiresInDays: null });
  if (!r.ok) throw new Error(r.error);
  return r.token;
}

type H = (req: Request, route?: any) => Promise<Response>;
async function post(h: H, path: string, body: unknown, o: { token: string; key?: string; id?: string; headers?: Record<string, string> }) {
  const res = await h(
    new Request(`https://teste.local/api/v1/contract-automation${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${o.token}`, "content-type": "application/json",
        "idempotency-key": o.key ?? `k-${randomUUID()}`, "x-b2c-source": "n8n-contracts", ...(o.headers ?? {}),
      },
      body: JSON.stringify(body),
    }),
    o.id ? { params: { id: o.id } } : undefined
  );
  return { status: res.status, body: (await res.json()) as any };
}
const tick = (token = tokens.agenda) => post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: `e-${randomUUID()}` }, { token });
const claim = (channel: "AI" | "OPERATION", key?: string, token?: string, executionId = `e-${randomUUID()}`) =>
  post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel, executionId, leaseSeconds: 600 }, { token: token ?? (channel === "AI" ? tokens.ia : tokens.ops), key });
const context = (id: string, leaseToken: string, token = tokens.ia) =>
  post(contextRoute.POST, `/tasks/${id}/ai-context`, { protocolVersion: "1", leaseToken }, { token, id });
const result = (id: string, body: unknown, token = tokens.ia) => post(resultRoute.POST, `/tasks/${id}/ai-result`, body, { token, id });
const execute = (id: string, leaseToken: string, token = tokens.ops) =>
  post(executeRoute.POST, `/tasks/${id}/execute`, { protocolVersion: "1", leaseToken }, { token, id });

// ---------------------------------------------------------------------------
// Nós Code dos workflows (executados como o n8n executaria)
// ---------------------------------------------------------------------------
const wf = (f: string) => JSON.parse(readFileSync(join(process.cwd(), "integrations/n8n/contracts", f), "utf8"));
const W_IA = wf("02-agentes.json");
const W_OP = wf("03-operacoes.json");
const W_AG = wf("01-agenda.json");
function node(w: any, nome: string, input: unknown, refs: Record<string, unknown> = {}) {
  const code = w.nodes.find((n: any) => n.name === nome).parameters.jsCode;
  return new Function("$input", "$", code)({ first: () => ({ json: input }) }, (n: string) => ({ first: () => ({ json: refs[n] }) }));
}

/** Saída de agente válida (cita literalmente a versão). */
async function saidaValida(kind: string, versionId: string, extras: Partial<Record<string, unknown>> = {}) {
  const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId } }));
  const vars = v.filledVariables as Record<string, string>;
  const quote = `Valor total: ${vars["Valor total"]}`;
  return {
    agent: kind, baseVersionId: versionId, summary: "Revisão sem divergências relevantes.",
    sourcesUsed: [{ sourceId: versionId, location: "Valor total", quote }],
    extractedFields: [],
    findings: [{
      code: "TOTAL_OK", severity: "INFO", findingType: "verifiable_error", category: "commercial", target: "Valor total", description: "Total coerente com a ficha.",
      evidence: [{ sourceId: versionId, location: "Valor total", quote }], impactB2C: "nenhum", impactClient: "nenhum",
      currentText: null, suggestedText: null, requiresHumanDecision: false,
    }],
    changes: [], questions: [], limitations: [], readyForHumanReview: true,
    ...extras,
  };
}

/** Ciclo completo de uma tarefa de IA passando pelos nós do workflow 02. */
async function cicloIa(output: (task: any) => Promise<unknown>, openaiStatus = 200) {
  const c = await claim("AI");
  expect(c.status).toBe(200);
  const nodeTask = node(W_IA, "Validar tarefa IA", c.body);
  if (nodeTask.length === 0) return null;
  const task = nodeTask[0].json;
  const ctx = await context(task.id, task.leaseToken);
  expect(ctx.status).toBe(200);
  const validado = node(W_IA, "Validar contexto e modelo", ctx.body)[0].json;
  const out = await output(task);
  const openai = { statusCode: openaiStatus, body: { id: `resp_${randomUUID()}`, status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: JSON.stringify(out) }] }], usage: { input_tokens: 10, output_tokens: 20 } } };
  const corpo = node(W_IA, "Interpretar resposta sem aprovar", openai, { "Validar tarefa IA": task, "Validar contexto e modelo": validado })[0].json;
  const r = await result(task.id, corpo);
  return { task, ctx, validado, corpo, r };
}

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  tokens.agenda = await credencial(A, ["contract_automation.tick"]);
  tokens.ia = await credencial(A, ["contract_automation.claim_ai", "contract_automation.ai_context", "contract_automation.ai_result"]);
  tokens.ops = await credencial(A, ["contract_automation.claim_operation", "contract_automation.execute_operation"]);
  tokens.outroDono = await credencial(B, ["contract_automation.tick", "contract_automation.claim_ai", "contract_automation.ai_context", "contract_automation.ai_result"]);
  // Automação LIGADA só para A (padrão é desligada).
  await runWithoutScope(async () => {
    const ws = await prisma.workspace.create({ data: { name: "WS teste automação", ownerId: A.id } });
    await prisma.featureFlag.create({ data: { workspaceId: ws.id, key: AUTOMATION_FLAG, enabled: true } });
  });
  template = await criarModelo(A);
});

afterAll(async () => {
  await runWithoutScope(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId: A.id } });
    if (ws) {
      await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
      await prisma.workspace.delete({ where: { id: ws.id } });
    }
  });
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

/** Esvazia a fila de A entre cenários (tarefas não concluídas viram CANCELED). */
async function esvaziarFila() {
  await runWithoutScope(async () =>
    prisma.contractAutomationTask.updateMany({
      where: { ownerId: A.id, state: { in: ["PENDING", "RETRY_SCHEDULED", "LEASED"] } },
      data: { state: "CANCELED", leaseTokenHash: null, leaseExpiresAt: null },
    })
  );
}

describe("tick e pipeline", () => {
  it("versão nova + automação ligada → revisores enfileirados uma vez; dossiê em revisão", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    const t1 = await tick();
    expect(t1.status).toBe(200);
    expect(node(W_AG, "Resumo sem dados pessoais", t1.body)[0].json).toEqual({ enqueued: 2, recovered: 0, pausedConnections: 0 });
    const t2 = await tick();
    expect(t2.body.data.enqueued).toBe(0); // idempotente
    const kase = await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: v.caseId } }));
    expect(kase.documentState).toBe("IN_REVIEW");
  });

  it("automação desligada (padrão) → nada é enfileirado para o dono", async () => {
    const r = await tick(tokens.outroDono);
    expect(r.body.data).toMatchObject({ enqueued: 0, automationEnabled: false });
  });

  it("pipeline completo pelos nós do workflow: revisores → final → READY_FOR_APPROVAL (nunca APPROVED)", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    // Etapa 5: sem PDF a revisão humana não começa. PDF de teste registrado + regras rodadas.
    const pdf = Buffer.from("%PDF-1.4\n% pdf de teste\n");
    const caminho = `contract-render/${A.id}/${v.versionId}/teste.pdf`;
    await putFile(caminho, pdf, "application/pdf");
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: v.versionId }, data: { pdfPath: caminho, pdfHash: createHash("sha256").update(pdf).digest("hex") } }));
    await asOwner(A, () => runDeterministicReview(v.versionId, { id: A.id, label: A.email, origin: "UI" }));
    await tick();
    for (let i = 0; i < 2; i++) {
      const c = await cicloIa((t) => saidaValida(t.kind, v.versionId));
      expect(c!.r.status).toBe(200);
      expect(node(W_IA, "Resumo da tarefa IA", c!.r.body)[0].json.taskState).toBe("COMPLETED");
      // O contexto entregue passou nas travas do workflow.
      expect(c!.validado.request.store).toBe(false);
      expect(c!.ctx.body.data.request.text.format.schema.type).toBe("object");
    }
    const final = await cicloIa((t) => saidaValida(t.kind, v.versionId));
    expect(final!.task.kind).toBe("final_reviewer");
    expect(final!.r.body.data).toMatchObject({ taskState: "COMPLETED", nextStep: "human_review" });
    const kase = await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: v.caseId } }));
    expect(kase.documentState).toBe("READY_FOR_APPROVAL");
    expect(kase.signatureState).toBe("NOT_SENT");
  });

  it("contexto: modelo permitido, sem ferramentas, dados pessoais mascarados", async () => {
    await esvaziarFila();
    await gerarVersao(A, template);
    await tick();
    const c = await claim("AI");
    const t = c.body.data.task;
    const ctx = await context(t.id, t.leaseToken);
    const req = ctx.body.data.request;
    expect(["gpt-6.1-sol", "gpt-6-astra"]).toContain(req.model);
    expect(req.tools).toBeUndefined();
    expect(req.store).toBe(false);
    const texto = JSON.stringify(req);
    expect(texto).not.toMatch(/11\.222\.333\/0001-81|11222333000181|529\.982\.247-25|52998224725|contato@teste\.local/);
    expect(texto).toMatch(/\[CNPJ\]/);
  });
});

describe("reserva: concorrência, repetição e fencing", () => {
  it("cinco workers simultâneos, duas tarefas: cada tarefa sai para UM worker só", async () => {
    await esvaziarFila();
    await gerarVersao(A, template);
    await tick(); // 2 tarefas de IA
    const rs = await Promise.all(Array.from({ length: 5 }, () => claim("AI")));
    const ids = rs.map((r) => r.body.data.task?.id).filter(Boolean);
    expect(ids).toHaveLength(2);
    expect(new Set(ids).size).toBe(2);
  });

  it("claim repetido com a MESMA chave devolve a mesma reserva — mesmo após o TTL HTTP", async () => {
    await esvaziarFila();
    await gerarVersao(A, template);
    await tick();
    const exec = `e-${randomUUID()}`;
    const key = `contracts-claim-ai-wf-${exec}`;
    const a = await claim("AI", key, undefined, exec);
    const b = await claim("AI", key, undefined, exec);
    expect(b.body.data.task.id).toBe(a.body.data.task.id);
    expect(b.body.data.task.leaseToken).toBe(a.body.data.task.leaseToken);
    // Sem a chave HTTP (TTL vencido): o registro durável do claim segura.
    await runWithoutScope(async () => prisma.apiIdempotencyKey.deleteMany({ where: { key } }));
    const c = await claim("AI", key, undefined, exec);
    expect(c.body.data.task.id).toBe(a.body.data.task.id);
    // Mesma chave com outro corpo: recusado, nunca uma segunda reserva.
    expect((await claim("AI", key, undefined, "outra-execucao")).status).toBe(422);
    const outra = await claim("AI");
    expect(outra.body.data.task.id).not.toBe(a.body.data.task.id); // a outra tarefa, não a mesma
    const vazia = await claim("AI");
    expect(vazia.body.data.task).toBeNull();
  });

  it("lease vencido e reassumido: o worker antigo não conclui", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    await tick();
    const velho = (await claim("AI")).body.data.task;
    const ctxVelho = await context(velho.id, velho.leaseToken);
    // O tempo passa: lease vence DEPOIS do contexto entregue — a chamada pode ter sido feita
    // (e cobrada). Etapa 5: resultado desconhecido não é repetido sozinho; uma pessoa decide.
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: velho.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } }));
    expect((await tick()).body.data.recovered).toBeGreaterThanOrEqual(1);
    const ambigua = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: velho.id } }));
    expect(ambigua).toMatchObject({ state: "NEEDS_ATTENTION", failureClass: "AMBIGUOUS", failureCode: "AI_RESULT_UNKNOWN" });
    const semResultado = await runWithoutScope(async () => prisma.contractReviewRun.findFirst({ where: { taskId: velho.id } }));
    expect(semResultado).toMatchObject({ state: "FAILED", failureCodes: ["AI_RESULT_UNKNOWN"] });
    expect(await asOwner(A, () => retryAttentionTask(velho.id, { label: A.email, origin: "UI", actorId: A.id }))).toEqual({ ok: true });
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: velho.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
    // Outra tarefa ainda pendente pode sair primeiro; pega até achar a mesma.
    let novo: any = null;
    for (let i = 0; i < 3 && (!novo || novo.id !== velho.id); i++) novo = (await claim("AI")).body.data.task;
    expect(novo.id).toBe(velho.id);
    expect(novo.attempt).toBe(2);
    expect(novo.leaseToken).not.toBe(velho.leaseToken);
    const tardio = await result(velho.id, {
      leaseToken: velho.leaseToken, contextHash: ctxVelho.body.data.contextHash, responseId: null,
      providerStatus: "completed", output: await saidaValida(velho.kind, v.versionId), usage: null, failureCode: null,
    });
    expect(tardio.status).toBe(409);
    expect(tardio.body.error.code).toBe("lease_conflict");
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: velho.id } }));
    expect(t.state).toBe("LEASED"); // intocada pelo worker antigo
  });

  it("resultado duplicado (mesma chave ou repetição) não conclui duas vezes", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    await tick();
    const c = await cicloIa((t) => saidaValida(t.kind, v.versionId));
    expect(c!.r.body.data.taskState).toBe("COMPLETED");
    // Reentrega do MESMO resultado (21/10/2026): idempotente — 200 com o estado gravado, sem concluir de novo.
    const outra = await result(c!.task.id, c!.corpo);
    expect(outra.status).toBe(200);
    expect(outra.body.data).toMatchObject({ taskState: "COMPLETED", duplicate: true });
    // Resultado DIFERENTE para a tarefa já concluída: recusado (lease já liberado).
    const diferente = await result(c!.task.id, { ...c!.corpo, responseId: `resp_${randomUUID()}` });
    expect(diferente.status).toBe(409);
    const auditorias = await runWithoutScope(async () =>
      prisma.auditLog.count({ where: { entity: "ContractAutomationTask", entityId: c!.task.id, newValue: "COMPLETED" } })
    );
    expect(auditorias).toBe(1);
  });
});

describe("versão obsoleta e saída inválida", () => {
  it("resultado de versão substituída: 409 stale_version, tarefa STALE, versão nova intocada", async () => {
    await esvaziarFila();
    const v1 = await gerarVersao(A, template);
    await tick();
    const t = (await claim("AI")).body.data.task;
    const ctx = await context(t.id, t.leaseToken);
    const v2 = await gerarVersao(A, template, v1.caseId); // edição: v1 vira SUPERSEDED
    const r = await result(t.id, {
      leaseToken: t.leaseToken, contextHash: ctx.body.data.contextHash, responseId: "resp_x",
      providerStatus: "completed", output: await saidaValida(t.kind, v1.versionId), usage: { total_tokens: 30 }, failureCode: null,
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("stale_version");
    const [tarefa, versao2] = await runWithoutScope(async () => [
      await prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }),
      await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: v2.versionId } }),
    ] as const);
    expect(tarefa.state).toBe("STALE");
    expect(tarefa.usage).toEqual({ total_tokens: 30 }); // custo registrado
    expect(versao2.status).toBe("DRAFT");
    // A outra tarefa pendente de v1 também é encerrada pela agenda.
    await tick();
    const pendentesV1 = await runWithoutScope(async () =>
      prisma.contractAutomationTask.count({ where: { versionId: v1.versionId, state: { in: ["PENDING", "RETRY_SCHEDULED"] } } })
    );
    expect(pendentesV1).toBe(0);
  });

  it("citação inventada é recusada (nova tentativa limitada), recusa do modelo vai para atenção", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    await tick();
    const ruim = await cicloIa(async (t) => ({
      ...(await saidaValida(t.kind, v.versionId)),
      sourcesUsed: [{ sourceId: v.versionId, location: "x", quote: "o cliente aceitou multa de 90%" }],
    }));
    expect(ruim!.r.body.data.taskState).toBe("RETRY_SCHEDULED");
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: ruim!.task.id } }));
    expect(t.failureCode).toBe("QUOTE_NOT_VERIFIABLE");
    expect(JSON.stringify(t.result)).not.toMatch(/multa/); // só códigos guardados

    const c = await claim("AI");
    const tk = c.body.data.task;
    const ctx = await context(tk.id, tk.leaseToken);
    const recusa = await result(tk.id, { leaseToken: tk.leaseToken, contextHash: ctx.body.data.contextHash, responseId: null, providerStatus: "refused", output: null, usage: null, failureCode: "MODEL_REFUSAL" });
    expect(recusa.body.data.taskState).toBe("NEEDS_ATTENTION");
  });

  it("perfil revisor não pode propor alteração nem aprovar", async () => {
    await esvaziarFila();
    const v = await gerarVersao(A, template);
    await tick();
    const r = await cicloIa(async (t) => ({
      ...(await saidaValida(t.kind, v.versionId)),
      changes: [{ targetType: "FIELD", targetId: "terms.totalCents", operation: "replace", beforeValue: "390000", afterValue: "1", reason: "x", sourceIds: [], materialImpact: "price" }],
    }));
    expect(r!.r.body.data.taskState).not.toBe("COMPLETED");
    const kase = await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: v.caseId } }));
    expect(kase.documentState).not.toBe("APPROVED");
  });
});

describe("execute: provedores simulados, efeito externo e conciliação", () => {
  async function operacao(kind: string, caseId: string | null = null) {
    await esvaziarFila();
    await asOwner(A, async () =>
      enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind, caseId, versionId: null, businessKey: `${kind}:${randomUUID()}` }])
    );
    const t = (await claim("OPERATION")).body.data.task;
    expect(node(W_OP, "Validar operação permitida", { success: true, data: { task: t } })[0].json.kind).toBe(kind);
    return t;
  }

  it("duas requisições com a mesma reserva não executam o adaptador duas vezes", async () => {
    let started!: () => void;
    let release!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    let calls = 0;
    setOperationAdapterForTests("document_render_submit", { implemented: true, selfReconciling: true, run: async () => { calls++; started(); await barrier; return { type: "SUCCEEDED" }; } });
    try {
      const t = await operacao("document_render_submit");
      const first = execute(t.id, t.leaseToken);
      try {
        await entered;
        const second = await execute(t.id, t.leaseToken);
        expect(second.status).toBe(409);
        expect(calls).toBe(1);
      } finally { release(); }
      expect((await first).body.data.taskState).toBe("COMPLETED");
      expect(calls).toBe(1);
    } finally { release?.(); setOperationAdapterForTests("document_render_submit", null); }
  });

  it("operação ainda não implementada: NEEDS_ATTENTION explícito, nunca sucesso", async () => {
    // Etapa 8: todos os kinds do catálogo têm adaptador; a garantia continua para um adaptador não implementado.
    setOperationAdapterForTests("legal_research", { implemented: false, run: async () => ({ type: "SUCCEEDED" }) });
    try {
      const t = await operacao("legal_research");
      const r = await execute(t.id, t.leaseToken);
      expect(node(W_OP, "Resumo da operação", r.body)[0].json.taskState).toBe("NEEDS_ATTENTION");
      const tt = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }));
      expect(tt.failureCode).toBe("OPERATION_NOT_IMPLEMENTED:legal_research");
    } finally {
      setOperationAdapterForTests("legal_research", null);
    }
  });

  it("finance_link_schedule (Etapa 8, integração LIGADA) só prepara a proposta: sem versão assinada, falha de dados explícita e nada no financeiro", async () => {
    process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED = "true";
    try {
      const t = await operacao("finance_link_schedule");
      const r = await execute(t.id, t.leaseToken);
      expect(["NEEDS_ATTENTION", "RETRY_SCHEDULED", "COMPLETED"]).toContain(node(W_OP, "Resumo da operação", r.body)[0].json.taskState);
      expect(await runWithoutScope(async () => prisma.contractFinancialReconciliation.count({ where: { state: "CONFIRMED", caseId: t.caseId ?? "" } }))).toBe(0);
    } finally {
      delete process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED;
    }
  });

  it("finance_link_schedule com a integração ADIADA (padrão): fica adormecida fora da fila do n8n; executada por id, encerra sem chamar o adaptador", async () => {
    let chamadas = 0;
    setOperationAdapterForTests("finance_link_schedule", { implemented: true, selfReconciling: true, run: async () => { chamadas++; return { type: "SUCCEEDED" }; } });
    try {
      await esvaziarFila();
      const businessKey = `finance_link_schedule:${randomUUID()}`;
      await asOwner(A, async () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind: "finance_link_schedule", caseId: null, versionId: null, businessKey }]));
      const t = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { ownerId: A.id, businessKey } }));
      expect((await claim("OPERATION")).body.data.task).toBeNull(); // o n8n não a recebe
      expect(await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }))).toMatchObject({ state: "PENDING", attempt: 0 }); // intacta
      // Caminho por id (botão/agenda): a execução encerra sem efeito e sem repetição.
      const c = await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `e-${randomUUID()}` }));
      const r = await execute(c!.id, c!.leaseToken);
      expect(r.status).toBe(200);
      expect(r.body.data.taskState).toBe("CANCELED");
      expect(chamadas).toBe(0);
      // Ligada de novo: uma adormecida volta para a fila normalmente.
      process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED = "true";
      const outra = `finance_link_schedule:${randomUUID()}`;
      await asOwner(A, async () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind: "finance_link_schedule", caseId: null, versionId: null, businessKey: outra }]));
      expect((await claim("OPERATION")).body.data.task?.kind).toBe("finance_link_schedule");
    } finally {
      delete process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED;
      setOperationAdapterForTests("finance_link_schedule", null);
    }
  });

  it("Clicksign exige autorização humana: o adaptador nem é chamado", async () => {
    let chamadas = 0;
    setOperationAdapterForTests("clicksign_create_envelope", { implemented: true, run: async () => { chamadas++; return { type: "SUCCEEDED" }; } });
    try {
      const t = await operacao("clicksign_create_envelope");
      const r = await execute(t.id, t.leaseToken);
      expect(r.body.data.taskState).toBe("NEEDS_ATTENTION");
      expect(chamadas).toBe(0);
    } finally {
      setOperationAdapterForTests("clicksign_create_envelope", null);
    }
  });

  it("timeout ambíguo → NEEDS_RECONCILIATION sem repetição; conciliação humana libera nova tentativa", async () => {
    let chamadas = 0;
    let saida: OperationOutcome = { type: "AMBIGUOUS", code: "PROVIDER_TIMEOUT" };
    setOperationAdapterForTests("drive_archive_artifact", { implemented: true, run: async () => { chamadas++; return saida; } });
    // Drive LIGADO explicitamente (drive-policy, 25/10/2026): desligado, a tarefa fica adormecida e nem é reservada.
    process.env.CONTRACT_DRIVE_ARCHIVE_ENABLED = "true";
    try {
      const t = await operacao("drive_archive_artifact");
      expect((await execute(t.id, t.leaseToken)).body.data.taskState).toBe("NEEDS_RECONCILIATION");
      expect((await claim("OPERATION")).body.data.task).toBeNull(); // não volta sozinha para a fila
      expect(chamadas).toBe(1);
      const op = await runWithoutScope(async () => prisma.contractProviderOperation.findFirstOrThrow({ where: { taskId: t.id } }));
      expect(op.state).toBe("UNKNOWN");
      // Pessoa confere no provedor: não aconteceu → nova tentativa autorizada.
      const r = await asOwner(A, async () =>
        resolveReconciliation(
          t.id,
          { outcome: "DID_NOT_HAPPEN", reference: "drive:sem-arquivo", note: "Conferido na pasta: o arquivo não foi criado." },
          { label: "gestor@b2c.local", origin: "UI", actorId: A.id }
        )
      );
      expect(r.ok).toBe(true);
      saida = { type: "SUCCEEDED", externalId: "drive-file-1" };
      const t2 = (await claim("OPERATION")).body.data.task;
      expect(t2.id).toBe(t.id);
      expect((await execute(t2.id, t2.leaseToken)).body.data.taskState).toBe("COMPLETED");
      expect(chamadas).toBe(2);
    } finally {
      setOperationAdapterForTests("drive_archive_artifact", null);
      delete process.env.CONTRACT_DRIVE_ARCHIVE_ENABLED;
    }
  });

  it("lease vence durante a chamada: efeito gravado, worker recebe 409, reassumida conclui SEM repetir o efeito", async () => {
    process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED = "true"; // usa o kind financeiro como operação genérica
    let chamadas = 0;
    let taskId = "";
    setOperationAdapterForTests("finance_link_schedule", {
      implemented: true,
      run: async () => {
        chamadas++;
        await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: taskId }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } }));
        return { type: "SUCCEEDED", externalId: "link-1" };
      },
    });
    try {
      const t = await operacao("finance_link_schedule");
      taskId = t.id;
      const r = await execute(t.id, t.leaseToken);
      expect(r.status).toBe(409);
      await tick();
      await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
      const t2 = (await claim("OPERATION")).body.data.task;
      expect((await execute(t2.id, t2.leaseToken)).body.data.taskState).toBe("COMPLETED");
      expect(chamadas).toBe(1);
    } finally {
      setOperationAdapterForTests("finance_link_schedule", null);
      delete process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED;
    }
  });

  it("WAITING_EXTERNAL + callback: duplicado não conclui de novo nem cria versão; versão errada é ignorada", async () => {
    setOperationAdapterForTests("document_render_submit", { implemented: true, run: async () => ({ type: "WAITING_EXTERNAL", externalRef: "render-job-1" }) });
    try {
      const v = await gerarVersao(A, template);
      await esvaziarFila();
      await asOwner(A, async () =>
        enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind: "document_render_submit", caseId: v.caseId, versionId: v.versionId, businessKey: `render:${v.versionId}` }])
      );
      const t = (await claim("OPERATION")).body.data.task;
      expect((await execute(t.id, t.leaseToken)).body.data.taskState).toBe("WAITING_EXTERNAL");
      const versoesAntes = await runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }));
      const ator = { label: "sistema:webhook-teste", origin: "API" as const };
      const evento = { ownerId: A.id, provider: "renderer", environment: "test" as const, eventType: "render.completed", taskId: t.id, payload: { job: "render-job-1" } };
      const errado = await asOwner(A, async () => receiveProviderEvent({ ...evento, externalEventId: `ev-${randomUUID()}`, versionId: "outra-versao" }, ator));
      expect(errado).toMatchObject({ state: "IGNORED", reason: "VERSION_MISMATCH" });
      const id = `ev-${randomUUID()}`;
      const r1 = await asOwner(A, async () => receiveProviderEvent({ ...evento, externalEventId: id, versionId: v.versionId }, ator));
      const r2 = await asOwner(A, async () => receiveProviderEvent({ ...evento, externalEventId: id, versionId: v.versionId }, ator));
      expect(r1).toMatchObject({ duplicate: false, state: "PROCESSED" });
      expect(r2.duplicate).toBe(true);
      const versoesDepois = await runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }));
      expect(versoesDepois).toBe(versoesAntes);
      const conclusoes = await runWithoutScope(async () =>
        prisma.auditLog.count({ where: { entity: "ContractAutomationTask", entityId: t.id, newValue: "COMPLETED" } })
      );
      expect(conclusoes).toBe(1);
    } finally {
      setOperationAdapterForTests("document_render_submit", null);
    }
  });
});

describe("segurança: scopes, dono, entrada e auditoria", () => {
  it("credencial de IA não executa operação; de operação não reserva IA; agenda não reserva nada", async () => {
    expect((await claim("OPERATION", undefined, tokens.ia)).status).toBe(403);
    expect((await claim("AI", undefined, tokens.ops)).status).toBe(403);
    expect((await claim("AI", undefined, tokens.agenda)).status).toBe(403);
    expect((await execute("qualquer", "x".repeat(20), tokens.ia)).status).toBe(403);
  });

  it("automação não age em nome de pessoa nem recebe scope de aprovação/envio", async () => {
    const r = await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e1" }, { token: tokens.agenda, headers: { "x-b2c-identity": "qualquer" } });
    expect(r.status).toBe(403);
    for (const s of ["contracts.approve", "contracts.send", "contract_automation.approve"]) {
      expect(parseApiScopes([s]).ok).toBe(false);
    }
  });

  it("nenhum endpoint aceita URL, ferramenta, SQL ou ownerId no corpo", async () => {
    const extras = [{ url: "https://evil.example" }, { tools: [{}] }, { sql: "DROP TABLE x" }, { ownerId: B.id }, { kind: "send_contract" }];
    for (const e of extras) {
      expect((await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e1", ...e }, { token: tokens.agenda })).status).toBe(400);
      expect((await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: "e1", leaseSeconds: 600, ...e }, { token: tokens.ia })).status).toBe(400);
      expect((await post(executeRoute.POST, "/tasks/t1/execute", { protocolVersion: "1", leaseToken: "x".repeat(20), ...e }, { token: tokens.ops, id: "t1" })).status).toBe(400);
    }
    expect((await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "2", channel: "AI", executionId: "e1", leaseSeconds: 600 }, { token: tokens.ia })).status).toBe(400);
    expect((await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "AI", executionId: "e1", leaseSeconds: 86400 }, { token: tokens.ia })).status).toBe(400);
  });

  it("isolamento: outro dono não reserva nem lê a tarefa de A", async () => {
    await esvaziarFila();
    await gerarVersao(A, template);
    await tick();
    expect((await claim("AI", undefined, tokens.outroDono)).body.data.task).toBeNull();
    const t = (await claim("AI")).body.data.task;
    const r = await context(t.id, t.leaseToken, tokens.outroDono);
    expect(r.status).toBe(404);
  });

  it("trilha e auditoria sem token de lease, documento ou dados pessoais", async () => {
    const atividades = await runWithoutScope(async () =>
      prisma.apiActivity.findMany({ where: { ownerId: A.id, action: { startsWith: "contract_automation" } } })
    );
    expect(atividades.length).toBeGreaterThan(0);
    expect(atividades.every((a) => a.source === "N8N")).toBe(true);
    const texto = JSON.stringify(atividades.map((a) => a.metadata));
    expect(texto).not.toMatch(/lt_[A-Za-z0-9_-]{20,}|11222333000181|52998224725|Ótica Teste LTDA|Maria Teste/);
    const auditoria = await runWithoutScope(async () =>
      prisma.auditLog.findMany({ where: { entity: "ContractAutomationTask" }, select: { oldValue: true, newValue: true, reason: true, actorEmail: true } })
    );
    expect(JSON.stringify(auditoria)).not.toMatch(/lt_[A-Za-z0-9_-]{20,}|11222333000181|52998224725|Maria Teste/);
  });
});
