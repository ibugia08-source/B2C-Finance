import { createHash } from "crypto";
import type { ContractAutomationTask, ContractMessage, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import { enqueueTasks } from "@/lib/contract-automation/engine";
import { AGENT_CHAT_PROMPT } from "@/lib/contract-automation/agent-assets.generated";
import type { AgentOutput } from "@/lib/contract-automation/output";
import { buildAgentContext, loadTaskBundle } from "@/lib/contract-review/agent-context";
import { aiLimits, estimateCostMicros, parseUsage } from "@/lib/contract-review/catalog";
import { checkCallBudget } from "@/lib/contract-review/spend";
import { applyChangeSets } from "@/lib/contract-review/changes";
import { classifyIntent, type ChatIntent } from "./intent";
import { chatConfig, type ChatRequest } from "./provider";

/**
 * CHAT DO DOSSIÊ (Etapa 6) — uma conversa por dossiê, isolada por dono.
 *
 * Envio: idempotente por `clientMessageId` (repetir ou recarregar a página
 * devolve a MESMA mensagem; nada é feito duas vezes). Leva a versão-base que
 * a pessoa via: se outra versão virou a atual → 409, atualize o contexto.
 *  · PERGUNTA → resposta progressiva (streaming) pelo servidor. O texto vai
 *    sendo gravado; se a conexão do navegador cair, a geração segue e a
 *    resposta fica no histórico. Parou no meio → INTERRUPTED (provisório,
 *    nunca repetido sozinho). Resposta nunca altera o contrato.
 *  · EDIÇÃO → tarefa `editor` na MESMA fila dos agentes (Etapa 2), com o
 *    pedido como entrada confiável. Não depende do navegador: o resultado
 *    completo e validado volta pela fila. Pedido claro → nova versão sem
 *    confirmação redundante; decisão ausente ou ambiguidade → pergunta
 *    objetiva e nada aplicado; versão mudou → CONFLICT.
 */

type Db = typeof prisma;
export type ChatActor = { id: string; label: string; canEdit: boolean };
const MAX_TEXT = 4000;
const STALE_STREAM_MS = 120_000;

export class ChatError extends Error {
  constructor(public status: number, public code: string, message: string, public data?: Record<string, unknown>) {
    super(message);
  }
}

/** Estados de mensagem que são falha real: só neles o `failureCode` é erro ATUAL. */
const ESTADOS_DE_FALHA = new Set(["FAILED", "STALE", "CONFLICT", "INTERRUPTED"]);

/**
 * PROJEÇÃO DE LEITURA do código de falha (27/10/2026). Mensagem bem-sucedida (APPLIED/COMPLETED/NEEDS_INPUT) ou
 * ainda em curso (nova tentativa na fila/em execução) não expõe código — inclusive as gravadas antes desta correção
 * com o código de uma tentativa anterior recusada. O registro e a auditoria não mudam; só a leitura.
 */
export function failureCodeAtual(m: { state: string; failureCode: string | null }): string | null {
  return ESTADOS_DE_FALHA.has(m.state) ? m.failureCode : null;
}

async function conversa(caseId: string, ownerId: string) {
  await prisma.contractConversation.createMany({ data: [{ ownerId, caseId }], skipDuplicates: true });
  return prisma.contractConversation.findFirstOrThrow({ where: { caseId } });
}

export async function currentVersionId(caseId: string): Promise<string | null> {
  return (await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: { not: "SUPERSEDED" } }, select: { id: true } }))?.id ?? null;
}

/** Turnos anteriores (para o editor entender respostas a perguntas). */
async function historico(conversationId: string, antesDe: Date) {
  const ms = await prisma.contractMessage.findMany({ where: { conversationId, createdAt: { lt: antesDe } }, orderBy: { createdAt: "desc" }, take: 8 });
  return ms.reverse().map((m) => ({ papel: m.role === "USER" ? "equipe" : "assistente", texto: [m.content, ...((m.questions as string[]) ?? [])].filter(Boolean).join("\n") }));
}

