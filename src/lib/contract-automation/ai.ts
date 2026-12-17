import type { ContractAutomationTask } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { ApiError } from "@/lib/api/auth";
import { hashDoPedido } from "@/lib/api/idempotency";
import { AGENT_OUTPUT_SCHEMA, AGENT_PROMPTS } from "./agent-assets.generated";
import {
  modelFor,
  PROMPT_VERSION,
  type AiKind,
} from "./catalog";
import {
  afterAiCompleted,
  failureTransition,
  finishLeased,
  isVersionCurrent,
  politicaDaVersao,
  requireLease,
  REVIEW_NOT_REQUIRED_CODE,
  settleDocumentState,
  type Actor,
  type Db,
} from "./engine";
import { caminhoSeguro, validateAgentOutput } from "./output";
import { hashLeaseToken } from "./lease";
import { REVIEW_AGENT_KINDS } from "@/lib/contract-review/policy";
import { buildAgentContext, loadTaskBundle } from "@/lib/contract-review/agent-context";
import { contextoEmitido, previaDoRegistro, recordAgentRun, snapshotDaRevisao } from "@/lib/contract-review/agent-runs";
import { aiLimits } from "@/lib/contract-review/catalog";
import { checkCallBudget } from "@/lib/contract-review/spend";

/**
 * CONTEXTO E RESULTADO DOS AGENTES (Etapas 2 e 5).
 *
 * ai-context: o backend monta o pedido Responses inteiro — modelo da lista
 * permitida, prompt versionado do perfil (+ política comum), contexto
 * delimitado e mascarado (lib/contract-review/agent-context) e o schema
 * estrito como OBJETO. Antes de entregar, confere orçamento do dossiê e
 * limite de execuções da versão. Nada vem do chamador.
 * ai-result: confere lease, contextHash (o entregue E o recalculado agora),
 * versão e a saída inteira antes de aceitar. Toda resposta vira um
 * ContractReviewRun — recusa, incompleta, inválida e obsoleta ficam
 * registradas como NÃO revisão, com custo e códigos.
 */

function montarPedido(kind: AiKind, input: string) {
  const escolha = modelFor(kind);
  return {
    escolha,
    request: {
      model: escolha.model,
      store: false,
      reasoning: { effort: escolha.effort },
      max_output_tokens: aiLimits().maxOutputTokens,
      instructions: AGENT_PROMPTS[kind],
      input: [{ role: "user" as const, content: input }],
      text: {
        format: { type: "json_schema" as const, name: "b2c_contract_agent_result", strict: true, schema: AGENT_OUTPUT_SCHEMA },
      },
    },
  };
}

async function attention(task: ContractAutomationTask, token: string, now: Date, actor: Actor, code: string, status: number, apiCode: string, msg: string): Promise<never> {
  await finishLeased(prisma, task, token, now, { state: "NEEDS_ATTENTION", failureClass: "DATA", failureCode: code, lastErrorAt: now }, actor, code);
  throw new ApiError(status, apiCode as any, msg, undefined, { taskState: "NEEDS_ATTENTION" });
}

