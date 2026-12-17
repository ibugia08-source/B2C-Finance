import { createHash } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { frozenPdf } from "@/lib/contract-render/finance";
import { DECISION_NOTE_MIN } from "./catalog";
import { hashDasFontes, impressaoDigital } from "./freshness";
import { reviewReadiness, type ReviewActor } from "./runs";
import { ISOLATION_CODES, reviewPolicyOf, TECHNICAL_FIX_CODES, type ReviewPolicy } from "./policy";
import { excedeLiteral, residualMatchOf, templateLiteralText } from "@/lib/docx/checks";
import { partTexts } from "@/lib/docx/ooxml";

/**
 * APROVAÇÃO DOCUMENTAL HUMANA (Etapa 6) — base do envio da Etapa 7.
 *
 * Quatro coisas diferentes, nunca misturadas:
 *  · ACESSO à tela de revisão: permissão `contratos.visualizar`;
 *  · PRONTIDÃO para revisão humana: regras vigentes sem problema de
 *    integridade (runs.reviewReadiness);
 *  · ELEGIBILIDADE para aprovar: versão atual, PDF íntegro, revisões
 *    obrigatórias vigentes e concluídas, achados resolvidos conforme a
 *    política de cada um, cobertura parcial reconhecida;
 *  · APROVAÇÃO registrada: ato de uma pessoa com `contratos.aprovar`, presa
 *    à versão, ao hash do PDF, à ficha, às fontes e às revisões vigentes.
 * Agente, chat e conta de serviço do n8n não aprovam: não há rota de API e a
 * função exige pessoa identificada na tela. Resolver achado não aprova.
 *
 * FLUXO "MODELO APROVADO" (26/10/2026, contract-review/policy): sem revisões de IA obrigatórias, sem
 * cobertura parcial e sem decisão por achado de conteúdo do modelo. Continuam: versão atual, PDF íntegro,
 * verificações determinísticas vigentes e íntegras, achados técnicos (exigem nova versão) e dado
 * SUBSTITUÍDO de outro cliente (decisão explícita). A mesma função vale para tela, registro e envio.
 */

type Db = typeof prisma;
const sha = (x: unknown) => createHash("sha256").update(typeof x === "string" ? x : JSON.stringify(x)).digest("hex");

export type ApprovalPolicy = "FIX_REQUIRED" | "ACCEPT_WITH_JUSTIFICATION" | "INFORMATIVE";

/**
 * Política do achado para APROVAR:
 *  · INFORMATIVE — gravidade INFO: só registro;
 *  · FIX_REQUIRED — integridade do documento, dado essencial ausente,
 *    documento inválido e erro comercial verificável (achado não
 *    dispensável): só sai corrigindo o documento numa nova versão;
 *  · ACCEPT_WITH_JUSTIFICATION — divergências heurísticas, riscos e achados
 *    de agente: cada um decidido individualmente, com justificativa. Não
 *    existe "aceitar todos".
 */
export function findingPolicy(f: { severity: string; waivable: boolean; blocksHumanReview: boolean }): ApprovalPolicy {
  if (f.severity === "INFO") return "INFORMATIVE";
  if (!f.waivable || f.blocksHumanReview) return "FIX_REQUIRED";
  return "ACCEPT_WITH_JUSTIFICATION";
}

export const POLICY_LABEL: Record<ApprovalPolicy, string> = {
  FIX_REQUIRED: "Exige correção (nova versão)",
  ACCEPT_WITH_JUSTIFICATION: "Pode ser aceito com justificativa",
  INFORMATIVE: "Informativo",
};

const ESSENCIAL = /^(PARTY_FIELD_MISSING|COMPANY_DOCUMENT_INVALID|REPRESENTATIVE_CPF_IS_CNPJ|REPRESENTATIVE_CPF_INVALID|COMPANY_NAME_MISSING)$/;
const ISOLAMENTO = /^(OTHER_CLIENT_DATA|UNKNOWN_DOCUMENT_NUMBER)$/;

export function requiredReviewProfiles(env: Record<string, string | undefined> = process.env): string[] {
  const v = env.CONTRACT_APPROVAL_REQUIRED_REVIEWS?.trim();
  if (v === "none") return [];
  const lista = (v ? v.split(",") : ["commercial_reviewer", "risk_reviewer", "final_reviewer"]).map((x) => x.trim()).filter(Boolean);
  return lista.filter((x) => ["commercial_reviewer", "risk_reviewer", "final_reviewer", "drafter"].includes(x));
}