export type SendInput = { clientMessageId: string; text: string; baseVersionId: string | null };

export async function sendMessage(caseId: string, input: SendInput, actor: ChatActor): Promise<{ message: ContractMessage; reply: ContractMessage | null; duplicate: boolean }> {
  const texto = String(input.text ?? "").trim();
  if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(input.clientMessageId ?? ""))) throw new ChatError(400, "invalid_client_message_id", "clientMessageId inválido.");
  if (!texto || texto.length > MAX_TEXT) throw new ChatError(400, "invalid_text", `Mensagem vazia ou acima de ${MAX_TEXT} caracteres.`);
  const kase = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true, ownerId: true, signatureState: true } });
  if (!kase) throw new ChatError(404, "not_found", "Dossiê não encontrado.");
  let conv = await prisma.contractConversation.findFirst({ where: { caseId: kase.id } });

  // Repetição (rede, recarga): devolve a mesma mensagem, sem refazer nada.
  const ja = conv ? await prisma.contractMessage.findFirst({ where: { conversationId: conv.id, clientMessageId: input.clientMessageId } }) : null;
  if (ja) return { message: ja, reply: await prisma.contractMessage.findFirst({ where: { replyToId: ja.id } }), duplicate: true };

  const atual = await currentVersionId(kase.id);
  if (!atual) throw new ChatError(409, "no_version", "O dossiê ainda não tem documento gerado.");
  if (input.baseVersionId !== atual) throw new ChatError(409, "stale_version", "Outra versão passou a ser a atual. Atualize o contexto e envie de novo.", { currentVersionId: atual });

  const ultimoPedido = conv ? await prisma.contractMessage.findFirst({ where: { conversationId: conv.id, role: "USER" }, orderBy: { createdAt: "desc" }, select: { state: true } }) : null;
  const intent: ChatIntent = classifyIntent(texto, ultimoPedido?.state === "NEEDS_INPUT");
  if (intent === "EDIT" && !actor.canEdit) throw new ChatError(403, "forbidden", "Pedido de edição exige permissão para editar contratos.");
  if (intent === "EDIT" && kase.signatureState !== "NOT_SENT") throw new ChatError(409, "document_protected", "Este contrato já foi enviado ou assinado e não pode ser alterado. Você pode fazer perguntas sobre ele.");
  conv ??= await conversa(kase.id, kase.ownerId);
  const conversationId = conv.id;

  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const msg = await tx.contractMessage.create({
        data: {
          ownerId: kase.ownerId, caseId: kase.id, conversationId, clientMessageId: input.clientMessageId, role: "USER",
          authorId: actor.id, authorLabel: actor.label, content: texto, intent, baseVersionId: atual,
          state: intent === "QUESTION" ? "COMPLETED" : "QUEUED",
        },
      });
      let reply: ContractMessage | null = null;
      if (intent === "QUESTION") {
        reply = await tx.contractMessage.create({
          data: { ownerId: kase.ownerId, caseId: kase.id, conversationId, role: "ASSISTANT", content: "", state: "PENDING", replyToId: msg.id, baseVersionId: atual },
        });
      } else {
        const h = createHash("sha256").update(msg.id).digest("hex").slice(0, 16);
        await enqueueTasks(tx, [{
          ownerId: kase.ownerId, channel: "AI", kind: "editor", caseId: kase.id, versionId: atual, businessKey: `editor:${atual}:chat:${h}`,
          input: { request: texto, messageId: msg.id, requestedById: actor.id, requestedByLabel: actor.label, history: await historico(conversationId, msg.createdAt) } as Prisma.InputJsonValue,
        }]);
        const t = await tx.contractAutomationTask.findFirstOrThrow({ where: { kind: "editor", businessKey: `editor:${atual}:chat:${h}` }, select: { id: true } });
        await tx.contractMessage.update({ where: { id: msg.id }, data: { taskId: t.id } });
      }
      await auditEvent(tx as any, "ContractMessage", msg.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: kase.id, reason: `Mensagem no chat (${intent})` });
      return { message: (await tx.contractMessage.findUniqueOrThrow({ where: { id: msg.id } })), reply, duplicate: false };
    });
  } catch (e: any) {
    // Duas abas mandando o mesmo clientMessageId ao mesmo tempo: a segunda devolve a primeira.
    if (e?.code === "P2002") {
      const m = await prisma.contractMessage.findFirstOrThrow({ where: { conversationId: conv.id, clientMessageId: input.clientMessageId } });
      return { message: m, reply: await prisma.contractMessage.findFirst({ where: { replyToId: m.id } }), duplicate: true };
    }
    throw e;
  }
}

