import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * TEXTO FIXO DO MODELO × {{ }} (26/10/2026) — DOCX e CNPJs SINTÉTICOS (dígitos verificadores válidos), banco de
 * testes local, sem provedores. Só o que está entre {{ }} é substituível:
 *  · CNPJ literal no DOCX (ex.: o da contratada) não exige confirmação para publicar e sai idêntico;
 *  · {{CNPJ da empresa}} é trocado pelo da contratante; {{15}} continua VARIÁVEL (dia de vencimento);
 *  · na geração/revisão o literal sem marcação aparece como "documento desconhecido" (aviso, não bloqueio);
 *    a marcação OPCIONAL "dado da B2C" silencia só esse aviso;
 *  · CNPJ de OUTRO cliente — esquecido no modelo, digitado num campo ou MARCADO por engano — continua achado.
 */

vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => null }));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, partesTeste, termosRegressao, limparArquivos, CNPJ_TESTE } from "./support/contracts";
import { createTemplateWithDraftVersion, inspectTemplateBuffer, publishTemplateVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { loadReviewInput } from "@/lib/contract-review/snapshot";
import { formatDocument } from "@/lib/contracts/documents";
import { getFile, removeFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { createHash } from "crypto";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
/** CNPJ sintético com dígitos verificadores válidos. */
function cnpj(): string {
  const n = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10));
  const dv = (a: number[]) => { const p = a.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]; const s = a.reduce((x, d, i) => x + d * p[i], 0) % 11; return s < 2 ? 0 : 11 - s; };
  const d1 = dv(n);
  return [...n, d1, dv([...n, d1])].join("");
}

let A: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });
const META = { description: null, commercialType: null, billingModel: null, durationType: null, durationMonths: null, monthlyAmount: null, totalAmount: null, defaultDueDay: null, includedServices: [], internalNotes: null };
const caminhos: string[] = [];

const CONTRATADA = cnpj(); // papel do "CNPJ literal da B2C" no teste (sintético)
const paragrafos = (literal: string, extra: string[] = []) => [
  `CONTRATADA: Agência Fictícia LTDA, CNPJ ${formatDocument(literal)}.`,
  "CONTRATANTE: {{Nome da empresa}}, CNPJ {{CNPJ da empresa}}, com sede em {{Endereço do contratante}}, representada por {{Nome do representante legal}}.",
  "Início em {{Data de início}}. Vencimento todo dia {{15}}.",
  ...extra,
  "Fica eleito o foro da Comarca de Cidade Fictícia Ípsilon/GO.",
];

async function publicado(pars: string[]) {
  const buf = docx(pars);
  const r = await asOwner(A, () => createTemplateWithDraftVersion({ buffer: buf, fileName: "fixo.docx", expectedFileHash: sha(buf), meta: { ...META, name: `Fixo ${randomBytes(2).toString("hex")}` }, actor: actor(A) }));
  if (!r.ok) throw new Error(r.error);
  const v = await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: r.versionId } }));
  caminhos.push(v.filePath);
  return { ...r, version: v };
}
const gerar = async (templateId: string, freeValues: Record<string, string> = {}) => {
  const template = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: templateId } }));
  const g = await asOwner(A, () => generateCaseDocument({ template, name: "Contrato fictício", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues, caseId: null, actor: actor(A) } as any));
  if (!g.ok) throw new Error(g.error);
  return g;
};
const corpo = async (versionId: string) => {
  const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId } }));
  return partTexts(openDocx(await getFile(v.docxPath!))).find((p) => p.part === "word/document.xml")!.paragraphs;
};
const codigos = (fs: { code: string; match: string }[], d: string) => fs.filter((f) => f.match.replace(/\D/g, "") === d).map((f) => f.code);

beforeAll(async () => {
  A = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
  for (const p of caminhos) await removeFile(p).catch(() => undefined);
  await limparArquivos();
});

