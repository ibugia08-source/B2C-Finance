import { createHash } from "crypto";
import { prisma } from "@/lib/prisma";
import { sourceText } from "./snapshot";

/**
 * ATUALIDADE DAS REVISÕES (Etapa 6).
 *
 * Uma revisão (regras ou agente) só vale para o que ela viu. A impressão
 * digital junta o documento (DOCX e PDF da versão), as fontes VIGENTES do
 * dossiê (incluída, substituída ou retirada muda o hash) e a proposta aceita.
 * Ficha, partes, cláusulas e modelo são congelados na versão — mudar
 * qualquer um deles cria outra versão, com outra impressão digital.
 * Impressão digital diferente da atual = "revisão desatualizada": a execução
 * antiga fica no histórico e nunca conta para a versão corrente.
 */

type Db = typeof prisma;
const sha = (x: string) => createHash("sha256").update(x).digest("hex");

/** Fonte vigente como entra na impressão digital (linha do banco ou do pacote do contexto). */
export type FonteDaImpressao = { id: string; type: string; contentHash: string | null; extractedText: string | null; payload: unknown };

/** Ordem por id feita AQUI (não pela collation do banco): leitura viva e snapshot dão o mesmo hash. */
export function hashDasFontes(fontes: FonteDaImpressao[]): string {
  const ordem = [...fontes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sha(JSON.stringify(ordem.map((s) => [s.id, s.type, s.contentHash ?? sha(sourceText(s))])));
}

/** Impressão digital a partir de dados JÁ lidos — sem consulta. */
export function impressaoDigital(p: { versionId: string; docxHash: string | null; pdfHash: string | null; acceptedProposalSourceId: string | null; fontes: FonteDaImpressao[] }): string {
  return sha(JSON.stringify({ v: p.versionId, docx: p.docxHash, pdf: p.pdfHash, fontes: hashDasFontes(p.fontes), proposta: p.acceptedProposalSourceId }));
}

export async function caseSourcesHash(caseId: string, db: Db = prisma): Promise<string> {
  const fontes = await db.contractSource.findMany({
    where: { caseId, supersededAt: null },
    orderBy: { id: "asc" },
    select: { id: true, type: true, contentHash: true, extractedText: true, payload: true },
  });
  return hashDasFontes(fontes);
}

export async function reviewFingerprint(versionId: string, db: Db = prisma): Promise<string | null> {
  const v = await db.contractDocumentVersion.findFirst({
    where: { id: versionId },
    select: { id: true, caseId: true, docxHash: true, pdfHash: true, case: { select: { acceptedProposalSourceId: true } } },
  });
  if (!v) return null;
  const fontes = await db.contractSource.findMany({
    where: { caseId: v.caseId, supersededAt: null },
    select: { id: true, type: true, contentHash: true, extractedText: true, payload: true },
  });
  return impressaoDigital({ versionId: v.id, docxHash: v.docxHash, pdfHash: v.pdfHash, acceptedProposalSourceId: v.case.acceptedProposalSourceId, fontes });
}
