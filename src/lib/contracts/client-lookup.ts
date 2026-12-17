import { prisma } from "@/lib/prisma";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import type { ContractParties } from "./parties";

/**
 * CLIENTES NA PREPARAÇÃO DO CONTRATO (04/11/2026) — sob demanda, escopado pelo dono (extensão do Prisma).
 *  · a tela não recebe mais a lista inteira de clientes com contatos: busca no servidor com mínimo de caracteres,
 *    no máximo SEARCH_PAGE itens por página e páginas limitadas; o resultado só identifica (nome, razão, documento,
 *    cidade/UF). Os dados completos de UM cliente vêm só quando ele é escolhido;
 *  · candidatos para uma resposta do Forms sem vínculo: documento NORMALIZADO igual = candidato forte (pede
 *    confirmação); nome/e-mail iguais = só sugestão — não comprovam identidade.
 */

export const SEARCH_PAGE = 10;
export const SEARCH_MAX_PAGES = 5;

export type ClientHit = { id: string; name: string; legalName: string | null; document: string | null; city: string | null; state: string | null };
export type ClientFull = ClientHit & { email: string | null; phone: string | null; address: string | null; legalRepresentative: string | null; segment: string | null; paymentDay: number | null; updatedAt: string; modality: "MRR" | "TCV" | null; monthlyValue: number | null; totalContractValue: number | null; contractMonths: number | null; startedAt: string | null };

const HIT = { id: true, name: true, legalName: true, document: true, city: true, state: true } as const;
const FULL = { ...HIT, email: true, phone: true, address: true, legalRepresentative: true, segment: true, paymentDay: true, updatedAt: true, modality: true, monthlyValue: true, totalContractValue: true, contractMonths: true, startedAt: true } as const;