/** Lista (com marcação de streaming abandonado como interrompido). */
export async function listMessages(caseId: string) {
  const conv = await prisma.contractConversation.findFirst({ where: { caseId } });
  if (!conv) return [];
  await prisma.contractMessage.updateMany({
    where: { conversationId: conv.id, state: "STREAMING", updatedAt: { lt: new Date(Date.now() - STALE_STREAM_MS) } },
    data: { state: "INTERRUPTED", failureCode: "STREAM_STALE" },
  });
  // Pedido de edição cuja tarefa terminou sem passar pelo resultado (ex.: versão substituída na agenda).
  for (const m of await prisma.contractMessage.findMany({ where: { conversationId: conv.id, role: "USER", state: { in: ["QUEUED", "PROCESSING"] }, taskId: { not: null } }, select: { taskId: true } })) {
    await syncChatFromTask(m.taskId!);
  }
  return prisma.contractMessage.findMany({ where: { conversationId: conv.id }, orderBy: { createdAt: "asc" }, take: 200 });
}

// ---------------------------------------------------------------------------
// Resposta progressiva (pergunta)
// ---------------------------------------------------------------------------

export type Sink = { delta(text: string): void; state(state: string, extra?: Record<string, unknown>): void };

/**
 * MEDIÇÃO POR ETAPA da resposta do chat (21/10/2026) — só mede. Vai em
 * `details.tempos`:
 *  · preparacaoMs: da reserva ao envio (fontes, contexto, orçamento);
 *  · primeiroDeltaMs: do envio ao primeiro texto recebido do provedor;
 *  · emissaoMs/deltas: tempo e número de deltas entregues ao navegador;
 *  · persistenciaMs/gravacoes: soma da duração e número das gravações
 *    intermediárias, que rodam EM SEGUNDO PLANO (não seguram a emissão);
 *  · esperaGravacaoMs: tempo em que o laço ESPEROU o banco (só o
 *    esvaziamento das gravações antes do registro final);
 *  · esperaProvedorMs: ESTIMATIVA por subtração (envioAteFimMs − emissão −
 *    esperaGravacao) — não é medição isolada da rede/provedor.
 * Ensaio de 21/10/2026 (versão anterior, gravação aguardada por fragmento):
 * 159 gravações somando 153,9 s num envioAteFim de 156,2 s.
 */
export function cronometroDoChat(agora: () => number = Date.now) {
  const inicio = agora();
  let envio: number | null = null;
  const t = { preparacaoMs: 0, primeiroDeltaMs: null as number | null, emissaoMs: 0, deltas: 0, persistenciaMs: 0, gravacoes: 0, esperaGravacaoMs: 0 };
  return {
    enviado() {
      envio = agora();
      t.preparacaoMs = envio - inicio;
    },
    emitir(f: () => void) {
      if (t.primeiroDeltaMs === null && envio !== null) t.primeiroDeltaMs = agora() - envio;
      const a = agora();
      f();
      t.emissaoMs += agora() - a;
      t.deltas++;
    },
    /** Uma gravação intermediária terminou (em segundo plano). */
    gravacao(ms: number) {
      t.persistenciaMs += ms;
      t.gravacoes++;
    },
    /** O laço ESPERA o banco (bloqueante). */
    async aguardar<T>(f: () => Promise<T>): Promise<T> {
      const a = agora();
      try {
        return await f();
      } finally {
        t.esperaGravacaoMs += agora() - a;
      }
    },
    resumo(extra: { raciocinioTokens?: number | null; contextoChars?: number } = {}) {
      const total = envio === null ? null : agora() - envio;
      return { ...t, esperaProvedorMs: total === null ? null : Math.max(0, total - t.esperaGravacaoMs - t.emissaoMs), envioAteFimMs: total, ...extra };
    },
  };
}