export async function buildAiContext(p: { taskId: string; leaseToken: string; actor: Actor; now?: Date }) {
  const now = p.now ?? new Date();
  const task = await requireLease({ taskId: p.taskId, token: p.leaseToken, channel: "AI", now });
  const kind = task.kind as AiKind;

  if (!(await isVersionCurrent(prisma, task))) {
    await finishLeased(prisma, task, p.leaseToken, now, { state: "STALE", failureCode: "VERSION_SUPERSEDED", lastErrorAt: now }, p.actor, "VERSION_SUPERSEDED");
    throw new ApiError(409, "stale_version", "A versão desta tarefa foi substituída — tarefa encerrada como obsoleta.", undefined, { taskState: "STALE" });
  }
  if (task.kind === "editor" && task.caseId) {
    const kase = await prisma.contractCase.findFirst({ where: { id: task.caseId }, select: { signatureState: true } });
    if (!kase || kase.signatureState !== "NOT_SENT") {
      await finishLeased(prisma, task, p.leaseToken, now, { state: "STALE", failureCode: "DOCUMENT_PROTECTED", lastErrorAt: now }, p.actor, "DOCUMENT_PROTECTED");
      throw new ApiError(409, "stale_version", "Contrato já enviado ou assinado: edição não será executada.", undefined, { taskState: "STALE" });
    }
  }
  // Modelo aprovado (rascunho não enviado): revisor de IA não é exigido — encerra ANTES de entregar contexto,
  // então nenhuma chamada ao provedor acontece. O motivo fica gravado na tarefa e na auditoria.
  if ((REVIEW_AGENT_KINDS as readonly string[]).includes(task.kind) && (await politicaDaVersao(prisma, task.versionId)) === "MODELO_APROVADO") {
    await finishLeased(prisma, task, p.leaseToken, now, { state: "STALE", failureCode: REVIEW_NOT_REQUIRED_CODE, lastErrorAt: now }, p.actor, REVIEW_NOT_REQUIRED_CODE);
    throw new ApiError(409, "stale_version", "Revisão de IA não exigida para documento de modelo aprovado — tarefa encerrada sem chamar a IA.", undefined, { taskState: "STALE" });
  }

  const bundle = await loadTaskBundle(task);
  const built = await buildAgentContext(task, bundle);
  const { escolha, request } = montarPedido(kind, JSON.stringify(built.payload));
  const serializado = JSON.stringify(request);
  const lim = aiLimits();
  if (serializado.length > lim.maxRequestChars) {
    // Nunca truncar em silêncio: a seleção/chunking rastreável é trabalho do backend.
    await attention(task, p.leaseToken, now, p.actor, "CONTEXT_REQUIRES_CHUNKING", 422, "context_too_large", "Contexto acima do limite — exige seleção das fontes; tarefa enviada para atenção.");
  }

  // Limites: execuções por versão, chamadas e orçamento do dossiê (teto estimado desta chamada).
  if (task.versionId) {
    const execucoes = await prisma.contractReviewRun.count({ where: { versionId: task.versionId, kind: "AGENT" } });
    if (execucoes >= lim.maxAgentRunsPerVersion) {
      await attention(task, p.leaseToken, now, p.actor, "AI_RUN_LIMIT", 422, "unprocessable", `Limite de ${lim.maxAgentRunsPerVersion} execuções de agente nesta versão.`);
    }
  }
  const orc = await checkCallBudget(task.caseId!, escolha.model, serializado.length, lim.maxOutputTokens);
  if (!orc.ok) await attention(task, p.leaseToken, now, p.actor, orc.code, 422, "unprocessable", orc.message);

  const contextHash = hashDoPedido(request);
  // Snapshot do que o modelo vai receber (impressão digital do MESMO pacote do contexto): o registro
  // carimba a revisão com ele, nunca com uma leitura posterior. Reentrega do mesmo contexto mantém o primeiro.
  const anterior = task.result && typeof task.result === "object" && !Array.isArray(task.result) ? (task.result as Record<string, unknown>) : {};
  const emitido = contextoEmitido(task.result, contextHash) ?? { contextHash, ...(snapshotDaRevisao(bundle) ?? { docxHash: null, pdfHash: null, fingerprint: null }) };
  await finishLeased(prisma, task, p.leaseToken, now, { state: "LEASED", contextHash, promptVersion: PROMPT_VERSION, model: escolha.model, contextIssuedAt: now, estimatedCostMicros: orc.ok ? orc.ceilingMicros : null, result: { ...anterior, emitido } as any }, p.actor);
  if (task.kind === "editor") await (await import("@/lib/contract-chat/service")).syncChatFromTask(task.id);
  return { contextHash, promptVersion: PROMPT_VERSION, versionId: task.versionId, request };
}

export type AiResultBody = {
  leaseToken: string;
  contextHash: string;
  responseId: string | null;
  providerStatus: "completed" | "failed" | "incomplete" | "refused";
  output: unknown;
  usage: unknown;
  failureCode: string | null;
};

