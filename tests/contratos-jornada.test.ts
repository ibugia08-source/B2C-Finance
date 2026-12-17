import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * JORNADA DE CONTRATOS (25/10/2026): respostas do formulário → contrato → revisão → assinatura.
 * Banco de testes local e dados SINTÉTICOS (nenhuma resposta, cliente ou contrato real). Sem Google,
 * IA, conversor ou Clicksign reais: as respostas são gravadas direto, como a sincronização gravaria.
 */

const estado = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => estado.viewer }));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { createHash, randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { formResponseDetail, listFormResponses, RESPONSE_PAGE_SIZE, startContractFromEntry } from "@/lib/contract-integrations/form-responses";
import { answersHash } from "@/lib/contract-integrations/forms";
import { caseSituation, stageFromLegacy, templateGaps } from "@/lib/contracts/journey";
import { deriveReviewProgress } from "@/lib/contracts/review-progress";
import { integratedStatusBlock } from "@/lib/contracts/status";
import { listCaseRows } from "@/lib/contracts/central";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { setGeneratedContractStatus } from "@/lib/actions/contract-templates";
import { putFile } from "@/lib/storage";
import { emptyParties } from "@/lib/contracts/parties";
import { GET as arquivoDaVersao } from "@/app/api/contratos/documentos/[versionId]/arquivo/route";
import { GET as artefatoAssinado } from "@/app/api/contratos/artefatos/[artifactId]/route";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
let A: TestOwner;
let B: TestOwner;
let fcA = "";
let fcB = "";
const viewer = (o: TestOwner, role = "ADMIN") => ({ id: o.id, name: role, email: o.email, role, personId: null, workspaceOwnerId: null, permissions: [] });

/** Formulário sintético com mapeamento v1 (títulos da época gravados no mapeamento). */
async function formulario(o: TestOwner, titulo: string) {
  return runWithoutScope(async () => {
    const conn = await prisma.contractIntegrationConnection.create({ data: { ownerId: o.id, provider: "GOOGLE", state: "ACTIVE" } });
    const fc = await prisma.contractFormConnection.create({
      data: {
        ownerId: o.id, connectionId: conn.id, formId: `form-${randomBytes(4).toString("hex")}`, title: titulo, state: "PAUSED", currentMappingVersion: 1,
        // Estrutura ATUAL: a pergunta q-empresa mudou de texto depois; q-extra existe só agora; q-antiga sumiu.
        questions: [
          { questionId: "q-empresa", title: "Nome da empresa (texto novo)", kind: "TEXT", required: true },
          { questionId: "q-email", title: "E-mail do representante", kind: "TEXT", required: true },
          { questionId: "q-extra", title: "Como conheceu a B2C?", kind: "TEXT", required: false },
        ],
      },
    });
    await prisma.contractFormMapping.create({
      data: { ownerId: o.id, formConnectionId: fc.id, version: 1, entries: [
        { questionId: "q-empresa", title: "Nome fantasia da empresa (texto da época)", kind: "TEXT", fieldPath: "client.name" },
        { questionId: "q-email", title: "E-mail para assinatura", kind: "TEXT", fieldPath: "representative.email" },
      ] },
    });
    return fc.id;
  });
}
async function resposta(o: TestOwner, fc: string, p: { responseId?: string; empresa: string; email?: string; extra?: string; antiga?: string; revision?: number; state?: "PENDING_REVIEW" | "SUPERSEDED" | "IGNORED" | "CASE_OPENED"; quando?: Date }) {
  const answers: Record<string, string[]> = { "q-empresa": [p.empresa], "q-email": [p.email ?? "rep@teste.b2c.local"] };
  if (p.extra) answers["q-extra"] = [p.extra];
  if (p.antiga) answers["q-antiga"] = [p.antiga];
  const quando = p.quando ?? new Date();
  return runWithoutScope(async () =>
    prisma.contractFormSubmission.create({
      data: {
        ownerId: o.id, formConnectionId: fc, responseId: p.responseId ?? `resp-${randomBytes(5).toString("hex")}`, revision: p.revision ?? 1, contentHash: answersHash(answers),
        createTime: quando, lastSubmittedTime: quando, answers, respondentEmail: p.email ?? "rep@teste.b2c.local", mappingVersion: 1, mode: "HISTORY", state: p.state ?? "PENDING_REVIEW",
      },
    })
  );
}

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  fcA = await formulario(A, "Formulário Sintético A");
  fcB = await formulario(B, "Formulário Sintético B");
});
afterAll(async () => {
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

describe("respostas do formulário: consulta completa", () => {
  it("todas as situações, além das 100 primeiras; paginação, busca por conteúdo/e-mail, período, formulário e isolamento por dono", async () => {
    const antigo = new Date("2026-01-10T12:00:00-03:00");
    await runWithoutScope(async () =>
      prisma.contractFormSubmission.createMany({
        data: Array.from({ length: 105 }, (_, i) => {
          const answers = { "q-empresa": [`Empresa Lote ${i}`], "q-email": [`lote${i}@teste.b2c.local`] };
          return { ownerId: A.id, formConnectionId: fcA, responseId: `lote-${i}`, revision: 1, contentHash: answersHash(answers), createTime: new Date(), lastSubmittedTime: new Date(Date.now() - i * 1000), answers, respondentEmail: `lote${i}@teste.b2c.local`, mappingVersion: 1, mode: "HISTORY" as const, state: "PENDING_REVIEW" as const };
        }),
      })
    );
    await resposta(A, fcA, { empresa: "Ótica Fictícia Processada", state: "CASE_OPENED" });
    await resposta(A, fcA, { empresa: "Ótica Fictícia Ignorada", state: "IGNORED" });
    await resposta(A, fcA, { empresa: "Padaria Antiga Sintética", email: "antiga@teste.b2c.local", quando: antigo });
    await resposta(B, fcB, { empresa: "Empresa Do Outro Dono" });

    const todas = await asOwner(A, () => listFormResponses({}));
    expect(todas.total).toBe(108);
    expect(todas.rows).toHaveLength(RESPONSE_PAGE_SIZE);
    expect(todas.pages).toBe(Math.ceil(108 / RESPONSE_PAGE_SIZE));
    const ultima = await asOwner(A, () => listFormResponses({ pagina: todas.pages }));
    expect(ultima.rows.length).toBe(108 - (todas.pages - 1) * RESPONSE_PAGE_SIZE);
    // Situação real: processadas e ignoradas continuam consultáveis.
    expect((await asOwner(A, () => listFormResponses({ situacao: "vinculadas" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ situacao: "ignoradas" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ situacao: "pendentes" }))).total).toBe(106);
    // Busca no conteúdo das respostas (com acento) e no e-mail; caixa ignorada (letras ASCII: o cluster
    // local de teste usa locale C, em que o ILIKE não dobra a caixa de letras acentuadas).
    expect((await asOwner(A, () => listFormResponses({ q: "Ótica Fictícia" }))).total).toBe(2);
    expect((await asOwner(A, () => listFormResponses({ q: "EMPRESA LOTE 104" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ q: "lote104@" }))).rows.map((r) => r.companyName)).toEqual(["Empresa Lote 104"]);
    // Curinga do LIKE não vaza: "%" é literal.
    expect((await asOwner(A, () => listFormResponses({ q: "%" }))).total).toBe(0);
    // Período.
    const periodo = await asOwner(A, () => listFormResponses({ de: "2026-01-01", ate: "2026-01-31" }));
    expect(periodo.rows.map((r) => r.companyName)).toEqual(["Padaria Antiga Sintética"]);
    // Isolamento: o outro dono não vê, nem pela busca, nem filtrando pelo formulário alheio.
    expect((await asOwner(A, () => listFormResponses({ q: "Outro Dono" }))).total).toBe(0);
    expect((await asOwner(A, () => listFormResponses({ form: fcB }))).total).toBe(108);
    expect((await asOwner(B, () => listFormResponses({}))).total).toBe(1);
  });

  it("consulta integral: todas as perguntas (mapeadas e não), origem do rótulo sem inventar, histórico por revisão", async () => {
    const r1 = await resposta(A, fcA, { responseId: "resp-historico", empresa: "Clínica Sintética", extra: "Indicação", antiga: "Resposta de pergunta removida", state: "SUPERSEDED" });
    const r2 = await resposta(A, fcA, { responseId: "resp-historico", empresa: "Clínica Sintética Editada", extra: "Indicação", revision: 2 });
    const d = (await asOwner(A, () => formResponseDetail(r2.id)))!;
    expect(d.answers.map((a) => a.questionId)).toEqual(["q-empresa", "q-email", "q-extra"]);
    const empresa = d.answers.find((a) => a.questionId === "q-empresa")!;
    expect(empresa).toMatchObject({ label: "Nome fantasia da empresa (texto da época)", labelSource: "mapping", mappedTo: "client.name", values: ["Clínica Sintética Editada"] });
    expect(d.answers.find((a) => a.questionId === "q-extra")).toMatchObject({ labelSource: "current_form", mappedTo: null, values: ["Indicação"] });
    expect(d.unmappedCount).toBe(1);
    expect(d.revisions.map((x) => x.revision)).toEqual([2, 1]);
    expect(d.latestRevisionId).toBe(r2.id);
    const antiga = (await asOwner(A, () => formResponseDetail(r1.id)))!;
    // Pergunta que não existe mais no formulário: aparece com o ID, sem rótulo inventado.
    expect(antiga.answers.find((a) => a.questionId === "q-antiga")).toMatchObject({ label: null, labelSource: "none", values: ["Resposta de pergunta removida"] });
    expect(antiga.latestRevisionId).toBe(r2.id);
    // Outro dono não abre.
    expect(await asOwner(B, () => formResponseDetail(r2.id))).toBeNull();
  });
});

describe("gerar contrato a partir da resposta: idempotente e com origem preservada", () => {
  const actor = () => ({ userId: A.id, email: A.email });
  it("abre UM contrato; repetir devolve o mesmo; fonte guarda ID e revisão; resposta não vira cadastro", async () => {
    const clientesAntes = await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } }));
    const s = await resposta(A, fcA, { responseId: "resp-gerar", empresa: "Academia Sintética" });
    const r1 = await asOwner(A, () => startContractFromEntry(s.id, actor()));
    expect(r1).toMatchObject({ ok: true, existing: false });
    const caseId = (r1 as any).caseId;
    const r2 = await asOwner(A, () => startContractFromEntry(s.id, actor()));
    expect(r2).toEqual({ ok: true, caseId, existing: true });
    const fonte = await runWithoutScope(async () => prisma.contractSource.findFirstOrThrow({ where: { caseId, type: "FORM" } }));
    expect(fonte.externalRef).toMatch(/:resp-gerar$/);
    expect(fonte.versionLabel).toBe("revisão 1");
    expect(fonte.contentHash).toBe(s.contentHash);
    expect(await runWithoutScope(async () => prisma.contractCase.count({ where: { formSubmissions: { some: { responseId: "resp-gerar" } } } }))).toBe(1);
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } }))).toBe(clientesAntes);
    const trilha = await runWithoutScope(async () => prisma.auditLog.count({ where: { entityId: s.id, reason: "FORM_ENTRY_CONTRACT_STARTED" } }));
    expect(trilha).toBe(1);
  });

  it("duplo clique simultâneo: um único contrato, as duas respostas apontam para ele", async () => {
    const s = await resposta(A, fcA, { responseId: "resp-duplo", empresa: "Restaurante Sintético" });
    const [a, b] = await Promise.all([asOwner(A, () => startContractFromEntry(s.id, actor())), asOwner(A, () => startContractFromEntry(s.id, actor()))]);
    expect(a.ok && b.ok).toBe(true);
    expect((a as any).caseId).toBe((b as any).caseId);
    expect(await runWithoutScope(async () => prisma.contractCase.count({ where: { ownerId: A.id, sources: { some: { externalRef: { endsWith: ":resp-duplo" } } } } }))).toBe(1);
  });

  it("revisão anterior e resposta ignorada não abrem contrato; nova revisão de resposta já vinculada continua o mesmo", async () => {
    const velha = await resposta(A, fcA, { responseId: "resp-rev", empresa: "Loja Sintética", state: "SUPERSEDED" });
    expect(await asOwner(A, () => startContractFromEntry(velha.id, actor()))).toMatchObject({ ok: false, error: expect.stringMatching(/revisão anterior/) });
    const ign = await resposta(A, fcA, { empresa: "Ignorada Sintética", state: "IGNORED" });
    expect(await asOwner(A, () => startContractFromEntry(ign.id, actor()))).toMatchObject({ ok: false });
    const nova = await resposta(A, fcA, { responseId: "resp-rev", empresa: "Loja Sintética Editada", revision: 2 });
    const r = await asOwner(A, () => startContractFromEntry(nova.id, actor()));
    expect(r).toMatchObject({ ok: true, existing: false });
    // Revisão anterior agora aponta para o contrato da mesma resposta (continuar, não duplicar).
    expect(await asOwner(A, () => startContractFromEntry(velha.id, actor()))).toEqual({ ok: true, caseId: (r as any).caseId, existing: true });
    // Outro dono não usa a resposta.
    expect(await asOwner(B, () => startContractFromEntry(nova.id, { userId: B.id, email: B.email }))).toMatchObject({ ok: false });
  });
});