describe("só o que está entre {{ }} é substituível", () => {
  it("análise: CNPJ literal é texto fixo (informação, não pendência); {{CNPJ da empresa}} e {{15}} são variáveis", () => {
    const r = inspectTemplateBuffer(docx(paragrafos(CONTRATADA)), "m.docx");
    if (!r.ok) throw new Error(r.error);
    expect(r.summary.staticDocuments).toEqual([CONTRATADA]);
    expect(r.summary.needsConfig).toBe(0);
    const por = Object.fromEntries(r.summary.variables.map((v) => [v.rawName, v]));
    expect(r.summary.variables.map((v) => v.rawName)).toEqual(["Nome da empresa", "CNPJ da empresa", "Endereço do contratante", "Nome do representante legal", "Data de início", "15"]);
    expect(por["CNPJ da empresa"]).toMatchObject({ status: "MAPEADA", field: "client.document" });
    // {{15}}: variável pela sintaxe (dia de vencimento da ficha), nunca tratada como literal.
    expect(por["15"]).toMatchObject({ token: "{{15}}", status: "MAPEADA", field: "contract.dueDay" });
    expect(r.summary.warnings.join("\n")).toMatch(/Se "15" for texto fixo do contrato, retire as chaves no DOCX/);
  });

  it("CPF/CNPJ numérico DENTRO de {{ }} é variável (pela sintaxe), nunca documento fixo; fora das chaves, no mesmo parágrafo, segue fixo", () => {
    const dentro = cnpj();
    const cpfDentro = "52998224725"; // CPF sintético válido
    const r = inspectTemplateBuffer(docx([
      `Token numérico: {{${dentro}}} e {{ ${formatDocument(cpfDentro)} }}; fixo ao lado: CNPJ ${formatDocument(CONTRATADA)}.`,
    ]), "m.docx");
    if (!r.ok) throw new Error(r.error);
    expect(r.summary.staticDocuments).toEqual([CONTRATADA]);
    // Continuam VARIÁVEIS (pela sintaxe), com o conteúdo do token como nome.
    expect(r.summary.variables.map((v) => v.rawName)).toEqual([dentro, formatDocument(cpfDentro)]);
    expect(r.summary.needsConfig).toBe(0);
  });

  it("publica SEM reconhecimento do CNPJ literal; a geração troca só os placeholders e mantém o literal exatamente; sem marcação o literal é só aviso", async () => {
    const t = await publicado(paragrafos(CONTRATADA));
    expect(t.version.acknowledgedStatics).toEqual([]);
    const pub = await asOwner(A, () => publishTemplateVersion(t.versionId, actor(A)));
    expect(pub).toMatchObject({ ok: true });
    const pubV = await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: t.versionId } }));
    expect(pubV.acknowledgedStatics).toEqual([]); // nada foi reconhecido automaticamente
    const g = await gerar(t.templateId);
    const texto = await corpo(g.versionId);
    const modelo = paragrafos(CONTRATADA);
    expect(texto[0]).toBe(modelo[0]); // literal idêntico, inclusive a formatação
    expect(texto.find((x) => x.startsWith("Fica eleito"))).toBe(modelo[modelo.length - 1]);
    expect(texto[1]).toContain(`CNPJ ${formatDocument(CNPJ_TESTE)}`);
    expect(texto[1]).not.toContain(formatDocument(CONTRATADA));
    expect(texto.join("\n")).not.toMatch(/\{\{|\}\}/);
    expect(texto[2]).toMatch(/Vencimento todo dia 25\./); // {{15}} preenchido pela ficha (dia 25)
    // 26/10/2026 (fluxo "modelo aprovado"): o literal do modelo não é confundido com resíduo — sem aviso, mesmo
    // sem marcação, na geração e na revisão (cópia EXTRA continua achado: contratos-fluxo-modelo-aprovado §7).
    expect(codigos(g.findings as any, CONTRATADA)).toEqual([]);
    const rev = await asOwner(A, () => loadReviewInput(g.versionId));
    expect(codigos(rev!.input.residual, CONTRATADA)).toEqual([]);
    // Com a marcação OPCIONAL "dado da B2C" no rascunho: o aviso some.
    const t2 = await publicado(paragrafos(CONTRATADA));
    expect((await asOwner(A, () => updateTemplateVersionDraft(t2.versionId, { acknowledgedStatics: [CONTRATADA] }, actor(A)))).ok).toBe(true);
    expect((await asOwner(A, () => publishTemplateVersion(t2.versionId, actor(A)))).ok).toBe(true);
    const g2 = await gerar(t2.templateId);
    expect(codigos(g2.findings as any, CONTRATADA)).toEqual([]);
    expect(codigos((await asOwner(A, () => loadReviewInput(g2.versionId)))!.input.residual, CONTRATADA)).toEqual([]);
  });

  it("resíduo de OUTRO cliente continua detectado: CNPJ de cliente cadastrado esquecido no modelo (mesmo MARCADO por engano como dado da B2C), ou digitado num campo; documento desconhecido digitado também", async () => {
    const outro = cnpj();
    await asOwner(A, async () => prisma.client.create({ data: { name: `Cliente Antigo Fictício ${randomBytes(2).toString("hex")}`, document: outro, status: "PROSPECT" } }));
    // (a) literal no modelo, mas é de um cliente cadastrado, e ainda MARCADO por engano: publica (não bloqueia), e a
    //     geração/revisão acusam assim mesmo — a marcação nunca silencia dado de outro cliente.
    const t = await publicado(paragrafos(CONTRATADA, [`Referência antiga: CNPJ ${formatDocument(outro)}.`, "Observação: {{Observação}}."]));
    expect((await asOwner(A, () => updateTemplateVersionDraft(t.versionId, { acknowledgedStatics: [CONTRATADA, outro] }, actor(A)))).ok).toBe(true);
    expect((await asOwner(A, () => publishTemplateVersion(t.versionId, actor(A)))).ok).toBe(true);
    const g = await gerar(t.templateId, { "Observação": "nenhuma" });
    // 26/10/2026: escrito UMA vez no texto aprovado do modelo, não é resíduo (a responsabilidade pelo modelo é do
    // usuário); a marcação não muda isso. Digitado num campo (b, abaixo) continua achado.
    expect(codigos(g.findings as any, outro)).toEqual([]);
    expect(codigos(g.findings as any, CONTRATADA)).toEqual([]);
    const rev = await asOwner(A, () => loadReviewInput(g.versionId));
    expect(codigos(rev!.input.residual, outro)).toEqual([]);
    // (b) CNPJ de outro cliente digitado num campo livre, e (c) um CNPJ desconhecido digitado.
    const t2 = await publicado(paragrafos(CONTRATADA, ["Observação: {{Observação}}."]));
    expect((await asOwner(A, () => publishTemplateVersion(t2.versionId, actor(A)))).ok).toBe(true);
    const desconhecido = cnpj();
    const g2 = await gerar(t2.templateId, { "Observação": `ver CNPJ ${formatDocument(outro)} e ${formatDocument(desconhecido)}` });
    expect(codigos(g2.findings as any, outro)).toEqual(["OTHER_CLIENT_DATA"]);
    expect(codigos(g2.findings as any, desconhecido)).toEqual(["UNKNOWN_DOCUMENT_NUMBER"]);
    expect(codigos(g2.findings as any, CONTRATADA)).toEqual([]); // literal do modelo, sem cópia extra
    const rev2 = await asOwner(A, () => loadReviewInput(g2.versionId));
    expect(codigos(rev2!.input.residual, desconhecido)).toEqual(["UNKNOWN_DOCUMENT_NUMBER"]);
  });
});
