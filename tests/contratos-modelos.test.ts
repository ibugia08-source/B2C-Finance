import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "crypto";
import { createServer, type Server } from "http";
import { spawn, spawnSync, type ChildProcess } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import PizZip from "pizzip";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { buildTemplateDocx, CNPJ_CONTRATADA_FICTICIA } from "./support/docx-fixtures";

/**
 * ETAPA 4 — MODELOS VERSIONADOS, GERAÇÃO E RENDERIZAÇÃO.
 * Fixtures sintéticas (sem dados reais). O worker roda DE VERDADE (processo
 * separado, HTTP, callback HMAC); nos testes automáticos com o motor "fake"
 * (PDF fixo) — fidelidade visual NÃO é avaliada aqui. Há um teste com o
 * LibreOffice real quando o motor estiver instalado (.tools/).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { analyzeTemplateFile, archiveTemplateVersion, createTemplateVersion, publishTemplateVersion, publishedVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { prepareDocument } from "@/lib/contracts/document-builder";
import { composeContract } from "@/lib/contracts/compose";
import { buildSchedule } from "@/lib/contracts/terms";
import { activeContent, docxStructure, openDocx, partTexts, DocxSafetyError } from "@/lib/docx/ooxml";
import { ordinalExtenso, type ClauseBlock } from "@/lib/docx/blocks";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { collectRenderResult, frozenPdf, setRenderHttpForTests } from "@/lib/contract-render/finance";
import { advancePreview } from "@/lib/contract-render/advance";
import { signCallback } from "@/lib/contract-render/protocol";
import { putFile } from "@/lib/storage";
import * as callbackRoute from "@/app/api/webhooks/document-render/[callbackId]/route";

const SOFFICE = join(process.cwd(), "..", ".tools", "LibreOffice-26.2.6.app", "Contents", "MacOS", "soffice");
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const textoDe = (docx: Buffer) => partTexts(new PizZip(docx)).map((p) => `${p.part}\n${p.paragraphs.join("\n")}`).join("\n");

let A: TestOwner;
let B: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

/** Modelo da fixture publicado como versão 2 (v1 = legado), blocos confirmados e CNPJ fixo reconhecido. */
async function modeloPublicado(o: TestOwner, docx = buildTemplateDocx(), varsPatch?: (v: any[]) => any[]) {
  const path = `test-contract-templates/${o.id}/${randomBytes(6).toString("hex")}.docx`;
  await putFile(path, docx, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const t = await asOwner(o, async () =>
    prisma.contractTemplate.create({
      data: { name: "Modelo fixture", status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "docx", fileSize: docx.length, fileHash: sha(docx), variables: [] },
    })
  );
  const v = await asOwner(o, () => createTemplateVersion({ template: t, buffer: docx, fileName: "modelo.docx", actor: actor(o) }));
  if (!v.ok) throw new Error(v.error);
  const row = await asOwner(o, async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: v.versionId } }));
  const blocks = (row.blocks as unknown as ClauseBlock[]).map((b) => ({ ...b, confirmed: true }));
  const variables = (varsPatch ?? ((x: any[]) => x))(comForoFixo(row.variables as any[]));
  await asOwner(o, () => updateTemplateVersionDraft(v.versionId, { blocks, acknowledgedStatics: [CNPJ_CONTRATADA_FICTICIA], variables }, actor(o)));
  const pub = await asOwner(o, () => publishTemplateVersion(v.versionId, actor(o)));
  if (!pub.ok) throw new Error(JSON.stringify(pub));
  return { template: await asOwner(o, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } })), versionId: v.versionId };
}

// 25/10/2026: {{Foro}} é TEXTO FIXO da versão do modelo (mesmo texto de antes), não valor livre por contrato.
const LIVRES = { "Cidade da assinatura": "Salvador" };
const comForoFixo = (vars: any[]) => vars.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: "Salvador/BA" } : v));

function termos(kind: "1m" | "3m" | "tcv") {
  if (kind === "3m") return termosRegressao();
  if (kind === "1m") {
    return termosRegressao({
      totalCents: 150000, monthlyCents: 150000, installmentCount: 1, startDate: "2026-11-01", durationValue: 1, endDate: "2026-11-30", dueDay: 10,
      renewalPolicy: "NONE", renewalNoticeDays: null, schedule: buildSchedule({ totalCents: 150000, installmentCount: 1, firstDueDate: "2026-11-10", dueDay: 10 }),
    });
  }
  return termosRegressao({
    modality: "TCV", totalCents: 600000, monthlyCents: null, installmentCount: 1, upfrontPayment: true, startDate: "2026-11-01", durationValue: 6, endDate: "2027-04-30", dueDay: null,
    schedule: buildSchedule({ totalCents: 600000, installmentCount: 1, firstDueDate: "2026-10-20", dueDay: null }),
  });
}

// ===========================================================================
// 1. Motor: leitura segura, estrutura, blocos
// ===========================================================================