export type EligibilityReason = { code: string; title: string; details: string[]; findingIds?: string[] };

export type Eligibility = {
  eligible: boolean;
  reasons: EligibilityReason[];
  versionId: string;
  pdfSha256: string | null;
  docxSha256: string | null;
  fingerprint: string | null;
  requiredReviews: string[];
  /** Política da versão: "modelo aprovado" (simples) ou legado. */
  policy: ReviewPolicy;
  /** Execuções vigentes com cobertura parcial (compatibilidade da tela). */
  partialRuns: { id: string; profile: string }[];
  /**
   * Etapa 7 (correção da 6): cada trecho NÃO analisado, com a revisão humana
   * complementar registrada (ou null). Sem revisão de todos → não elegível.
   */
  coverageGaps: { runId: string; profile: string; sourceId: string; label: string; kind: string; analyzedChars: number; totalChars: number; firstOmittedLocation: string; omittedUnits: number; review: { id: string; note: string; reviewedByLabel: string; createdAt: Date } | null }[];
  currentRunIds: string[];
  /** Achados que pedem decisão, por política. */
  findings: { id: string; code: string; severity: string; policy: ApprovalPolicy; status: string; description: string; decisionNote: string | null }[];
  activeApproval: { id: string; approvedByLabel: string; approvedAt: Date } | null;
  /** Hash das fontes vigentes, das MESMAS linhas que entraram na impressão digital. */
  sourcesHash: string;
};

/**
 * Para reavaliar resíduo JÁ GRAVADO: texto fixo (fora de {{ }}) da versão do modelo e texto do DOCX gerado da
 * versão do documento — os dois arquivos são imutáveis e conferidos pelo hash gravado. null = não foi possível
 * ler/conferir → nenhum resíduo é dispensado. Leitura de armazenamento: SEMPRE fora de transação.
 */
export type LiteralContext = { versionId: string; templateVersionId: string; literal: string; generated: string } | null;
export async function loadLiteralContext(versionId: string, db: Db = prisma): Promise<LiteralContext> {
  try {
    const v = await db.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { id: true, docxPath: true, docxHash: true, templateVersion: { select: { id: true, filePath: true, fileHash: true, origin: true } } } });
    const tv = v?.templateVersion;
    if (!v?.docxPath || !v.docxHash || !tv) return null;
    const { getFile } = await import("@/lib/storage");
    const { openDocx } = await import("@/lib/docx/ooxml");
    const [modeloBuf, docBuf] = await Promise.all([getFile(tv.filePath), getFile(v.docxPath)]);
    const h = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    if (tv.origin !== "LEGACY_BACKFILL" && h(modeloBuf) !== tv.fileHash) return null;
    if (h(docBuf) !== v.docxHash) return null;
    const generated = partTexts(openDocx(docBuf)).map(({ paragraphs }) => paragraphs.join("\n")).join("\n");
    return { versionId: v.id, templateVersionId: tv.id, literal: templateLiteralText(openDocx(modeloBuf)), generated };
  } catch {
    return null;
  }
}

/**
 * `opts.literalContext`: textos (modelo e documento) JÁ carregados fora da transação — a aprovação faz isso
 * antes de travar o dossiê. Sem ele (tela/rota, fora de transação), é carregado aqui quando houver resíduo a
 * reavaliar.
 */
