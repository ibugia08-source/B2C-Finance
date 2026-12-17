import { Prisma, type ContractFormSubmissionState } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { FIELD_CATALOG } from "@/lib/contracts/fields";
import type { FormQuestion } from "@/lib/google/forms";
import { clientCandidates, missingIntakeFields, openCaseFromEntry, partiesFromAnswers, type MappingEntry } from "./forms";

/**
 * RESPOSTAS DO FORMULÁRIO NA CENTRAL DE CONTRATOS (25/10/2026).
 *
 * Consulta COMPLETA (não só as 100 primeiras pendentes): todas as situações,
 * com busca, formulário de origem, período e paginação; cada resposta mostra
 * TODAS as perguntas recebidas, inclusive as não mapeadas, e o histórico por
 * revisão. Resposta Forms ≠ cadastro Client: vínculo só por decisão humana.
 *
 * Rótulos das perguntas: o schema guarda as respostas por questionId. O texto
 * da época só existe para perguntas MAPEADAS (título gravado na versão do
 * mapeamento usada); para as demais, o título é o ATUAL do formulário — dito
 * na tela — ou fica só o ID, sem inventar rótulo.
 *
 * "Gerar contrato com estes dados" é IDEMPOTENTE: com dossiê já vinculado
 * devolve o mesmo (duplo clique, reimportação e corrida não duplicam).
 */

export const RESPONSE_PAGE_SIZE = 25;

export const RESPONSE_FILTERS = {
  todas: { label: "Todas", states: null },
  pendentes: { label: "Aguardando contrato", states: ["PENDING_REVIEW"] },
  vinculadas: { label: "Com contrato", states: ["CASE_OPENED"] },
  editadas: { label: "Editadas — decidir", states: ["UPDATE_PENDING"] },
  anteriores: { label: "Revisões anteriores", states: ["SUPERSEDED"] },
  ignoradas: { label: "Ignoradas", states: ["IGNORED"] },
} as const satisfies Record<string, { label: string; states: ContractFormSubmissionState[] | null }>;
export type ResponseFilter = keyof typeof RESPONSE_FILTERS;

export const RESPONSE_STATE_LABEL: Record<string, string> = {
  PENDING_REVIEW: "Aguardando contrato",
  CASE_OPENED: "Contrato vinculado",
  UPDATE_PENDING: "Resposta editada — decidir",
  SUPERSEDED: "Revisão anterior (substituída)",
  IGNORED: "Ignorada",
};

export type ResponseQuery = { q?: string; form?: string; situacao?: string; de?: string; ate?: string; pagina?: string | number };

const dataValida = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null);

async function mapeamentos(chaves: { formConnectionId: string; mappingVersion: number }[]) {
  const m = new Map<string, MappingEntry[]>();
  for (const k of chaves) {
    const id = `${k.formConnectionId}:${k.mappingVersion}`;
    if (m.has(id)) continue;
    const row = await prisma.contractFormMapping.findFirst({ where: { formConnectionId: k.formConnectionId, version: k.mappingVersion } });
    m.set(id, (row?.entries as unknown as MappingEntry[]) ?? []);
  }
  return m;
}