describe("DOCX: leitura segura e inventário", () => {
  it("fixture: cabeçalho com logo, marca d'água, rodapé, tabelas, lista, margens, fontes, blocos", () => {
    const a = analyzeTemplateFile(buildTemplateDocx());
    expect(a.analysis.structure).toMatchObject({ headers: 1, footers: 1, watermark: "text", headerImages: 1, tables: 2, numberedParagraphs: 3, hasNumberingDefinitions: true, pageBreaks: 2, pageFields: true, margins: { top: 3, bottom: 2.5, left: 3, right: 2 }, fonts: ["Liberation Sans", "Liberation Serif"] });
    expect(a.blocks.map((b) => [b.id, b.condition.type, b.parent])).toEqual([
      ["renovacao_automatica", "TERMS", null], ["aviso_previo", "TERMS", "renovacao_automatica"], ["parcelamento", "TERMS", null],
      ["pagamento_antecipado", "TERMS", null], ["confidencialidade_reforcada", "MANUAL", null],
    ]);
    // Marcas de cláusula não viram variáveis; a variável dividida entre runs é detectada inteira.
    const nomes = a.variables.map((v) => v.rawName);
    expect(nomes).toContain("Razão social");
    expect(nomes.some((n) => /bloco:|^n:|ref:/.test(n))).toBe(false);
    expect(a.analysis.staticDocuments).toEqual([CNPJ_CONTRATADA_FICTICIA]);
    expect(a.analysis.blockers).toEqual([]);
  });

  it("recusa macros, relação externa, campo INCLUDEPICTURE, DTD e zip bomb — antes de converter", () => {
    const base = () => new PizZip(buildTemplateDocx());
    const comMacro = base();
    comMacro.file("word/vbaProject.bin", "x");
    expect(activeContent(openDocx(comMacro.generate({ type: "nodebuffer" }) as Buffer)).map((b) => b.code)).toContain("MACROS");
    const externo = base();
    externo.file("word/_rels/document.xml.rels", externo.file("word/_rels/document.xml.rels")!.asText().replace("</Relationships>", '<Relationship Id="rX" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="https://exemplo.test/x.png" TargetMode="External"/></Relationships>'));
    expect(activeContent(openDocx(externo.generate({ type: "nodebuffer" }) as Buffer)).map((b) => b.code)).toContain("EXTERNAL_RESOURCE");
    const campo = base();
    campo.file("word/document.xml", campo.file("word/document.xml")!.asText().replace("<w:body>", '<w:body><w:p><w:r><w:instrText> INCLUDEPICTURE "https://exemplo.test/a.png" </w:instrText></w:r></w:p>'));
    expect(activeContent(openDocx(campo.generate({ type: "nodebuffer" }) as Buffer)).map((b) => b.code)).toContain("FIELD_FETCH");
    const dtd = base();
    dtd.file("word/document.xml", '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]>' + dtd.file("word/document.xml")!.asText().replace(/^<\?xml[^>]*>/, ""));
    expect(() => openDocx(dtd.generate({ type: "nodebuffer" }) as Buffer)).toThrow(DocxSafetyError);
    const bomba = base();
    bomba.file("word/bomba.xml", "0".repeat(30 * 1024 * 1024));
    expect(() => openDocx(bomba.generate({ type: "nodebuffer", compression: "DEFLATE" }) as Buffer)).toThrow(/compressão|grande/);
  });

  it("ordinal por extenso", () => {
    expect([1, 2, 7, 10, 11, 21, 30].map(ordinalExtenso)).toEqual(["PRIMEIRA", "SEGUNDA", "SÉTIMA", "DÉCIMA", "DÉCIMA PRIMEIRA", "VIGÉSIMA PRIMEIRA", "TRIGÉSIMA"]);
  });
});

// ===========================================================================
// 2. Montagem: cláusulas, numeração, remissões, conferências
// ===========================================================================

async function montar(kind: "1m" | "3m" | "tcv", o: { docx?: Buffer; choices?: Record<string, boolean>; ack?: string[]; others?: any[]; terms?: any } = {}) {
  const tpl = o.docx ?? buildTemplateDocx();
  const a = analyzeTemplateFile(tpl);
  const t = o.terms ?? termos(kind);
  const c = composeContract(comForoFixo(a.variables), partesTeste(), t, LIVRES);
  expect(c.blocking).toEqual([]);
  return prepareDocument({
    original: tpl, templateBlocks: a.blocks.map((b) => ({ ...b, confirmed: true })), values: c.values, terms: t, clauseChoices: o.choices ?? {},
    acknowledged: o.ack ?? [CNPJ_CONTRATADA_FICTICIA], parties: partesTeste(), caseId: null, clientId: null, others: o.others ?? [],
  });
}