export async function recordAiResult(p: { taskId: string; body: AiResultBody; actor: Actor; now?: Date }) {
  try {
    const r = await registrarResultadoIdempotente(p);
    await posChat(p.taskId, r);
    // A saída validada fica no Finance: a resposta ao n8n leva só o estado.
    const { output: _saida, ...resposta } = r as typeof r & { output?: unknown };
    return resposta;
  } catch (e) {
    await posChat(p.taskId, null);
    throw e;
  }
}

/** Etapa 6: pedido de edição do chat acompanha a tarefa do editor (fora da transação). */
async function posChat(taskId: string, r: { taskState: string; output?: unknown } | null) {
  const { onEditorCompleted, syncChatFromTask } = await import("@/lib/contract-chat/service");
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: taskId } });
  if (!t || t.kind !== "editor") return;
  if (r?.taskState === "COMPLETED" && r.output) await onEditorCompleted(t, r.output as any);
  else await syncChatFromTask(taskId);
}

/**
 * Transação do registro (21/10/2026). Reproduzido com o banco de testes atrás
 * de um proxy de 420 ms por ida (latência medida na homologação): a transação
 * única com o cálculo do estado do documento passava dos 5 s padrão do Prisma
 * (P2028) e o ai-result devolvia 500 — como no incidente da revisão final.
 * Agora só as escritas atômicas ficam dentro, com prazo explícito e folga.
 */
export const AI_RESULT_TX = { timeout: 20_000, maxWait: 10_000 } as const;

/** Quantas vezes a agenda reprocessa um resultado guardado antes de pedir uma pessoa. */
export const MAX_REPROCESSOS = 3;
/** Reprocessamentos por tick da agenda (cada um refaz contexto e registro: ~20 s na homologação). */
export const REPROCESSOS_POR_TICK = 2;

/**
 * RECEBIMENTO DURÁVEL: o que o provedor devolveu é guardado na tarefa ANTES do
 * processamento, num único UPDATE cercado pelo lease. Se o processamento
 * falhar (banco lento, queda), a agenda reprocessa ESTE resultado ao vencer a
 * reserva — sem nova chamada paga. Guarda só a saída estruturada (a mesma que
 * a tarefa guarda ao concluir), usage e ids; nunca token, documento ou pedido.
 */
export type ResultadoRecebido = {
  contextHash: string;
  responseId: string | null;
  providerStatus: AiResultBody["providerStatus"];
  output: unknown;
  usage: unknown;
  failureCode: string | null;
  /** identidadeDoResultado: o PRIMEIRO resultado recebido para este contexto é o que vale. */
  identidade: string;
  recebidoEm: string;
  reprocessos: number;
};

export function resultadoRecebido(result: unknown): ResultadoRecebido | null {
  const r = (result as { recebido?: ResultadoRecebido } | null)?.recebido;
  return r && typeof r === "object" && typeof r.contextHash === "string" ? r : null;
}

/**
 * IDENTIDADE LÓGICA do resultado (21/10/2026): hash canônico (chaves
 * ordenadas) de saída, status, usage, código de falha, responseId e
 * contextHash. Sem leaseToken nem horários: o reprocessamento entrega o mesmo
 * resultado com outra reserva. Mesmos ids com conteúdo diferente NÃO é
 * reentrega — é conflito.
 */
export function identidadeDoResultado(b: Pick<AiResultBody, "contextHash" | "responseId" | "providerStatus" | "output" | "usage" | "failureCode">): string {
  return hashDoPedido({
    contextHash: b.contextHash, responseId: b.responseId ?? null, providerStatus: b.providerStatus,
    output: b.output ?? null, usage: b.usage ?? null, failureCode: b.failureCode ?? null,
  });
}

/** Marca durável do resultado aceito, guardada na tarefa encerrada (sem a saída bruta). */
type Registrado = { contextHash: string; responseId: string | null; identidade: string };
const registradoDe = (result: unknown): Registrado | null => {
  const r = (result as { registrado?: Registrado } | null)?.registrado;
  return r && typeof r === "object" && typeof r.identidade === "string" ? r : null;
};

const conflitoDeResultado = () =>
  new ApiError(409, "result_conflict", "Resultado diferente do já recebido com os mesmos identificadores — o primeiro foi mantido; nada foi substituído.");