/** Lista paginada, escopada pelo dono (a extensão do Prisma e os IDs de formulário visíveis). */
export async function listFormResponses(query: ResponseQuery) {
  const filtro = (query.situacao && query.situacao in RESPONSE_FILTERS ? query.situacao : "todas") as ResponseFilter;
  const pagina = Math.max(1, Math.min(10_000, Number(query.pagina) || 1));
  const forms = await prisma.contractFormConnection.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, ownerId: true, title: true, formId: true, state: true, lastSyncCompletedAt: true, lastErrorCode: true, lastErrorAt: true, cutoffAt: true } });
  const formIds = query.form && forms.some((f) => f.id === query.form) ? [query.form] : forms.map((f) => f.id);
  const ownerIds = [...new Set(forms.map((f) => f.ownerId))];
  const states = RESPONSE_FILTERS[filtro].states;
  const de = dataValida(query.de);
  const ate = dataValida(query.ate);
  const q = (query.q ?? "").trim().slice(0, 120);
  // Duas consultas (contagem e página) com o MESMO predicado, sobre o conjunto COMPLETO (sem recorte de IDs):
  // parâmetros ligados (nada concatenado), restritas aos formulários — e donos — visíveis pela extensão do Prisma.
  // Busca no conteúdo das respostas (empresa, e-mail, CNPJ…), ID, cliente vinculado e título do contrato;
  // %, _ e \ do texto buscado são literais (ESCAPE padrão do PostgreSQL é a barra invertida).
  const like = q ? `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const filtros = Prisma.join(
    [
      Prisma.sql`s."formConnectionId" = ANY(${formIds}::text[])`,
      Prisma.sql`s."ownerId" = ANY(${ownerIds}::text[])`,
      states ? Prisma.sql`s."state"::text = ANY(${[...states]}::text[])` : null,
      de ? Prisma.sql`s."lastSubmittedTime" >= ${new Date(`${de}T00:00:00-03:00`)}` : null,
      ate ? Prisma.sql`s."lastSubmittedTime" <= ${new Date(`${ate}T23:59:59.999-03:00`)}` : null,
      like ? Prisma.sql`(s."answers"::text ILIKE ${like} OR s."respondentEmail" ILIKE ${like} OR s."responseId" ILIKE ${like} OR cl."name" ILIKE ${like} OR k."title" ILIKE ${like})` : null,
    ].filter((x): x is Prisma.Sql => !!x),
    " AND "
  );
  const base = Prisma.sql`FROM "ContractFormSubmission" s
    LEFT JOIN "Client" cl ON cl."id" = s."linkedClientId"
    LEFT JOIN "ContractCase" k ON k."id" = s."caseId"
    WHERE ${filtros}`;
  const [contagem, pagos] = formIds.length
    ? await Promise.all([
        prisma.$queryRaw<{ n: bigint }[]>`SELECT COUNT(*) AS "n" ${base}`,
        prisma.$queryRaw<{ id: string }[]>`SELECT s."id" ${base}
          ORDER BY s."lastSubmittedTime" DESC, s."revision" DESC, s."id" DESC
          LIMIT ${RESPONSE_PAGE_SIZE} OFFSET ${(pagina - 1) * RESPONSE_PAGE_SIZE}`,
      ])
    : [[{ n: BigInt(0) }], [] as { id: string }[]];
  const total = Number(contagem[0]?.n ?? 0);
  const ordem = new Map(pagos.map((x, i) => [x.id, i]));
  const subs = pagos.length
    ? (await prisma.contractFormSubmission.findMany({
        where: { id: { in: pagos.map((x) => x.id) } },
        include: { formConnection: { select: { title: true, formId: true } }, linkedClient: { select: { id: true, name: true } }, case: { select: { id: true, title: true } } },
      })).sort((a, b) => ordem.get(a.id)! - ordem.get(b.id)!)
    : [];
  const maps = await mapeamentos(subs);
  const rows = subs.map((s) => {
    const entries = maps.get(`${s.formConnectionId}:${s.mappingVersion}`) ?? [];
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
      companyName: parties.company.tradeName || parties.company.legalName || null,
      respondentEmail: s.respondentEmail,
      missingCount: missingIntakeFields(answers, entries).length,
      linkedClient: s.linkedClient,
      case: s.case,
    };
  });
  return {
    rows,
    total,
    page: pagina,
    pageSize: RESPONSE_PAGE_SIZE,
    pages: Math.max(1, Math.ceil(total / RESPONSE_PAGE_SIZE)),
    filter: filtro,
    forms: forms.map((f) => ({ id: f.id, title: f.title ?? f.formId, state: f.state, lastSyncCompletedAt: f.lastSyncCompletedAt?.toISOString() ?? null, lastErrorCode: f.lastErrorCode, lastErrorAt: f.lastErrorAt?.toISOString() ?? null })),
  };
}

export type AnswerRow = { questionId: string; label: string | null; labelSource: "mapping" | "current_form" | "none"; values: string[]; mappedTo: string | null; mappedLabel: string | null; mappedToAll: string[] };

/**
 * Consulta integral de UMA revisão: todas as respostas recebidas (mapeadas ou
 * não), na ordem do formulário atual e, depois, as que não existem mais nele.
 */
export async function formResponseDetail(submissionId: string) {
  const s = await prisma.contractFormSubmission.findFirst({
    where: { id: submissionId },
    include: {
      formConnection: { select: { id: true, title: true, formId: true, questions: true, state: true, lastSyncCompletedAt: true, lastErrorCode: true } },
      linkedClient: { select: { id: true, name: true } },
      case: { select: { id: true, title: true, documentState: true, signatureState: true, currentVersionNumber: true } },
    },
  });
  if (!s) return null;
  const [entries] = [...(await mapeamentos([s])).values()];
  const answers = s.answers as unknown as Record<string, string[]>;
  const atuais = ((s.formConnection.questions as unknown as FormQuestion[]) ?? []).filter((q) => q && typeof q.questionId === "string");
  // Uma pergunta pode alimentar mais de um campo (ex.: e-mail da empresa e da assinatura): todos aparecem.
  const porMapa = new Map<string, MappingEntry[]>();
  for (const e of entries) porMapa.set(e.questionId, [...(porMapa.get(e.questionId) ?? []), e]);
  const rotuloCampo = new Map(FIELD_CATALOG.map((f) => [f.value, f.label]));
  const ordem = [...atuais.map((q) => q.questionId).filter((id) => id in answers), ...Object.keys(answers).filter((id) => !atuais.some((q) => q.questionId === id))];
  const rows: AnswerRow[] = ordem.map((questionId) => {
    const destinos = porMapa.get(questionId) ?? [];
    const m = destinos[0];
    const atual = atuais.find((q) => q.questionId === questionId);
    const label = m?.title?.trim() ? m.title : atual?.title?.trim() ? atual.title : null;
    return {
      questionId,
      label,
      labelSource: m?.title?.trim() ? "mapping" : atual?.title?.trim() ? "current_form" : "none",
      values: Array.isArray(answers[questionId]) ? answers[questionId].map(String) : [String(answers[questionId] ?? "")],
      mappedTo: m?.fieldPath ?? null,
      mappedLabel: destinos.length ? destinos.map((d) => rotuloCampo.get(d.fieldPath) ?? d.fieldPath).join(" + ") : null,
      mappedToAll: destinos.map((d) => d.fieldPath),
    };
  });
  const revisoes = await prisma.contractFormSubmission.findMany({
    where: { formConnectionId: s.formConnectionId, responseId: s.responseId },
    orderBy: { revision: "desc" },
    select: { id: true, revision: true, state: true, lastSubmittedTime: true, caseId: true, mappingVersion: true },
  });
  const { parties } = partiesFromAnswers(answers, entries);
  const clients = s.linkedClientId ? [] : await prisma.client.findMany({ select: { id: true, name: true, legalName: true, document: true } });
  // Outros dossiês ligados a esta MESMA resposta (qualquer revisão): continuar em vez de duplicar.
  const vinculado = s.case ?? (revisoes.find((r) => r.caseId) ? await prisma.contractCase.findFirst({ where: { id: revisoes.find((r) => r.caseId)!.caseId! }, select: { id: true, title: true, documentState: true, signatureState: true, currentVersionNumber: true } }) : null);
  return {
    id: s.id,
    form: { id: s.formConnection.id, title: s.formConnection.title ?? s.formConnection.formId, state: s.formConnection.state, lastSyncCompletedAt: s.formConnection.lastSyncCompletedAt?.toISOString() ?? null, lastErrorCode: s.formConnection.lastErrorCode },
    responseId: s.responseId,
    revision: s.revision,
    mode: s.mode,
    state: s.state,
    createTime: s.createTime.toISOString(),
    lastSubmittedTime: s.lastSubmittedTime.toISOString(),
    respondentEmail: s.respondentEmail,
    mappingVersion: s.mappingVersion,
    contentHash: s.contentHash,
    answers: rows,
    unmappedCount: rows.filter((r) => !r.mappedTo).length,
    missing: missingIntakeFields(answers, entries).map((f) => rotuloCampo.get(f) ?? f),
    companyName: parties.company.tradeName || parties.company.legalName || null,
    linkedClient: s.linkedClient,
    candidates: s.linkedClientId ? [] : clientCandidates(parties, clients),
    case: vinculado,
    latestRevisionId: revisoes[0]?.id ?? s.id,
    revisions: revisoes.map((r) => ({ ...r, lastSubmittedTime: r.lastSubmittedTime.toISOString() })),
  };
}

/**
 * "Gerar contrato com estes dados" / "Continuar contrato vinculado".
 * Usa o ID e a revisão da resposta (a fonte do dossiê guarda os dois); nunca
 * redigita cadastro. Idempotente: dossiê já vinculado (a esta revisão ou a
 * outra da mesma resposta) é devolvido; corrida entre dois cliques resolve
 * para o mesmo dossiê. Revisão substituída não abre contrato novo.
 */
export async function startContractFromEntry(submissionId: string, actor: { userId: string; email: string }): Promise<{ ok: true; caseId: string; existing: boolean } | { ok: false; error: string }> {
  const s = await prisma.contractFormSubmission.findFirst({ where: { id: submissionId }, select: { id: true, state: true, caseId: true, formConnectionId: true, responseId: true } });
  if (!s) return { ok: false, error: "Resposta não encontrada." };
  const ligado = async () => {
    const x = await prisma.contractFormSubmission.findFirst({ where: { formConnectionId: s.formConnectionId, responseId: s.responseId, caseId: { not: null } }, orderBy: { revision: "desc" }, select: { caseId: true } });
    return x?.caseId ?? null;
  };
  const ja = s.caseId ?? (await ligado());
  if (ja) return { ok: true, caseId: ja, existing: true };
  if (s.state === "SUPERSEDED") return { ok: false, error: "Esta é uma revisão anterior da resposta. Abra a revisão mais recente." };
  if (s.state === "IGNORED") return { ok: false, error: "Esta resposta foi ignorada; nada foi criado." };
  let r: Awaited<ReturnType<typeof openCaseFromEntry>> | null = null;
  try {
    r = await openCaseFromEntry(s.id, actor);
  } catch {
    r = null; // corrida: outra requisição abriu o dossiê primeiro (a transação desta foi desfeita)
  }
  if (r?.ok) {
    await auditUpdate(prisma as any, "ContractFormSubmission", s.id, { caseId: null }, { caseId: r.caseId }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "FORM_ENTRY_CONTRACT_STARTED", correlationId: r.caseId });
    return { ok: true, caseId: r.caseId, existing: false };
  }
  const depois = await ligado();
  if (depois) return { ok: true, caseId: depois, existing: true };
  return { ok: false, error: r && !r.ok ? r.error : "Não foi possível abrir o contrato desta resposta." };
}