describe("geração sobre o DOCX original", () => {
  it("1 mês sem renovação automática: renovação e aviso prévio NÃO entram; numeração contínua", async () => {
    const r = await montar("1m");
    if (!r.ok) throw new Error(r.blocking.join());
    const tx = textoDe(r.docx);
    expect(tx).not.toMatch(/RENOVAÇÃO AUTOMÁTICA|renova-se automaticamente|não desejar a renovação/);
    expect(tx).not.toMatch(/parcelas mensais|integralmente, à vista/);
    expect(r.plan.numbers).toEqual({ objeto: 1, prazo: 2, pagamento: 3, rescisao: 4, foro: 5 });
    expect(tx).toContain("CLÁUSULA TERCEIRA — DO PREÇO E DO PAGAMENTO");
    expect(tx).toContain("CLÁUSULA QUINTA — DO FORO");
    expect(tx).toContain("na cláusula SEGUNDA e na cláusula TERCEIRA");
  });

  it("3 meses em 3 parcelas: parcelamento entra; remissão em tabela acompanha", async () => {
    const r = await montar("3m");
    if (!r.ok) throw new Error(r.blocking.join());
    const tx = textoDe(r.docx);
    expect(tx).toContain("O valor será pago em 3 parcelas mensais.");
    expect(tx).toContain("Conforme cláusula 3");
    expect(tx).toContain("pelo prazo de 3 mês(es)");
    expect(tx).toContain("R$ 3.900,00");
  });

  it("TCV antecipado: bloco à vista entra, parcelamento não", async () => {
    const r = await montar("tcv");
    if (!r.ok) throw new Error(r.blocking.join());
    const tx = textoDe(r.docx);
    expect(tx).toContain("pago integralmente, à vista");
    expect(tx).not.toContain("parcelas mensais");
  });

  it("renovação automática prevista na ficha: entra e RENUMERA o que vem depois", async () => {
    const r = await montar("1m", { terms: { ...termos("1m"), renewalPolicy: "AUTOMATIC", renewalNoticeDays: 30 } });
    if (!r.ok) throw new Error(r.blocking.join());
    expect(r.plan.numbers).toEqual({ objeto: 1, prazo: 2, renovacao_automatica: 3, pagamento: 4, rescisao: 5, foro: 6 });
    const tx = textoDe(r.docx);
    expect(tx).toContain("CLÁUSULA TERCEIRA — DA RENOVAÇÃO AUTOMÁTICA");
    expect(tx).toContain("CLÁUSULA QUARTA — DO PREÇO E DO PAGAMENTO");
    expect(tx).toContain("na cláusula SEGUNDA e na cláusula QUARTA");
  });

  it("cláusula manual: incluída por contrato; cláusula da ficha não pode ser forçada à mão", async () => {
    const r = await montar("3m", { choices: { confidencialidade_reforcada: true } });
    if (!r.ok) throw new Error(r.blocking.join());
    expect(textoDe(r.docx)).toContain("CLÁUSULA QUARTA — DA CONFIDENCIALIDADE REFORÇADA");
    expect(r.plan.manualChoices).toEqual({ confidencialidade_reforcada: true });
    const forcada = await montar("3m", { choices: { renovacao_automatica: true } });
    expect(forcada.ok).toBe(false);
    expect((forcada as any).blocking.join()).toMatch(/depende da ficha comercial/);
  });

  it("remissão para cláusula que saiu BLOQUEIA", async () => {
    const r = await montar("1m", { docx: buildTemplateDocx({ refToRenewal: true }) });
    expect(r.ok).toBe(false);
    expect((r as any).blocking.join()).toMatch(/renovacao_automatica.*não entra/);
  });

  it("variáveis no corpo, tabela, cabeçalho e rodapé preenchidas — inclusive a dividida entre runs; elementos preservados", async () => {
    const r = await montar("3m");
    if (!r.ok) throw new Error(r.blocking.join());
    const z = new PizZip(r.docx);
    expect(z.file("word/header1.xml")!.asText()).toContain("Contrato — Ótica Teste");
    expect(z.file("word/footer1.xml")!.asText()).toContain("11.222.333/0001-81");
    expect(textoDe(r.docx)).toContain("CONTRATANTE: Ótica Teste LTDA, inscrita no CNPJ sob o nº 11.222.333/0001-81");
    expect(textoDe(r.docx)).not.toMatch(/\{\{|\}\}/);
    const s0 = docxStructure(openDocx(buildTemplateDocx()));
    const s1 = docxStructure(z);
    expect([s1.headers, s1.footers, s1.watermark, s1.headerImages, s1.margins, s1.hasNumberingDefinitions]).toEqual([s0.headers, s0.footers, s0.watermark, s0.headerImages, s0.margins, s0.hasNumberingDefinitions]);
    expect(z.file("word/media/logo.png")!.asNodeBuffer().equals(new PizZip(buildTemplateDocx()).file("word/media/logo.png")!.asNodeBuffer())).toBe(true);
  });

  it("marca malformada no rodapé BLOQUEIA; texto entre chaves simples vira aviso", async () => {
    const mal = await montar("3m", { docx: buildTemplateDocx({ footerText: "Página {{Campo sem fechar " }) });
    expect(mal.ok).toBe(false);
    const simples = await montar("3m", { docx: buildTemplateDocx({ extraBody: ["Responsável: {cliente}"] }) });
    if (!simples.ok) throw new Error(simples.blocking.join());
    expect(simples.findings.map((f) => f.code)).toContain("SINGLE_BRACE_TEXT");
  });

  it("texto fixo do modelo (nome de outro cliente, documento literal) não vira achado de resíduo; CNPJ fixo, com ou sem reconhecimento, também não", async () => {
    const r = await montar("3m", {
      docx: buildTemplateDocx({ extraBody: ["Conforme combinado com Ótica Residual Exemplo LTDA, CPF 123.456.789-09."] }),
      others: [{ kind: "name", value: "Ótica Residual Exemplo LTDA", label: "razão social", source: "outro cliente cadastrado (Residual)" }],
    });
    if (!r.ok) throw new Error(r.blocking.join());
    const codes = r.findings.filter((f) => f.code !== "CLAUSE_EXCLUDED").map((f) => `${f.code}:${f.match}`);
    // 26/10/2026 (fluxo "modelo aprovado"): o que está escrito no texto APROVADO do modelo não vira resíduo —
    // nem o nome de outro cliente nem um documento literal. Conteúdo SUBSTITUÍDO (campo, edição) ou cópia extra
    // continua achado: contratos-fluxo-modelo-aprovado §7 e contratos-modelos-documento-fixo.
    expect(codes).toEqual([]);
    const semAck = await montar("3m", { ack: [] });
    if (!semAck.ok) throw new Error();
    expect(semAck.findings.map((f) => f.match)).not.toContain("98.765.432/0001-98");
  });
});

// ===========================================================================
// 3. Biblioteca versionada
// ===========================================================================

