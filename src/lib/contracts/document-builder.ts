import { prisma } from "@/lib/prisma";
import { fillTemplate } from "@/lib/docx/template";
import { docxStructure, openDocx, partTexts, activeContent, preservationSignature, DocxSafetyError } from "@/lib/docx/ooxml";
import { planClauses, planScope, scanBlocks, type ClauseBlock, type ClausePlan } from "@/lib/docx/blocks";
import { findResidualData, findUnfilledPlaceholders, templateLiteralText, type KnownIdentity, type ResidualFinding } from "@/lib/docx/checks";
import type { ContractParties } from "./parties";
import { applyTextOverrides, type TextOverride } from "@/lib/docx/paragraph-edit";
import type { CommercialTerms } from "./terms";

/**
 * MONTAGEM DO DOCUMENTO DE UMA VERSÃO (Etapa 4) — sobre o DOCX ORIGINAL do
 * modelo, nunca a partir de texto: o docxtemplater só troca as marcas e
 * remove os parágrafos dos blocos excluídos. Depois confere:
 *   · marcas {{ }} que sobraram em qualquer parte → BLOQUEIA;
 *   · cabeçalhos, rodapés, marca d'água, imagens do cabeçalho, seções,
 *     margens e numeração iguais ao modelo → senão BLOQUEIA;
 *   · dados residuais de outros clientes → ACHADO para revisão.
 */

export type GenerationFinding =
  | ResidualFinding
  | { code: "SINGLE_BRACE_TEXT" | "CLAUSE_EXCLUDED"; severity: "WARNING" | "INFO"; part: string | null; match: string; source: null; message: string };

export type PreparedDocument =
  | { ok: true; docx: Buffer; plan: ClausePlan; findings: GenerationFinding[] }
  | { ok: false; blocking: string[] };

/** Identidades de OUTROS clientes e de partes de OUTROS dossiês do mesmo dono. */
export async function otherIdentities(p: { caseId: string | null; clientId: string | null }): Promise<KnownIdentity[]> {
  const [clients, parties] = await Promise.all([
    prisma.client.findMany({ where: p.clientId ? { id: { not: p.clientId } } : {}, select: { name: true, legalName: true, document: true, email: true }, take: 3000 }),
    prisma.contractPartySnapshot.findMany({
      where: p.caseId ? { caseId: { not: p.caseId } } : {},
      select: { legalName: true, tradeName: true, documentNumber: true, representativeName: true, representativeCpf: true, representativeEmail: true, case: { select: { title: true } } },
      orderBy: { createdAt: "desc" },
      take: 3000,
    }),
  ]);
  const out: KnownIdentity[] = [];
  const add = (kind: KnownIdentity["kind"], value: string | null | undefined, label: string, source: string) => {
    if (value && value.trim()) out.push({ kind, value: value.trim(), label, source });
  };
  for (const c of clients) {
    const src = `outro cliente cadastrado (${c.name})`;
    add("name", c.name, "nome do cliente", src);
    add("name", c.legalName, "razão social", src);
    add("document", c.document, "documento", src);
    add("email", c.email, "e-mail", src);
  }
  for (const s of parties) {
    const src = `outro dossiê (${s.case.title})`;
    add("name", s.legalName, "razão social", src);
    add("name", s.tradeName, "nome fantasia", src);
    add("document", s.documentNumber, "documento da empresa", src);
    add("name", s.representativeName, "representante", src);
    add("document", s.representativeCpf, "CPF do representante", src);
    add("email", s.representativeEmail, "e-mail de assinatura", src);
  }
  return out;
}

function partyValues(p: ContractParties): string[] {
  return [
    p.company.tradeName, p.company.legalName, p.company.documentNumber, p.company.email, p.company.address,
    p.representative.name, p.representative.cpf, p.representative.email,
  ].filter(Boolean);
}