/** Persistência do texto durante o streaming: no máximo uma gravação a cada intervalo, uma de cada vez. */
export const PERSISTENCIA_STREAM = { intervaloMs: 1_500 } as const;

/**
 * GRAVADOR COALESCIDO do texto em streaming (21/10/2026). Antes: um UPDATE
 * aguardado por fragmento (com ~1 s por gravação na homologação, o laço
 * gravava a cada delta e segurava a emissão). Agora:
 *  · `acrescentar` nunca espera: só agenda;
 *  · no máximo UMA gravação em voo; a seguinte sai ≥ `intervaloMs` depois do
 *    início da anterior e leva o texto acumulado até ali (snapshot);
 *  · snapshots em ordem, sempre prefixos do texto final — nunca regridem;
 *  · falha numa gravação intermediária não derruba a resposta (a próxima
 *    leva o texto mais novo; o registro final é o que vale);
 *  · `encerrar` cancela o agendado e espera a que está em voo, ANTES do
 *    registro final — nenhuma gravação tardia depois dele.
 * Em queda do processo, perde-se no máximo o texto do último intervalo.
 */
export function criarGravadorDeTexto(p: {
  gravar: (texto: string) => Promise<void>;
  intervaloMs?: number;
  agora?: () => number;
  agendar?: (fn: () => void, ms: number) => unknown;
  cancelar?: (h: unknown) => void;
  aoGravar?: (ms: number) => void;
}) {
  const intervalo = p.intervaloMs ?? PERSISTENCIA_STREAM.intervaloMs;
  const agora = p.agora ?? Date.now;
  const agendar = p.agendar ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const cancelar = p.cancelar ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  let atual = "";
  let gravado = "";
  let emVoo: Promise<void> | null = null;
  let ultimoInicio = -Infinity;
  let timer: unknown = null;
  let encerrado = false;
  const disparar = () => {
    timer = null;
    if (encerrado || emVoo || atual === gravado) return;
    const snapshot = atual;
    const t0 = agora();
    ultimoInicio = t0;
    emVoo = p
      .gravar(snapshot)
      .then(
        () => {
          gravado = snapshot;
        },
        () => undefined // intermediária: a próxima leva o texto mais novo
      )
      .finally(() => {
        p.aoGravar?.(agora() - t0);
        emVoo = null;
        planejar();
      });
  };
  const planejar = () => {
    if (timer !== null || emVoo || encerrado || atual === gravado) return;
    timer = agendar(disparar, Math.max(0, ultimoInicio + intervalo - agora()));
  };
  return {
    acrescentar(trecho: string) {
      atual += trecho;
      planejar();
    },
    async encerrar(): Promise<void> {
      encerrado = true;
      if (timer !== null) {
        cancelar(timer);
        timer = null;
      }
      if (emVoo) await emVoo;
    },
    get gravado() {
      return gravado;
    },
  };
}

const terminal = (s: string) => ["COMPLETED", "INTERRUPTED", "FAILED"].includes(s);

