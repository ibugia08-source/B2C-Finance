import PizZip from "pizzip";
import { prisma, asOwner, runWithoutScope, type TestOwner } from "./db";
import { extractTemplateVariables } from "@/lib/docx/template";
import { putFile, removeFile } from "@/lib/storage";
import { buildSchedule, type CommercialTerms } from "@/lib/contracts/terms";
import { partiesFromClient, type ContractParties } from "@/lib/contracts/parties";
import { generateCaseDocument } from "@/lib/services/contract-generation";

/** Fixtures de contrato (dados fictícios; documentos são números de teste). */

export const CNPJ_TESTE = "11222333000181";
export const CPF_TESTE = "52998224725";

const arquivos: string[] = [];

export function docx(paragraphs: string[]): Buffer {
  const zip = new PizZip();
  zip.file("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file("_rels/.rels", '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("");
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`);
  return zip.generate({ type: "nodebuffer" }) as Buffer;
}

export const MODELO_PADRAO = [
  "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, representada por {{Representante legal}}, CPF {{CPF}}.",
  "Prestação de {{Data de início}} a {{Data de término}}. Preço total R$ {{Valor total}}.",
];

export async function criarModelo(o: TestOwner, paragrafos = MODELO_PADRAO) {
  const buf = docx(paragrafos);
  const filePath = `test-contract-templates/${o.id}/${Date.now()}-${Math.random()}.docx`;
  await putFile(filePath, buf, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  arquivos.push(filePath);
  return asOwner(o, async () =>
    prisma.contractTemplate.create({
      data: {
        name: "Modelo teste", status: "ACTIVE", originalFileName: "m.docx", filePath,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: buf.length, fileHash: "hash-modelo", variables: extractTemplateVariables(buf).variables as any,
      },
    })
  );
}

export function termosRegressao(over: Partial<CommercialTerms> = {}): CommercialTerms {
  return {
    modality: "MRR", totalCents: 390000, monthlyCents: 130000, installmentCount: 3, upfrontPayment: false,
    signatureDate: "2026-10-10", startDate: "2026-10-15", durationValue: 3, durationUnit: "MONTH",
    endDate: "2027-01-14", dueDay: 25, businessDayRule: "NONE", renewalPolicy: "NONE", renewalNoticeDays: null,
    paymentMethods: ["pix"],
    schedule: buildSchedule({ totalCents: 390000, installmentCount: 3, firstDueDate: "2026-10-25", dueDay: 25 }),
    ...over,
  };
}

export function partesTeste(): ContractParties {
  const p = partiesFromClient({
    name: "Ótica Teste", legalName: "Ótica Teste LTDA", document: CNPJ_TESTE, email: "contato@teste.local",
    phone: null, address: "Rua Teste, 1", legalRepresentative: "Maria Teste", city: "Salvador", state: "BA",
  });
  p.representative.cpf = CPF_TESTE;
  return p;
}

/** Gera uma versão (nova ou do dossiê informado) e devolve ids. */
export async function gerarVersao(o: TestOwner, template: any, caseId?: string, terms = termosRegressao()) {
  const r = await asOwner(o, async () =>
    generateCaseDocument({
      template, name: "Contrato — Ótica Teste", clientId: null, parties: partesTeste(), terms,
      freeValues: {}, caseId: caseId ?? null, actor: { id: null, email: "teste@b2c.local" },
    })
  );
  if (!r.ok) throw new Error(r.error);
  const v = await runWithoutScope(async () =>
    prisma.contractDocumentVersion.findFirstOrThrow({ where: { caseId: r.caseId, versionNumber: r.versionNumber }, include: { generatedContract: true } })
  );
  arquivos.push(v.generatedContract!.generatedFilePath);
  return { caseId: r.caseId, versionId: v.id, versionNumber: r.versionNumber };
}

export async function limparArquivos() {
  for (const f of arquivos.splice(0)) await removeFile(f).catch(() => undefined);
}

/**
 * FIXTURE DO FLUXO LEGADO (26/10/2026, contract-review/policy). Versão de origem `EXTERNAL_EDIT` — a origem
 * real que segue a política legada (revisores de IA, decisões por achado), gravada como a importação de
 * edição externa grava (version-documents): próxima versão do MESMO dossiê, com o mesmo DOCX, ficha, partes
 * e o MESMO vínculo à versão do modelo (cláusulas e variáveis continuam disponíveis); a anterior fica
 * SUBSTITUÍDA; o fato `contract.version_created` dela é publicado. Devolve o id da versão legada.
 */
export async function versaoLegada(g: { caseId: string; versionId: string }): Promise<string> {
  const r = await runWithoutScope(async () =>
    prisma.$transaction(async (tx) => {
      const v = await tx.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } });
      const { id: _id, generatedContractId: _gc, pdfPath: _pp, pdfHash: _ph, renderer: _r, supersededAt: _sa, createdAt: _c, status: _s, ...resto } = v as any;
      await tx.contractDocumentVersion.update({ where: { id: v.id }, data: { status: "SUPERSEDED", supersededAt: new Date() } });
      const nova = await tx.contractDocumentVersion.create({
        data: { ...resto, versionNumber: v.versionNumber + 1, status: "DRAFT", previousVersionId: v.id, origin: "EXTERNAL_EDIT", reason: "Fixture: versão importada de edição externa (fluxo legado)" },
      });
      await tx.contractCase.update({ where: { id: v.caseId }, data: { currentVersionNumber: nova.versionNumber } });
      await tx.contractIntegrationOutbox.create({ data: { ownerId: v.ownerId, eventType: "contract.version_created", caseId: v.caseId, versionId: nova.id, dedupeKey: `version_created:${nova.id}`, payload: { versionNumber: nova.versionNumber, origin: "EXTERNAL_EDIT" } } });
      return { id: nova.id, ownerId: v.ownerId };
    })
  );
  // Como a geração real: as verificações determinísticas rodam na versão nova.
  const { runDeterministicReviewSafe } = await import("@/lib/contract-review/runs");
  await asOwner({ id: r.ownerId, email: "teste@b2c.local" }, () => runDeterministicReviewSafe(r.id, { id: null, label: "teste@b2c.local", origin: "UI" }));
  return r.id;
}

/** `gerarVersao` + `versaoLegada`: dossiê cuja versão atual segue a política LEGADA de revisão. */
export async function gerarVersaoLegada(o: TestOwner, template: any, caseId?: string, terms = termosRegressao()) {
  const g = await gerarVersao(o, template, caseId, terms);
  return { ...g, versionId: await versaoLegada(g), versionNumber: g.versionNumber + 1 };
}