export async function prepareDocument(p: {
  original: Buffer;
  templateBlocks: ClauseBlock[];
  values: Record<string, string>;
  terms: CommercialTerms;
  clauseChoices: Record<string, boolean>;
  acknowledged: string[];
  parties: ContractParties;
  caseId: string | null;
  clientId: string | null;
  /** Identidades conhecidas (testes/prévia); padrão: banco do dono atual. */
  others?: KnownIdentity[];
  /** Etapa 6: edições de texto por parágrafo, conferidas pelo texto anterior. */
  textOverrides?: TextOverride[];
  /** Textos fixos da VERSÃO do modelo (ex.: foro): edição de parágrafo não pode apagá-los nem trocá-los. */
  fixedTexts?: { label: string; value: string }[];
}): Promise<PreparedDocument> {
  let zipModelo;
  try {
    zipModelo = openDocx(p.original);
  } catch (e) {
    return { ok: false, blocking: [e instanceof DocxSafetyError ? e.message : "Modelo DOCX inválido."] };
  }
  const ativos = activeContent(zipModelo);
  if (ativos.length) return { ok: false, blocking: ativos.map((a) => `Modelo com conteúdo não permitido: ${a.detail}`) };

  const docParas = partTexts(zipModelo).find((x) => x.part === "word/document.xml")!.paragraphs;
  const scan = scanBlocks(docParas, p.templateBlocks);
  const plan = planClauses(scan, p.templateBlocks, p.terms, p.clauseChoices);
  if (plan.blocking.length) return { ok: false, blocking: plan.blocking };

  let docx: Buffer;
  try {
    docx = fillTemplate(p.original, { ...p.values, ...planScope(scan, plan) });
  } catch (e: any) {
    // docxtemplater: marca malformada (ex.: "{{" sem fechar) — mensagem curta.
    const det = e?.properties?.errors?.[0]?.properties?.explanation ?? e?.message ?? "erro";
    return { ok: false, blocking: [`O modelo tem uma marca malformada: ${String(det).slice(0, 160)}`] };
  }

  // Texto fixo do modelo (ex.: foro) só muda numa nova versão do MODELO. Referência: o modelo preenchido com
  // TODAS as cláusulas; o documento final (cláusulas retiradas + edições de texto) precisa ter as mesmas
  // ocorrências. Edições e retiradas que não tocam o texto fixo continuam valendo.
  const fixos = p.fixedTexts ?? [];
  let referencia: number[] = [];
  if (fixos.length) {
    const todas = Object.fromEntries(scan.blocks.map((b) => [`bloco:${b.id}`, true]));
    try {
      referencia = fixedTextCounts(fillTemplate(p.original, { ...p.values, ...planScope(scan, plan), ...todas }), fixos);
    } catch {
      referencia = fixedTextCounts(docx, fixos);
    }
  }

  if (p.textOverrides?.length) {
    const ed = applyTextOverrides(docx, p.textOverrides);
    if (!ed.ok) return { ok: false, blocking: ed.blocking };
    docx = ed.docx;
  }
  if (fixos.length) {
    const final = fixedTextCounts(docx, fixos);
    const apagados = fixos.filter((_, i) => final[i] < referencia[i]);
    if (apagados.length) {
      return { ok: false, blocking: apagados.map((f) => `A retirada de cláusula ou a edição de texto apagaria ou trocaria o texto fixo do modelo (${f.label}: "${f.value}"). Ele só muda numa nova versão do modelo.`) };
    }
  }

  const zip = openDocx(docx);
  const blocking: string[] = [];
  const findings: GenerationFinding[] = [];
  for (const u of findUnfilledPlaceholders(zip)) {
    if (/\{\{|\}\}/.test(u.snippet)) blocking.push(`Variável não preenchida em ${u.part}: "${u.snippet.trim()}"`);
    else findings.push({ code: "SINGLE_BRACE_TEXT", severity: "WARNING", part: u.part, match: u.snippet.trim(), source: null, message: `Texto entre chaves simples em ${u.part} — variável antiga? "${u.snippet.trim()}"` });
  }
  const antes = JSON.stringify(preservationSignature(docxStructure(zipModelo)));
  const depois = JSON.stringify(preservationSignature(docxStructure(zip)));
  if (antes !== depois) blocking.push("A geração alteraria cabeçalho, rodapé, marca d'água, imagens, seções ou margens do modelo — geração interrompida.");
  if (blocking.length) return { ok: false, blocking };

  for (const x of plan.excluded) {
    findings.push({ code: "CLAUSE_EXCLUDED", severity: "INFO", part: null, match: x.id, source: null, message: `Cláusula "${x.id}" fora deste contrato (${x.reason}).` });
  }
  const others = p.others ?? (await otherIdentities({ caseId: p.caseId, clientId: p.clientId }));
  // Gerado do modelo aprovado: o texto fixo dele não é confundido com dado de outro cliente (contract-review/policy).
  findings.push(...findResidualData(zip, { others, current: partyValues(p.parties), acknowledged: p.acknowledged, templateLiteralText: templateLiteralText(zipModelo) }));
  return { ok: true, docx, plan, findings };
}

/** Ocorrências de cada texto fixo no corpo do documento (parágrafos unidos; espaços normalizados). */
function fixedTextCounts(docx: Buffer, fixed: { value: string }[]): number[] {
  if (!fixed.length) return [];
  const norm = (t: string) => t.replace(/\s+/g, " ").trim();
  const corpo = norm(partTexts(openDocx(docx)).find((x) => x.part === "word/document.xml")!.paragraphs.join("\n"));
  return fixed.map((f) => {
    const alvo = norm(f.value);
    if (!alvo) return 0;
    let n = 0;
    for (let i = corpo.indexOf(alvo); i >= 0; i = corpo.indexOf(alvo, i + alvo.length)) n++;
    return n;
  });
}