export async function streamAnswer(messageId: string, sink: Sink): Promise<void> {
  const m0 = await prisma.contractMessage.findFirst({ where: { id: messageId, role: "ASSISTANT" } });
  if (!m0) throw new ChatError(404, "not_found", "Mensagem não encontrada.");
  // Só UMA execução por resposta: quem não consegue reservar acompanha pelo banco.
  const reservada = m0.state === "PENDING" ? (await prisma.contractMessage.updateMany({ where: { id: m0.id, state: "PENDING" }, data: { state: "STREAMING", streamStartedAt: new Date() } })).count === 1 : false;
  if (!reservada) return acompanhar(m0.id, sink);
  const relogio = cronometroDoChat();
  // Snapshot só vale com a mensagem ainda STREAMING: nunca ressuscita uma resposta encerrada.
  const gravador = criarGravadorDeTexto({
    gravar: async (snapshot) => {
      await prisma.contractMessage.updateMany({ where: { id: m0.id, state: "STREAMING" }, data: { content: snapshot } });
    },
    aoGravar: (ms) => relogio.gravacao(ms),
  });

  const falhar = async (state: "FAILED" | "INTERRUPTED", code: string, content?: string) => {
    await gravador.encerrar();
    await prisma.contractMessage.update({ where: { id: m0.id }, data: { state, failureCode: code, ...(content !== undefined ? { content } : {}), completedAt: new Date(), details: { tempos: relogio.resumo() } as Prisma.InputJsonValue } });
    sink.state(state, { failureCode: code });
  };
  const lim = aiLimits();
  const emCurso = await prisma.contractMessage.count({ where: { caseId: m0.caseId, state: "STREAMING", NOT: { id: m0.id } } });
  if (emCurso >= lim.maxConcurrentChatStreams) return falhar("FAILED", "CHAT_BUSY", "Já há uma resposta em andamento neste dossiê. Tente de novo quando ela terminar.");
  const cfg = chatConfig();
  if (!cfg.ok) return falhar("FAILED", "CHAT_NOT_CONFIGURED", `Chat indisponível: provedor de IA não configurado (${cfg.missing.join(", ")}). Nenhuma resposta foi inventada.`);
  const pergunta = await prisma.contractMessage.findFirst({ where: { id: m0.replyToId ?? "" } });
  if (!pergunta || !m0.baseVersionId) return falhar("FAILED", "QUESTION_NOT_FOUND");
  if ((await currentVersionId(m0.caseId)) !== m0.baseVersionId) return falhar("FAILED", "VERSION_CHANGED", "A versão mudou antes da resposta. Pergunte de novo sobre a versão atual.");

  const bundle = await loadTaskBundle({ ownerId: m0.ownerId, caseId: m0.caseId, versionId: m0.baseVersionId });
  const built = await buildAgentContext(
    { id: m0.id, ownerId: m0.ownerId, caseId: m0.caseId, versionId: m0.baseVersionId, kind: "chat", attempt: 1, input: { request: pergunta.content, history: await historico(m0.conversationId, pergunta.createdAt) } } as any,
    bundle
  );
  const req: ChatRequest = {
    model: cfg.model, store: false, stream: true, reasoning: { effort: "low" }, max_output_tokens: lim.chatMaxOutputTokens,
    instructions: AGENT_CHAT_PROMPT, input: [{ role: "user", content: JSON.stringify(built.payload) }],
  };
  const tamanho = JSON.stringify(req).length;
  if (tamanho > lim.maxRequestChars) return falhar("FAILED", "CONTEXT_TOO_LARGE", "Contexto acima do limite: a pergunta não foi enviada ao provedor.");
  const orc = await checkCallBudget(m0.caseId, cfg.model, tamanho, lim.chatMaxOutputTokens);
  if (!orc.ok) return falhar("FAILED", orc.code, orc.message);
  await prisma.contractMessage.update({ where: { id: m0.id }, data: { provider: cfg.provider.name, model: cfg.model, estimatedCostMicros: orc.ceilingMicros } });
  sink.state("STREAMING", { provider: cfg.provider.name, model: cfg.model, coverage: built.coverage });

  const t0 = Date.now();
  relogio.enviado();
  let texto = "";
  let recusou = false;
  try {
    for await (const ev of cfg.provider.stream(req)) {
      if (ev.type === "delta") {
        texto += ev.text;
        relogio.emitir(() => sink.delta(ev.text));
        gravador.acrescentar(ev.text); // não espera o banco
      } else if (ev.type === "refusal") recusou = true;
      else if (ev.type === "error") return falhar("INTERRUPTED", ev.code, texto);
      else if (ev.type === "done") {
        // Nenhuma gravação intermediária depois do registro final.
        await relogio.aguardar(() => gravador.encerrar());
        const u = parseUsage(ev.usage);
        const custo = cfg.provider.name === "simulado" ? 0 : estimateCostMicros(cfg.model, u);
        const comum = { content: texto, inputTokens: u?.inputTokens ?? null, outputTokens: u?.outputTokens ?? null, costMicros: custo, latencyMs: Date.now() - t0, completedAt: new Date(), details: { coverage: built.coverage, limitations: built.limitations, responseId: ev.responseId, tempos: relogio.resumo({ raciocinioTokens: u?.reasoningTokens ?? null, contextoChars: tamanho }) } as Prisma.InputJsonValue };
        // Registro final só se a resposta ainda estiver em andamento (estado terminal de outro é preservado).
        const finalizar = async (data: Prisma.ContractMessageUpdateManyMutationInput) =>
          (await prisma.contractMessage.updateMany({ where: { id: m0.id, state: "STREAMING" }, data: { ...comum, ...data } })).count === 1;
        const encerradaPorOutro = async () => {
          const m = await prisma.contractMessage.findFirst({ where: { id: m0.id }, select: { state: true, failureCode: true } });
          return sink.state(m?.state ?? "INTERRUPTED", { failureCode: m?.failureCode ?? "STREAM_STATE_UNKNOWN" });
        };
        if (recusou) {
          if (!(await finalizar({ state: "FAILED", failureCode: "MODEL_REFUSAL" }))) return encerradaPorOutro();
          return sink.state("FAILED", { failureCode: "MODEL_REFUSAL" });
        }
        if (ev.status !== "completed") {
          if (!(await finalizar({ state: "INTERRUPTED", failureCode: ev.status === "incomplete" ? `MODEL_INCOMPLETE${ev.reason ? `:${ev.reason}` : ""}` : "MODEL_FAILED" }))) return encerradaPorOutro();
          return sink.state("INTERRUPTED", { failureCode: ev.status });
        }
        // COMPLETED só depois de o texto INTEIRO estar gravado (falha aqui → catch → INTERRUPTED, nunca COMPLETED).
        if (!(await finalizar({ state: "COMPLETED" }))) return encerradaPorOutro();
        return sink.state("COMPLETED", { coverage: built.coverage });
      }
    }
    // Fluxo acabou sem conclusão: resposta interrompida (provisória).
    return falhar("INTERRUPTED", "STREAM_ENDED_WITHOUT_COMPLETION", texto);
  } catch {
    return falhar("INTERRUPTED", "STREAM_INTERRUPTED", texto);
  }
}

