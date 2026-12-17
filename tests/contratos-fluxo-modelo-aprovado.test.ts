import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * FLUXO "MODELO APROVADO" (26/10/2026) — DOCX e CNPJs SINTÉTICOS, banco de testes local, sem IA nem
 * Clicksign reais. O usuário já revisou o modelo: o Finance preenche {{ }}, mostra o PDF, aplica pedidos
 * expressos e, com a aprovação humana, segue para o envio. Cobertura:
 *  1. publicar → gerar → aprovar sem IA e sem decisões; texto fixo (CNPJ da contratada, foro, renovação,
 *     serviços) intacto; regras de conteúdo do modelo não pesam;
 *  2. nenhum revisor enfileirado/reservado; tarefas antigas aposentadas sem chamar IA (fila, reserva com
 *     lease, resultado tardio); dossiê enviado não é tocado;
 *  3. rascunho antigo com achado técnico antigo de literal, BLOCKER de agente e cobertura parcial: aprova
 *     pela política nova SEM apagar/alterar esses registros; pré-carga do modelo fora da trava (lento e falha);
 *  4. proteções: PDF ausente, hash diferente, integridade, assinado, outro dono, concorrência;
 *  5. "vencimento dia 10": ficha + texto + feriado, nova versão, aprovação revogada, runs intactos;
 *  6. ajuste literal expresso ao contrato gerado permitido; o modelo de origem não muda.
 */

const ctl = vi.hoisted(() => ({ templateRead: "normal" as "normal" | "lento" | "falha", lidoEm: [] as number[], forceReady: false }));
vi.mock("@/lib/contract-review/runs", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-review/runs")>();
  return { ...real, reviewReadiness: async (...a: Parameters<typeof real.reviewReadiness>) => { const r = await real.reviewReadiness(...a); return ctl.forceReady ? { ...r, state: "READY_FOR_HUMAN_REVIEW" as const } : r; } };
});
vi.mock("@/lib/storage", async (orig) => {
  const real = await orig<typeof import("@/lib/storage")>();
  return {
    ...real,
    getFile: async (p: string) => {
      if (p.startsWith("contract-templates/novo-")) {
        ctl.lidoEm.push(Date.now());
        if (ctl.templateRead === "falha") throw new Error("armazenamento indisponível (simulado)");
        if (ctl.templateRead === "lento") await new Promise((r) => setTimeout(r, 250));
      }
      return real.getFile(p);
    },
  };
});

import { createHash, randomBytes, randomUUID } from "crypto";
import PizZip from "pizzip";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { createTemplateWithDraftVersion, publishTemplateVersion } from "@/lib/contracts/template-versions";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, reviewReadiness } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { applyChangeSets } from "@/lib/contract-review/changes";
import { onVersionCreated, retireNotRequiredReviews, settleDocumentState, settleApprovedTemplateState, claimTask, REVIEW_NOT_REQUIRED_CODE } from "@/lib/contract-automation/engine";
import { buildAiContext } from "@/lib/contract-automation/ai";
import { hashLeaseToken } from "@/lib/contract-automation/lease";
import { reviewPolicyOf } from "@/lib/contract-review/policy";
import { buildSchedule } from "@/lib/contracts/terms";
import { formatDocument } from "@/lib/contracts/documents";
import { getFile, putFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
function cnpj(): string {
  const n = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10));
  const dv = (a: number[]) => { const p = a.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]; const s = a.reduce((x, d, i) => x + d * p[i], 0) % 11; return s < 2 ? 0 : 11 - s; };
  const d1 = dv(n);
  return [...n, d1, dv([...n, d1])].join("");
}

let A: TestOwner;
let B: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const aprovador = (o: TestOwner) => ({ ...pessoa(o), canApprove: true });
const META = { description: null, commercialType: null, billingModel: null, durationType: null, durationMonths: null, monthlyAmount: null, totalAmount: null, defaultDueDay: null, includedServices: [], internalNotes: null };
const CONTRATADA = cnpj(); // papel do CNPJ literal da agência (sintético)
const LITERAIS = [
  `CONTRATADA: Agência Fictícia LTDA, CNPJ ${formatDocument(CONTRATADA)}.`,
  "Este contrato renova-se automaticamente por iguais períodos, salvo aviso.",
  "Serviços: gestão de tráfego pago e social media, conforme o plano contratado.",
  "Fica eleito o foro da Comarca de Cidade Fictícia Ômicron/RR.",
];
const MODELO = [
  LITERAIS[0],
  "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, representada por {{Representante legal}}, CPF {{CPF}}.",
  "Vencimento todo dia {{Dia de vencimento}} de cada mês.",
  LITERAIS[1],
  LITERAIS[2],
  "Prestação de {{Data de início}} a {{Data de término}}. Preço total R$ {{Valor total}}.",
  LITERAIS[3],
];