describe("biblioteca: versões, publicação e compatibilidade", () => {
  it("modelo antigo ganha v1 (mesmo arquivo); nova versão é rascunho e só publica com pendências resolvidas", async () => {
    const docx = buildTemplateDocx();
    const path = `test-contract-templates/${A.id}/${randomBytes(6).toString("hex")}.docx`;
    await putFile(path, docx, "x");
    const t = await asOwner(A, async () => prisma.contractTemplate.create({ data: { name: "Legado", status: "ACTIVE", originalFileName: "l.docx", filePath: path, mimeType: "x", fileSize: docx.length, fileHash: sha(docx), variables: [] } }));
    const v1 = await asOwner(A, () => publishedVersion(t));
    expect(v1).toMatchObject({ version: 1, status: "PUBLISHED", origin: "LEGACY_BACKFILL", filePath: path });
    const v2 = await asOwner(A, () => createTemplateVersion({ template: t, buffer: docx, fileName: "novo.docx", actor: actor(A) }));
    if (!v2.ok) throw new Error(v2.error);
    const pend = await asOwner(A, () => publishTemplateVersion(v2.versionId, actor(A)));
    expect(pend.ok).toBe(false);
    expect((pend as any).problems.join("\n")).toMatch(/Confirme a condição/);
    // 26/10/2026: CNPJ escrito no texto do modelo não exige reconhecimento para publicar.
    expect((pend as any).problems.join("\n")).not.toMatch(/98765432000198|dado fixo/);
    // 26/10/2026: {{Foro}} sem texto fixo também impede publicar (nada é sugerido).
    expect((pend as any).problems.join("\n")).toMatch(/\{\{Foro\}\} é texto fixo do modelo/);
    // Renovação como MANUAL é recusada na publicação.
    const row = await asOwner(A, async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: v2.versionId } }));
    const errado = (row.blocks as any[]).map((b) => ({ ...b, confirmed: true, condition: b.id === "renovacao_automatica" ? { type: "MANUAL", defaultIncluded: true } : b.condition }));
    await asOwner(A, () => updateTemplateVersionDraft(v2.versionId, { blocks: errado, acknowledgedStatics: [CNPJ_CONTRATADA_FICTICIA] }, actor(A)));
    expect(((await asOwner(A, () => publishTemplateVersion(v2.versionId, actor(A)))) as any).problems.join()).toMatch(/renovação\/aviso prévio/);
    await asOwner(A, () => updateTemplateVersionDraft(v2.versionId, { blocks: (row.blocks as any[]).map((b) => ({ ...b, confirmed: true })), variables: comForoFixo(row.variables as any[]) }, actor(A)));
    expect((await asOwner(A, () => publishTemplateVersion(v2.versionId, actor(A)))).ok).toBe(true);
    const versoes = await asOwner(A, async () => prisma.contractTemplateVersion.findMany({ where: { templateId: t.id }, orderBy: { version: "asc" } }));
    expect(versoes.map((v) => [v.version, v.status])).toEqual([[1, "ARCHIVED"], [2, "PUBLISHED"]]);
    const espelho = await asOwner(A, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }));
    expect(espelho.filePath).toBe(versoes[1].filePath);
    // Publicada é imutável; arquivada não volta.
    await expect(runWithoutScope(async () => prisma.contractTemplateVersion.update({ where: { id: versoes[1].id }, data: { blocks: [] } }))).rejects.toThrow(/imutável/);
    await expect(runWithoutScope(async () => prisma.contractTemplateVersion.update({ where: { id: versoes[0].id }, data: { status: "PUBLISHED" } }))).rejects.toThrow(/não volta/);
    expect((await asOwner(A, () => archiveTemplateVersion(versoes[1].id, actor(A)))).ok).toBe(true);
    expect((await asOwner(A, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }))).status).toBe("ARCHIVED");
  });

  it("documento fixa a versão do modelo e o plano de cláusulas; nova versão não sobrescreve a anterior", async () => {
    const { template, versionId } = await modeloPublicado(A);
    const gerar = (caseId?: string, terms = termos("3m")) =>
      asOwner(A, () => generateCaseDocument({ template, name: "Contrato fixture", clientId: null, parties: partesTeste(), terms, freeValues: LIVRES, caseId: caseId ?? null, actor: actor(A) }));
    const r1 = await gerar();
    if (!r1.ok) throw new Error(r1.error);
    const r2 = await gerar(r1.caseId, termos("1m"));
    if (!r2.ok) throw new Error(r2.error);
    const vs = await asOwner(A, async () => prisma.contractDocumentVersion.findMany({ where: { caseId: r1.caseId }, orderBy: { versionNumber: "asc" } }));
    expect(vs.map((v) => [v.versionNumber, v.status, v.templateVersionId])).toEqual([[1, "SUPERSEDED", versionId], [2, "DRAFT", versionId]]);
    expect(vs[0].docxPath).not.toBe(vs[1].docxPath);
    expect((vs[0].clausePlan as any).included).toContain("parcelamento");
    expect((vs[1].clausePlan as any).included).not.toContain("parcelamento");
    await expect(runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: vs[1].id }, data: { clausePlan: {} } }))).rejects.toThrow(/imutável/);
  });

  it("grava o dossiê completo mesmo quando a transação ultrapassa cinco segundos", async () => {
    const { template } = await modeloPublicado(A);
    const original = prisma.$transaction.bind(prisma);
    // Simula latência dentro da transação real, sem trocar o banco por mock.
    const atraso = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((fn: any, options: any) =>
      original(async (tx: any) => {
        await tx.$queryRaw`SELECT 1 AS waited FROM pg_sleep(5.2)`;
        return fn(tx);
      }, options)) as any);
    try {
      const r = await asOwner(A, () => generateCaseDocument({ template, name: "Contrato lento sintético", clientId: null, parties: partesTeste(), terms: termos("3m"), freeValues: LIVRES, actor: actor(A) }));
      expect(r.ok).toBe(true);
      if (!r.ok) throw new Error(r.error);
      const v = await asOwner(A, async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { id: r.versionId }, include: { terms: { include: { schedule: true } } } }));
      expect(v.versionNumber).toBe(1);
      expect(v.terms.schedule).toHaveLength(3);
      expect(v.docxHash).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      atraso.mockRestore();
    }
  }, 20_000);

  it("variável tipada inválida bloqueia a geração definitiva", async () => {
    // Antes o exemplo era o Foro; agora ele é texto fixo do modelo — a validação de tipo vale para variável livre.
    const { template } = await modeloPublicado(A, buildTemplateDocx(), (vars) => vars.map((v) => (v.rawName === "Cidade da assinatura" ? { ...v, type: "choice", options: ["Salvador", "Lauro de Freitas"] } : v)));
    const r = await asOwner(A, () => generateCaseDocument({ template, name: "x", clientId: null, parties: partesTeste(), terms: termos("3m"), freeValues: { ...LIVRES, "Cidade da assinatura": "Recife" }, actor: actor(A) }));
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/Cidade da assinatura: escolha uma das opções/);
  });
});

// ===========================================================================
// 4. Renderização: worker real (motor fake), callback, coleta
// ===========================================================================

const RENDER = {
  token: randomBytes(24).toString("hex"),
  secret: randomBytes(24).toString("hex"),
  callbackId: `cb_${randomBytes(10).toString("hex")}`,
};
let worker: ChildProcess | null = null;
let cbServer: Server | null = null;
let dataDir = "";
let callbackMode: "forward" | "drop" = "forward";
const recebidos: string[] = [];

async function porta(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const p = (s.address() as any).port;
  await new Promise((r) => s.close(r));
  return p;
}