/** Outra aba/recarga enquanto a resposta é gerada: acompanha o que já foi gravado. */
async function acompanhar(id: string, sink: Sink) {
  let enviado = 0;
  for (let i = 0; i < 300; i++) {
    const m = await prisma.contractMessage.findFirst({ where: { id } });
    if (!m) return;
    if (m.content.length > enviado) {
      sink.delta(m.content.slice(enviado));
      enviado = m.content.length;
    }
    if (terminal(m.state)) return sink.state(m.state, { failureCode: m.failureCode });
    if (m.state === "STREAMING" && Date.now() - m.updatedAt.getTime() > STALE_STREAM_MS) {
      await prisma.contractMessage.updateMany({ where: { id, state: "STREAMING" }, data: { state: "INTERRUPTED", failureCode: "STREAM_STALE" } });
      return sink.state("INTERRUPTED", { failureCode: "STREAM_STALE" });
    }
    await new Promise((r) => setTimeout(r, 500));
  }
}

/** Nova tentativa de uma resposta que falhou ou foi interrompida — sempre por pedido explícito. */
export async function retryAnswer(messageId: string) {
  const m = await prisma.contractMessage.findFirst({ where: { id: messageId, role: "ASSISTANT", state: { in: ["FAILED", "INTERRUPTED"] } } });
  if (!m) throw new ChatError(409, "not_retryable", "Só respostas com falha ou interrompidas podem ser tentadas de novo.");
  const atual = await currentVersionId(m.caseId);
  return prisma.contractMessage.create({ data: { ownerId: m.ownerId, caseId: m.caseId, conversationId: m.conversationId, role: "ASSISTANT", content: "", state: "PENDING", replyToId: m.replyToId, baseVersionId: atual } });
}

