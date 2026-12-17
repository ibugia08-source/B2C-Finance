import { prisma } from "@/lib/prisma";
import { getFile } from "@/lib/storage";
import { formatDateKey } from "@/lib/competence";
import { formatCents } from "@/lib/contracts/money";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import type { ClausePlan } from "@/lib/docx/blocks";
import { partiesFromSnapshot, termsFromRows } from "@/lib/services/contract-generation";
import { indexParagraphs, paragraphLocation } from "./rules";

/**
 * COMPARAÇÃO ENTRE VERSÕES (Etapa 6) — antes/depois por campo, por cláusula
 * e por parágrafo do documento. Lê só versões do mesmo dossiê e do dono atual.
 * Serve para mostrar o que um pedido mudou e conferir que nada além disso mudou.
 */

export type FieldDiff = { group: "Ficha comercial" | "Partes" | "Variáveis" | "Escopo"; field: string; label: string; before: string; after: string; impact: "price" | "term" | "scope" | "identity" | "other" };
export type ParagraphDiff = { kind: "changed" | "added" | "removed"; clause: string | null; location: string; before: string; after: string; words?: { op: "=" | "-" | "+"; text: string }[] };
export type VersionDiff = { fromId: string; toId: string; fromNumber: number; toNumber: number; fields: FieldDiff[]; clauses: { id: string; before: string; after: string }[]; paragraphs: ParagraphDiff[] };

const IMPACTO = (k: string): FieldDiff["impact"] => (/total|monthly|installment|schedule|payment|upfront|modality/.test(k) ? "price" : /start|end|duration|renewal|signature|dueDay|business/.test(k) ? "term" : /scope/.test(k) ? "scope" : /company|representative/.test(k) ? "identity" : "other");
const ROTULO: Record<string, string> = {
  modality: "Modalidade", totalCents: "Preço total", monthlyCents: "Mensalidade", installmentCount: "Parcelas", upfrontPayment: "Pagamento antecipado",
  signatureDate: "Assinatura", startDate: "Início", durationValue: "Prazo", durationUnit: "Unidade do prazo", endDate: "Término", dueDay: "Dia de vencimento",
  businessDayRule: "Regra de dia útil", renewalPolicy: "Renovação", renewalNoticeDays: "Aviso prévio (dias)", paymentMethods: "Meios de pagamento", schedule: "Cronograma",
};

function fmt(k: string, v: unknown): string {
  if (v == null || v === "") return "—";
  if (/Cents$/.test(k) && typeof v === "number") return formatCents(v);
  if (/Date$/.test(k) && typeof v === "string") return formatDateKey(v);
  if (k === "schedule" && Array.isArray(v)) return v.map((s: any) => `${s.sequence}) ${formatCents(s.amountCents)} em ${formatDateKey(s.originalDueDate)}`).join("; ");
  return Array.isArray(v) ? v.join(", ") : String(v);
}

async function carregar(id: string) {
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id }, include: { terms: { include: { schedule: true } }, clientParty: true } });
  if (!v) return null;
  let paras: { location: string; text: string; clause: string | null }[] = [];
  if (v.docxPath) {
    try {
      paras = indexParagraphs(partTexts(openDocx(await getFile(v.docxPath)))).filter((p) => p.part === "word/document.xml").map((p) => ({ location: paragraphLocation(p), text: p.text, clause: p.clause }));
    } catch {
      paras = [];
    }
  }
  return { v, paras };
}