async function subirWorker(engine: "fake" | "libreoffice") {
  const cbPort = await porta();
  cbServer = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString("utf8");
    recebidos.push(body);
    if (callbackMode === "drop") {
      res.writeHead(503).end();
      return;
    }
    const r = await callbackRoute.POST(
      new Request(`http://finance.test${req.url}`, { method: "POST", headers: req.headers as any, body }) as any,
      { params: Promise.resolve({ callbackId: req.url!.split("/").pop()! }) }
    );
    res.writeHead(r.status, { "content-type": "application/json" }).end(await r.text());
  });
  await new Promise<void>((r) => cbServer!.listen(cbPort, "127.0.0.1", () => r()));
  const wPort = await porta();
  dataDir = mkdtempSync(join(tmpdir(), "render-test-"));
  worker = spawn(process.execPath, ["src/server.mjs"], {
    cwd: join(process.cwd(), "workers/document-renderer"),
    env: {
      PATH: process.env.PATH, PORT: String(wPort), HOST: "127.0.0.1", RENDER_WORKER_TOKEN: RENDER.token, RENDER_CALLBACK_SECRET: RENDER.secret,
      FINANCE_CALLBACK_URL: `http://127.0.0.1:${cbPort}/api/webhooks/document-render/${RENDER.callbackId}`, DATA_DIR: dataDir,
      RENDER_ENGINE: engine, RENDER_ALLOW_FAKE: "1", SOFFICE_PATH: SOFFICE, RENDER_SANDBOX: "macos",
    } as unknown as NodeJS.ProcessEnv,
    stdio: "ignore",
  });
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${wPort}/healthz`)).ok) break;
    } catch {
      /* subindo */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  process.env.CONTRACT_RENDER_URL = `http://127.0.0.1:${wPort}`;
  process.env.CONTRACT_RENDER_TOKEN = RENDER.token;
  process.env.CONTRACT_RENDER_CALLBACK_SECRET = RENDER.secret;
  process.env.CONTRACT_RENDER_CALLBACK_ID = RENDER.callbackId;
}

async function descerWorker() {
  worker?.kill("SIGKILL");
  cbServer?.close();
  worker = null;
  cbServer = null;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  for (const k of ["CONTRACT_RENDER_URL", "CONTRACT_RENDER_TOKEN", "CONTRACT_RENDER_CALLBACK_SECRET", "CONTRACT_RENDER_CALLBACK_ID"]) delete process.env[k];
}

async function esperar<T>(fn: () => Promise<T | null | undefined | false>, ms = 15_000): Promise<T> {
  const fim = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > fim) throw new Error("tempo esgotado");
    await new Promise((r) => setTimeout(r, 150));
  }
}

