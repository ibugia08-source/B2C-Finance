import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { getFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { nonEditableReason, paragraphTraits, replaceParagraphText, type TextOverride } from "@/lib/docx/paragraph-edit";
import { reviewPolicyOf } from "@/lib/contract-review/policy";
import { generateCaseDocument, partiesFromSnapshot, termsFromRows, type TermsExtras } from "@/lib/services/contract-generation";
import type { TemplateVariable } from "@/lib/docx/template";
import { MAX_PDF_BYTES, MAX_PREVIEWS } from "@/lib/contract-render/protocol";
import { mapPages, type EditTarget, type PdfTextBox } from "./mapping";
import { freeValues, linkedFields, planEdit } from "./plan";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export class EditError extends Error { constructor(public status: number, public code: string, message: string) { super(message); } }
async function version(id: string) {
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id }, include: { case: true, template: true, templateVersion: true, clientParty: true, terms: { include: { schedule: { orderBy: { sequence: "asc" } } } } } });
  if (!v) throw new EditError(404, "NOT_FOUND", "Documento não encontrado.");
  return v;
}
function editable(v: Awaited<ReturnType<typeof version>>) {
  if (v.case.signatureState !== "NOT_SENT" || v.status === "SIGNED") throw new EditError(409, "DOCUMENT_LOCKED", "Este contrato já está no fluxo de assinatura. O documento permanece protegido.");
  if (v.status === "SUPERSEDED" || v.versionNumber !== v.case.currentVersionNumber) throw new EditError(409, "VERSION_CHANGED", "Outra versão passou a ser a atual. Abra a versão atual antes de editar.");
  if (reviewPolicyOf(v) !== "MODELO_APROVADO" || !v.template || !v.templateVersion) throw new EditError(422, "MODEL_REQUIRED", "A edição direta está disponível nos contratos gerados de um modelo publicado.");
  if (!v.docxHash || !v.docxPath || !v.pdfHash || !v.pdfPath) throw new EditError(409, "PDF_PENDING", "Aguarde a prévia desta versão ficar pronta.");
}
async function docxOf(v: Awaited<ReturnType<typeof version>>) {
  const buf = await getFile(v.docxPath!);
  if (sha(buf) !== v.docxHash) throw new EditError(409, "DOCX_CHANGED", "O DOCX não confere com esta versão.");
  const zip = openDocx(buf), xml = zip.file("word/document.xml")!.asText();
  const parts = partTexts(zip), texts = parts.find((p) => p.part === "word/document.xml")?.paragraphs ?? [];
  const traits = paragraphTraits(xml);
  const targets: EditTarget[] = texts.flatMap((text, i) => text.trim().length >= 3 && text.length <= 6000 && !nonEditableReason(traits[i]) && replaceParagraphText(xml, i, text) !== null ? [{ location: `corpo §${i + 1}`, text, label: text.slice(0, 100) }] : []);
  return { xml, parts, targets };
}
export async function editView(id: string) {
  const v = await version(id); editable(v);
  const d = await docxOf(v), pdf = await getFile(v.pdfPath!);
  if (pdf.length > MAX_PDF_BYTES || sha(pdf) !== v.pdfHash) throw new EditError(409, "PDF_CHANGED", "O PDF não confere com esta versão.");
  const previews = await prisma.contractArtifact.findMany({ where: { versionId: id, format: "PNG" }, select: { provenance: true } });
  const previewPages = new Set(previews.map((a) => Number((a.provenance as any)?.page)));
  await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
  const { getDocument, Util } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(pdf), disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  const timer = setTimeout(() => { void task.destroy(); }, 15_000);
  try {
    const doc = await task.promise;
    if (doc.numPages > MAX_PREVIEWS || doc.numPages < 1) throw new EditError(422, "PAGE_LIMIT", "Use o PDF para consultar este documento; o limite da edição direta foi excedido.");
    const pages: { page: number; width: number; height: number; items: PdfTextBox[] }[] = [];
    for (let i = 1; i <= doc.numPages; i++) {
      if (!previewPages.has(i)) throw new EditError(409, "PREVIEWS_PENDING", "Aguarde as páginas desta versão ficarem disponíveis.");
      const p = await doc.getPage(i), vp = p.getViewport({ scale: 1 }), content = await p.getTextContent();
      const items: PdfTextBox[] = content.items.flatMap((item) => {
        if (!("str" in item) || !item.str.trim()) return [];
        const tr = Util.transform(vp.transform, item.transform), height = Math.hypot(tr[2], tr[3]);
        const ascent = content.styles[item.fontName]?.ascent ?? 0.85;
        if (Math.abs(tr[1]) > 0.01 || height <= 0) return []; // texto rotacionado não recebe alvo aproximado
        return [{ text: item.str, x: tr[4], y: tr[5] - height * ascent, width: item.width, height: height * 1.2 }];
      });
      pages.push({ page: i, width: vp.width, height: vp.height, items });
    }
    const furniture = d.parts.filter((p) => p.part !== "word/document.xml").flatMap((p) => p.paragraphs);
    const mapped = mapPages(pages, d.targets, furniture);
    if (!mapped.some((p) => p.boxes.length)) throw new EditError(422, "NO_SAFE_MAPPING", "Não foi possível relacionar os trechos com segurança. O PDF continua disponível para consulta.");
    return { versionId: id, caseId: v.caseId, pdfHash: v.pdfHash, docxHash: v.docxHash, approved: v.status === "APPROVED", pages: mapped, targets: d.targets.filter((t) => mapped.some((p) => p.boxes.some((b) => b.location === t.location))) };
  } finally { clearTimeout(timer); await task.destroy(); }
}
export type DirectEditInput = { requestId: string; expectedPdfHash: string; expectedDocxHash: string; location: string; before: string; after: string };
export async function saveEdit(id: string, input: DirectEditInput, actor: { id: string; email: string }) {
  const v = await version(id);
  // Uma mesma tentativa, inclusive após perda da resposta, sempre aponta para o mesmo resultado.
  const prefix = `DIRECT_EDIT:${input.requestId}:`, reason = prefix + sha(JSON.stringify({ id, ...input }));
  const previous = async () => {
    const done = await prisma.contractDocumentVersion.findFirst({ where: { caseId: v.caseId, reason: { startsWith: prefix } }, select: { id: true, versionNumber: true, reason: true, status: true } });
    if (!done) return null;
    if (done.reason !== reason) throw new EditError(409, "REQUEST_CONFLICT", "Esta tentativa já foi usada para outro ajuste.");
    if (done.status === "SUPERSEDED") throw new EditError(409, "VERSION_CHANGED", "O ajuste foi salvo e outra versão já passou a ser a atual.");
    return { versionId: done.id, versionNumber: done.versionNumber, caseId: v.caseId };
  };
  const done = await previous(); if (done) return done;
  editable(v);
  if (input.expectedPdfHash !== v.pdfHash || input.expectedDocxHash !== v.docxHash) throw new EditError(409, "HASH_CHANGED", "O documento mudou desde que você abriu a edição.");
  const d = await docxOf(v), target = d.targets.find((t) => t.location === input.location);
  if (!target || target.text !== input.before) throw new EditError(409, "TEXT_CHANGED", "O trecho mudou ou não pode ser editado preservando a estrutura.");
  const vars = v.templateVersion!.variables as unknown as TemplateVariable[], filled = (v.filledVariables ?? {}) as Record<string,string>;
  const extras: TermsExtras = { scope: v.terms.scope as string[], exclusions: v.terms.exclusions as string[], dependencies: v.terms.dependencies as string[], negotiatedExceptions: v.terms.negotiatedExceptions as string[], mediaBudgetNote: v.terms.mediaBudgetNote, notes: v.terms.notes };
  let next;
  try {
    next = planEdit({ parties: partiesFromSnapshot(v.clientParty), terms: termsFromRows(v.terms, v.terms.schedule), freeValues: freeValues(vars, filled), overrides: (v.textOverrides ?? []) as unknown as TextOverride[], holidays: (v.terms.holidayCalendar ?? []) as string[] }, input.location, target.text, input.after, linkedFields(vars, filled));
  } catch (e) { throw new EditError(422, "INVALID_EDIT", e instanceof Error ? e.message : "Não foi possível aplicar o ajuste."); }
  // O motor existente faz a troca mínima no DOCX e recusa estruturas que não consegue preservar.
  const result = await generateCaseDocument({ template: v.template!, templateVersionId: v.templateVersionId!, caseId: v.caseId, clientId: v.case.clientId, name: v.case.title, parties: next.parties, terms: next.terms, freeValues: next.freeValues, clauseChoices: ((v.clausePlan as any)?.manualChoices ?? {}), textOverrides: next.overrides, termsExtras: extras, calendar: { holidays: next.holidays }, expectedCurrentVersionId: id, directEditBase: { pdfHash: input.expectedPdfHash, docxHash: input.expectedDocxHash }, origin: "PROPOSAL", reason, actor });
  if (!result.ok) { const saved = await previous(); if (saved) return saved; throw new EditError(result.code === "CONFLICT" ? 409 : 422, result.code ?? "EDIT_REJECTED", result.error); }
  return { versionId: result.versionId, versionNumber: result.versionNumber, caseId: result.caseId };
}