/**
 * Guarda o recebimento num ÚNICO UPDATE atômico, cercado pelo lease e pela
 * identidade: só grava se não há recebimento deste contexto ou se o que há é
 * o MESMO resultado (então fica o primeiro, com seus reprocessamentos).
 * Divergente com o mesmo contexto → 409, sem sobrescrever.
 */
async function guardarRecebimento(task: ContractAutomationTask, b: AiResultBody, identidade: string, now: Date): Promise<void> {
  const recebido: ResultadoRecebido = {
    contextHash: b.contextHash, responseId: b.responseId, providerStatus: b.providerStatus, output: b.output ?? null, usage: b.usage ?? null,
    failureCode: b.failureCode ?? null, identidade, recebidoEm: now.toISOString(), reprocessos: 0,
  };
  // Consulta crua filtra ownerId (tabela de dono). jsonb_set: mescla sem perder o snapshot da entrega.
  const n = await prisma.$executeRaw`
    UPDATE "ContractAutomationTask"
       SET "result" = jsonb_set(
             CASE WHEN jsonb_typeof("result") = 'object' THEN "result" ELSE '{}'::jsonb END,
             '{recebido}',
             CASE WHEN "result"->'recebido'->>'contextHash' = ${b.contextHash} THEN "result"->'recebido' ELSE ${JSON.stringify(recebido)}::jsonb END
           ),
           "updatedAt" = ${now}
     WHERE "id" = ${task.id} AND "ownerId" = ${task.ownerId} AND "state" = 'LEASED'
       AND "leaseTokenHash" = ${hashLeaseToken(b.leaseToken)} AND "leaseExpiresAt" > ${now}
       AND ("result"->'recebido'->>'contextHash' IS DISTINCT FROM ${b.contextHash} OR "result"->'recebido'->>'identidade' = ${identidade})`;
  if (n === 1) return;
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: task.id } });
  const ja = t?.state === "LEASED" ? resultadoRecebido(t.result) : null;
  if (ja && ja.contextHash === b.contextHash && ja.identidade !== identidade) throw conflitoDeResultado();
  throw new ApiError(409, "lease_conflict", "Reserva inválida ou substituída — esta execução não pode concluir a tarefa.");
}

/**
 * Tarefa já encerrada recebendo de novo: MESMA identidade lógica → 200
 * duplicate (devolve o registrado); mesmos ids com conteúdo diferente → 409
 * result_conflict. Sem marca durável (encerrada antes de 21/10/2026) não
 * presume igualdade: segue o 409 original.
 */
async function jaRegistrado(taskId: string, b: AiResultBody) {
  if (!b.responseId) return null;
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: taskId } });
  if (!t || t.channel !== "AI" || t.state === "LEASED" || t.state === "PENDING") return null;
  if (t.responseId !== b.responseId || t.contextHash !== b.contextHash) return null;
  const reg = registradoDe(t.result);
  if (!reg || reg.contextHash !== b.contextHash) return null;
  if (reg.identidade !== identidadeDoResultado(b)) throw conflitoDeResultado();
  // Revisão final concluída: o estado do documento é recalculado (idempotente) — caminho de nova tentativa.
  const nextStep = t.state === "COMPLETED" && t.kind === "final_reviewer" && t.caseId && t.versionId ? await acomodarEstado(t.caseId, t.versionId) : null;
  return { taskState: t.state as string, caseId: t.caseId, nextStep, duplicate: true as const };
}

/** Estado do documento depois da revisão final: transação curta própria, depois do commit do resultado. */
async function acomodarEstado(caseId: string, versionId: string): Promise<string | null> {
  try {
    return await prisma.$transaction((tx) => settleDocumentState(tx as unknown as Db, caseId, versionId), AI_RESULT_TX);
  } catch (e) {
    // O resultado JÁ está registrado; o documento fica IN_REVIEW (conservador) até o próximo recálculo.
    console.error(`[ai-result] estado do documento não recalculado (${(e as { code?: string })?.code ?? (e as Error)?.name ?? "erro"})`);
    return "document_state_pending";
  }
}