describe("renderização pelo worker privado (motor fake: protocolo, não fidelidade)", () => {
  beforeAll(() => subirWorker("fake"));
  afterAll(() => descerWorker());

  async function versaoNova(o: TestOwner, caseId?: string, terms = termos("3m")) {
    const { template } = await modeloPublicado(o);
    const r = await asOwner(o, () => generateCaseDocument({ template, name: "Contrato render", clientId: null, parties: partesTeste(), terms, freeValues: LIVRES, caseId: caseId ?? null, actor: actor(o) }));
    if (!r.ok) throw new Error(r.error);
    return r;
  }
  const tarefa = (o: TestOwner, versionId: string) => asOwner(o, async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { kind: "document_render_submit", versionId } }));

  it("inventário de fontes é autenticado e não recebe nomes arbitrários", async () => {
    const url = `${process.env.CONTRACT_RENDER_URL}/v1/fonts`;
    expect((await fetch(url)).status).toBe(401);
    const r = await fetch(url, { headers: { authorization: `Bearer ${RENDER.token}` } });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ fingerprint: expect.any(String), missing: expect.any(Array), checked: expect.any(Boolean), substitutes: expect.any(Array) });
  });

  it("versão → tarefa na fila → worker → callback HMAC → coleta: PDF e prévia no storage privado, hash registrado", async () => {
    const r = await versaoNova(A);
    const t = await tarefa(A, r.versionId);
    const run = await asOwner(A, () => runOperationNow(t.id, { userId: A.id, email: A.email }, 1));
    expect(run).toMatchObject({ ok: true });
    const v = await esperar(() => asOwner(A, async () => prisma.contractDocumentVersion.findFirst({ where: { id: r.versionId, pdfHash: { not: null } } })));
    const pdf = await asOwner(A, () => frozenPdf(v.id));
    if (!pdf.ok) throw new Error(pdf.error);
    expect(pdf.pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(v.renderer).toBe("fake 0");
    const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: v.id } }));
    expect(job).toMatchObject({ state: "SUCCEEDED", docxSha256: v.docxHash, pdfSha256: v.pdfHash, engine: "fake" });
    const arts = await asOwner(A, async () => prisma.contractArtifact.findMany({ where: { versionId: v.id } }));
    expect(arts.map((a) => [a.format, a.sha256 === v.pdfHash])).toEqual([["PDF", true]]);
    expect(arts[0].storagePath.startsWith(`contract-render/${A.id}/`)).toBe(true);
    // A coleta grava o PDF (transação própria) e SÓ DEPOIS conclui a tarefa de envio (receiveProviderEvent):
    // esperar o PDF e ler a tarefa na mesma hora é corrida do teste (falha intermitente de 26/10/2026).
    await esperar(async () => (await tarefa(A, r.versionId)).state === "COMPLETED");
    expect((await tarefa(A, r.versionId)).state).toBe("COMPLETED");
    // Nada é aprovado automaticamente.
    expect(v.status).toBe("DRAFT");
    // Callback repetido (mesmo corpo assinado de novo): sem efeito novo.
    const corpo = recebidos.find((b) => b.includes(job.jobId))!;
    const ts = String(Math.floor(Date.now() / 1000));
    const rep = await callbackRoute.POST(new Request("http://f/x", { method: "POST", headers: { "x-b2c-render-timestamp": ts, "x-b2c-render-signature": signCallback(RENDER.secret, ts, corpo) }, body: corpo }) as any, { params: Promise.resolve({ callbackId: RENDER.callbackId }) });
    expect(await rep.json()).toEqual({ ok: true, state: "ALREADY" });
    expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: v.id } }))).toBe(1);
    // O PDF registrado não pode ser trocado (sem regeneração silenciosa).
    await expect(runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: v.id }, data: { pdfHash: "f".repeat(64) } }))).rejects.toThrow(/não pode ser trocado/);
  });

  it("prévia avança o pedido existente sem esperar cron; concorrência e repetição não duplicam job nem PDF", async () => {
    callbackMode = "drop";
    try {
      const r = await versaoNova(A);
      await runWithoutScope(async () => {
        const ws = await prisma.workspace.upsert({ where: { ownerId: A.id }, create: { ownerId: A.id, name: "Prévia rápida teste" }, update: {} });
        await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled: true }, update: { enabled: true } });
      });
      await Promise.all([1, 2].map(() => asOwner(A, () => advancePreview(r.caseId, r.versionId, { userId: A.id, email: A.email }))));
      const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r.versionId } }));
      await esperar(async () => (await fetch(`${process.env.CONTRACT_RENDER_URL}/v1/jobs/${job.jobId}`, { headers: { authorization: `Bearer ${RENDER.token}` } }).then((x) => x.json())).state === "SUCCEEDED");
      await Promise.all([1, 2].map(() => asOwner(A, () => advancePreview(r.caseId, r.versionId, { userId: A.id, email: A.email }))));
      expect(await asOwner(A, () => advancePreview(r.caseId, r.versionId, { userId: A.id, email: A.email }))).toEqual({ state: "READY" });
      expect(await asOwner(A, async () => prisma.contractRenderJob.count({ where: { versionId: r.versionId } }))).toBe(1);
      expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: r.versionId, format: "PDF" } }))).toBe(1);
      expect(await asOwner(A, async () => prisma.contractSignatureEnvelope.count({ where: { caseId: r.caseId } }))).toBe(0);
      expect(await asOwner(A, async () => prisma.contractApproval.count({ where: { versionId: r.versionId } }))).toBe(0);
      expect(await asOwner(B, () => advancePreview(r.caseId, r.versionId, { userId: B.id, email: B.email }))).toEqual({ state: "NOT_FOUND" });
    } finally { callbackMode = "forward"; }
  });

  // 03/11/2026: envio sem resposta (UNKNOWN) que o worker NÃO recebeu — a coleta dá 404 e a prévia parava (STOPPED)
  // sem nunca reenviar, embora a tarefa de envio estivesse reagendada para reenviar o MESMO jobId (idempotente).
  describe("envio sem resposta que o worker não recebeu (UNKNOWN + 404)", () => {
    const real = (u: string, i: RequestInit) => fetch(u, i);
    const ligarAutomacao = () => runWithoutScope(async () => {
      const ws = await prisma.workspace.upsert({ where: { ownerId: A.id }, create: { ownerId: A.id, name: "Prévia rápida teste" }, update: {} });
      await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled: true }, update: { enabled: true } });
    });
    /** POSTs de /v1/jobs vistos pelo Finance (jobId:hash); o 1º "não chega" ao worker (timeout simulado). */
    function primeiroEnvioSemResposta() {
      const posts: string[] = [];
      setRenderHttpForTests(async (u, i) => {
        if (u.endsWith("/v1/jobs") && i.method === "POST") {
          const b = JSON.parse(String(i.body));
          posts.push(`${b.jobId}:${b.docxSha256}`);
          if (posts.length === 1) throw new Error("timeout simulado");
        }
        return real(u, i);
      });
      return posts;
    }

    it("na janela da fila, a prévia reenvia o MESMO job/hash e conclui uma vez; antes da janela, só aguarda", async () => {
      const posts = primeiroEnvioSemResposta();
      try {
        const r = await versaoNova(A);
        await ligarAutomacao();
        const avancar = () => asOwner(A, () => advancePreview(r.caseId, r.versionId, { userId: A.id, email: A.email }));
        expect(await avancar()).toEqual({ state: "PENDING" });
        const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r.versionId } }));
        expect(job.state).toBe("UNKNOWN");
        const t = await tarefa(A, r.versionId);
        expect(t.state).toBe("RETRY_SCHEDULED");
        expect(await fetch(`${process.env.CONTRACT_RENDER_URL}/v1/jobs/${job.jobId}`, { headers: { authorization: `Bearer ${RENDER.token}` } }).then((x) => x.status)).toBe(404);
        // Dentro do recuo da fila: continua acompanhando, sem reenviar.
        expect(await avancar()).toEqual({ state: "PENDING" });
        expect(posts).toHaveLength(1);
        // Recuo vencido: reenvia pela MESMA tarefa e o MESMO job (sem job novo, sem hash novo).
        await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
        expect(await avancar()).toEqual({ state: "PENDING" });
        expect(posts).toEqual([`${job.jobId}:${job.docxSha256}`, `${job.jobId}:${job.docxSha256}`]);
        await esperar(async () => (await avancar()).state === "READY");
        const v = await asOwner(A, async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { id: r.versionId } }));
        const jobs = await asOwner(A, async () => prisma.contractRenderJob.findMany({ where: { versionId: r.versionId } }));
        expect(jobs.map((j) => [j.jobId, j.attempt, j.state, j.docxSha256])).toEqual([[job.jobId, 1, "SUCCEEDED", v.docxHash]]);
        expect(jobs[0].pdfSha256).toBe(v.pdfHash);
        expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: r.versionId, format: "PDF" } }))).toBe(1);
        expect(v.status).toBe("DRAFT");
        expect(await asOwner(A, async () => prisma.contractApproval.count({ where: { versionId: r.versionId } }))).toBe(0);
        expect(await asOwner(A, async () => prisma.contractSignatureEnvelope.count({ where: { caseId: r.caseId } }))).toBe(0);
        await esperar(async () => (await tarefa(A, r.versionId)).state === "COMPLETED");
      } finally { setRenderHttpForTests(null); }
    });

    it("sem tarefa de envio viva (tentativas esgotadas → conciliação), a prévia para sem reenviar", async () => {
      const posts = primeiroEnvioSemResposta();
      try {
        const r = await versaoNova(A);
        await ligarAutomacao();
        const avancar = () => asOwner(A, () => advancePreview(r.caseId, r.versionId, { userId: A.id, email: A.email }));
        expect(await avancar()).toEqual({ state: "PENDING" });
        const t = await tarefa(A, r.versionId);
        await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { state: "NEEDS_RECONCILIATION", availableAt: new Date(Date.now() - 1000) } }));
        expect(await avancar()).toEqual({ state: "STOPPED" });
        expect(posts).toHaveLength(1);
        expect((await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r.versionId } }))).state).toBe("UNKNOWN");
      } finally { setRenderHttpForTests(null); }
    });
  });

  it("falha da transação no callback retorna 503; repetição conclui uma vez e preserva todas as prévias", async () => {
    callbackMode = "drop";
    const real = (u: string, i: RequestInit) => fetch(u, i);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfVIAAAAASUVORK5CYII=", "base64");
    try {
      const r = await versaoNova(A);
      const task = await tarefa(A, r.versionId);
      await asOwner(A, () => runOperationNow(task.id, { userId: A.id, email: A.email }, 1));
      const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r.versionId } }));
      await esperar(async () => (await real(`${process.env.CONTRACT_RENDER_URL}/v1/jobs/${job.jobId}`, { headers: { authorization: `Bearer ${RENDER.token}` } }).then((x) => x.json())).state === "SUCCEEDED");
      setRenderHttpForTests(async (u, i) => {
        const response = await real(u, i);
        if (!u.endsWith("/result")) return response;
        return Response.json({ ...await response.json(), previews: Array.from({ length: 8 }, (_, n) => ({ page: n + 1, sha256: sha(png), pngBase64: png.toString("base64") })) });
      });
      const body = JSON.stringify({ protocolVersion: "1", jobId: job.jobId, docxSha256: job.docxSha256, state: "SUCCEEDED" });
      const call = () => { const ts = String(Math.floor(Date.now() / 1000)); return callbackRoute.POST(new Request("http://f/x", { method: "POST", body, headers: { "x-b2c-render-timestamp": ts, "x-b2c-render-signature": signCallback(RENDER.secret, ts, body) } }) as any, { params: Promise.resolve({ callbackId: RENDER.callbackId }) }); };
      const tx = vi.spyOn(prisma, "$transaction").mockRejectedValueOnce(Object.assign(new Error("mensagem privada de teste"), { code: "P2028" }));
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        expect((await call()).status).toBe(503);
        expect(log.mock.calls.flat().join()).toContain("code=P2028");
        expect(log.mock.calls.flat().join()).not.toContain("mensagem privada");
      } finally { tx.mockRestore(); log.mockRestore(); }
      expect((await asOwner(A, async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }))).pdfHash).toBeNull();
      expect((await call()).status).toBe(200);
      expect((await call()).status).toBe(200);
      expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: r.versionId, format: "PNG" } }))).toBe(8);
      expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: r.versionId, format: "PDF" } }))).toBe(1);
    } finally { setRenderHttpForTests(null); callbackMode = "forward"; }
  });

  it("callback sem assinatura válida, vencido ou com id errado é recusado", async () => {
    const corpo = JSON.stringify({ protocolVersion: "1", jobId: `rj_${"a".repeat(32)}`, docxSha256: "b".repeat(64), state: "SUCCEEDED" });
    const ts = String(Math.floor(Date.now() / 1000));
    const call = (h: Record<string, string>, id = RENDER.callbackId) => callbackRoute.POST(new Request("http://f/x", { method: "POST", headers: h, body: corpo }) as any, { params: Promise.resolve({ callbackId: id }) });
    expect((await call({ "x-b2c-render-timestamp": ts, "x-b2c-render-signature": "v1=00" })).status).toBe(401);
    const velho = String(Math.floor(Date.now() / 1000) - 3600);
    expect((await call({ "x-b2c-render-timestamp": velho, "x-b2c-render-signature": signCallback(RENDER.secret, velho, corpo) })).status).toBe(401);
    expect((await call({ "x-b2c-render-timestamp": ts, "x-b2c-render-signature": signCallback(RENDER.secret, ts, corpo) }, "outro-id-qualquer-123")).status).toBe(404);
  });

  it("resultado de versão OBSOLETA não toca a versão atual", async () => {
    callbackMode = "drop";
    try {
      const r1 = await versaoNova(A);
      const t = await tarefa(A, r1.versionId);
      await asOwner(A, () => runOperationNow(t.id, { userId: A.id, email: A.email }, 1));
      const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r1.versionId } }));
      // Nova versão antes de o resultado da v1 ser coletado.
      const { template } = await modeloPublicado(A);
      const r2 = await asOwner(A, () => generateCaseDocument({ template, name: "Contrato render", clientId: null, parties: partesTeste(), terms: termos("1m"), freeValues: LIVRES, caseId: r1.caseId, actor: actor(A) }));
      if (!r2.ok) throw new Error(r2.error);
      await esperar(async () => (await fetch(`${process.env.CONTRACT_RENDER_URL}/v1/jobs/${job.jobId}`, { headers: { authorization: `Bearer ${RENDER.token}` } }).then((x) => x.json())).state === "SUCCEEDED");
      expect(await asOwner(A, () => collectRenderResult(job.jobId))).toEqual({ state: "STALE" });
      const [v1, v2] = await asOwner(A, async () => Promise.all([prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r1.versionId } }), prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r2.versionId } })]));
      expect(v1.pdfHash).toBeNull();
      expect(v2.pdfHash).toBeNull();
      expect(await asOwner(A, async () => prisma.contractArtifact.count({ where: { versionId: { in: [v1.id, v2.id] } } }))).toBe(0);
    } finally {
      callbackMode = "forward";
    }
  });

  it("resultado adulterado (hash do PDF não confere) é recusado; arquivo guardado adulterado falha na integridade", async () => {
    const r = await versaoNova(A);
    const real = (u: string, i: RequestInit) => fetch(u, i);
    setRenderHttpForTests(async (u, i) => {
      const res = await real(u, i);
      if (!u.endsWith("/result")) return res;
      const j: any = await res.json();
      return new Response(JSON.stringify({ ...j, pdfBase64: Buffer.from("%PDF-1.4 adulterado").toString("base64") }), { status: 200 });
    });
    callbackMode = "drop";
    try {
      const t = await tarefa(A, r.versionId);
      await asOwner(A, () => runOperationNow(t.id, { userId: A.id, email: A.email }, 1));
      const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: r.versionId } }));
      await esperar(async () => (await real(`${process.env.CONTRACT_RENDER_URL}/v1/jobs/${job.jobId}`, { headers: { authorization: `Bearer ${RENDER.token}` } }).then((x) => x.json())).state === "SUCCEEDED");
      expect(await asOwner(A, () => collectRenderResult(job.jobId))).toEqual({ state: "FAILED", code: "PDF_HASH_MISMATCH" });
      expect((await asOwner(A, async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: r.versionId } }))).pdfHash).toBeNull();
    } finally {
      setRenderHttpForTests(null);
      callbackMode = "forward";
    }
    // Integridade do PDF congelado.
    const r2 = await versaoNova(A);
    const t2 = await tarefa(A, r2.versionId);
    await asOwner(A, () => runOperationNow(t2.id, { userId: A.id, email: A.email }, 1));
    const v = await esperar(() => asOwner(A, async () => prisma.contractDocumentVersion.findFirst({ where: { id: r2.versionId, pdfHash: { not: null } } })));
    expect((await asOwner(A, () => frozenPdf(v.id, "0".repeat(64)))).ok).toBe(false);
    await putFile(v.pdfPath!, Buffer.from("%PDF-1.4 trocado no storage"), "application/pdf");
    expect(await asOwner(A, () => frozenPdf(v.id))).toEqual({ ok: false, error: expect.stringMatching(/Integridade/) });
  });

  it("isolamento: outro dono não vê job, artefato nem PDF de A", async () => {
    const r = await versaoNova(A);
    const t = await tarefa(A, r.versionId);
    await asOwner(A, () => runOperationNow(t.id, { userId: A.id, email: A.email }, 1));
    const v = await esperar(() => asOwner(A, async () => prisma.contractDocumentVersion.findFirst({ where: { id: r.versionId, pdfHash: { not: null } } })));
    expect(await asOwner(B, async () => prisma.contractRenderJob.count({ where: { versionId: v.id } }))).toBe(0);
    expect(await asOwner(B, async () => prisma.contractArtifact.count({ where: { versionId: v.id } }))).toBe(0);
    expect((await asOwner(B, () => frozenPdf(v.id))).ok).toBe(false);
    expect((await asOwner(B, () => runOperationNow(t.id, { userId: B.id, email: B.email }, 1))).ok).toBe(false);
  });
});