let modelo: any;
let modeloArquivoHash: string;
async function publicar(pars: string[]) {
  const buf = docx(pars);
  const r = await asOwner(A, () => createTemplateWithDraftVersion({ buffer: buf, fileName: "aprovado.docx", expectedFileHash: sha(buf), meta: { ...META, name: `Aprovado ${randomBytes(2).toString("hex")}` }, actor: actor(A) }));
  if (!r.ok) throw new Error(r.error);
  const pub = await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)));
  if (!pub.ok) throw new Error(JSON.stringify(pub));
  return runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: r.templateId } }));
}
/** Gera, grava um PDF (como o worker faria) e roda as verificações — o caminho real da geração. */
async function pronta(over: { terms?: any; calendar?: { holidays: string[] } } = {}) {
  const g = await asOwner(A, () => generateCaseDocument({ template: modelo, name: `Contrato ${randomUUID().slice(0, 6)}`, clientId: null, parties: partesTeste(), terms: over.terms ?? termosRegressao(), freeValues: {}, caseId: null, actor: actor(A), calendar: over.calendar } as any));
  if (!g.ok) throw new Error(g.error);
  await comPdf(g.versionId);
  return g;
}
async function comPdf(versionId: string) {
  const pdf = Buffer.from(`%PDF-1.4\n% fictício ${versionId}\n`);
  const caminho = `contract-render/${A.id}/${versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(A, () => runDeterministicReview(versionId, pessoa(A) as any));
}
const versao = (id: string) => runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id }, include: { terms: { include: { schedule: { orderBy: { sequence: "asc" } } } } } }));
const caso = (id: string) => runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id } }));
const corpoXml = async (versionId: string) => new PizZip(await getFile((await versao(versionId)).docxPath!)).file("word/document.xml")!.asText();
const corpo = async (versionId: string) => partTexts(openDocx(await getFile((await versao(versionId)).docxPath!))).find((p) => p.part === "word/document.xml")!.paragraphs;
const aprovar = async (versionId: string) => {
  const e = (await asOwner(A, () => approvalEligibility(versionId)))!;
  return asOwner(A, () => approveVersion({ versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint! }, aprovador(A)));
};
const tarefasIA = (caseId: string) => runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { caseId, channel: "AI" } }));

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  process.env.CONTRACT_AUTOMATION_LEASE_SECRET = "segredo-de-teste-do-fluxo-aprovado-com-32-caracteres";
  modelo = await publicar(MODELO);
  modeloArquivoHash = modelo.fileHash;
});
afterAll(async () => {
  delete process.env.CONTRACT_AUTOMATION_LEASE_SECRET;
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

describe("1. publicar → gerar → aprovar, sem IA e sem decisões individuais", () => {
  it("texto fixo intacto, tokens preenchidos, regras de conteúdo não pesam, um ato de aprovação", async () => {
    const g = await pronta();
    const v = await versao(g.versionId);
    expect(reviewPolicyOf(v)).toBe("MODELO_APROVADO");
    const txt = await corpo(g.versionId);
    for (const l of LITERAIS) expect(txt).toContain(l); // literais idênticos
    expect(txt.join("\n")).toContain(`CNPJ ${formatDocument(partesTeste().company.documentNumber)}`);
    expect(txt.join("\n")).toMatch(/Vencimento todo dia 25 de cada mês\./);
    expect(txt.join("\n")).not.toMatch(/\{\{|\}\}/);
    // A ficha diz "sem renovação" e o modelo traz renovação: a regra de conteúdo registra, mas não pesa.
    const det = await runWithoutScope(async () => prisma.contractReviewFinding.findMany({ where: { versionId: g.versionId } }));
    expect(det.map((f) => f.code)).toContain("RENEWAL_TEXT_WITHOUT_POLICY");
    expect(det.some((f) => f.code === "UNKNOWN_DOCUMENT_NUMBER" && f.description.includes(formatDocument(CONTRATADA)))).toBe(false);
    expect((await caso(g.caseId)).documentState).toBe("READY_FOR_APPROVAL");
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e).toMatchObject({ policy: "MODELO_APROVADO", requiredReviews: [], eligible: true, reasons: [], coverageGaps: [] });
    expect(e.findings).toEqual([]);
    const r = await aprovar(g.versionId);
    expect(r).toMatchObject({ ok: true });
    const ap = await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }));
    expect(ap.acceptedFindings).toEqual([]);
    expect((await caso(g.caseId)).documentState).toBe("APPROVED");
    expect(await tarefasIA(g.caseId)).toEqual([]);
    // O arquivo do modelo não mudou.
    expect((await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: modelo.id } }))).fileHash).toBe(modeloArquivoHash);
  });
});

describe("2. revisores de IA não são exigidos nem executados", () => {
  it("evento de versão nova não enfileira; reserva não pega tarefa antiga; tick aposenta; reserva com lease encerra sem IA; resultado tardio não rebaixa", async () => {
    const g = await pronta();
    expect(await asOwner(A, () => onVersionCreated(prisma as any, A.id, g.caseId, g.versionId))).toBe(0);
    expect(await tarefasIA(g.caseId)).toEqual([]);
    // Tarefas antigas (de antes da política) para ESTE rascunho.
    const mk = (kind: string, state: any, extra: any = {}) => runWithoutScope(async () => prisma.contractAutomationTask.create({ data: { ownerId: A.id, channel: "AI", kind, caseId: g.caseId, versionId: g.versionId, businessKey: `${kind}:${g.versionId}:${randomUUID()}`, state, availableAt: new Date(Date.now() - 60_000), ...extra } }));
    const pend = await mk("commercial_reviewer", "PENDING");
    const atencao = await mk("risk_reviewer", "NEEDS_ATTENTION");
    expect(await asOwner(A, () => claimTask({ ownerId: A.id, channel: "AI", executionId: "e1", claimKey: `k-${randomUUID()}`, leaseSeconds: 60 }))).toBeNull();
    expect(await asOwner(A, () => retireNotRequiredReviews(A.id, new Date()))).toBeGreaterThanOrEqual(2);
    for (const t of [pend, atencao]) expect(await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }))).toMatchObject({ state: "STALE", failureCode: REVIEW_NOT_REQUIRED_CODE });
    // Já reservada (antes da política): pedir o contexto encerra ANTES de qualquer chamada à IA.
    const token = `tok-${randomUUID()}`;
    const leased = await mk("final_reviewer", "LEASED", { leaseTokenHash: hashLeaseToken(token), leaseExpiresAt: new Date(Date.now() + 300_000), attempt: 1 });
    await expect(asOwner(A, () => buildAiContext({ taskId: leased.id, leaseToken: token, actor: { origin: "API", label: "n8n" } as any }))).rejects.toMatchObject({ status: 409 });
    const depois = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: leased.id } }));
    expect(depois).toMatchObject({ state: "STALE", failureCode: REVIEW_NOT_REQUIRED_CODE, contextIssuedAt: null });
    // Resultado tardio do revisor final (CHANGES_REQUIRED em fluxo antigo): estado sai de PDF + verificações.
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { documentState: "CHANGES_REQUIRED" } }));
    await mk("final_reviewer", "COMPLETED", { result: { readyForHumanReview: false } });
    expect(await asOwner(A, () => settleDocumentState(prisma as any, g.caseId, g.versionId))).toBe("human_review");
    expect((await caso(g.caseId)).documentState).toBe("READY_FOR_APPROVAL");
  });

  it("dossiê já ENVIADO: tarefas e estado ficam como estão (histórico preservado)", async () => {
    const g = await pronta();
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "SENT", documentState: "IN_REVIEW" } }));
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.create({ data: { ownerId: A.id, channel: "AI", kind: "commercial_reviewer", caseId: g.caseId, versionId: g.versionId, businessKey: `cr:${randomUUID()}`, state: "PENDING" } }));
    await asOwner(A, () => retireNotRequiredReviews(A.id, new Date()));
    expect((await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }))).state).toBe("PENDING");
  });
});

/** Rascunho "antigo": achado técnico de literal (gravado antes), BLOCKER de agente e cobertura parcial. */
async function rascunhoAntigo() {
  const g = await pronta();
  const fp = (await asOwner(A, () => approvalEligibility(g.versionId)))!.fingerprint!;
  const det = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: g.versionId, kind: "DETERMINISTIC" }, orderBy: { createdAt: "desc" } }));
  const modeloAchado = await runWithoutScope(async () => prisma.contractReviewFinding.findFirstOrThrow({ where: { runId: det.id } }));
  const { id: _i, createdAt: _c, updatedAt: _u, ...base } = modeloAchado as any;
  const literal = await runWithoutScope(async () => prisma.contractReviewFinding.create({ data: { ...base, code: "UNKNOWN_DOCUMENT_NUMBER", severity: "WARNING", status: "OPEN", category: "data", blocksHumanReview: false, waivable: true, description: `Documento ${formatDocument(CONTRATADA)} não é das partes deste contrato nem um dado fixo reconhecido do modelo.`, fingerprint: `antigo:${randomUUID()}` } }));
  const run = await runWithoutScope(async () => prisma.contractReviewRun.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, kind: "AGENT", profile: "commercial_reviewer", state: "COMPLETED", inputHash: "x", reviewFingerprint: fp, coverage: "PARTIAL", coverageGaps: [{ sourceId: "s", label: "fonte", kind: "FORM", analyzedChars: 10, totalChars: 99, firstOmittedLocation: "x", omittedUnits: 1 }] } }));
  const agente = await runWithoutScope(async () => prisma.contractReviewFinding.create({ data: { ...base, runId: run.id, code: "AGENT_RISK", severity: "BLOCKER", status: "OPEN", blocksHumanReview: true, waivable: false, description: "Risco apontado pelo revisor antigo.", fingerprint: `agente:${randomUUID()}` } }));
  await runWithoutScope(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { documentState: "CHANGES_REQUIRED" } }));
  return { g, literal, agente, run };
}

describe("3. rascunho antigo segue a política nova sem apagar registros", () => {
  it("prontidão e aprovação ignoram BLOCKER de agente, cobertura parcial e resíduo que é literal do modelo; registros intactos", async () => {
    const { g, literal, agente, run } = await rascunhoAntigo();
    expect((await asOwner(A, () => reviewReadiness(g.versionId))).state).toBe("READY_FOR_HUMAN_REVIEW");
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(e).toMatchObject({ eligible: true, partialRuns: [], coverageGaps: [] });
    expect(await aprovar(g.versionId)).toMatchObject({ ok: true });
    for (const f of [literal, agente]) expect(await runWithoutScope(async () => prisma.contractReviewFinding.findUniqueOrThrow({ where: { id: f.id } }))).toMatchObject({ status: "OPEN" });
    expect(await runWithoutScope(async () => prisma.contractReviewRun.findUniqueOrThrow({ where: { id: run.id } }))).toMatchObject({ coverage: "PARTIAL", state: "COMPLETED" });
  });

  it("pré-carga do modelo FORA da trava (armazenamento lento) e, se a leitura falha, o resíduo antigo continua pedindo decisão", async () => {
    const lento = await rascunhoAntigo();
    ctl.templateRead = "lento";
    ctl.lidoEm = [];
    const inicioTx: number[] = [];
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementation(((...a: any[]) => { inicioTx.push(Date.now()); return (original as any)(...a); }) as any);
    const r = await aprovar(lento.g.versionId);
    spy.mockRestore();
    ctl.templateRead = "normal";
    expect(r).toMatchObject({ ok: true });
    expect(ctl.lidoEm.length).toBeGreaterThan(0);
    expect(Math.max(...ctl.lidoEm)).toBeLessThan(Math.min(...inicioTx)); // nenhuma leitura dentro da transação
    const falha = await rascunhoAntigo();
    const e0 = (await asOwner(A, () => approvalEligibility(falha.g.versionId)))!;
    ctl.templateRead = "falha";
    const r2 = await asOwner(A, () => approveVersion({ versionId: falha.g.versionId, expectedPdfSha256: e0.pdfSha256!, expectedFingerprint: e0.fingerprint! }, aprovador(A)));
    ctl.templateRead = "normal";
    expect(r2).toMatchObject({ ok: false, status: 422 });
    expect((r2 as any).reasons.map((x: any) => x.code)).toContain("ISOLATION_PENDING");
  });
});

describe("4. proteções técnicas continuam", () => {
  it("PDF ausente, hash diferente, integridade, assinado e outro dono", async () => {
    const semPdf = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Sem PDF", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: actor(A) } as any));
    if (!semPdf.ok) throw new Error(semPdf.error);
    expect((await asOwner(A, () => approvalEligibility(semPdf.versionId)))!.reasons.map((r) => r.code)).toContain("PDF_MISSING");
    const g = await pronta();
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    expect(await asOwner(A, () => approveVersion({ versionId: g.versionId, expectedPdfSha256: "0".repeat(64), expectedFingerprint: e.fingerprint! }, aprovador(A)))).toMatchObject({ ok: false });
    expect(await asOwner(B, () => approvalEligibility(g.versionId))).toBeNull();
    // Achado de integridade nas verificações (variável sem valor/arquivo): bloqueia.
    const det = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: g.versionId, kind: "DETERMINISTIC" }, orderBy: { createdAt: "desc" } }));
    const f0 = await runWithoutScope(async () => prisma.contractReviewFinding.findFirstOrThrow({ where: { runId: det.id } }));
    const { id: _i, createdAt: _c, updatedAt: _u, ...base } = f0 as any;
    const integ = await runWithoutScope(async () => prisma.contractReviewFinding.create({ data: { ...base, code: "UNFILLED_VARIABLE", severity: "BLOCKER", status: "OPEN", blocksHumanReview: true, waivable: false, description: "Marca de variável não preenchida (simulada).", fingerprint: `u:${randomUUID()}` } }));
    expect((await asOwner(A, () => approvalEligibility(g.versionId)))!.reasons.map((r) => r.code)).toContain("INTEGRITY");
    await runWithoutScope(async () => prisma.contractReviewFinding.delete({ where: { id: integ.id } }));
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "FULLY_SIGNED" } }));
    expect((await asOwner(A, () => approvalEligibility(g.versionId)))!.reasons.map((r) => r.code)).toContain("SIGNATURE_IN_PROGRESS");
  });

  it("duas aprovações ao mesmo tempo: uma registra, a outra não duplica", async () => {
    const g = await pronta();
    const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
    const entrada = { versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint! };
    const rs = await Promise.all([asOwner(A, () => approveVersion(entrada, aprovador(A))), asOwner(A, () => approveVersion(entrada, aprovador(A)))]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: g.caseId } }))).toBe(1);
  });
});

/** Proposta FIELD/PARAGRAPH sobre a versão (como o editor do chat devolve). */
async function proposta(g: { caseId: string; versionId: string }, c: { targetType: string; targetId: string; operation: string; beforeValue: string | null; afterValue: string | null }) {
  const run = await runWithoutScope(async () => prisma.contractReviewRun.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, kind: "AGENT", profile: "editor", state: "COMPLETED", inputHash: "x" } }));
  return runWithoutScope(async () => prisma.contractChangeSet.create({ data: { ownerId: A.id, caseId: g.caseId, baseVersionId: g.versionId, runId: run.id, agent: "editor", reason: "pedido no chat", materialImpact: "term", ...c } }));
}
const chat = { id: "", label: "", origin: "CHAT" as const };

describe("5. pedido expresso no chat: vencimento para dia 10", () => {
  it("muda ficha e texto, respeita feriado da ficha, cria nova versão, revoga a aprovação, não enfileira revisores e não mexe nos outros parágrafos", async () => {
    const terms = termosRegressao({
      businessDayRule: "NEXT_BUSINESS_DAY", firstDueDate: undefined,
      schedule: buildSchedule({ totalCents: 390000, installmentCount: 3, firstDueDate: "2026-10-26", dueDay: 25, businessDayRule: "NEXT_BUSINESS_DAY", calendar: { holidays: ["2026-11-10"] } }),
    } as any);
    const g = await pronta({ terms, calendar: { holidays: ["2026-11-10"] } });
    expect(await aprovar(g.versionId)).toMatchObject({ ok: true });
    const xmlAntes = await corpoXml(g.versionId);
    const cs = await proposta(g, { targetType: "FIELD", targetId: "terms.dueDay", operation: "replace", beforeValue: "25", afterValue: "10" });
    const r = await asOwner(A, () => applyChangeSets([cs.id], "Pedido no chat: vencimento para dia 10", { ...chat, id: A.id, label: A.email }, { messageId: "msg-ficticia-1" }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    const nova = await versao(r.versionId);
    expect(nova.terms.dueDay).toBe(10);
    const dia = (d: Date | string) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d).slice(0, 10));
    expect(nova.terms.schedule.map((s) => [dia(s.originalDueDate), dia(s.adjustedDueDate)])).toEqual([
      ["2026-10-10", "2026-10-12"], // sábado → segunda
      ["2026-11-10", "2026-11-11"], // feriado da ficha → dia seguinte
      ["2026-12-10", "2026-12-10"],
    ]);
    expect((nova.terms.holidayCalendar as unknown[]).map((d) => dia(d as any))).toEqual(["2026-11-10"]);
    expect((await corpo(r.versionId)).join("\n")).toMatch(/Vencimento todo dia 10 de cada mês\./);
    // Aprovação anterior revogada; nada de revisor; parágrafos não alterados com o MESMO XML.
    expect(await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId } }))).toMatchObject({ state: "REVOKED" });
    expect(await asOwner(A, () => onVersionCreated(prisma as any, A.id, g.caseId, r.versionId))).toBe(0);
    expect(await tarefasIA(g.caseId)).toEqual([]);
    const xmlDepois = await corpoXml(r.versionId);
    const pars = (x: string) => x.split("</w:p>");
    const [a, b] = [pars(xmlAntes), pars(xmlDepois)];
    expect(a.length).toBe(b.length);
    const mudaram = a.map((p, i) => (p === b[i] ? null : i)).filter((i) => i !== null);
    expect(mudaram).toHaveLength(1); // só o parágrafo do vencimento
  });
});

describe("6. ajuste literal expresso ao contrato gerado", () => {
  it("trocar o foro escrito no modelo vale para este contrato; o modelo de origem e a versão anterior não mudam", async () => {
    await comPdf((await pronta()).versionId);
    const g = await pronta();
    const pars = await corpo(g.versionId);
    const i = pars.findIndex((p) => p === LITERAIS[3]);
    const textoV1 = pars.join("\n");
    const cs = await proposta(g, { targetType: "PARAGRAPH", targetId: `paragraph:corpo §${i + 1}`, operation: "replace", beforeValue: LITERAIS[3], afterValue: "Fica eleito o foro da Comarca de Cidade Fictícia Pi/AP." });
    const r = await asOwner(A, () => applyChangeSets([cs.id], "Pedido expresso: trocar o foro deste contrato", { ...chat, id: A.id, label: A.email }, { messageId: "msg-ficticia-2" }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    expect((await corpo(r.versionId)).join("\n")).toContain("Comarca de Cidade Fictícia Pi/AP.");
    expect((await corpo(g.versionId)).join("\n")).toBe(textoV1);
    expect((await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: modelo.id } }))).fileHash).toBe(modeloArquivoHash);
  });
});

describe("7. texto fixo do modelo não é lista de liberação: cópia extra (substituída) continua achado", () => {
  it("identidade de outro cliente no trecho fixo é dispensada só enquanto não houver cópia a mais; achado antigo com cópia extra não é dispensado", async () => {
    const outroDoc = cnpj();
    const outroNome = `Cliente Antigo Fictício ${randomBytes(2).toString("hex")} LTDA`;
    await asOwner(A, async () => prisma.client.create({ data: { name: outroNome, legalName: outroNome, document: outroDoc, status: "PROSPECT" } }));
    const comCampo = await publicar([
      ...MODELO.slice(0, 2),
      `Referência histórica aprovada: ${outroNome}, CNPJ ${formatDocument(outroDoc)}.`,
      "Observação: {{Observação}}.",
      ...MODELO.slice(2),
    ]);
    const gerar = (obs: string) => asOwner(A, () => generateCaseDocument({ template: comCampo, name: "Isolamento", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: { "Observação": obs }, caseId: null, actor: actor(A) } as any));
    const so = await gerar("nenhuma");
    if (!so.ok) throw new Error(so.error);
    const doOutro = (fs: { code: string; match: string }[]) => fs.filter((f) => f.match === outroNome || f.match.replace(/\D/g, "") === outroDoc).map((f) => f.code).sort();
    expect(doOutro(so.findings as any)).toEqual([]); // só a ocorrência fixa
    const extra = await gerar(`ver ${outroNome}, CNPJ ${formatDocument(outroDoc)}`);
    if (!extra.ok) throw new Error(extra.error);
    expect(doOutro(extra.findings as any)).toEqual(["OTHER_CLIENT_DATA", "OTHER_CLIENT_DATA"]); // nome e documento
    await comPdf(extra.versionId);
    const rev = await asOwner(A, () => import("@/lib/contract-review/snapshot").then((m) => m.loadReviewInput(extra.versionId)));
    expect(doOutro(rev!.input.residual)).toEqual(["OTHER_CLIENT_DATA", "OTHER_CLIENT_DATA"]);
    // Achado ANTIGO do literal da contratada num documento com CÓPIA EXTRA dela: não é dispensado.
    const extraContratada = await gerar(`CNPJ da contratada repetido: ${formatDocument(CONTRATADA)}`);
    if (!extraContratada.ok) throw new Error(extraContratada.error);
    await comPdf(extraContratada.versionId);
    const det = await runWithoutScope(async () => prisma.contractReviewRun.findFirstOrThrow({ where: { versionId: extraContratada.versionId, kind: "DETERMINISTIC" }, orderBy: { createdAt: "desc" } }));
    const f0 = await runWithoutScope(async () => prisma.contractReviewFinding.findFirstOrThrow({ where: { runId: det.id } }));
    const { id: _i, createdAt: _c, updatedAt: _u, ...base } = f0 as any;
    await runWithoutScope(async () => prisma.contractReviewFinding.create({ data: { ...base, code: "UNKNOWN_DOCUMENT_NUMBER", severity: "WARNING", status: "OPEN", category: "data", blocksHumanReview: false, waivable: true, description: `Documento ${formatDocument(CONTRATADA)} não é das partes deste contrato nem um dado fixo reconhecido do modelo.`, fingerprint: `antigo:${randomUUID()}` } }));
    const e = (await asOwner(A, () => approvalEligibility(extraContratada.versionId)))!;
    expect(e.reasons.map((r) => r.code)).toContain("ISOLATION_PENDING");
  });
});

describe("8. prontidão: callback tardio de versão antiga não marca a versão nova", () => {
  it("nova versão nasce entre a leitura e a escrita: a condição atômica pela versão atual impede o rótulo errado", async () => {
    const g = await pronta();
    const cs = await proposta(g, { targetType: "FIELD", targetId: "terms.dueDay", operation: "replace", beforeValue: "25", afterValue: "10" });
    const r = await asOwner(A, () => applyChangeSets([cs.id], "Pedido no chat: vencimento para dia 10", { ...chat, id: A.id, label: A.email }, { messageId: "msg-ficticia-3" }));
    if (!r.ok) throw new Error(JSON.stringify(r));
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: g.caseId }, data: { documentState: "IN_REVIEW" } }));
    // Leitura ATRASADA: para o callback, a versão antiga ainda parece um rascunho vigente.
    const versoes = new Proxy((prisma as any).contractDocumentVersion, {
      get(t, k) {
        if (k !== "findFirst") return t[k];
        return async (a: any) => { const x = await t.findFirst(a); return x && a?.where?.id === g.versionId ? { ...x, status: "DRAFT" } : x; };
      },
    });
    const atrasado = new Proxy(prisma as any, { get: (t, k) => (k === "contractDocumentVersion" ? versoes : t[k]) });
    // Para o callback, a antiga também parece pronta (PDF + verificações): sem a guarda, marcaria o caso.
    ctl.forceReady = true;
    await asOwner(A, () => settleApprovedTemplateState(atrasado, g.caseId, g.versionId)).finally(() => { ctl.forceReady = false; });
    expect((await caso(g.caseId)).documentState).toBe("IN_REVIEW");
    expect((await caso(g.caseId)).currentVersionNumber).toBe((await versao(r.versionId)).versionNumber);
  });
});
