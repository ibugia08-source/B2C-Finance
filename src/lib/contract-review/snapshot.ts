import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { getFile } from "@/lib/storage";
import { canonicalValues, isDerivedVariable } from "@/lib/contracts/fields";
import type { ContractParties } from "@/lib/contracts/parties";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { findResidualData, templateLiteralText, type KnownIdentity } from "@/lib/docx/checks";
import { reviewPolicyOf } from "./policy";
import { otherIdentities } from "@/lib/contracts/document-builder";
import { partiesFromSnapshot, termsFromRows } from "@/lib/services/contract-generation";
import type { TemplateVariable } from "@/lib/docx/template";
import { indexParagraphs, type DocParagraph, type ReviewInput } from "./rules";

/**
 * RETRATO DA VERSÃO PARA REVISÃO (Etapa 5).
 *
 * Tudo vem do banco e do storage PRIVADO do dono atual (consultas escopadas):
 * dados congelados da versão, texto do DOCX gerado, integridade de DOCX/PDF
 * pelos hashes registrados, fontes do MESMO dossiê. Nunca de outro dossiê,
 * exceto as identidades usadas só para detectar dado residual (não entram no
 * contexto dos agentes).
 */

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.map((x) => String(x)).filter(Boolean) : []);

export function sourceText(s: { extractedText: string | null; payload: unknown }): string {
  return s.extractedText ?? JSON.stringify(s.payload ?? {}, null, 1);
}

function valoresDasPartes(p: ContractParties): string[] {
  return [p.company.tradeName, p.company.legalName, p.company.documentNumber, p.company.email, p.company.address, p.representative.name, p.representative.cpf, p.representative.email].filter(Boolean);
}

export type LoadedReview = { input: ReviewInput; inputHash: string; docxHash: string | null; pdfHash: string | null; caseId: string; ownerId: string };

export async function loadReviewInput(versionId: string, opts: { others?: KnownIdentity[] } = {}): Promise<LoadedReview | null> {
  const v = await prisma.contractDocumentVersion.findFirst({
    where: { id: versionId },
    include: {
      terms: { include: { schedule: true } },
      clientParty: true,
      templateVersion: { select: { variables: true, acknowledgedStatics: true, filePath: true } },
      template: { select: { variables: true } },
      case: { select: { id: true, ownerId: true, clientId: true, acceptedProposalSourceId: true, sources: { where: { supersededAt: null }, orderBy: { receivedAt: "asc" } } } },
      renderJobs: { where: { state: "SUCCEEDED" }, orderBy: { attempt: "desc" }, take: 1 },
    },
  });
  if (!v) return null;

  const parties = partiesFromSnapshot(v.clientParty);
  const base = termsFromRows(v.terms, v.terms.schedule);
  const terms = {
    ...base,
    currency: v.terms.currency,
    scope: asStrings(v.terms.scope),
    exclusions: asStrings(v.terms.exclusions),
    negotiatedExceptions: asStrings(v.terms.negotiatedExceptions),
    mediaBudgetNote: v.terms.mediaBudgetNote,
    notes: v.terms.notes,
  };
  const calendar = { holidays: asStrings(v.terms.holidayCalendar) };

  // DOCX gerado: integridade + texto por parte/parágrafo.
  let docx = { present: false, hashOk: false };
  let paragraphs: DocParagraph[] | null = null;
  let residual: ReviewInput["residual"] = [];
  const acknowledged = asStrings(v.templateVersion?.acknowledgedStatics);
  if (v.docxPath) {
    try {
      const buf = await getFile(v.docxPath);
      docx = { present: true, hashOk: !!v.docxHash && sha(buf) === v.docxHash };
      if (docx.hashOk) {
        const zip = openDocx(buf);
        paragraphs = indexParagraphs(partTexts(zip));
        const others = opts.others ?? (await otherIdentities({ caseId: v.caseId, clientId: v.case.clientId }));
        // Modelo aprovado: o texto fixo do modelo (fora de {{ }}) não é confundido com dado de outro cliente.
        let literal: string | undefined;
        if (reviewPolicyOf(v) === "MODELO_APROVADO" && v.templateVersion?.filePath) {
          literal = await getFile(v.templateVersion.filePath).then((b) => templateLiteralText(openDocx(b)), () => undefined);
        }
        residual = findResidualData(zip, { others, current: valoresDasPartes(parties), acknowledged, templateLiteralText: literal });
      }
    } catch {
      docx = { present: false, hashOk: false };
    }
  }

  // PDF congelado: o arquivo guardado confere com o hash registrado?
  let pdf = { registered: !!(v.pdfPath && v.pdfHash), present: false, hashOk: false };
  if (pdf.registered) {
    try {
      const buf = await getFile(v.pdfPath!);
      pdf = { registered: true, present: true, hashOk: sha(buf) === v.pdfHash };
    } catch {
      pdf = { registered: true, present: false, hashOk: false };
    }
  }

  // Valores gravados × recalculados da ficha (só variáveis mapeadas).
  const vars = ((v.templateVersion?.variables ?? v.template?.variables ?? []) as unknown as TemplateVariable[]).filter(isDerivedVariable);
  const { values: esperado } = canonicalValues(vars, parties, base);
  const filled = (v.filledVariables ?? {}) as Record<string, string>;
  const variables = vars
    .filter((x) => x.rawName in esperado)
    .map((x) => ({ rawName: x.rawName, label: x.label, filled: String(filled[x.rawName] ?? ""), expected: esperado[x.rawName] ?? "" }));

  const plan = (v.clausePlan ?? null) as { blocking?: string[] } | null;
  const input: ReviewInput = {
    versionId: v.id,
    versionNumber: v.versionNumber,
    isCurrent: v.status !== "SUPERSEDED",
    docx,
    pdf,
    templatePinned: !!v.templateVersionId,
    parties,
    terms,
    calendar,
    paragraphs,
    planBlocking: asStrings(plan?.blocking),
    variables,
    acknowledgedStatics: acknowledged,
    residual,
    sources: v.case.sources.map((s) => ({ id: s.id, type: s.type, label: s.label, text: sourceText(s) })),
    acceptedProposalSourceId: v.case.acceptedProposalSourceId,
    fontsMissing: asStrings(v.renderJobs[0]?.fontsMissing),
  };
  const inputHash = createHash("sha256")
    .update(JSON.stringify({ v: v.id, docx: v.docxHash, pdf: v.pdfHash, isCurrent: input.isCurrent, docxOk: docx, pdfOk: pdf, sources: v.case.sources.map((s) => [s.id, s.contentHash ?? s.createdAt.toISOString()]), proposal: input.acceptedProposalSourceId, residual: residual.map((r) => r.match) }))
    .digest("hex");
  return { input, inputHash, docxHash: v.docxHash, pdfHash: v.pdfHash, caseId: v.caseId, ownerId: v.ownerId };
}