// ===========================================================================
// 5. Motor REAL (LibreOffice) — quando instalado em ../.tools
// ===========================================================================

describe.skipIf(!existsSync(SOFFICE))("LibreOffice real (sandbox sem rede)", () => {
  it("renderiza a fixture de 3 meses: PDF com várias páginas, motor e fontes registrados", async () => {
    const r = await montar("3m");
    if (!r.ok) throw new Error();
    const dir = mkdtempSync(join(tmpdir(), "lo-real-"));
    try {
      writeFileSync(join(dir, "c.docx"), r.docx);
      const out = spawnSync(process.execPath, ["src/cli.mjs", join(dir, "c.docx"), join(dir, "c.pdf")], {
        cwd: join(process.cwd(), "workers/document-renderer"), env: { PATH: process.env.PATH, SOFFICE_PATH: SOFFICE, RENDER_SANDBOX: "macos" } as unknown as NodeJS.ProcessEnv, encoding: "utf8", timeout: 180_000,
      });
      const meta = JSON.parse(out.stdout.trim().split("\n").pop()!);
      expect(meta.engine.version).toMatch(/^LibreOffice 26\.2\.6/);
      expect(meta.pages).toBeGreaterThanOrEqual(3);
      expect(meta.fonts.missing).toEqual([]);
      expect(readFileSync(join(dir, "c.pdf")).subarray(0, 5).toString()).toBe("%PDF-");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 200_000);
});

describe.skipIf(!existsSync(SOFFICE))("ponta a ponta com o motor REAL: Finance → fila → worker LibreOffice → callback → PDF congelado", () => {
  beforeAll(() => subirWorker("libreoffice"));
  afterAll(() => descerWorker());

  it("gera, renderiza de verdade e registra motor, páginas e hash", async () => {
    const { template } = await modeloPublicado(A);
    const r = await asOwner(A, () => generateCaseDocument({ template, name: "Contrato real", clientId: null, parties: partesTeste(), terms: termos("tcv"), freeValues: LIVRES, actor: actor(A) }));
    if (!r.ok) throw new Error(r.error);
    const t = await asOwner(A, async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { kind: "document_render_submit", versionId: r.versionId } }));
    await asOwner(A, () => runOperationNow(t.id, { userId: A.id, email: A.email }, 1));
    const v = await esperar(() => asOwner(A, async () => prisma.contractDocumentVersion.findFirst({ where: { id: r.versionId, pdfHash: { not: null } } })), 150_000);
    const job = await asOwner(A, async () => prisma.contractRenderJob.findFirstOrThrow({ where: { versionId: v.id } }));
    expect(job.engine).toBe("libreoffice");
    expect(job.engineVersion).toMatch(/^LibreOffice 26\.2\.6/);
    expect(job.pageCount).toBeGreaterThanOrEqual(3);
    expect(job.fontsMissing).toEqual([]);
    expect(v.renderer).toMatch(/^libreoffice LibreOffice 26\.2\.6/);
    const pdf = await asOwner(A, () => frozenPdf(v.id, v.pdfHash!));
    expect(pdf.ok).toBe(true);
    const prev = await asOwner(A, async () => prisma.contractArtifact.findMany({ where: { versionId: v.id, format: "PNG" } }));
    expect(prev.length).toBeGreaterThanOrEqual(1);
  }, 200_000);
});