export async function approvalEligibility(versionId: string, db: Db = prisma, opts: { literalContext?: LiteralContext } = {}): Promise<Eligibility | null> {
  // Versão, dossiê e fontes lidos UMA vez; a impressão digital sai dessas linhas (sem reler) — a
  // aprovação roda tudo isto dentro da transação, com o dossiê travado (21/10/2026: P2028 na homologação).
  const v = await db.contractDocumentVersion.findFirst({
    where: { id: versionId },
    select: { id: true, caseId: true, status: true, versionNumber: true, pdfHash: true, docxHash: true, templateVersionId: true, origin: true, case: { select: { currentVersionNumber: true, signatureState: true, acceptedProposalSourceId: true } } },
  });
  if (!v) return null;
  const policy = reviewPolicyOf(v);
  const fontes = await db.contractSource.findMany({ where: { caseId: v.caseId, supersededAt: null }, select: { id: true, type: true, contentHash: true, extractedText: true, payload: true } });
  const fingerprint = impressaoDigital({ versionId: v.id, docxHash: v.docxHash, pdfHash: v.pdfHash, acceptedProposalSourceId: v.case.acceptedProposalSourceId, fontes });
  const reasons: EligibilityReason[] = [];
  const add = (code: string, title: string, details: string[] = [], findingIds?: string[]) => reasons.push({ code, title, details, findingIds });

  if (v.status === "SUPERSEDED" || v.versionNumber !== v.case.currentVersionNumber) add("NOT_CURRENT_VERSION", "Esta não é a versão atual do dossiê.");
  if (v.case.signatureState !== "NOT_SENT") add("SIGNATURE_IN_PROGRESS", "Contrato já enviado ou com assinatura registrada: aprovação documental não se aplica.");
  if (!v.pdfHash) add("PDF_MISSING", "Sem PDF renderizado e congelado.");

  const pronto = await reviewReadiness(versionId, db, { fingerprint, withFindings: true, policy });
  if (pronto.state === "NOT_RUN") add("DETERMINISTIC_NOT_RUN", "Verificações determinísticas não executadas.");
  if (pronto.state === "OUTDATED") add("REVIEW_OUTDATED", "Revisão desatualizada: o documento, o PDF ou as fontes mudaram depois da última verificação.");
  if (pronto.state === "BLOCKED") add("INTEGRITY", "O documento não está íntegro para revisão (ver achados de integridade).");

  const required = policy === "MODELO_APROVADO" ? [] : requiredReviewProfiles();
  const faltando: string[] = [];
  const velhas: string[] = [];
  const falhas: string[] = [];
  for (const p of required) {
    const r = pronto.agentRuns.find((a) => a.profile === p);
    if (!r) faltando.push(p);
    else if (!r.fresh) velhas.push(p);
    else if (r.state !== "COMPLETED") falhas.push(`${p} (${r.state})`);
  }
  if (faltando.length) add("REQUIRED_REVIEW_MISSING", "Revisão obrigatória pendente.", faltando);
  if (velhas.length) add("REQUIRED_REVIEW_OUTDATED", "Revisão obrigatória desatualizada (feita antes da última mudança).", velhas);
  if (falhas.length) add("REQUIRED_REVIEW_FAILED", "Revisão obrigatória sem resultado válido (recusa, incompleta, inválida).", falhas);
  const emCurso = await db.contractAutomationTask.count({ where: { versionId, channel: "AI", kind: { in: required }, state: { in: ["PENDING", "LEASED", "RETRY_SCHEDULED"] } } });
  if (emCurso) add("REVIEW_IN_PROGRESS", `${emCurso} revisão(ões) de agente ainda na fila.`);

  // Modelo aprovado: só os achados das verificações determinísticas, e só os técnicos/de isolamento.
  let achados = (pronto.currentFindings ?? []).filter((f) =>
    policy === "LEGADO" || (f.runId === pronto.deterministicRunId && (f.blocksHumanReview || TECHNICAL_FIX_CODES.has(f.code) || ISOLATION_CODES.has(f.code)))
  );
  // Resíduo gravado ANTES desta política (run ainda vigente) que é texto fixo do modelo: não pede decisão.
  // O registro fica como está (nem resolvido, nem apagado) — só deixa de pesar na aprovação.
  if (policy === "MODELO_APROVADO" && achados.some((f) => ISOLATION_CODES.has(f.code))) {
    const pre = opts.literalContext !== undefined ? opts.literalContext : await loadLiteralContext(versionId, db);
    // Só vale o contexto DESTA versão e da MESMA versão do modelo (vínculo imutável conferido aqui).
    const ctx = pre && pre.versionId === v.id && pre.templateVersionId === v.templateVersionId ? pre : null;
    if (ctx) {
      // Recalculado: dispensa só se o documento não tem mais ocorrências do valor que o texto fixo do modelo.
      achados = achados.filter((f) => {
        if (!ISOLATION_CODES.has(f.code)) return true;
        const valor = residualMatchOf(f.code, f.description);
        return !valor || excedeLiteral(valor, ctx.generated, ctx.literal);
      });
    }
  }
  const findings = achados.map((f) => ({ id: f.id, code: f.code, severity: f.severity, policy: findingPolicy(f), status: f.status, description: f.description, decisionNote: f.decisionNote }));
  const corrigir = achados.filter((f) => findingPolicy(f) === "FIX_REQUIRED" && f.status !== "RESOLVED");
  // Nada de alerta genérico: cada grupo aparece com o que falta.
  const grupo = (code: string, title: string, xs: typeof achados) => xs.length && add(code, title, xs.map((x) => x.description), xs.map((x) => x.id));
  grupo("ESSENTIAL_DATA_MISSING", "Dados essenciais ausentes ou inválidos (exigem correção).", corrigir.filter((f) => ESSENCIAL.test(f.code)));
  grupo("COMMERCIAL_INCONSISTENCY", "Inconsistência comercial verificável (exige correção).", corrigir.filter((f) => !ESSENCIAL.test(f.code) && f.category === "commercial"));
  grupo("DOCUMENT_INTEGRITY", "Integridade do documento (exige correção).", corrigir.filter((f) => !ESSENCIAL.test(f.code) && f.category !== "commercial"));
  const semDecisao = achados.filter((f) => findingPolicy(f) === "ACCEPT_WITH_JUSTIFICATION" && (f.status === "OPEN" || f.status === "CONFIRMED"));
  grupo("ISOLATION_PENDING", "Possível dado de outro cliente: decida cada ocorrência.", semDecisao.filter((f) => ISOLAMENTO.test(f.code)));
  grupo("FINDINGS_UNDECIDED", "Achados sem decisão (corrigir, ou aceitar com justificativa individual).", semDecisao.filter((f) => !ISOLAMENTO.test(f.code)));

  // Cobertura parcial de agente só pesa no legado (no modelo aprovado nenhum agente é exigido).
  const partialRuns = policy === "MODELO_APROVADO" ? [] : pronto.agentRuns.filter((a) => a.fresh && a.coverage === "PARTIAL").map((a) => ({ id: a.id, profile: a.profile }));
  const runsParciais = partialRuns.length ? await db.contractReviewRun.findMany({ where: { id: { in: partialRuns.map((r) => r.id) } }, select: { id: true, profile: true, coverageGaps: true } }) : [];
  const revisoes = partialRuns.length && pronto.fingerprint
    ? await db.contractCoverageReview.findMany({ where: { runId: { in: partialRuns.map((r) => r.id) }, reviewFingerprint: pronto.fingerprint } })
    : [];
  const coverageGaps: Eligibility["coverageGaps"] = [];
  const semRegistro: string[] = [];
  for (const r of runsParciais) {
    const gs = (r.coverageGaps as unknown as { sourceId: string; label: string; kind: string; analyzedChars: number; totalChars: number; firstOmittedLocation: string; omittedUnits: number }[]) ?? [];
    if (!gs.length) semRegistro.push(r.profile);
    for (const g of gs) {
      const rv = revisoes.find((x) => x.runId === r.id && x.sourceId === g.sourceId);
      coverageGaps.push({ runId: r.id, profile: r.profile, ...g, review: rv ? { id: rv.id, note: rv.note, reviewedByLabel: rv.reviewedByLabel, createdAt: rv.createdAt } : null });
    }
  }
  const pendentes = coverageGaps.filter((g) => !g.review);
  if (pendentes.length) {
    add("PARTIAL_COVERAGE_UNREVIEWED", "Análise parcial: trechos não analisados pelos agentes exigem revisão humana complementar registrada.",
      pendentes.map((g) => `${g.profile}: "${g.label}" — analisados ${g.analyzedChars.toLocaleString("pt-BR")} de ${g.totalChars.toLocaleString("pt-BR")} caracteres; não analisado a partir de ${g.firstOmittedLocation} (${g.omittedUnits} trecho[s]).`));
  }
  if (semRegistro.length) add("PARTIAL_COVERAGE_UNKNOWN", "Revisão parcial sem registro do trecho omitido: rode a revisão de novo.", semRegistro);
  const ativa = await db.contractApproval.findFirst({ where: { caseId: v.caseId, state: "ACTIVE" }, select: { id: true, approvedByLabel: true, approvedAt: true, versionId: true } });
  return {
    eligible: reasons.length === 0,
    reasons,
    versionId,
    pdfSha256: v.pdfHash,
    docxSha256: v.docxHash,
    fingerprint: pronto.fingerprint,
    requiredReviews: required,
    policy,
    partialRuns,
    coverageGaps,
    currentRunIds: pronto.currentRunIds,
    findings,
    activeApproval: ativa && ativa.versionId === versionId ? { id: ativa.id, approvedByLabel: ativa.approvedByLabel, approvedAt: ativa.approvedAt } : null,
    sourcesHash: hashDasFontes(fontes),
  };
}

