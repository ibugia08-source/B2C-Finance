import { createHash } from "crypto";
import type { ContractSignerCorrection } from "@prisma/client";
import type { Db } from "@/lib/contract-automation/engine";
import { signerNameProblems } from "./signer-name";

/**
 * CORREÇÃO DE CADASTRO DE SIGNATÁRIO — núcleo compartilhado (22/10/2026).
 *
 * Usado pelo registro do consentimento (signer-correction.ts) e pelo passo
 * "cadastrar signatário" (steps.ts), sem import circular. O passo SÓ usa o
 * valor corrigido se a correção estiver vigente, presa à MESMA autorização,
 * aprovação, plano, envelope e documento, e se o hash do conteúdo conferir.
 */

/** Conteúdo que o consentimento cobre (ordem estável → hash). */
export type ConteudoDaCorrecao = {
  ownerId: string; caseId: string; envelopeId: string; signerId: string;
  authorizationId: string; approvalId: string; planHash: string;
  field: "name"; beforeValue: string; afterValue: string;
  externalEnvelopeId: string | null; externalDocumentId: string | null;
  signer: { email: string; partyRole: string; qualification: string; auth: string; group: number };
  consentedById: string;
};

function canonico(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonico).join(",")}]`;
  if (x && typeof x === "object") return `{${Object.keys(x as object).sort().map((k) => `${JSON.stringify(k)}:${canonico((x as Record<string, unknown>)[k])}`).join(",")}}`;
  return JSON.stringify(x ?? null);
}

export function correctionHash(c: ConteudoDaCorrecao): string {
  return createHash("sha256").update(canonico(c)).digest("hex");
}

type EnvelopeRef = { id: string; ownerId: string; caseId: string; authorizationId: string; externalEnvelopeId: string | null; externalDocumentId: string | null; authorization: { approvalId: string; planHash: string } };
type SignerRef = { id: string; name: string; email: string; partyRole: string; qualification: string; auth: string; groupOrder: number };

export function conteudoDe(row: Pick<ContractSignerCorrection, "ownerId" | "caseId" | "envelopeId" | "signerId" | "authorizationId" | "approvalId" | "planHash" | "beforeValue" | "afterValue" | "externalEnvelopeId" | "externalDocumentId" | "consentedById">, s: SignerRef): ConteudoDaCorrecao {
  return {
    ownerId: row.ownerId, caseId: row.caseId, envelopeId: row.envelopeId, signerId: row.signerId,
    authorizationId: row.authorizationId, approvalId: row.approvalId, planHash: row.planHash,
    field: "name", beforeValue: row.beforeValue, afterValue: row.afterValue,
    externalEnvelopeId: row.externalEnvelopeId, externalDocumentId: row.externalDocumentId,
    signer: { email: s.email, partyRole: s.partyRole, qualification: s.qualification, auth: s.auth, group: s.groupOrder },
    consentedById: row.consentedById,
  };
}

/**
 * Correção VIGENTE do signatário, conferida contra o envelope e a autorização
 * de agora. Sem correção → `correction: null` (vale o nome do plano).
 * Correção que não confere → falha de dados (nada é enviado ao provedor).
 */
export async function correcaoDoSignatario(db: Db, e: EnvelopeRef, s: SignerRef): Promise<{ ok: true; correction: ContractSignerCorrection | null } | { ok: false; code: string }> {
  const rows = await db.contractSignerCorrection.findMany({ where: { signerId: s.id, envelopeId: e.id, state: "ACTIVE" } });
  if (rows.length === 0) return { ok: true, correction: null };
  if (rows.length > 1) return { ok: false, code: "SIGNER_CORRECTION_DUPLICATED" };
  const c = rows[0];
  const confere =
    c.authorizationId === e.authorizationId && c.approvalId === e.authorization.approvalId && c.planHash === e.authorization.planHash &&
    c.ownerId === e.ownerId && c.caseId === e.caseId && c.beforeValue === s.name &&
    c.externalEnvelopeId === e.externalEnvelopeId && c.externalDocumentId === e.externalDocumentId &&
    correctionHash(conteudoDe(c, s)) === c.correctionHash && signerNameProblems(c.afterValue).length === 0;
  return confere ? { ok: true, correction: c } : { ok: false, code: "SIGNER_CORRECTION_INVALID" };
}

/** Falha de cadastro do signatário que uma correção do NOME resolve (dados — não transitória). */
export function isSignerNameFailure(failureClass: string | null, failureCode: string | null): boolean {
  if (failureClass !== "DATA" || !failureCode) return false;
  return /^SIGNER_NAME_INVALID/.test(failureCode) || /^CLICKSIGN_VALIDATION:.*\bname\b/i.test(failureCode);
}