async function registrarResultadoIdempotente(p: { taskId: string; body: AiResultBody; actor: Actor; now?: Date }) {
  try {
    return await registrarResultado(p);
  } catch (e) {
    // Reentrega (ou entrega concorrente) do MESMO resultado já registrado: 200 com o estado gravado, nada duplica.
    if (e instanceof ApiError && (e.code === "lease_conflict" || e.code === "lease_expired")) {
      const r = await jaRegistrado(p.taskId, p.body);
      if (r) return r;
    }
    throw e;
  }
}

/**
 * Reprocessa o resultado GUARDADO de uma tarefa cuja reserva venceu (agenda).
 * Nova reserva interna (mesmo contexto e tentativa — não há nova geração) e o
 * MESMO caminho de validação: versão, contexto, schema e evidências conferidos
 * de novo. Limite de MAX_REPROCESSOS; depois, uma pessoa decide.
 */
export async function reprocessarResultadoRecebido(taskId: string, actor: Actor, now: Date = new Date()): Promise<{ ok: true; taskState: string } | { ok: false; code: string }> {
  const { relocarParaReprocessar } = await import("./engine");
  const re = await relocarParaReprocessar(taskId, now, actor);
  if (!re.ok) return re;
  try {
    const r = await registrarResultado({ taskId, body: re.body, actor, now });
    await posChat(taskId, r);
    return { ok: true, taskState: r.taskState };
  } catch (e) {
    await posChat(taskId, null);
    return { ok: false, code: e instanceof ApiError ? e.code : String((e as { code?: string })?.code ?? "REPROCESS_FAILED").slice(0, 60) };
  }
}