export type ApproveInput = {
  versionId: string;
  /** O que a pessoa viu na tela: se mudou, a aprovação é recusada (409). */
  expectedPdfSha256: string;
  expectedFingerprint: string;
  /** Mantido por compatibilidade; ignorado (ver revisões complementares). */
  partialCoverageAck?: string[];
  note?: string | null;
};

/**
 * Limites da transação do registro da aprovação (21/10/2026). Na homologação
 * cada ida ao banco leva ~0,42–0,46 s (função em gru1, banco em us-west-2): a
 * transação antiga (27 idas medidas no banco de testes, com a versão lida três
 * vezes e as fontes duas) passava dos 5 s padrão do Prisma (P2028) e a tela
 * caía. Agora 16 idas (~7 s nessa latência). `timeout` 20 s ≈ 3× isso — cobre também a espera
 * pela trava do dossiê enquanto outra aprovação do MESMO dossiê termina — e
 * segura a trava por no máximo 20 s. `maxWait` 10 s: espera por conexão do
 * pool antes de começar. Só esta transação; o padrão global não muda.
 */
export const APPROVAL_TX = { timeout: 20_000, maxWait: 10_000 };

type FalhaDoRegistro = { ok: false; status: number; error: string; code: string };

/** Falha do banco no registro → resposta recuperável (nunca sucesso, nunca nova tentativa automática). */
export function approvalFailure(e: unknown, ctx: { versionId: string; ms: number }): FalhaDoRegistro {
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : (e as Error)?.name ?? "Error";
  // Diagnóstico seguro: código do erro, ids e tempo — nunca mensagem do banco, PDF, nota, e-mail ou segredo.
  console.error(`[aprovação] registro não concluído (code=${code.slice(0, 40)}, versionId=${ctx.versionId}, ${ctx.ms} ms)`);
  if (code === "P2028") {
    // Prazo da transação interativa: o Prisma desfaz tudo (rollback) — nada foi gravado.
    return { ok: false, status: 503, code: "APPROVAL_DB_TIMEOUT", error: "O banco demorou demais e a aprovação NÃO foi registrada (nada foi gravado). Tente aprovar de novo em instantes." };
  }
  if (code === "P2002" || code === "P2034") {
    return { ok: false, status: 409, code: "APPROVAL_CONFLICT", error: "Outra alteração deste dossiê aconteceu ao mesmo tempo. Atualize a página e confira a aprovação (etapa Revisão) antes de tentar de novo." };
  }
  // Demais falhas (conexão, commit sem resposta…): o resultado pode ser incerto — conferir antes de repetir.
  return { ok: false, status: 503, code: "APPROVAL_FAILED", error: "Não foi possível confirmar o registro da aprovação. Atualize a página e confira a aprovação (etapa Revisão) antes de tentar de novo." };
}

