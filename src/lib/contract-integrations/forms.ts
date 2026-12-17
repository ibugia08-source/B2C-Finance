import { createHash } from "crypto";
import type { ContractFormConnection, ContractFormMapping, ContractFormSyncWindow, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { applyPartyField, FIELD_CATALOG, partyFieldValue } from "@/lib/contracts/fields";
import { emptyParties, type ContractParties } from "@/lib/contracts/parties";
import { onlyDigits } from "@/lib/contracts/documents";
import { partiesFromSnapshot, snapshotData } from "@/lib/services/contract-generation";
import { enqueueTasks, type Db } from "@/lib/contract-automation/engine";
import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import { getForm, listResponsesPage, parseFormReference, type FormInfo, type FormQuestion, type FormResponseRow } from "@/lib/google/forms";
import { GoogleError } from "@/lib/google/http";

/**
 * GOOGLE FORMS → ENTRADAS (Etapa 3).
 *
 * Regras (01-ARQUITETURA §8, 02-PROCESSOS):
 *  · perguntas mapeadas por questionId (não por título); mapeamento é
 *    versionado e imutável — cada revisão de resposta guarda a versão usada;
 *  · sincronização em JANELAS: cada página é uma tarefa forms_sync_page da
 *    fila da Etapa 2; respostas da página e o avanço da janela são gravados
 *    na MESMA transação; o cursor do formulário só avança quando a janela
 *    termina (todas as páginas gravadas), e passa a ser o INÍCIO da janela —
 *    a próxima busca recomeça antes dele (sobreposição) e a deduplicação
 *    (responseId + hash) absorve a repetição;
 *  · antes da data de corte (ou sem ela) = HISTÓRICO; a partir dela =
 *    INCREMENTAL. Nos dois casos a resposta nova fica SÓ na caixa de Entradas
 *    (PENDING_REVIEW): sem dossiê, fonte, cliente, fato para a automação ou
 *    tarefa documental (as páginas forms_sync_page continuam sendo tarefas da
 *    fila). O dossiê só nasce na ação humana "Gerar contrato"; o modo apenas
 *    decide se essa ação emite o fato da automação. Incremental exige data de corte;
 *  · resposta EDITADA no Forms = nova revisão; a anterior fica (SUPERSEDED).
 *    Se já existe dossiê, a revisão vira evidência PENDENTE — nunca altera
 *    partes, termos ou versão (aprovado/enviado continua intacto);
 *  · cliente nunca é unido sozinho: o sistema só SUGERE candidatos.
 */

/**
 * Respostas por página (= por execução da tarefa). Cada resposta incremental
 * custa ~11 consultas (≈5 s com a latência medida abaixo); uma página precisa
 * caber, com folga, no limite da função do host (Vercel Pro com Fluid
 * compute: 300 s por invocação, sem maxDuration próprio no projeto):
 * 10 respostas ≈ 50 s + ~15 s de fila/leitura. Antes eram 100 (≈ 8 min).
 */
export const SYNC_PAGE_SIZE = 10;

/**
 * Transações da sincronização (20/10/2026). Medido na homologação, em transações
 * READ ONLY pelo pooler: ~0,41–0,46 s por consulta (função em gru1, banco em
 * us-west-2). Com o prazo padrão do Prisma (5 s), 9 consultas couberam e 16
 * falharam sempre com P2028. A página inteira numa transação só exigia ≈14
 * consultas para UMA resposta incremental que abre dossiê — mecanismo
 * reproduzido e consistente com o incidente de 20/10 (janela OPEN, nada
 * gravado, FORMS_PAGE_ERROR). A exceção original não foi registrada; por isso
 * as falhas de banco agora gravam código seguro. Agora: uma transação por
 * resposta (≤ ~11 consultas) e uma transação final curta que cerca e avança
 * a janela — cada uma com prazo explícito e folga para essa latência.
 */
export const FORMS_TX = { timeout: 20_000, maxWait: 10_000 } as const;
const INCREMENTAL_EVERY_MS = 5 * 60_000;
const FULL_SWEEP_EVERY_MS = 24 * 3_600_000;

/** Campos cadastrais que uma pergunta pode alimentar (empresa e representante — nunca comerciais). */
export const FORM_FIELD_OPTIONS = FIELD_CATALOG.filter((f) => f.family !== "commercial").map((f) => ({ value: f.value, label: f.label }));
const ALLOWED = new Set(FORM_FIELD_OPTIONS.map((f) => f.value));

/** Ficha cadastral mínima (02-PROCESSOS: partes). */
export const REQUIRED_INTAKE_FIELDS = [
  "client.legalName",
  "client.document",
  "client.address",
  "client.email",
  "representative.name",
  "representative.cpf",
  "representative.email",
] as const;

export type MappingEntry = { questionId: string; title: string; kind: string; fieldPath: string };
type Actor = { userId: string; email: string };

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export function answersHash(answers: Record<string, string[]>): string {
  return sha(JSON.stringify(Object.keys(answers).sort().map((k) => [k, answers[k]])));
}

// ---------------------------------------------------------------------------
// Configuração do formulário e do mapeamento
// ---------------------------------------------------------------------------

/** Diferenças estruturais que invalidam o mapeamento vigente. */
export function structureProblems(questions: FormQuestion[], mapping: { entries: MappingEntry[] } | null): string[] {
  if (!mapping) return [];
  const atual = new Map(questions.map((q) => [q.questionId, q]));
  const out: string[] = [];
  for (const e of mapping.entries) {
    const q = atual.get(e.questionId);
    if (!q) out.push(`QUESTION_REMOVED:${e.questionId}`);
    else if (q.kind !== e.kind) out.push(`QUESTION_KIND_CHANGED:${e.questionId}`);
  }
  return out;
}

/** Perguntas novas (sem mapeamento): pendência administrativa, não bloqueia. */
export function unmappedQuestions(questions: FormQuestion[], mapping: { entries: MappingEntry[] } | null): FormQuestion[] {
  const m = new Set((mapping?.entries ?? []).map((e) => e.questionId));
  return questions.filter((q) => !m.has(q.questionId));
}

async function currentMapping(db: Db, conn: Pick<ContractFormConnection, "id" | "currentMappingVersion">): Promise<(ContractFormMapping & { entries: MappingEntry[] }) | null> {
  if (conn.currentMappingVersion < 1) return null;
  const m = await db.contractFormMapping.findFirst({ where: { formConnectionId: conn.id, version: conn.currentMappingVersion } });
  return m ? ({ ...m, entries: m.entries as unknown as MappingEntry[] } as any) : null;
}

/**
 * Configura (ou relê) o formulário pelo formId/URL de edição. Lê o
 * formulário com a conta conectada: se ela não tem acesso, nada é gravado.
 */
export async function configureForm(input: string, actor: Actor): Promise<{ ok: true; formConnectionId: string; problems: string[] } | { ok: false; error: string }> {
  const ref = parseFormReference(input);
  if (!ref.ok) return ref;
  const conn = await prisma.contractIntegrationConnection.findFirst({ where: { provider: "GOOGLE" }, select: { id: true, ownerId: true } });
  if (!conn) return { ok: false, error: "Conecte a conta Google primeiro." };
  let info: FormInfo;
  try {
    info = await getForm(ref.formId);
  } catch (e) {
    return { ok: false, error: googleMessage(e, "formulário") };
  }
  const existente = await prisma.contractFormConnection.findFirst({ where: { formId: info.formId } });
  const problems = existente ? structureProblems(info.questions, await currentMapping(prisma, existente)) : [];
  const data = {
    connectionId: conn.id,
    title: info.title,
    responderUri: info.responderUri,
    formRevisionId: info.revisionId,
    questions: info.questions as unknown as Prisma.InputJsonValue,
    validatedAt: new Date(),
    lastErrorCode: problems.length ? problems[0].slice(0, 80) : null,
  };
  const fc = existente
    ? await prisma.contractFormConnection.update({
        where: { id: existente.id },
        data: { ...data, state: problems.length ? "NEEDS_MAPPING" : existente.state === "DRAFT" || existente.state === "NEEDS_MAPPING" ? "VALIDATED" : existente.state },
      })
    : await prisma.contractFormConnection.create({ data: { ownerId: conn.ownerId, formId: info.formId, state: "VALIDATED", configuredById: actor.userId, ...data } });
  if (!existente) await auditEvent(prisma as any, "ContractFormConnection", fc.id, "CREATE", { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_CONFIGURED" });
  return { ok: true, formConnectionId: fc.id, problems };
}

/** Nova versão do mapeamento. Só campos cadastrais; cada campo no máximo uma vez. */
export async function saveFormMapping(formConnectionId: string, rows: { questionId: string; fieldPath: string }[], actor: Actor) {
  const fc = await prisma.contractFormConnection.findFirst({ where: { id: formConnectionId } });
  if (!fc) return { ok: false as const, error: "Formulário não encontrado." };
  const questions = new Map((fc.questions as unknown as FormQuestion[]).map((q) => [q.questionId, q]));
  const usados = new Set<string>();
  const entries: MappingEntry[] = [];
  for (const r of rows) {
    if (!r.fieldPath) continue;
    const q = questions.get(r.questionId);
    if (!q) return { ok: false as const, error: "Pergunta não existe na última leitura do formulário — releia o formulário." };
    if (!ALLOWED.has(r.fieldPath)) return { ok: false as const, error: "Campo não permitido: o formulário só preenche dados da empresa e do representante." };
    if (usados.has(r.fieldPath)) return { ok: false as const, error: "Cada campo só pode vir de uma pergunta." };
    usados.add(r.fieldPath);
    entries.push({ questionId: q.questionId, title: q.title, kind: q.kind, fieldPath: r.fieldPath });
  }
  if (entries.length === 0) return { ok: false as const, error: "Mapeie ao menos uma pergunta." };
  const version = fc.currentMappingVersion + 1;
  await prisma.$transaction(async (tx) => {
    await tx.contractFormMapping.create({
      data: { ownerId: fc.ownerId, formConnectionId: fc.id, version, formRevisionId: fc.formRevisionId, entries: entries as unknown as Prisma.InputJsonValue, createdById: actor.userId },
    });
    // Só volta a sincronizar se a estrutura conferir com o novo mapeamento.
    const okEstrutura = structureProblems(fc.questions as unknown as FormQuestion[], { entries }).length === 0;
    await tx.contractFormConnection.update({
      where: { id: fc.id },
      data: {
        currentMappingVersion: version,
        state: fc.state === "NEEDS_MAPPING" && okEstrutura ? (fc.cutoffAt ? "ACTIVE" : "VALIDATED") : fc.state,
        lastErrorCode: okEstrutura ? null : fc.lastErrorCode,
      },
    });
    await auditUpdate(tx as any, "ContractFormConnection", fc.id, { mappingVersion: fc.currentMappingVersion }, { mappingVersion: version }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_MAPPING_VERSION" });
  });
  return { ok: true as const, version };
}

/**
 * Data de corte EXPLÍCITA e ativação do incremental. Respostas anteriores
 * continuam só como histórico (Entradas). Uma vez ativo, mudar o corte
 * exige pausar antes.
 */
export async function activateIncremental(formConnectionId: string, cutoffAt: Date, actor: Actor, now: Date = new Date()) {
  const fc = await prisma.contractFormConnection.findFirst({ where: { id: formConnectionId } });
  if (!fc) return { ok: false as const, error: "Formulário não encontrado." };
  if (Number.isNaN(cutoffAt.getTime())) return { ok: false as const, error: "Data de corte inválida." };
  if (cutoffAt.getTime() > now.getTime() + 30 * 86_400_000) return { ok: false as const, error: "Data de corte muito distante no futuro." };
  if (fc.state === "ACTIVE") return { ok: false as const, error: "Pause o processamento antes de mudar a data de corte." };
  if (fc.state === "NEEDS_MAPPING" || fc.state === "DRAFT") return { ok: false as const, error: "Valide o formulário e o mapeamento antes." };
  if (fc.currentMappingVersion < 1) return { ok: false as const, error: "Crie o mapeamento das perguntas antes." };
  // Janela incremental pendente foi aberta com o corte vigente: trocar o corte
  // agora mudaria a classificação das respostas dela sem ninguém perceber.
  const pendente = await prisma.contractFormSyncWindow.findFirst({ where: { formConnectionId: fc.id, state: "OPEN", mode: "INCREMENTAL" }, select: { id: true } });
  if (pendente && fc.cutoffAt && fc.cutoffAt.getTime() !== cutoffAt.getTime()) {
    return { ok: false as const, error: `Há uma sincronização incremental pendente aberta com o corte ${fc.cutoffAt.toISOString()}. Reative com a MESMA data de corte e use “Retomar sincronização pendente”.` };
  }
  await prisma.contractFormConnection.update({
    where: { id: fc.id },
    data: { state: "ACTIVE", cutoffAt, cutoffSetById: actor.userId, cursorAt: fc.cursorAt && fc.cursorAt > cutoffAt ? fc.cursorAt : cutoffAt },
  });
  await auditUpdate(prisma as any, "ContractFormConnection", fc.id, { state: fc.state, cutoffAt: fc.cutoffAt }, { state: "ACTIVE", cutoffAt }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_INCREMENTAL_ACTIVATED" });
  return { ok: true as const };
}

export async function pauseForm(formConnectionId: string, actor: Actor) {
  const fc = await prisma.contractFormConnection.findFirst({ where: { id: formConnectionId } });
  if (!fc) return { ok: false as const, error: "Formulário não encontrado." };
  if (fc.state !== "ACTIVE") return { ok: false as const, error: "Formulário não está ativo." };
  await prisma.contractFormConnection.update({ where: { id: fc.id }, data: { state: "PAUSED" } });
  await auditUpdate(prisma as any, "ContractFormConnection", fc.id, { state: fc.state }, { state: "PAUSED" }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_PAUSED" });
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Janelas → tarefas forms_sync_page (fila da Etapa 2)
// ---------------------------------------------------------------------------

export const pageBusinessKey = (windowId: string, page: number) => `forms_sync_page:${windowId}:${page}`;

/** Abre uma janela (no máximo uma aberta por formulário) e enfileira a 1ª página. */
export async function openSyncWindow(
  db: Db,
  fc: Pick<ContractFormConnection, "id" | "ownerId" | "cursorAt" | "overlapSeconds">,
  p: { kind: "history" | "incremental" | "full"; key: string; now: Date; requestedById?: string | null }
): Promise<{ windowId: string; taskCreated: boolean } | null> {
  const filterFrom = p.kind === "incremental" && fc.cursorAt ? new Date(fc.cursorAt.getTime() - fc.overlapSeconds * 1000) : null;
  // Índice único parcial: uma janela OPEN por formulário; chave única por janela.
  const criada = await db.$queryRaw<{ id: string }[]>`
    INSERT INTO "ContractFormSyncWindow" ("id", "ownerId", "formConnectionId", "windowKey", "mode", "filterFrom", "startedAt", "state", "requestedById", "createdAt", "updatedAt")
    VALUES (${`fsw_${createHash("sha256").update(`${fc.id}:${p.key}`).digest("hex").slice(0, 24)}`}, ${fc.ownerId}, ${fc.id}, ${p.key},
            ${p.kind === "history" ? "HISTORY" : "INCREMENTAL"}::"ContractFormSyncMode", ${filterFrom}, ${p.now}, 'OPEN', ${p.requestedById ?? null}, ${p.now}, ${p.now})
    ON CONFLICT DO NOTHING
    RETURNING "id"`;
  if (criada.length === 0) return null;
  const windowId = criada[0].id;
  const n = await enqueueTasks(db, [
    { ownerId: fc.ownerId, channel: "OPERATION", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: pageBusinessKey(windowId, 0) },
  ]);
  return { windowId, taskCreated: n === 1 };
}

/** Pedido manual (tela): importação do histórico ou sincronização agora. */
export async function requestFormSync(formConnectionId: string, kind: "history" | "incremental", actor: Actor, now: Date = new Date()) {
  const fc = await prisma.contractFormConnection.findFirst({ where: { id: formConnectionId }, include: { connection: { select: { state: true } } } });
  if (!fc) return { ok: false as const, error: "Formulário não encontrado." };
  if (fc.connection.state !== "ACTIVE" && fc.connection.state !== "INSUFFICIENT_SCOPE") return { ok: false as const, error: "Conexão Google pausada — reconecte a conta." };
  if (fc.currentMappingVersion < 1) return { ok: false as const, error: "Crie o mapeamento das perguntas antes." };
  if (fc.state === "NEEDS_MAPPING") return { ok: false as const, error: "O formulário mudou: revise o mapeamento antes de sincronizar." };
  if (kind === "incremental" && fc.state !== "ACTIVE") return { ok: false as const, error: "Defina a data de corte e ative o processamento incremental antes." };
  const aberta = await prisma.contractFormSyncWindow.findFirst({ where: { formConnectionId: fc.id, state: "OPEN" }, select: { id: true } });
  if (aberta) return { ok: false as const, error: "Já há uma sincronização em andamento para este formulário." };
  const key = `${kind === "history" ? "hist" : "man"}:${fc.id}:${now.getTime()}`;
  const w = await prisma.$transaction(async (tx) => openSyncWindow(tx as unknown as Db, fc, { kind: kind === "history" ? "history" : "incremental", key, now, requestedById: actor.userId }));
  if (!w) return { ok: false as const, error: "Já há uma sincronização em andamento para este formulário." };
  return { ok: true as const, windowId: w.windowId };
}

/**
 * Retomada EXPLÍCITA de uma janela que ficou aberta (ex.: falha transitória).
 * Não cria janela nova nem mexe em cursor/corte: devolve a tarefa da página
 * que falta (`pagesDone`), que a tela executa pela mesma fila. Repetir é
 * seguro: a cerca da página e a deduplicação impedem gravação dupla.
 * Janela incremental com o formulário pausado NÃO é retomada (reative antes,
 * com a MESMA data de corte).
 */
export async function findPendingSyncTask(formConnectionId: string): Promise<{ ok: true; taskId: string; windowId: string } | { ok: false; error: string }> {
  const fc = await prisma.contractFormConnection.findFirst({ where: { id: formConnectionId }, select: { id: true, state: true, cutoffAt: true } });
  if (!fc) return { ok: false, error: "Formulário não encontrado." };
  const w = await prisma.contractFormSyncWindow.findFirst({ where: { formConnectionId: fc.id, state: "OPEN" }, orderBy: { createdAt: "asc" }, select: { id: true, mode: true, pagesDone: true } });
  if (!w) return { ok: false, error: "Não há sincronização pendente para este formulário." };
  if (w.mode === "INCREMENTAL" && fc.state !== "ACTIVE") {
    return { ok: false, error: `O formulário está ${fc.state === "PAUSED" ? "pausado" : "inativo"}: a sincronização pendente não é processada assim. Reative o incremental com a MESMA data de corte${fc.cutoffAt ? ` (${fc.cutoffAt.toISOString()})` : ""} e retome.` };
  }
  const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "forms_sync_page", businessKey: pageBusinessKey(w.id, w.pagesDone) }, select: { id: true, state: true, attempt: true, maxAttempts: true, failureCode: true } });
  if (!t) return { ok: false, error: "A tarefa da próxima página desta sincronização não foi encontrada." };
  if (t.state === "LEASED") return { ok: false, error: "Esta sincronização está sendo processada agora por outra execução. Aguarde e atualize a página." };
  if ((t.state !== "PENDING" && t.state !== "RETRY_SCHEDULED") || t.attempt >= t.maxAttempts) {
    return { ok: false, error: `A tarefa desta sincronização está em ${t.state}${t.failureCode ? ` (código ${t.failureCode})` : ""} e não pode ser retomada por aqui.` };
  }
  return { ok: true, taskId: t.id, windowId: w.id };
}

export type ResultadoSincronizacao = "CONCLUIDA" | "EM_FILA" | "OCUPADA" | "NOVA_TENTATIVA" | "FALHOU";

/**
 * O que a tela pode afirmar depois de executar uma sincronização. Só a janela
 * COMPLETED é "Sincronizado"; nova tentativa, tarefa ocupada, fila e falha
 * têm textos próprios (antes: tudo virava "Sincronizado").
 */
export function classificarSincronizacao(p: {
  janela: { state: string; responsesSeen: number; revisionsCreated: number; failureCode: string | null } | null;
  tarefa: { state: string; failureCode: string | null } | null;
  execucao: { steps: number; lastState: string };
}): { resultado: ResultadoSincronizacao; mensagem: string } {
  const j = p.janela;
  if (!j) return { resultado: "FALHOU", mensagem: "A sincronização não foi encontrada." };
  if (j.state === "COMPLETED") {
    return { resultado: "CONCLUIDA", mensagem: `Sincronizado: ${j.responsesSeen} resposta(s) lida(s), ${j.revisionsCreated} revisão(ões) nova(s).` };
  }
  // Gravação parcial: revisões já salvas por esta janela nunca ficam escondidas.
  const gravado =
    j.revisionsCreated > 0
      ? `${j.revisionsCreated} revisão(ões) desta sincronização já foram gravadas (não serão duplicadas). `
      : "Nenhuma revisão desta sincronização foi gravada. ";
  if (j.state === "FAILED") {
    return { resultado: "FALHOU", mensagem: `A sincronização falhou (código ${j.failureCode ?? "sem código"}). ${gravado}O cursor não avançou.` };
  }
  const t = p.tarefa;
  if (t?.state === "RETRY_SCHEDULED") {
    return { resultado: "NOVA_TENTATIVA", mensagem: `Falha temporária (código ${t.failureCode ?? "sem código"}). ${gravado}O restante não foi concluído e o cursor não avançou; nova tentativa programada — use “Retomar sincronização pendente”.` };
  }
  if (t?.state === "LEASED" || (p.execucao.steps === 0 && p.execucao.lastState === "BUSY")) {
    return { resultado: "OCUPADA", mensagem: "Esta sincronização está sendo processada por outra execução; nada foi feito por este clique." };
  }
  if (t && (t.state === "NEEDS_ATTENTION" || t.state === "NEEDS_RECONCILIATION" || t.state === "FAILED")) {
    return { resultado: "FALHOU", mensagem: `A sincronização precisa de atenção (código ${t.failureCode ?? "sem código"}). ${gravado}O cursor não avançou.` };
  }
  return { resultado: "EM_FILA", mensagem: `Em andamento: ${j.responsesSeen} resposta(s) lida(s) e ${j.revisionsCreated} revisão(ões) gravada(s) até agora; o restante continua na fila — use “Retomar sincronização pendente”.` };
}

/** Lê janela + tarefa da página pendente e classifica (para a tela). */
export async function describeSyncResult(windowId: string, execucao: { steps: number; lastState: string }) {
  const janela = await prisma.contractFormSyncWindow.findFirst({ where: { id: windowId }, select: { state: true, pagesDone: true, responsesSeen: true, revisionsCreated: true, failureCode: true } });
  const tarefa = janela
    ? await prisma.contractAutomationTask.findFirst({ where: { kind: "forms_sync_page", businessKey: pageBusinessKey(windowId, janela.pagesDone) }, select: { state: true, failureCode: true } })
    : null;
  return classificarSincronizacao({ janela, tarefa, execucao });
}

/**
 * Tick: janelas incrementais a cada 5 min e uma varredura completa por dia
 * (a documentação não garante qual data o filtro `timestamp` compara;
 * a varredura completa pega respostas EDITADAS com createTime antigo).
 * Só formulários ACTIVE de conexões ACTIVE. Cada janela tem chave única.
 */
export async function tickForms(ownerId: string, now: Date): Promise<number> {
  const forms = await prisma.contractFormConnection.findMany({
    where: { ownerId, state: "ACTIVE", connection: { state: "ACTIVE" } },
    select: { id: true, ownerId: true, cursorAt: true, overlapSeconds: true, lastSyncCompletedAt: true },
  });
  let n = 0;
  for (const fc of forms) {
    if (fc.lastSyncCompletedAt && now.getTime() - fc.lastSyncCompletedAt.getTime() < INCREMENTAL_EVERY_MS) continue;
    const fullFeita = await prisma.contractFormSyncWindow.findFirst({
      where: { formConnectionId: fc.id, filterFrom: null, state: "COMPLETED", completedAt: { gt: new Date(now.getTime() - FULL_SWEEP_EVERY_MS) } },
      select: { id: true },
    });
    const kind = fullFeita ? "incremental" : "full";
    const bucket = kind === "full" ? now.toISOString().slice(0, 10) : String(Math.floor(now.getTime() / INCREMENTAL_EVERY_MS));
    const w = await prisma.$transaction(async (tx) => openSyncWindow(tx as unknown as Db, fc, { kind, key: `${kind}:${fc.id}:${bucket}`, now }));
    if (w?.taskCreated) n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Uma página (adaptador da operação forms_sync_page)
// ---------------------------------------------------------------------------

export function partiesFromAnswers(answers: Record<string, string[]>, entries: MappingEntry[]): { parties: ContractParties; used: { fieldPath: string; value: string; location: string }[] } {
  const parties = emptyParties();
  const used: { fieldPath: string; value: string; location: string }[] = [];
  for (const e of entries) {
    const v = (answers[e.questionId] ?? []).join(", ").trim();
    if (!v) continue;
    applyPartyField(parties, e.fieldPath, v);
    used.push({ fieldPath: e.fieldPath, value: v.slice(0, 2000), location: `Pergunta "${e.title}" (${e.questionId})` });
  }
  // O banco só aceita documento com tamanho válido: inválido fica só na evidência.
  if (![11, 14].includes(parties.company.documentNumber.length)) parties.company.documentNumber = "";
  if (parties.representative.cpf.length !== 11) parties.representative.cpf = "";
  return { parties, used };
}

/** Campos da ficha mínima que a resposta NÃO trouxe (pela versão de mapeamento dela). */
export function missingIntakeFields(answers: Record<string, string[]>, entries: MappingEntry[]): string[] {
  const { parties } = partiesFromAnswers(answers, entries);
  return REQUIRED_INTAKE_FIELDS.filter((f) => !(partyFieldValue(f, parties) ?? "").trim());
}

const externalRef = (formId: string, responseId: string) => `gforms:${formId}:${responseId}`;

/** Dossiê de ENTRADA a partir de uma revisão (sem cliente, sem modelo, sem condição comercial). */
async function openIntakeCase(
  tx: Db,
  sub: { ownerId: string; responseId: string; revision: number; contentHash: string; answers: Record<string, string[]>; mappingVersion: number; lastSubmittedTime: Date },
  fc: Pick<ContractFormConnection, "formId" | "title">,
  entries: MappingEntry[],
  emitFact: boolean,
  actor: { id: string | null; label: string }
) {
  const { parties, used } = partiesFromAnswers(sub.answers, entries);
  const nome = parties.company.tradeName || parties.company.legalName || "resposta do Forms";
  const kase = await tx.contractCase.create({
    data: { ownerId: sub.ownerId, title: `${fc.title ?? "Google Forms"} — ${nome}`.slice(0, 200), origin: "FORM", documentState: "INTAKE", partiesRevision: 1 },
  });
  await tx.contractPartySnapshot.create({ data: { ownerId: sub.ownerId, ...snapshotData(kase.id, 1, parties, actor.id) } });
  const source = await tx.contractSource.create({
    data: {
      ownerId: sub.ownerId, caseId: kase.id, type: "FORM", label: `Google Forms — ${fc.title ?? fc.formId}`.slice(0, 200),
      externalRef: externalRef(fc.formId, sub.responseId), versionLabel: `revisão ${sub.revision}`, contentHash: sub.contentHash,
      payload: { answers: sub.answers, mappingVersion: sub.mappingVersion, lastSubmittedTime: sub.lastSubmittedTime.toISOString() } as Prisma.InputJsonValue,
      receivedAt: sub.lastSubmittedTime,
    },
  });
  if (used.length) {
    await tx.contractFieldEvidence.createMany({
      data: used.map((u) => ({ ownerId: sub.ownerId, caseId: kase.id, sourceId: source.id, fieldPath: u.fieldPath, value: u.value, location: u.location })),
    });
  }
  if (emitFact) {
    await tx.contractIntegrationOutbox.create({
      data: { ownerId: sub.ownerId, eventType: "contract.intake_received", caseId: kase.id, dedupeKey: `intake_received:${source.id}`, payload: { sourceId: source.id } },
    });
  }
  await auditEvent(tx as any, "ContractCase", kase.id, "CREATE", { origin: actor.id ? "UI" : "JOB", actorId: actor.id, actorEmail: actor.label, reason: "Entrada pelo Google Forms", correlationId: kase.id });
  return { caseId: kase.id, sourceId: source.id };
}

/**
 * Revisão nova de resposta já ligada a dossiê: fonte nova + evidências
 * PENDENTES comparadas com as partes vigentes. Nada do dossiê é alterado.
 */
async function attachRevisionToCase(
  tx: Db,
  caseId: string,
  sub: { ownerId: string; responseId: string; revision: number; contentHash: string; answers: Record<string, string[]>; mappingVersion: number; lastSubmittedTime: Date },
  fc: Pick<ContractFormConnection, "formId" | "title">,
  entries: MappingEntry[]
): Promise<{ sourceId: string; protectedCase: boolean }> {
  const kase = await tx.contractCase.findFirst({ where: { id: caseId }, include: { parties: { orderBy: { revision: "desc" }, take: 1 }, versions: { select: { status: true } } } });
  const protegido =
    !!kase &&
    (kase.documentState === "APPROVED" || kase.signatureState !== "NOT_SENT" || kase.versions.some((v) => v.status === "APPROVED" || v.status === "SIGNED"));
  const vigente = kase?.parties[0] ? partiesFromSnapshot(kase.parties[0]) : emptyParties();
  const source = await tx.contractSource.create({
    data: {
      ownerId: sub.ownerId, caseId, type: "FORM", label: `Google Forms — ${fc.title ?? fc.formId} (resposta editada)`.slice(0, 200),
      externalRef: externalRef(fc.formId, sub.responseId), versionLabel: `revisão ${sub.revision}`, contentHash: sub.contentHash,
      payload: { answers: sub.answers, mappingVersion: sub.mappingVersion, lastSubmittedTime: sub.lastSubmittedTime.toISOString() } as Prisma.InputJsonValue,
      receivedAt: sub.lastSubmittedTime,
    },
  });
  const { used } = partiesFromAnswers(sub.answers, entries);
  const linhas = used
    .map((u) => {
      const antes = partyFieldValue(u.fieldPath, vigente) ?? "";
      const norm = (s: string) => (/document|cpf|postalCode/.test(u.fieldPath) ? onlyDigits(s) : s.trim());
      return { u, antes, muda: norm(antes) !== norm(u.value) };
    })
    .filter((x) => x.muda);
  if (linhas.length) {
    await tx.contractFieldEvidence.createMany({
      data: linhas.map(({ u, antes }) => ({
        ownerId: sub.ownerId, caseId, sourceId: source.id, fieldPath: u.fieldPath, value: u.value, previousValue: antes || null,
        location: u.location, conflict: !!antes, decision: "PENDING" as const,
        note: protegido ? "Resposta alterada no Forms DEPOIS de aprovação/envio — o contrato não foi alterado; decidir." : "Resposta alterada no Forms — decidir se a ficha muda.",
      })),
    });
  }
  return { sourceId: source.id, protectedCase: protegido };
}

type Persistido = "created" | "duplicate" | "edited";

/**
 * Contador da janela na MESMA transação da revisão: se a página falhar depois,
 * o que já foi gravado continua contado (e a nova tentativa, que deduplica,
 * não conta de novo).
 */
async function contarRevisao(tx: Db, windowId: string) {
  await tx.contractFormSyncWindow.updateMany({ where: { id: windowId }, data: { revisionsCreated: { increment: 1 } } });
}

/** Falha com código próprio e seguro (sem dados), que NÃO avança a janela. */
class FalhaSegura extends Error {
  constructor(public readonly code: string) {
    super(code);
    this.name = "FalhaSegura";
  }
}

/** A mesma revisão de conteúdo já gravada está íntegra (dossiê/fonte presentes quando o estado exige)? */
function revisaoIntegra(s: { state: string; caseId: string | null; sourceId: string | null }) {
  if (s.state === "CASE_OPENED" || s.state === "UPDATE_PENDING") return !!s.caseId && !!s.sourceId;
  return true;
}

const TENTATIVAS_POR_RESPOSTA = 3;

/**
 * Grava uma resposta na transação dela. Conflito de unicidade (P2002) NÃO é
 * duplicata por si só: a transação foi desfeita, então reconsulta a revisão
 * com o MESMO responseId + hash. Existe e está íntegra → duplicata de verdade
 * (outra execução gravou). Outra revisão entrou ao mesmo tempo → reprocessa
 * com o estado novo (até 3 vezes). Qualquer outro caso → falha com código
 * seguro, e a janela não avança.
 */
async function gravarResposta(
  formConnectionId: string,
  mapping: { version: number; entries: MappingEntry[] },
  window: Pick<ContractFormSyncWindow, "id" | "mode">,
  row: FormResponseRow
): Promise<Persistido> {
  const hash = answersHash(row.answers);
  for (let tentativa = 1; ; tentativa++) {
    try {
      return await prisma.$transaction((tx) => persistResponse(tx as unknown as Db, formConnectionId, mapping, window, row), FORMS_TX);
    } catch (e) {
      if ((e as { code?: unknown } | null)?.code !== "P2002") throw e;
      const mesma = await prisma.contractFormSubmission.findFirst({
        where: { formConnectionId, responseId: row.responseId, contentHash: hash },
        select: { state: true, caseId: true, sourceId: true },
      });
      if (mesma) {
        if (revisaoIntegra(mesma)) return "duplicate";
        throw new FalhaSegura("FORMS_DUPLICATE_INCONSISTENT");
      }
      if (tentativa >= TENTATIVAS_POR_RESPOSTA) throw new FalhaSegura("FORMS_DB_UNIQUE_CONFLICT");
    }
  }
}

/** Formulário deixou de estar ACTIVE com uma janela incremental em curso. */
class FormularioNaoAtivo extends Error {
  constructor() {
    super("FORM_NOT_ACTIVE");
    this.name = "FormularioNaoAtivo";
  }
}

/**
 * Grava UMA resposta (dentro da transação dela). Lê o formulário de novo:
 * pausado no meio de uma janela incremental → interrompe SEM gravar, em vez
 * de reclassificar a resposta como HISTORY em silêncio.
 */
async function persistResponse(
  tx: Db,
  formConnectionId: string,
  mapping: { version: number; entries: MappingEntry[] },
  window: Pick<ContractFormSyncWindow, "id" | "mode">,
  r: FormResponseRow
): Promise<Persistido> {
  const fc = (await tx.contractFormConnection.findFirst({ where: { id: formConnectionId } }))!;
  if (window.mode === "INCREMENTAL" && fc.state !== "ACTIVE") throw new FormularioNaoAtivo();
  const hash = answersHash(r.answers);
  const revs = await tx.contractFormSubmission.findMany({ where: { formConnectionId: fc.id, responseId: r.responseId }, orderBy: { revision: "desc" } });
  if (revs.some((x) => x.contentHash === hash)) return "duplicate";
  const last = new Date(r.lastSubmittedTime);
  const mode = fc.state === "ACTIVE" && fc.cutoffAt && last >= fc.cutoffAt ? ("INCREMENTAL" as const) : ("HISTORY" as const);
  const anterior = revs[0] ?? null;
  const revision = (anterior?.revision ?? 0) + 1;
  const base = {
    ownerId: fc.ownerId, formConnectionId: fc.id, responseId: r.responseId, revision, contentHash: hash,
    createTime: new Date(r.createTime), lastSubmittedTime: last, answers: r.answers as unknown as Prisma.InputJsonValue,
    respondentEmail: r.respondentEmail, mappingVersion: mapping.version, mode, windowId: window.id,
  };
  if (!anterior) {
    // Primeira revisão (histórico OU incremental): só a lista de Entradas, sem dossiê, fonte, fato na outbox,
    // cliente ou tarefa documental (decisão de 29/10/2026). O dossiê nasce apenas em "Gerar contrato"
    // (startContractFromEntry → openCaseFromEntry), que emite o fato da automação para respostas incrementais.
    await tx.contractFormSubmission.create({ data: { ...base, state: "PENDING_REVIEW" } });
    await contarRevisao(tx, window.id);
    return "created";
  }
  // Resposta EDITADA: nova revisão, anterior preservada.
  await tx.contractFormSubmission.updateMany({ where: { formConnectionId: fc.id, responseId: r.responseId, state: { not: "SUPERSEDED" } }, data: { state: "SUPERSEDED" } });
  if (anterior.caseId) {
    const a = await attachRevisionToCase(tx, anterior.caseId, { ...base, answers: r.answers }, fc, mapping.entries);
    await tx.contractFormSubmission.create({ data: { ...base, state: "UPDATE_PENDING", caseId: anterior.caseId, sourceId: a.sourceId, linkedClientId: anterior.linkedClientId } });
  } else {
    await tx.contractFormSubmission.create({ data: { ...base, state: "PENDING_REVIEW", linkedClientId: anterior.linkedClientId } });
  }
  await contarRevisao(tx, window.id);
  return "edited";
}

function parsePageKey(businessKey: string): { windowId: string; page: number } | null {
  const m = /^forms_sync_page:(fsw_[a-f0-9]{24}):(\d{1,6})$/.exec(businessKey);
  return m ? { windowId: m[1], page: Number(m[2]) } : null;
}

/** Código SEGURO da falha (só código Prisma ou nome da classe; nunca a mensagem, que pode ter dados). */
export function codigoSeguroDeFalha(e: unknown): string {
  if (e instanceof FalhaSegura) return e.code;
  const code = (e as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^P\d{4}$/.test(code)) return code === "P2028" ? "FORMS_DB_TX_TIMEOUT" : `FORMS_DB_${code}`;
  const nome = e instanceof Error ? e.name : "";
  if (/^PrismaClient[A-Za-z]+Error$/.test(nome)) return `FORMS_DB_${nome.replace(/^PrismaClient|Error$/g, "").toUpperCase()}`.slice(0, 80);
  return ["TypeError", "RangeError", "SyntaxError", "ReferenceError"].includes(nome) ? `FORMS_PAGE_ERROR:${nome}` : "FORMS_PAGE_ERROR";
}

/**
 * Adaptador forms_sync_page: busca UMA página e grava cada resposta na
 * própria transação curta (repetir é seguro: a deduplicação por responseId +
 * hash pula o que já foi gravado). Depois, numa transação final cercada por
 * `pagesDone`, avança a janela e enfileira a próxima página — ou, na última,
 * conclui a janela e move o cursor. Falha no meio: a janela não avança, o
 * cursor fica, e a nova tentativa reprocessa a página sem duplicar.
 */
export async function runFormsSyncPage(ctx: OperationContext): Promise<OperationOutcome> {
  const key = parsePageKey(ctx.task.businessKey);
  if (!key) return { type: "FAILED", failureClass: "DATA", code: "FORMS_BAD_TASK_KEY" };
  const w = await prisma.contractFormSyncWindow.findFirst({ where: { id: key.windowId }, include: { formConnection: true } });
  if (!w) return { type: "FAILED", failureClass: "DATA", code: "FORMS_WINDOW_NOT_FOUND" };
  if (w.state !== "OPEN" || w.pagesDone > key.page) return { type: "SUCCEEDED", checkpoint: { alreadyProcessed: true } };
  if (w.pagesDone !== key.page) return { type: "FAILED", failureClass: "DATA", code: "FORMS_PAGE_OUT_OF_ORDER" };
  const fc = w.formConnection;
  if (fc.state === "NEEDS_MAPPING" || fc.state === "DRAFT") return falharJanela(w.id, "DATA", "FORM_NEEDS_MAPPING");
  // Pausado com janela incremental pendente: não lê, não grava, não reclassifica.
  // A janela fecha com código explícito; o cursor fica; reativar e sincronizar refaz o trecho.
  if (w.mode === "INCREMENTAL" && fc.state !== "ACTIVE") return falharJanela(w.id, "DATA", "FORM_NOT_ACTIVE");
  const mapping = await currentMapping(prisma, fc);
  if (!mapping) return falharJanela(w.id, "DATA", "FORM_WITHOUT_MAPPING");

  try {
    // Estrutura conferida na 1ª página: pergunta mapeada sumiu/mudou → pausa.
    if (key.page === 0) {
      const info = await getForm(fc.formId);
      const problems = structureProblems(info.questions, mapping);
      await prisma.contractFormConnection.update({
        where: { id: fc.id },
        data: {
          questions: info.questions as unknown as Prisma.InputJsonValue, formRevisionId: info.revisionId,
          ...(problems.length ? { state: "NEEDS_MAPPING", lastErrorCode: problems[0].slice(0, 80), lastErrorAt: new Date() } : {}),
        },
      });
      if (problems.length) return falharJanela(w.id, "DATA", "FORM_STRUCTURE_CHANGED");
    }
    const page = await listResponsesPage({ formId: fc.formId, filterFrom: w.filterFrom, pageToken: w.nextPageToken, pageSize: SYNC_PAGE_SIZE });

    const conta = { created: 0, edited: 0, duplicates: 0 };
    // Nova tentativa da mesma página: o que já foi gravado sai numa consulta só,
    // em vez de reabrir uma transação por resposta repetida.
    const ids = page.responses.map((x) => x.responseId);
    const gravadas = ids.length
      ? new Set(
          (await prisma.contractFormSubmission.findMany({ where: { formConnectionId: fc.id, responseId: { in: ids } }, select: { responseId: true, contentHash: true } })).map(
            (x) => `${x.responseId}:${x.contentHash}`
          )
        )
      : new Set<string>();
    for (const row of page.responses) {
      const res: Persistido = gravadas.has(`${row.responseId}:${answersHash(row.answers)}`) ? "duplicate" : await gravarResposta(fc.id, mapping, w, row);
      if (res === "created") conta.created++;
      else if (res === "edited") conta.edited++;
      else conta.duplicates++;
    }

    const r = await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      // Cerca: só quem está na página certa avança (repetição concorrente não conta duas vezes).
      const avancou = await tx.contractFormSyncWindow.updateMany({
        where: { id: w.id, state: "OPEN", pagesDone: key.page },
        data: { pagesDone: key.page + 1, nextPageToken: page.nextPageToken, responsesSeen: { increment: page.responses.length } },
      });
      if (avancou.count !== 1) return { already: true as const };
      // Revisões criadas por ESTA janela (conta certa mesmo após nova tentativa parcial).
      const criadas = await tx.contractFormSubmission.count({ where: { windowId: w.id } });
      if (page.nextPageToken) {
        await tx.contractFormSyncWindow.update({ where: { id: w.id }, data: { revisionsCreated: criadas } });
        await enqueueTasks(tx, [{ ownerId: fc.ownerId, channel: "OPERATION", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: pageBusinessKey(w.id, key.page + 1) }]);
      } else {
        await tx.contractFormSyncWindow.update({ where: { id: w.id }, data: { revisionsCreated: criadas, state: "COMPLETED", completedAt: new Date() } });
        const fresh = (await tx.contractFormConnection.findFirst({ where: { id: fc.id } }))!;
        // Cursor = início da janela (nunca recua).
        const cursor = !fresh.cursorAt || fresh.cursorAt < w.startedAt ? w.startedAt : fresh.cursorAt;
        await tx.contractFormConnection.update({
          where: { id: fc.id },
          data: {
            cursorAt: w.mode === "HISTORY" && fresh.state !== "ACTIVE" ? fresh.cursorAt : cursor,
            lastSyncCompletedAt: new Date(),
            lastErrorCode: null,
            ...(w.mode === "HISTORY" ? { historyImportedAt: new Date() } : {}),
          },
        });
      }
      return { already: false as const, last: !page.nextPageToken };
    }, FORMS_TX);
    if (r.already) return { type: "SUCCEEDED", checkpoint: { alreadyProcessed: true } };
    return { type: "SUCCEEDED", checkpoint: { page: key.page, seen: page.responses.length, ...conta, last: r.last } };
  } catch (e) {
    // Pausado no meio da página: o que já foi gravado era ACTIVE; o resto não entra como histórico.
    if (e instanceof FormularioNaoAtivo) return falharJanela(w.id, "DATA", "FORM_NOT_ACTIVE");
    if (e instanceof GoogleError) {
      // Token de página inválido: a janela morre, o cursor fica onde estava; o próximo tick refaz.
      if (e.kind === "BAD_REQUEST" && w.nextPageToken) return falharJanela(w.id, "DATA", "FORMS_PAGE_TOKEN_INVALID");
      if (e.kind === "AUTH" || e.kind === "NOT_CONFIGURED") return falharJanela(w.id, "AUTH", `GOOGLE_${e.code}`.slice(0, 80));
      if (e.kind === "INSUFFICIENT_SCOPE" || e.kind === "FORBIDDEN" || e.kind === "NOT_FOUND") return falharJanela(w.id, "AUTH", `GOOGLE_${e.kind}`);
      // Leitura: timeout/limite/5xx são seguros de repetir.
      return { type: "FAILED", failureClass: "TRANSIENT", code: `GOOGLE_${e.kind}` };
    }
    // Revisão gravada sem o dossiê/fonte que o estado exige: repetir não resolve.
    if (e instanceof FalhaSegura && e.code === "FORMS_DUPLICATE_INCONSISTENT") return { type: "FAILED", failureClass: "DATA", code: e.code };
    // Banco/código: repetir é seguro (respostas já gravadas são deduplicadas). Código sem dados.
    return { type: "FAILED", failureClass: "TRANSIENT", code: codigoSeguroDeFalha(e) };
  }
}

async function falharJanela(windowId: string, cls: "DATA" | "AUTH", code: string): Promise<OperationOutcome> {
  await prisma.contractFormSyncWindow.updateMany({ where: { id: windowId, state: "OPEN" }, data: { state: "FAILED", failureCode: code.slice(0, 80) } });
  return { type: "FAILED", failureClass: cls === "AUTH" ? "AUTH" : "DATA", code };
}

// ---------------------------------------------------------------------------
// Entradas (tela): faltas, candidatos e decisões HUMANAS
// ---------------------------------------------------------------------------

export type ClientCandidate = { clientId: string; name: string; reason: "MESMO_DOCUMENTO" | "NOME_PARECIDO" };

const normNome = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(ltda|me|eireli|s\/?a|epp)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();

/** SUGESTÕES de cliente (nunca decisão): mesmo documento ou nome parecido. */
export function clientCandidates(parties: ContractParties, clients: { id: string; name: string; legalName: string | null; document: string | null }[]): ClientCandidate[] {
  const doc = parties.company.documentNumber;
  const nomes = [parties.company.tradeName, parties.company.legalName].map((n) => normNome(n || "")).filter((n) => n.length >= 3);
  const out: ClientCandidate[] = [];
  for (const c of clients) {
    if (doc && onlyDigits(c.document) === doc) out.push({ clientId: c.id, name: c.name, reason: "MESMO_DOCUMENTO" });
    else if (nomes.length && [c.name, c.legalName ?? ""].map(normNome).some((n) => n.length >= 3 && nomes.some((x) => x === n || x.includes(n) || n.includes(x)))) {
      out.push({ clientId: c.id, name: c.name, reason: "NOME_PARECIDO" });
    }
  }
  return out.slice(0, 5);
}

export async function listFormEntries(take = 100) {
  const subs = await prisma.contractFormSubmission.findMany({
    where: { state: { in: ["PENDING_REVIEW", "CASE_OPENED", "UPDATE_PENDING"] } },
    orderBy: { lastSubmittedTime: "desc" },
    take,
    include: {
      formConnection: { select: { id: true, title: true, formId: true } },
      linkedClient: { select: { id: true, name: true } },
      case: { select: { id: true, title: true, documentState: true, signatureState: true, clientId: true, templateId: true } },
    },
  });
  if (subs.length === 0) return [];
  const versoes = new Map<string, MappingEntry[]>();
  for (const s of subs) {
    const k = `${s.formConnectionId}:${s.mappingVersion}`;
    if (!versoes.has(k)) {
      const m = await prisma.contractFormMapping.findFirst({ where: { formConnectionId: s.formConnectionId, version: s.mappingVersion } });
      versoes.set(k, (m?.entries as unknown as MappingEntry[]) ?? []);
    }
  }
  const clients = await prisma.client.findMany({ select: { id: true, name: true, legalName: true, document: true } });
  return subs.map((s) => {
    const entries = versoes.get(`${s.formConnectionId}:${s.mappingVersion}`) ?? [];
    const answers = s.answers as unknown as Record<string, string[]>;
    const { parties } = partiesFromAnswers(answers, entries);
    return {
      id: s.id,
      formTitle: s.formConnection.title ?? s.formConnection.formId,
      responseId: s.responseId,
      revision: s.revision,
      mode: s.mode,
      state: s.state,
      lastSubmittedTime: s.lastSubmittedTime.toISOString(),
      mappingVersion: s.mappingVersion,
      companyName: parties.company.tradeName || parties.company.legalName || null,
      missing: missingIntakeFields(answers, entries),
      candidates: s.linkedClientId ? [] : clientCandidates(parties, clients),
      linkedClient: s.linkedClient,
      case: s.case,
    };
  });
}

/** Abrir dossiê a partir de uma entrada (decisão humana). Histórico não gera fato para a automação. */
export async function openCaseFromEntry(submissionId: string, actor: Actor) {
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const s = await tx.contractFormSubmission.findFirst({ where: { id: submissionId }, include: { formConnection: true } });
    if (!s) return { ok: false as const, error: "Entrada não encontrada." };
    if (s.state !== "PENDING_REVIEW" || s.caseId) return { ok: false as const, error: "Esta entrada já tem dossiê ou não está pendente." };
    const m = await tx.contractFormMapping.findFirst({ where: { formConnectionId: s.formConnectionId, version: s.mappingVersion } });
    const c = await openIntakeCase(
      tx,
      { ...s, answers: s.answers as unknown as Record<string, string[]> },
      s.formConnection,
      (m?.entries as unknown as MappingEntry[]) ?? [],
      s.mode === "INCREMENTAL",
      { id: actor.userId, label: actor.email }
    );
    const r = await tx.contractFormSubmission.updateMany({ where: { id: s.id, state: "PENDING_REVIEW", caseId: null }, data: { state: "CASE_OPENED", caseId: c.caseId, sourceId: c.sourceId, reviewedById: actor.userId, reviewedAt: new Date() } });
    if (r.count !== 1) throw new Error("Entrada alterada em paralelo.");
    if (s.linkedClientId) await tx.contractCase.update({ where: { id: c.caseId }, data: { clientId: s.linkedClientId } });
    return { ok: true as const, caseId: c.caseId };
  });
}

/**
 * Vincular a entrada a um cliente EXISTENTE — escolha explícita. Se o CNPJ
 * informado for de outro cliente, ou diferente do cadastro escolhido, exige
 * confirmação (`confirmDocumentMismatch`). Nunca cria cliente nem une cadastros.
 */
export async function linkEntryToClient(submissionId: string, clientId: string, confirmDocumentMismatch: boolean, actor: Actor) {
  const s = await prisma.contractFormSubmission.findFirst({ where: { id: submissionId } });
  if (!s || s.state === "SUPERSEDED" || s.state === "IGNORED") return { ok: false as const, error: "Entrada não encontrada." };
  const client = await prisma.client.findFirst({ where: { id: clientId }, select: { id: true, document: true } });
  if (!client) return { ok: false as const, error: "Cliente não encontrado." };
  const m = await prisma.contractFormMapping.findFirst({ where: { formConnectionId: s.formConnectionId, version: s.mappingVersion } });
  const { parties } = partiesFromAnswers(s.answers as unknown as Record<string, string[]>, (m?.entries as unknown as MappingEntry[]) ?? []);
  const doc = parties.company.documentNumber;
  if (doc && !confirmDocumentMismatch) {
    if (client.document && onlyDigits(client.document) !== doc) {
      return { ok: false as const, error: "O CNPJ/CPF da resposta é diferente do cadastro deste cliente. Confirme se é mesmo este cliente.", needsConfirmation: true };
    }
    const dono = (await prisma.client.findMany({ where: { id: { not: clientId }, document: { not: null } }, select: { id: true, document: true } })).find(
      (c) => onlyDigits(c.document) === doc
    );
    if (dono) return { ok: false as const, error: "Este CNPJ/CPF já pertence a OUTRO cliente cadastrado. Confirme a escolha.", needsConfirmation: true };
  }
  await prisma.$transaction(async (tx) => {
    await tx.contractFormSubmission.update({ where: { id: s.id }, data: { linkedClientId: client.id, reviewedById: actor.userId, reviewedAt: new Date() } });
    // O dossiê de ENTRADA ganha o cliente; dossiê já em andamento não troca de cliente por aqui.
    if (s.caseId) await tx.contractCase.updateMany({ where: { id: s.caseId, clientId: null, documentState: { in: ["INTAKE", "NEEDS_INFO"] } }, data: { clientId: client.id } });
    await auditUpdate(tx as any, "ContractFormSubmission", s.id, { linkedClientId: s.linkedClientId }, { linkedClientId: client.id }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: confirmDocumentMismatch ? "FORM_ENTRY_LINKED_CONFIRMED_MISMATCH" : "FORM_ENTRY_LINKED" });
  });
  return { ok: true as const };
}

export async function ignoreEntry(submissionId: string, actor: Actor) {
  const r = await prisma.contractFormSubmission.updateMany({ where: { id: submissionId, state: "PENDING_REVIEW" }, data: { state: "IGNORED", reviewedById: actor.userId, reviewedAt: new Date() } });
  if (r.count !== 1) return { ok: false as const, error: "Só entradas pendentes podem ser ignoradas." };
  await auditUpdate(prisma as any, "ContractFormSubmission", submissionId, { state: "PENDING_REVIEW" }, { state: "IGNORED" }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_ENTRY_IGNORED" });
  return { ok: true as const };
}

/** Mensagem de tela para falhas do Google (sem detalhes técnicos sensíveis). */
export function googleMessage(e: unknown, alvo: string): string {
  if (!(e instanceof GoogleError)) return `Falha ao acessar o ${alvo} no Google.`;
  switch (e.kind) {
    case "NOT_CONFIGURED": return "Integração Google não configurada neste ambiente.";
    case "AUTH": return "A conexão Google expirou ou foi revogada — reconecte a conta.";
    case "INSUFFICIENT_SCOPE": return "A conta conectada não concedeu a permissão necessária — reconecte marcando a permissão.";
    case "FORBIDDEN":
    case "NOT_FOUND": return `A conta conectada não tem acesso a este ${alvo} (ou ele não existe).`;
    case "RATE_LIMIT":
    case "TRANSIENT":
    case "TIMEOUT": return "O Google não respondeu agora. Tente de novo em instantes.";
    default: return `O Google recusou o pedido (${e.code}).`;
  }
}