async function registrarResultado(p: { taskId: string; body: AiResultBody; actor: Actor; now?: Date }) {
  const now = p.now ?? new Date();
  const b = p.body;
  const task = await requireLease({ taskId: p.taskId, token: b.leaseToken, channel: "AI", now });
  if (!task.contextHash || task.contextHash !== b.contextHash) {
    throw new ApiError(409, "context_mismatch", "Resultado não corresponde ao contexto entregue para esta reserva.");
  }
  const identidade = identidadeDoResultado(b);
  await guardarRecebimento(task, b, identidade, now);
  const custo = { usage: (b.usage ?? undefined) as any, responseId: b.responseId };
  // Ao encerrar, a tarefa guarda só a MARCA do resultado aceito (identidade), não a saída bruta recebida.
  const registrado: Registrado = { contextHash: b.contextHash, responseId: b.responseId, identidade };
  const base = task.result && typeof task.result === "object" && !Array.isArray(task.result) ? (task.result as Record<string, unknown>) : {};
  const { recebido: _bruto, ...semRecebido } = base;
  const fim = (extra: Record<string, unknown> = {}) => ({ ...semRecebido, ...extra, registrado }) as any;
  // Toda execução deste resultado (aceita ou não) leva a impressão do snapshot ENTREGUE ao modelo, quando guardado.
  const emitida = contextoEmitido(task.result, task.contextHash);
  const registrar = (state: "COMPLETED" | "REJECTED" | "FAILED" | "STALE", extra: Partial<Parameters<typeof recordAgentRun>[1]> = {}, db: Db = prisma) =>
    recordAgentRun(db, { task, state, now, contextHash: task.contextHash, responseId: b.responseId, usage: b.usage, ...(emitida ? { previa: emitida } : {}), ...extra });

  if (!(await isVersionCurrent(prisma, task))) {
    // Resultado de versão obsoleta: registra custo, encerra a tentativa e NÃO toca a versão atual.
    await finishLeased(prisma, task, b.leaseToken, now, { ...custo, state: "STALE", failureCode: "VERSION_SUPERSEDED", lastErrorAt: now, result: fim() }, p.actor, "VERSION_SUPERSEDED");
    await registrar("STALE", { failureCodes: ["VERSION_SUPERSEDED"] });
    throw new ApiError(409, "stale_version", "Resultado de versão obsoleta descartado.", undefined, { taskState: "STALE", caseId: task.caseId });
  }

  if (b.providerStatus !== "completed" || b.output === null || b.output === undefined) {
    // Recusa e resposta incompleta NÃO são repetidas automaticamente (custo e resultado ambíguo):
    // vão para atenção. Saída que não é JSON conta como correção limitada; erro HTTP definitivo do
    // provedor, como falha transitória com limite de tentativas e orçamento.
    const cls =
      b.providerStatus === "refused" || b.providerStatus === "incomplete" ? "PERMANENT" : b.failureCode === "INVALID_OUTPUT_JSON" ? "SCHEMA" : "TRANSIENT";
    const code = (b.failureCode ?? `PROVIDER_${b.providerStatus.toUpperCase()}`).replace(/[^A-Z0-9_]/gi, "_");
    const t = failureTransition(task, cls, code, now);
    await finishLeased(prisma, task, b.leaseToken, now, { ...custo, ...t, result: fim() }, p.actor, t.failureCode);
    await registrar("FAILED", { failureCodes: [code] });
    return { taskState: t.state, caseId: task.caseId, nextStep: null };
  }

  const bundle = await loadTaskBundle(task);
  const built = await buildAgentContext(task, bundle);
  // O contexto que o modelo viu ainda é o de agora? (fonte nova, revisão determinística nova…)
  if (hashDoPedido(montarPedido(task.kind as AiKind, JSON.stringify(built.payload)).request) !== task.contextHash) {
    const t = failureTransition(task, "TRANSIENT", "CONTEXT_CHANGED", now);
    await finishLeased(prisma, task, b.leaseToken, now, { ...custo, ...t, result: fim() }, p.actor, t.failureCode);
    await registrar("STALE", { failureCodes: ["CONTEXT_CHANGED"], built });
    return { taskState: t.state, caseId: task.caseId, nextStep: null };
  }

  const { output, problems } = validateAgentOutput(b.output, {
    kind: task.kind as AiKind,
    versionId: task.versionId,
    sources: built.sources,
    locations: built.locations,
    currentValues: built.currentValues,
    clauses: built.clauses,
    editableFields: built.editableFields,
  });
  if (!output) {
    const codes = [...new Set(problems.map((x) => x.code))].slice(0, 20);
    const t = failureTransition(task, "SCHEMA", problems[0]?.code ?? "OUTPUT_INVALID", now);
    // Guarda os CÓDIGOS e os CAMINHOS estruturais (ex.: findings[2].evidence[0]) — nunca texto do modelo.
    // A próxima tentativa recebe isso como pedido de correção (agent-context → `correcao`).
    const detalhes = problems.slice(0, 20).map((x) => ({ code: x.code, path: caminhoSeguro(x.path) }));
    await finishLeased(prisma, task, b.leaseToken, now, { ...custo, ...t, result: { rejected: true, problems: codes, detalhes, registrado } as any }, p.actor, t.failureCode);
    await registrar("REJECTED", { failureCodes: codes, built });
    return { taskState: t.state, caseId: task.caseId, nextStep: null };
  }

  // Impressão digital do snapshot ANALISADO (entrega do contexto), não uma leitura de agora: fonte ou
  // proposta que chegue até o commit deixa esta revisão desatualizada em vez de "atual" para o que não leu.
  const previa = await previaDoRegistro(task, bundle);
  const r = await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await finishLeased(
      tx, task, b.leaseToken, now,
      { ...custo, state: "COMPLETED", completedAt: now, result: { ...output, registrado } as any, failureClass: null, failureCode: null },
      p.actor
    );
    await registrar("COMPLETED", { output, built, previa }, tx);
    // Revisão final: o estado do documento sai da transação (abaixo). Revisores: liberar a final continua atômico.
    const nextStep = task.kind === "final_reviewer" ? null : await afterAiCompleted(tx, { ...task, state: "COMPLETED" }, output);
    return { taskState: "COMPLETED" as const, caseId: task.caseId, nextStep, output };
  }, AI_RESULT_TX);
  if (task.kind === "final_reviewer" && task.caseId && task.versionId) r.nextStep = await acomodarEstado(task.caseId, task.versionId);
  return r;
}