export async function approveVersion(input: ApproveInput, actor: ReviewActor & { canApprove: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canApprove) {
    return { ok: false as const, status: 403, error: "Aprovação é ato de uma pessoa autorizada (contratos.aprovar), na tela." };
  }
  // FORA da transação, só o que o banco torna IMUTÁVEL (gatilhos da versão, da ficha, do cronograma e das
  // partes): ficha e partes da versão → hashes do registro. Tudo que muda é revalidado lá dentro, travado.
  const v0 = await prisma.contractDocumentVersion.findFirst({
    where: { id: input.versionId },
    select: { id: true, caseId: true, ownerId: true, versionNumber: true, templateVersionId: true, terms: { include: { schedule: { orderBy: { sequence: "asc" } } } }, clientParty: true },
  });
  if (!v0) return { ok: false as const, status: 404, error: "Versão não encontrada." };
  // Textos do modelo e do documento (arquivos imutáveis, hash conferido) carregados ANTES da trava: nada de
  // armazenamento dentro da transação. Falha de leitura → null → resíduo antigo continua pedindo decisão.
  const literalContext = await loadLiteralContext(v0.id);
  // Bytes do PDF conferidos pelo hash ANTES da gravação (a coluna é imutável depois de gravada).
  const pdf = await frozenPdf(v0.id, input.expectedPdfSha256);
  if (!pdf.ok) return { ok: false as const, status: 409, error: pdf.error };
  const { createdAt: _c, id: _i, ...termos } = v0.terms;
  const { createdAt: _pc, id: _pi, ...partes } = v0.clientParty;
  const termsSnapshotHash = sha(termos);
  const partiesSnapshotHash = sha(partes);

  const inicio = Date.now();
  try {
    return await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      // Serializa com edições, restaurações, fontes, decisões de achado e outras aprovações do mesmo dossiê.
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${v0.caseId} AND "ownerId" = ${v0.ownerId} FOR UPDATE`;
      // Revalidação COMPLETA sob a trava: versão atual, PDF/DOCX, fontes, revisões vigentes, achados,
      // cobertura parcial e aprovação vigente.
      const e = await approvalEligibility(v0.id, tx, { literalContext });
      if (!e) return { ok: false as const, status: 404, error: "Versão não encontrada." };
      if (e.activeApproval) return { ok: false as const, status: 409, error: "Esta versão já está aprovada." };
      if (!e.eligible) return { ok: false as const, status: 422, error: "A versão não está elegível para aprovação.", reasons: e.reasons };
      if (e.pdfSha256 !== input.expectedPdfSha256 || e.fingerprint !== input.expectedFingerprint) {
        return { ok: false as const, status: 409, error: "O documento, as fontes ou as revisões mudaram desde que você abriu a tela. Atualize antes de aprovar." };
      }
      // Etapa 7: a análise parcial já entra na elegibilidade (revisão complementar por trecho);
      // um "estou ciente" genérico não substitui essa revisão.
      const aceitos = e.findings.filter((f) => f.status === "WAIVED" || f.status === "DISMISSED").map((f) => ({ id: f.id, code: f.code, decision: f.status, note: f.decisionNote }));
      // O gatilho da aprovação confere de novo, no INSERT: versão do dossiê, não substituída, PDF/DOCX exatos.
      const ap = await tx.contractApproval.create({
        data: {
          ownerId: v0.ownerId, caseId: v0.caseId, versionId: v0.id, pdfSha256: e.pdfSha256!, docxSha256: e.docxSha256!,
          termsSnapshotHash, partiesSnapshotHash, sourcesHash: e.sourcesHash,
          reviewFingerprint: e.fingerprint!, reviewRunIds: e.currentRunIds as unknown as Prisma.InputJsonValue,
          acceptedFindings: aceitos as unknown as Prisma.InputJsonValue,
          // Revisões humanas complementares que cobriram a análise parcial.
          partialCoverageAck: e.coverageGaps.map((g) => g.review!.id) as unknown as Prisma.InputJsonValue,
          note: input.note?.trim().slice(0, 2000) || null, approvedById: actor.id!, approvedByLabel: actor.label,
        },
      });
      await tx.contractDocumentVersion.update({ where: { id: v0.id }, data: { status: "APPROVED" } });
      await tx.contractCase.update({ where: { id: v0.caseId }, data: { documentState: "APPROVED" } });
      await auditEvent(tx as any, "ContractApproval", ap.id, "CREATE", {
        origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: v0.caseId,
        reason: `Versão ${v0.versionNumber} aprovada (PDF ${e.pdfSha256!.slice(0, 12)}…; ${aceitos.length} achado(s) aceitos com justificativa)`,
      });
      return { ok: true as const, approvalId: ap.id };
    }, APPROVAL_TX);
  } catch (err) {
    return approvalFailure(err, { versionId: v0.id, ms: Date.now() - inicio });
  }
}

/** Revoga a aprovação vigente do dossiê (nova versão, fonte, decisão, pedido humano). Dentro da transação de quem muda. */
export async function revokeApprovals(db: Db, caseId: string, reason: "NEW_VERSION" | "SOURCE_CHANGED" | "DECISION_CHANGED" | "MANUAL", by: string): Promise<number> {
  const ativas = await db.contractApproval.findMany({ where: { caseId, state: "ACTIVE" }, select: { id: true, versionId: true } });
  for (const a of ativas) {
    await db.contractApproval.update({ where: { id: a.id }, data: { state: "REVOKED", revokedAt: new Date(), revokedReason: reason, revokedByLabel: by.slice(0, 200) } });
    await db.contractDocumentVersion.updateMany({ where: { id: a.versionId, status: "APPROVED" }, data: { status: "DRAFT" } });
    await auditUpdate(db as any, "ContractApproval", a.id, { state: "ACTIVE" }, { state: "REVOKED" }, { origin: "JOB", actorEmail: by, correlationId: caseId, reason: `Aprovação revogada: ${reason}` });
  }
  if (ativas.length) await db.contractCase.updateMany({ where: { id: caseId, documentState: "APPROVED" }, data: { documentState: "IN_REVIEW" } });
  // Etapa 7: a autorização de envio cai junto; envelope já ativo NÃO é cancelado sozinho.
  const { revokeSendAuthorizations } = await import("@/lib/clicksign/send");
  await revokeSendAuthorizations(db as any, caseId, reason, by);
  return ativas.length;
}

export async function revokeApprovalManually(caseId: string, note: string, actor: ReviewActor & { canApprove: boolean }) {
  if (actor.origin !== "UI" || !actor.id || !actor.canApprove) return { ok: false as const, error: "Só quem pode aprovar revoga a aprovação." };
  if (String(note ?? "").trim().length < DECISION_NOTE_MIN) return { ok: false as const, error: `Registre o motivo (mínimo ${DECISION_NOTE_MIN} caracteres).` };
  const k = await prisma.contractCase.findFirst({ where: { id: caseId }, select: { id: true } });
  if (!k) return { ok: false as const, error: "Dossiê não encontrado." };
  const n = await prisma.$transaction((tx) => revokeApprovals(tx as unknown as Db, caseId, "MANUAL", `${actor.label}: ${note.trim().slice(0, 150)}`));
  return n ? { ok: true as const } : { ok: false as const, error: "Não há aprovação vigente." };
}

/**
 * Revisão humana COMPLEMENTAR de um trecho que o agente não analisou (análise
 * parcial). Registra o que a pessoa conferiu; vale para a impressão digital
 * atual (fonte ou documento mudou → nova revisão).
 */
export async function recordCoverageReview(runId: string, sourceId: string, note: string, actor: ReviewActor) {
  if (actor.origin !== "UI" || !actor.id) return { ok: false as const, error: "Revisão complementar é de uma pessoa identificada na tela." };
  const nota = String(note ?? "").trim();
  if (nota.length < 30) return { ok: false as const, error: "Descreva o que foi conferido no trecho não analisado (mínimo 30 caracteres). Um \"ciente\" não substitui a revisão." };
  const r = await prisma.contractReviewRun.findFirst({ where: { id: runId }, select: { id: true, ownerId: true, caseId: true, versionId: true, coverageGaps: true } });
  if (!r) return { ok: false as const, error: "Execução não encontrada." };
  const g = ((r.coverageGaps as unknown as { sourceId: string; firstOmittedLocation: string }[]) ?? []).find((x) => x.sourceId === sourceId);
  if (!g) return { ok: false as const, error: "Este trecho não consta como não analisado nesta execução." };
  const { reviewFingerprint } = await import("./freshness");
  const fp = await reviewFingerprint(r.versionId);
  if (!fp) return { ok: false as const, error: "Versão não encontrada." };
  await prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    await tx.contractCoverageReview.deleteMany({ where: { runId, sourceId } });
    const c = await tx.contractCoverageReview.create({
      data: { ownerId: r.ownerId, caseId: r.caseId, versionId: r.versionId, runId, sourceId, firstOmittedLocation: g.firstOmittedLocation, note: nota.slice(0, 4000), reviewFingerprint: fp, reviewedById: actor.id!, reviewedByLabel: actor.label },
    });
    await auditEvent(tx as any, "ContractCoverageReview", c.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: r.caseId, reason: "Revisão complementar de análise parcial" });
  });
  return { ok: true as const };
}