describe("etapas, situação real e lacunas (regras puras)", () => {
  it("links antigos caem na etapa nova onde o conteúdo está", () => {
    expect(stageFromLegacy({ aba: "chat" })).toEqual({ stage: "revisao", section: null });
    expect(stageFromLegacy({ aba: "documento" })).toEqual({ stage: "revisao", section: null });
    expect(stageFromLegacy({ aba: "aprovacao" })).toEqual({ stage: "revisao", section: "aprovacao" });
    expect(stageFromLegacy({ aba: "versoes" })).toEqual({ stage: "revisao", section: "versoes" });
    expect(stageFromLegacy({ aba: "revisao" })).toEqual({ stage: "revisao", section: "verificacoes" });
    expect(stageFromLegacy({ aba: "fontes" })).toEqual({ stage: "dados", section: "fontes" });
    expect(stageFromLegacy({ aba: "resumo" })).toEqual({ stage: "dados", section: null });
    expect(stageFromLegacy({ aba: "assinatura" })).toEqual({ stage: "assinatura", section: null });
    expect(stageFromLegacy({ aba: "arquivos" })).toEqual({ stage: "assinatura", section: "arquivos" });
    expect(stageFromLegacy({ etapa: "assinatura", aba: "chat" })).toEqual({ stage: "assinatura", section: null });
    expect(stageFromLegacy({})).toEqual({ stage: "dados", section: null });
  });

  it("concluído só com assinatura E arquivos privados completos; manual sem evidência nunca conclui", () => {
    const base = { documentState: "APPROVED", signatureState: "FULLY_SIGNED", current: { versionNumber: 2, status: "SIGNED", hasPdf: true }, envelope: { state: "COMPLETED" }, activeApproval: true };
    expect(caseSituation({ ...base, files: "COMPLETE" })).toMatchObject({ label: "Concluído — arquivos no Finance", tone: "done" });
    expect(caseSituation({ ...base, files: "PENDING" })).toMatchObject({ tone: "attention", label: expect.stringMatching(/pendência/) });
    expect(caseSituation({ ...base, files: "COLLECTING" })).toMatchObject({ tone: "progress" });
    expect(caseSituation({ ...base, signatureState: "NEEDS_RECONCILIATION", current: { versionNumber: 1, status: "APPROVED", hasPdf: true }, envelope: null, files: null })).toMatchObject({ label: "Assinatura sem evidência do provedor" });
    expect(caseSituation({ documentState: "INTAKE", signatureState: "NOT_SENT", current: null, envelope: null, files: null, activeApproval: false })).toMatchObject({ stage: "dados", next: "Escolher o modelo e preencher" });
    expect(caseSituation({ documentState: "READY_FOR_APPROVAL", signatureState: "NOT_SENT", current: { versionNumber: 1, status: "DRAFT", hasPdf: true }, envelope: null, files: null, activeApproval: false })).toMatchObject({ stage: "revisao", next: "Conferir e aprovar" });
    expect(caseSituation({ documentState: "APPROVED", signatureState: "NOT_SENT", current: { versionNumber: 1, status: "APPROVED", hasPdf: true }, envelope: null, files: null, activeApproval: true })).toMatchObject({ stage: "assinatura", next: "Autorizar o envio para assinatura" });
  });

  it("lacunas reais: cadastrais da resposta, comerciais só da ficha confirmada, campo livre obrigatório", () => {
    const vars: any[] = [
      { rawName: "empresa", key: "empresa", label: "Empresa", clientField: "client.name", required: true, type: "text" },
      { rawName: "cnpj", key: "cnpj", label: "CNPJ", clientField: "client.document", required: true, type: "text" },
      { rawName: "preco", key: "preco", label: "Preço", clientField: "contract.totalAmount", required: true, type: "text" },
      { rawName: "foro", key: "foro", label: "Foro", clientField: null, required: true, type: "text" },
    ];
    const p = emptyParties();
    p.company.tradeName = "Empresa Sintética";
    const g = templateGaps(vars, p, { hasConfirmedTerms: false });
    expect(g.filter((x) => x.group === "cadastro").map((x) => x.label)).toEqual([expect.stringMatching(/CNPJ/)]);
    expect(g.some((x) => x.group === "comercial")).toBe(true);
    expect(g.filter((x) => x.group === "livre").map((x) => x.label)).toEqual(["Foro"]);
    // Com ficha comercial confirmada, preço deixa de ser lacuna (vem dela, não do formulário).
    expect(templateGaps(vars, p, { hasConfirmedTerms: true, freeValues: { foro: "São Paulo" } }).some((x) => x.group === "comercial" || x.group === "livre")).toBe(false);
  });

  it("progresso da revisão: falta de conversor/automação e falha da IA são pendências, nunca concluído", () => {
    const ok = { hasPdf: true, renderConfigured: true, renderJob: { state: "SUCCEEDED", failureCode: null }, readiness: "READY_FOR_HUMAN_REVIEW", automationEnabled: true, documentState: "READY_FOR_APPROVAL", aiTasks: ["commercial_reviewer", "risk_reviewer", "final_reviewer"].map((kind) => ({ kind, state: "COMPLETED", failureCode: null })) };
    expect(deriveReviewProgress(ok)).toMatchObject({ complete: true, problems: [] });
    const semConversor = deriveReviewProgress({ ...ok, hasPdf: false, renderConfigured: false, renderJob: null });
    expect(semConversor.complete).toBe(false);
    expect(semConversor.problems.join(" ")).toMatch(/Conversor de documentos não configurado/);
    const desligada = deriveReviewProgress({ ...ok, automationEnabled: false, aiTasks: [], documentState: "IN_REVIEW" });
    expect(desligada.problems.join(" ")).toMatch(/automação de contratos está desligada|Automação de contratos desligada/);
    const orcamento = deriveReviewProgress({ ...ok, documentState: "IN_REVIEW", aiTasks: [{ kind: "commercial_reviewer", state: "NEEDS_ATTENTION", failureCode: "AI_BUDGET_EXCEEDED" }, { kind: "risk_reviewer", state: "COMPLETED", failureCode: null }] });
    expect(orcamento.complete).toBe(false);
    expect(orcamento.steps.find((s) => s.key === "commercial_reviewer")).toMatchObject({ state: "problem", detail: expect.stringMatching(/AI_BUDGET_EXCEEDED.*não vale como revisão/) });
  });

  it("documento do fluxo integrado não é marcado Enviado/Assinado à mão; avulso antigo mantém a regra", () => {
    expect(integratedStatusBlock("SIGNED", true)).toMatch(/Clicksign/);
    expect(integratedStatusBlock("SENT", true)).toMatch(/Clicksign/);
    expect(integratedStatusBlock("CANCELED", true)).toBeNull();
    expect(integratedStatusBlock("ARCHIVED", true)).toBeNull();
    expect(integratedStatusBlock("SIGNED", false)).toBeNull();
  });
});