// ---------------------------------------------------------------------------
// Pedido de edição: resultado do editor (fila)
// ---------------------------------------------------------------------------

type EditorInput = { request?: string; messageId?: string; requestedById?: string; requestedByLabel?: string };

async function responder(user: ContractMessage, content: string, extra: Partial<Prisma.ContractMessageUncheckedCreateInput> = {}) {
  await prisma.contractMessage.create({
    data: { ownerId: user.ownerId, caseId: user.caseId, conversationId: user.conversationId, role: "ASSISTANT", state: "COMPLETED", replyToId: user.id, baseVersionId: user.baseVersionId, content, completedAt: new Date(), ...extra },
  });
}

const IMPACTO: Record<string, string> = { price: "preço", term: "prazo", scope: "escopo", liability: "responsabilidades", identity: "identificação das partes", multiple: "vários pontos", none: "redação" };

/**
 * Chamado pela fila depois que o resultado do editor foi validado e gravado (fora da transação). Desfecho bem-sucedido
 * (aplicado, concluído, pergunta) limpa o `failureCode` que uma tentativa anterior recusada tenha deixado.
 */
export async function onEditorCompleted(task: ContractAutomationTask, output: AgentOutput): Promise<void> {
  const inp = (task.input ?? {}) as EditorInput;
  if (!inp.messageId || !inp.requestedById) return;
  const user = await prisma.contractMessage.findFirst({ where: { id: inp.messageId, role: "USER" } });
  if (!user || !["QUEUED", "PROCESSING"].includes(user.state)) return;
  const run = await prisma.contractReviewRun.findFirst({ where: { taskId: task.id, state: "COMPLETED" }, orderBy: { createdAt: "desc" }, include: { changeSets: true } });
  const cs = run?.changeSets ?? [];
  const resumo = output.summary.slice(0, 1500);
  const achados = output.findings.map((f) => ({ severity: f.severity, description: f.description.slice(0, 400), suggestedText: f.suggestedText?.slice(0, 800) ?? null }));

  if (output.questions.length || !cs.length) {
    await prisma.contractMessage.update({ where: { id: user.id }, data: { state: output.questions.length ? "NEEDS_INPUT" : "COMPLETED", failureCode: null, changeSetIds: cs.map((c) => c.id), questions: output.questions.slice(0, 10) } });
    await responder(user, resumo, { questions: output.questions.slice(0, 10), details: { findings: achados, changeSetIds: cs.map((c) => c.id) } as Prisma.InputJsonValue });
    return;
  }
  // Etapa 7 (correção da 6): alteração que o Finance não sabe aplicar (tabela, caixa de texto,
  // campo, cronograma) NUNCA vira edição parcial nem "concluída": nada é aplicado.
  const naoSuportadas = cs.filter((c) => !c.applicable);
  if (naoSuportadas.length) {
    await prisma.contractMessage.update({ where: { id: user.id }, data: { state: "FAILED", failureCode: "EDIT_NOT_SUPPORTED", changeSetIds: cs.map((c) => c.id) } });
    await responder(
      user,
      "Não apliquei nada: parte do pedido não pode ser feita pelo chat. " +
        naoSuportadas.map((c) => `${c.targetId}: ${c.notApplicableReason ?? "não suportado"}`).join(" ") +
        " Para essa parte: baixe o DOCX (aba Documento), edite no Word e importe o arquivo como nova versão — ela passa pelas mesmas conferências e revisões.",
      { failureCode: "EDIT_NOT_SUPPORTED", details: { changes: cs.map((c) => ({ id: c.id, targetId: c.targetId, before: c.beforeValue, after: c.afterValue, materialImpact: c.materialImpact, applicable: c.applicable, reason: c.notApplicableReason })), unsupported: true } as Prisma.InputJsonValue }
    );
    return;
  }
  const r = await applyChangeSets(cs.map((c) => c.id), user.content.slice(0, 1000).padEnd(10, "."), { id: inp.requestedById, label: inp.requestedByLabel ?? "pessoa", origin: "CHAT" }, { messageId: user.id });
  const impactos = [...new Set(cs.map((c) => IMPACTO[c.materialImpact] ?? c.materialImpact))];
  const detalhes = { changes: cs.map((c) => ({ id: c.id, targetId: c.targetId, before: c.beforeValue, after: c.afterValue, materialImpact: c.materialImpact })), findings: achados, impacts: impactos };
  if (r.ok) {
    await prisma.contractMessage.update({ where: { id: user.id }, data: { state: "APPLIED", failureCode: null, changeSetIds: cs.map((c) => c.id), resultVersionId: r.versionId } });
    await responder(user, `Criei a versão v${r.versionNumber}. ${resumo}`, { resultVersionId: r.versionId, details: { ...detalhes, versionId: r.versionId } as Prisma.InputJsonValue });
    return;
  }
  if (r.code === "NEEDS_INPUT") {
    await prisma.contractMessage.update({ where: { id: user.id }, data: { state: "NEEDS_INPUT", failureCode: null, changeSetIds: cs.map((c) => c.id), questions: (r.questions ?? []).slice(0, 10) } });
    await responder(user, "Antes de alterar, preciso de uma decisão sua. Nada foi aplicado.", { questions: (r.questions ?? []).slice(0, 10), details: detalhes as Prisma.InputJsonValue });
    return;
  }
  const conflito = r.code === "CONFLICT" || r.code === "STALE";
  await prisma.contractMessage.update({ where: { id: user.id }, data: { state: conflito ? "CONFLICT" : "FAILED", failureCode: r.code ?? "APPLY_FAILED", changeSetIds: cs.map((c) => c.id) } });
  await responder(user, conflito ? "A versão mudou enquanto eu preparava a alteração. Nada foi aplicado: atualize e peça de novo." : `Não consegui aplicar: ${r.error}`, { failureCode: r.code ?? "APPLY_FAILED", details: detalhes as Prisma.InputJsonValue });
}