const digitos = (s: string) => s.replace(/\D+/g, "");
const chave = (s: string | null | undefined) => (s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

export function normalizeQuery(q: unknown): { text: string; digits: string } | null {
  const text = String(q ?? "").normalize("NFC").replace(/\s+/g, " ").trim().slice(0, 80);
  const d = digitos(text);
  // Só dígitos (com ou sem máscara) = busca por documento, a partir de 3 dígitos; menos que isso não busca.
  if (d.length > 0 && d.length === text.replace(/[\s./-]/g, "").length) return d.length >= 3 ? { text: "", digits: d.slice(0, 14) } : null;
  if (text.length < 2) return null;
  return { text, digits: "" };
}

/**
 * IDs de clientes DESTE dono cujo documento, só com dígitos, contém (`contem`) ou é igual (`igual`) aos dígitos dados.
 * Parâmetros ligados (sem montar SQL com texto da pessoa); só dígitos chegam aqui; ordem estável e paginação.
 */
export async function idsPorDocumento(digits: string, modo: "contem" | "igual", skip: number, take: number): Promise<string[]> {
  const d = digitos(digits).slice(0, 14);
  if (!d) return [];
  const owner = await resolveOwnerId();
  if (!owner) return [];
  const rows = modo === "igual"
    ? await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Client" WHERE "ownerId" = ${owner} AND regexp_replace(COALESCE("document", ''), '[^0-9]', '', 'g') = ${d} ORDER BY "name" ASC, "id" ASC LIMIT ${take} OFFSET ${skip}`
    : await prisma.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Client" WHERE "ownerId" = ${owner} AND strpos(regexp_replace(COALESCE("document", ''), '[^0-9]', '', 'g'), ${d}) > 0 ORDER BY "name" ASC, "id" ASC LIMIT ${take} OFFSET ${skip}`;
  return rows.map((r) => r.id);
}

export async function searchClients(q: unknown, page: unknown): Promise<{ items: ClientHit[]; page: number; hasMore: boolean } | { error: string }> {
  const n = normalizeQuery(q);
  if (!n) return { error: "Digite ao menos 2 letras do nome ou 3 dígitos do CNPJ/CPF." };
  const p = Math.max(0, Math.min(SEARCH_MAX_PAGES - 1, Number.isInteger(Number(page)) ? Number(page) : 0));
  if (n.digits) {
    // Documento comparado NORMALIZADO no banco (cadastros antigos guardam com máscara), com o dono explícito.
    const ids = await idsPorDocumento(n.digits, "contem", p * SEARCH_PAGE, SEARCH_PAGE + 1);
    const rows = ids.length ? await prisma.client.findMany({ where: { id: { in: ids } }, select: HIT }) : [];
    const ordem = new Map(ids.map((id, i) => [id, i]));
    rows.sort((a, b) => ordem.get(a.id)! - ordem.get(b.id)!);
    return { items: rows.slice(0, SEARCH_PAGE), page: p, hasMore: ids.length > SEARCH_PAGE && p < SEARCH_MAX_PAGES - 1 };
  }
  const where = { OR: [{ name: { contains: n.text, mode: "insensitive" as const } }, { legalName: { contains: n.text, mode: "insensitive" as const } }] };
  const rows = await prisma.client.findMany({ where, select: HIT, orderBy: [{ name: "asc" }, { id: "asc" }], skip: p * SEARCH_PAGE, take: SEARCH_PAGE + 1 });
  return { items: rows.slice(0, SEARCH_PAGE), page: p, hasMore: rows.length > SEARCH_PAGE && p < SEARCH_MAX_PAGES - 1 };
}

function full(c: any): ClientFull {
  const dia = c.startedAt ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(c.startedAt) : null;
  return {
    id: c.id, name: c.name, legalName: c.legalName, document: c.document, city: c.city, state: c.state, email: c.email, phone: c.phone, address: c.address,
    legalRepresentative: c.legalRepresentative, segment: c.segment, paymentDay: c.paymentDay, updatedAt: c.updatedAt.toISOString(),
    modality: c.modality === "MRR" || c.modality === "TCV" ? c.modality : null, monthlyValue: c.monthlyValue == null ? null : Number(c.monthlyValue),
    totalContractValue: c.totalContractValue == null ? null : Number(c.totalContractValue), contractMonths: c.contractMonths, startedAt: dia,
  };
}

export async function clientForContract(id: unknown): Promise<ClientFull | null> {
  const s = String(id ?? "");
  if (!/^[a-zA-Z0-9_-]{8,64}$/.test(s)) return null;
  const c = await prisma.client.findFirst({ where: { id: s }, select: FULL });
  return c ? full(c) : null;
}

export type ClientCandidate = ClientHit & { by: "document" | "name" | "email" };

/** Candidatos para a ficha (Forms sem vínculo). Documento igual primeiro; nome/e-mail só como sugestão. */
export async function candidatesForParties(p: ContractParties | null): Promise<ClientCandidate[]> {
  if (!p) return [];
  const doc = digitos(p.company.documentNumber);
  const out: ClientCandidate[] = [];
  if (doc.length === 11 || doc.length === 14) {
    // O documento pode estar gravado com máscara em cadastros antigos: igualdade dos DÍGITOS, no banco.
    const ids = await idsPorDocumento(doc, "igual", 0, 20);
    const porDoc = ids.length ? await prisma.client.findMany({ where: { id: { in: ids } }, select: HIT }) : [];
    for (const c of porDoc) out.push({ ...c, by: "document" });
  }
  const nomes = [p.company.tradeName, p.company.legalName].map(chave).filter((x) => x.length >= 3);
  const email = p.company.email.trim().toLowerCase();
  if (nomes.length || email) {
    const sugestoes = await prisma.client.findMany({
      where: { OR: [...[p.company.tradeName, p.company.legalName].filter((x) => x.trim().length >= 3).flatMap((x) => [{ name: { equals: x.trim(), mode: "insensitive" as const } }, { legalName: { equals: x.trim(), mode: "insensitive" as const } }]), ...(email ? [{ email: { equals: email, mode: "insensitive" as const } }] : [])] },
      select: { ...HIT, email: true },
      take: 10,
    });
    for (const c of sugestoes) {
      if (out.some((x) => x.id === c.id)) continue;
      const porNome = nomes.includes(chave(c.name)) || nomes.includes(chave(c.legalName));
      out.push({ id: c.id, name: c.name, legalName: c.legalName, document: c.document, city: c.city, state: c.state, by: porNome ? "name" : "email" });
    }
  }
  return out.slice(0, 8);
}