describe("central e downloads", () => {
  async function versaoComPdf() {
    const modelo = await criarModelo(A);
    const r = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — Jornada Sintética", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
    if (!r.ok) throw new Error(r.error);
    const pdf = Buffer.from(`%PDF-1.4\n% jornada ${r.versionId}\n`);
    const caminho = `contract-render/${A.id}/${r.versionId}/teste.pdf`;
    await putFile(caminho, pdf, "application/pdf");
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: r.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
    return r;
  }

  it("arquivar rascunho preserva versão e arquivo; central orienta consultar histórico", async () => {
    const r = await versaoComPdf();
    const before = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }));
    estado.viewer = viewer(A);
    expect(await asOwner(A, () => setGeneratedContractStatus(r.id, "ARCHIVED"))).toMatchObject({ ok: true });
    const rows = await asOwner(A, () => listCaseRows({}));
    expect(rows.rows.find((x) => x.id === r.caseId)?.situation).toMatchObject({ label: "Arquivado", next: "Consultar o histórico" });
    expect((await asOwner(A, () => listCaseRows({ etapa: "dados" }))).rows.some((x) => x.id === r.caseId)).toBe(true);
    expect((await asOwner(A, () => listCaseRows({ etapa: "revisao" }))).rows.some((x) => x.id === r.caseId)).toBe(false);
    expect(await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }))).toEqual(before);
    expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { entityId: r.id, action: "UPDATE" } }))).toBeGreaterThan(0);
  });

  it("baixar o PDF não aprova, não envia, não muda estado nem cria tarefa; rascunho identificado", async () => {
    const r = await versaoComPdf();
    const antes = await runWithoutScope(async () => ({
      caso: await prisma.contractCase.findUniqueOrThrow({ where: { id: r.caseId } }),
      versao: await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }),
      tarefas: await prisma.contractAutomationTask.count({ where: { caseId: r.caseId } }),
    }));
    estado.viewer = viewer(A);
    const res = await asOwner(A, () => arquivoDaVersao(new NextRequest(`http://local/api/contratos/documentos/${r.versionId}/arquivo?tipo=pdf&baixar=1`), { params: Promise.resolve({ versionId: r.versionId }) }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toMatch(/attachment; filename="contrato-v001-RASCUNHO\.pdf"/);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const depois = await runWithoutScope(async () => ({
      caso: await prisma.contractCase.findUniqueOrThrow({ where: { id: r.caseId } }),
      versao: await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }),
      tarefas: await prisma.contractAutomationTask.count({ where: { caseId: r.caseId } }),
    }));
    expect(depois.caso.documentState).toBe(antes.caso.documentState);
    expect(depois.caso.signatureState).toBe("NOT_SENT");
    expect(depois.versao.status).toBe(antes.versao.status);
    expect(depois.tarefas).toBe(antes.tarefas);
    expect(await runWithoutScope(async () => prisma.contractSignatureEnvelope.count({ where: { caseId: r.caseId } }))).toBe(0);
    expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: r.caseId } }))).toBe(0);
    // Outro dono: 404 (escopo do dono), sem conteúdo.
    estado.viewer = viewer(B);
    expect((await asOwner(B, () => arquivoDaVersao(new NextRequest(`http://local/x?tipo=pdf`), { params: Promise.resolve({ versionId: r.versionId }) }))).status).toBe(404);
  });

  // O caminho positivo (envelope concluído de verdade, pela Clicksign simulada) está em contratos-drive-desligado.
  it("arquivos assinados: artefato fora de envelope não sai; sem sessão/permissão recusado", async () => {
    const r = await versaoComPdf();
    const base = `contract-artifacts/${A.id}/signed/env-jornada`;
    const pdf = Buffer.from("%PDF-1.4\n% assinado sintético\n");
    const log = Buffer.from(JSON.stringify({ data: [] }));
    await putFile(`${base}-assinado.pdf`, pdf, "application/pdf");
    await putFile(`${base}-eventos.json`, log, "application/json");
    const [a, l, solto] = await runWithoutScope(async () => Promise.all([
      prisma.contractArtifact.create({ data: { ownerId: A.id, caseId: r.caseId, versionId: r.versionId, role: "SIGNED", format: "PDF", fileName: "CONTRATO ASSINADO - SINTETICO.pdf", mimeType: "application/pdf", sizeBytes: pdf.length, sha256: sha(pdf), storagePath: `${base}-assinado.pdf` } }),
      prisma.contractArtifact.create({ data: { ownerId: A.id, caseId: r.caseId, versionId: r.versionId, role: "EVIDENCE", format: "JSON", visibility: "PRIVATE_ONLY", fileName: "EVENTOS.json", mimeType: "application/json", sizeBytes: log.length, sha256: sha(log), storagePath: `${base}-eventos.json` } }),
      prisma.contractArtifact.create({ data: { ownerId: A.id, caseId: r.caseId, versionId: r.versionId, role: "DRAFT", format: "PDF", fileName: "solto.pdf", mimeType: "application/pdf", sizeBytes: pdf.length, sha256: sha(pdf), storagePath: `${base}-solto.pdf` } }),
    ]));
    const pedir = (id: string, q = "") => asOwner(A, () => artefatoAssinado(new NextRequest(`http://local/api/contratos/artefatos/${id}${q}`), { params: Promise.resolve({ artifactId: id }) }));
    estado.viewer = viewer(A);
    // Sem envelope que o referencie: não é arquivo assinado → 404 (nem o PDF, nem o "solto").
    expect((await pedir(a.id)).status).toBe(404);
    expect((await pedir(solto.id)).status).toBe(404);
    // Sem sessão / sem permissão.
    estado.viewer = null;
    expect((await pedir(a.id)).status).toBe(401);
    estado.viewer = viewer(A, "OPERADOR");
    expect([403, 404]).toContain((await pedir(a.id)).status);
    expect(l.visibility).toBe("PRIVATE_ONLY");
  });

  it("central: uma linha por contrato, situação e próxima ação; isolada por dono", async () => {
    const r = await versaoComPdf();
    const linhas = await asOwner(A, () => listCaseRows({ q: "Jornada Sintética" }));
    const linha = linhas.rows.find((x) => x.id === r.caseId)!;
    expect(linha).toMatchObject({ versionNumber: 1, situation: { stage: "revisao" } });
    expect((await asOwner(B, () => listCaseRows({ q: "Jornada Sintética" }))).total).toBe(0);
    const porEtapa = await asOwner(A, () => listCaseRows({ etapa: "dados" }));
    expect(porEtapa.rows.every((x) => x.situation.stage === "dados")).toBe(true);
  });
});