/** Reflete na mensagem o estado da tarefa do editor que NÃO terminou bem (recusa, inválida, obsoleta, ambígua). */
export async function syncChatFromTask(taskId: string): Promise<void> {
  const t = await prisma.contractAutomationTask.findFirst({ where: { id: taskId } });
  if (!t || t.kind !== "editor") return;
  const inp = (t.input ?? {}) as EditorInput;
  if (!inp.messageId) return;
  const user = await prisma.contractMessage.findFirst({ where: { id: inp.messageId, role: "USER" } });
  if (!user || !["QUEUED", "PROCESSING"].includes(user.state)) return;
  const mapa: Record<string, ContractMessage["state"] | null> = {
    PENDING: "QUEUED", RETRY_SCHEDULED: "QUEUED", LEASED: "PROCESSING", NEEDS_ATTENTION: "FAILED", NEEDS_RECONCILIATION: "FAILED", STALE: "STALE", CANCELED: "FAILED", COMPLETED: null, WAITING_EXTERNAL: "PROCESSING",
  };
  const novo = mapa[t.state];
  if (!novo || novo === user.state) return;
  // Código só nas falhas definitivas. Recusa recuperável (nova tentativa na fila/em curso) não deixa erro atual na
  // mensagem; o histórico das tentativas fica na tarefa e na auditoria.
  const definitiva = novo === "FAILED" || novo === "STALE";
  await prisma.contractMessage.update({ where: { id: user.id }, data: { state: novo, failureCode: definitiva ? t.failureCode : null } });
  if (definitiva) {
    await responder(user, novo === "STALE" ? "A versão mudou antes da resposta do editor. Nada foi aplicado." : `O editor não devolveu uma alteração válida (${t.failureCode ?? "falha"}). Nada foi aplicado; uma pessoa pode repetir a tarefa.`, { failureCode: t.failureCode });
  }
}