/** LCS de sequências (parágrafos ou palavras). */
function lcs<T>(a: T[], b: T[], eq: (x: T, y: T) => boolean): [number, number][] {
  const n = a.length, m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = eq(a[i], b[j]) ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out: [number, number][] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (eq(a[i], b[j])) {
      out.push([i, j]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++;
    else j++;
  }
  return out;
}

export function wordDiff(before: string, after: string): { op: "=" | "-" | "+"; text: string }[] {
  const a = before.split(/(\s+)/).filter(Boolean);
  const b = after.split(/(\s+)/).filter(Boolean);
  if (a.length * b.length > 250_000) return [{ op: "-", text: before }, { op: "+", text: after }];
  const pares = lcs(a, b, (x, y) => x === y);
  const out: { op: "=" | "-" | "+"; text: string }[] = [];
  let i = 0, j = 0;
  const push = (op: "=" | "-" | "+", text: string) => (out.length && out[out.length - 1].op === op ? (out[out.length - 1].text += text) : out.push({ op, text }));
  for (const [pi, pj] of [...pares, [a.length, b.length] as [number, number]]) {
    while (i < pi) push("-", a[i++]);
    while (j < pj) push("+", b[j++]);
    if (pi < a.length) {
      push("=", a[pi]);
      i = pi + 1;
      j = pj + 1;
    }
  }
  return out;
}

export async function diffVersions(fromId: string, toId: string): Promise<VersionDiff | null> {
  const [A, B] = await Promise.all([carregar(fromId), carregar(toId)]);
  if (!A || !B || A.v.caseId !== B.v.caseId) return null;
  const fields: FieldDiff[] = [];
  const ta = termsFromRows(A.v.terms, A.v.terms.schedule) as Record<string, unknown>;
  const tb = termsFromRows(B.v.terms, B.v.terms.schedule) as Record<string, unknown>;
  for (const k of Object.keys(ROTULO)) {
    if (JSON.stringify(ta[k]) !== JSON.stringify(tb[k])) fields.push({ group: "Ficha comercial", field: `terms.${k}`, label: ROTULO[k], before: fmt(k, ta[k]), after: fmt(k, tb[k]), impact: IMPACTO(k) });
  }
  for (const k of ["scope", "exclusions", "dependencies", "negotiatedExceptions", "mediaBudgetNote"] as const) {
    if (JSON.stringify((A.v.terms as any)[k]) !== JSON.stringify((B.v.terms as any)[k])) fields.push({ group: "Escopo", field: `terms.${k}`, label: { scope: "Escopo/plataformas", exclusions: "Exclusões", dependencies: "Dependências", negotiatedExceptions: "Exceções negociadas", mediaBudgetNote: "Verba de mídia" }[k], before: fmt(k, (A.v.terms as any)[k]), after: fmt(k, (B.v.terms as any)[k]), impact: "scope" });
  }
  const pa = partiesFromSnapshot(A.v.clientParty);
  const pb = partiesFromSnapshot(B.v.clientParty);
  for (const g of ["company", "representative"] as const) {
    for (const k of Object.keys(pa[g]) as (keyof typeof pa[typeof g])[]) {
      if (pa[g][k] !== pb[g][k]) fields.push({ group: "Partes", field: `${g}.${String(k)}`, label: `${g === "company" ? "Empresa" : "Representante"}: ${String(k)}`, before: String(pa[g][k] || "—"), after: String(pb[g][k] || "—"), impact: "identity" });
    }
  }
  const va = (A.v.filledVariables ?? {}) as Record<string, string>;
  const vb = (B.v.filledVariables ?? {}) as Record<string, string>;
  for (const k of new Set([...Object.keys(va), ...Object.keys(vb)])) {
    if ((va[k] ?? "") !== (vb[k] ?? "")) fields.push({ group: "Variáveis", field: `variables.${k}`, label: k, before: va[k] || "—", after: vb[k] || "—", impact: IMPACTO(k.toLowerCase().includes("valor") ? "total" : k) });
  }
  const pla = ((A.v.clausePlan ?? {}) as ClausePlan).included ?? [];
  const plb = ((B.v.clausePlan ?? {}) as ClausePlan).included ?? [];
  const clauses = [...new Set([...pla, ...plb, ...((((A.v.clausePlan ?? {}) as ClausePlan).excluded ?? []).map((x) => x.id)), ...((((B.v.clausePlan ?? {}) as ClausePlan).excluded ?? []).map((x) => x.id))])]
    .filter((id) => pla.includes(id) !== plb.includes(id))
    .map((id) => ({ id, before: pla.includes(id) ? "incluída" : "excluída", after: plb.includes(id) ? "incluída" : "excluída" }));

  // Parágrafos: alinhamento por texto; removido+adicionado vizinhos = alterado.
  const pares = lcs(A.paras, B.paras, (x, y) => x.text === y.text);
  const paragraphs: ParagraphDiff[] = [];
  let i = 0, j = 0;
  for (const [pi, pj] of [...pares, [A.paras.length, B.paras.length] as [number, number]]) {
    const rem = A.paras.slice(i, pi);
    const add = B.paras.slice(j, pj);
    const n = Math.min(rem.length, add.length);
    for (let k = 0; k < n; k++) paragraphs.push({ kind: "changed", clause: add[k].clause ?? rem[k].clause, location: add[k].location, before: rem[k].text, after: add[k].text, words: wordDiff(rem[k].text, add[k].text) });
    for (const r of rem.slice(n)) paragraphs.push({ kind: "removed", clause: r.clause, location: r.location, before: r.text, after: "" });
    for (const a of add.slice(n)) paragraphs.push({ kind: "added", clause: a.clause, location: a.location, before: "", after: a.text });
    i = pi + 1;
    j = pj + 1;
  }
  return { fromId, toId, fromNumber: A.v.versionNumber, toNumber: B.v.versionNumber, fields, clauses, paragraphs };
}
