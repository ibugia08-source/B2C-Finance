import { randomUUID } from "crypto";
import { prisma } from "@/lib/prisma";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import type { Db } from "@/lib/contract-automation/engine";
import { DraftDataSchema, DRAFT_MAX_BYTES, draftStaleReasons, type DraftContext, type DraftData } from "./preparation";

/**
 * RASCUNHO DA PREPARAÇÃO NO SERVIDOR (04/11/2026). Escopo POR USUÁRIO e POR MODELO, escopado pelo dono:
 *  · `case:<dossiê>:template:<modelo>:user:<usuário>` ou `manual:<modelo>:user:<usuário>`; trocar de modelo nunca
 *    reabre o rascunho do modelo anterior; outra pessoa nunca assume o rascunho de alguém;
 *  · `revision` = controle otimista. Gravar e descartar são UM `UPDATE … RETURNING` dentro da transação, com a
 *    revisão conferida: a resposta é sempre a da PRÓPRIA alteração (nunca a de outra gravação intercalada);
 *  · dossiê: a gravação trava a linha do dossiê (a mesma trava da geração e da aprovação) ANTES de conferir
 *    proteção, base e cliente — não salva depois de o dossiê ficar aprovado/enviado ou ganhar versão nova;
 *  · modelo: a versão PUBLICADA (id) precisa ser a do contexto da tela;
 *  · salvar só grava o rascunho: nada de versão, cliente, cobrança, convite, Forms, modelo ou cadastro.
 */

export type DraftScope = { caseId: string | null; templateId: string; userId: string };
export const draftScopeKey = (s: DraftScope) => (s.caseId ? `case:${s.caseId}:template:${s.templateId}:user:${s.userId}` : `manual:${s.templateId}:user:${s.userId}`);

export type DraftLoad = {
  revision: number;
  draft: { data: DraftData; savedAt: string; context: DraftContext; stale: string[] } | null;
};

type Codigo = "CONFLICT" | "PROTECTED" | "STALE_BASE" | "INVALID" | "TOO_LARGE" | "NOT_FOUND";
export type DraftSaveResult = { ok: true; revision: number; savedAt: string } | { ok: false; code: Codigo; error: string; revision?: number };

const CONFLITO = "O rascunho foi alterado em outra aba ou já foi usado para gerar. Recarregue para continuar.";

function protegido(k: { documentState: string; signatureState: string; versions: { status: string }[]; approvals: { id: string }[] }): boolean {
  return (
    ["APPROVED", "CANCELED", "SUPERSEDED"].includes(k.documentState) ||
    k.signatureState !== "NOT_SENT" ||
    k.versions.some((v) => v.status === "APPROVED" || v.status === "SIGNED") ||
    k.approvals.length > 0
  );
}

/** Versão PUBLICADA vigente do modelo (id), no escopo do dono. Modelo legado sem biblioteca versionada → null. */
async function versaoPublicada(db: Db, templateId: string): Promise<{ exists: boolean; versionId: string | null }> {
  const t = await db.contractTemplate.findFirst({ where: { id: templateId }, select: { id: true } });
  if (!t) return { exists: false, versionId: null };
  const v = await db.contractTemplateVersion.findFirst({ where: { templateId, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { id: true } });
  return { exists: true, versionId: v?.id ?? null };
}

async function dono(): Promise<string> {
  const o = await resolveOwnerId();
  if (!o) throw new Error("NO_OWNER_SCOPE");
  return o;
}

/** Rascunho vigente (não consumido) DESTE usuário, dossiê e modelo; `stale` lista o que mudou desde que foi salvo. */
export async function loadDraft(scope: DraftScope, now: DraftContext): Promise<DraftLoad> {
  const row = await prisma.contractPreparationDraft.findFirst({ where: { scopeKey: draftScopeKey(scope), templateId: scope.templateId, userId: scope.userId } });
  if (!row) return { revision: 0, draft: null };
  if (row.consumedAt || !row.data) return { revision: row.revision, draft: null };
  const parsed = DraftDataSchema.safeParse(row.data);
  if (!parsed.success) return { revision: row.revision, draft: null };
  const context: DraftContext = { templateVersionId: row.templateVersionId, templateVersion: row.templateVersion, caseVersionNumber: row.caseVersionNumber, clientId: row.clientId };
  return { revision: row.revision, draft: { data: parsed.data, savedAt: row.updatedAt.toISOString(), context, stale: draftStaleReasons(context, now) } };
}

export async function saveDraft(scope: DraftScope, input: { expectedRevision: number; data: unknown; context: DraftContext }): Promise<DraftSaveResult> {
  if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 0) return { ok: false, code: "INVALID", error: "Revisão do rascunho inválida." };
  const bruto = JSON.stringify(input.data ?? null);
  if (Buffer.byteLength(bruto, "utf8") > DRAFT_MAX_BYTES) return { ok: false, code: "TOO_LARGE", error: "Rascunho grande demais para salvar." };
  const parsed = DraftDataSchema.safeParse(input.data);
  if (!parsed.success) return { ok: false, code: "INVALID", error: "Rascunho com campos inválidos." };
  const data = parsed.data;
  const ownerId = await dono();
  const key = draftScopeKey(scope);

  return prisma.$transaction(async (txRaw): Promise<DraftSaveResult> => {
    const tx = txRaw as unknown as Db;
    if (scope.caseId) {
      // Mesma trava da geração e da aprovação: o estado conferido abaixo não muda até o fim desta gravação.
      const [trava] = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "ContractCase" WHERE "id" = ${scope.caseId} AND "ownerId" = ${ownerId} FOR UPDATE`;
      if (!trava) return { ok: false, code: "NOT_FOUND", error: "Contrato não encontrado." };
      const k = await tx.contractCase.findFirst({
        where: { id: scope.caseId },
        select: { currentVersionNumber: true, clientId: true, documentState: true, signatureState: true, versions: { select: { status: true } }, approvals: { where: { state: "ACTIVE" }, select: { id: true } } },
      });
      if (!k) return { ok: false, code: "NOT_FOUND", error: "Contrato não encontrado." };
      if (protegido(k)) return { ok: false, code: "PROTECTED", error: "Este contrato já foi aprovado, enviado, assinado ou encerrado: o rascunho não é salvo." };
      if (k.currentVersionNumber !== (input.context.caseVersionNumber ?? 0)) return { ok: false, code: "STALE_BASE", error: "O contrato ganhou uma versão nova depois que esta tela abriu. Recarregue antes de continuar." };
      if (k.clientId && data.clientId && k.clientId !== data.clientId) return { ok: false, code: "STALE_BASE", error: "O contrato está vinculado a outro cliente. Recarregue antes de continuar." };
    }
    const modelo = await versaoPublicada(tx, scope.templateId);
    if (!modelo.exists) return { ok: false, code: "NOT_FOUND", error: "Modelo não encontrado." };
    if (modelo.versionId !== (input.context.templateVersionId ?? null)) return { ok: false, code: "STALE_BASE", error: "O modelo ganhou uma versão publicada nova depois que esta tela abriu. Recarregue antes de continuar." };
    if (data.clientId) {
      const cliente = await tx.client.findFirst({ where: { id: data.clientId }, select: { id: true } });
      if (!cliente) return { ok: false, code: "NOT_FOUND", error: "Cliente do rascunho não encontrado." };
    }

    const json = JSON.stringify(data);
    const ctx = input.context;
    let linhas: { revision: number; updatedAt: Date }[];
    if (input.expectedRevision === 0) {
      linhas = await tx.$queryRaw<{ revision: number; updatedAt: Date }[]>`
        INSERT INTO "ContractPreparationDraft" ("id", "ownerId", "scopeKey", "caseId", "templateId", "userId", "revision", "data", "templateVersionId", "templateVersion", "caseVersionNumber", "clientId", "consumedAt", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, ${ownerId}, ${key}, ${scope.caseId}, ${scope.templateId}, ${scope.userId}, 1, ${json}::jsonb, ${ctx.templateVersionId}, ${ctx.templateVersion}, ${ctx.caseVersionNumber}, ${data.clientId}, NULL, NOW(), NOW())
        ON CONFLICT ("ownerId", "scopeKey") DO NOTHING
        RETURNING "revision", "updatedAt"`;
    } else {
      linhas = await tx.$queryRaw<{ revision: number; updatedAt: Date }[]>`
        UPDATE "ContractPreparationDraft"
           SET "data" = ${json}::jsonb, "templateVersionId" = ${ctx.templateVersionId}, "templateVersion" = ${ctx.templateVersion},
               "caseVersionNumber" = ${ctx.caseVersionNumber}, "clientId" = ${data.clientId}, "userId" = ${scope.userId},
               "consumedAt" = NULL, "revision" = "revision" + 1, "updatedAt" = NOW()
         WHERE "ownerId" = ${ownerId} AND "scopeKey" = ${key} AND "templateId" = ${scope.templateId} AND "userId" = ${scope.userId} AND "revision" = ${input.expectedRevision}
        RETURNING "revision", "updatedAt"`;
    }
    if (linhas.length !== 1) {
      const atual = await tx.contractPreparationDraft.findFirst({ where: { scopeKey: key }, select: { revision: true } });
      return { ok: false, code: "CONFLICT", revision: atual?.revision, error: CONFLITO };
    }
    return { ok: true, revision: linhas[0].revision, savedAt: new Date(linhas[0].updatedAt).toISOString() };
  }, { timeout: 15_000, maxWait: 10_000 });
}

/** Descartar (decisão explícita): apaga os dados e avança a revisão, atomicamente (uma aba antiga não o recria). */
export async function discardDraft(scope: DraftScope, expectedRevision: number): Promise<{ ok: true; revision: number } | { ok: false; code: "CONFLICT"; error: string; revision?: number }> {
  const ownerId = await dono();
  const key = draftScopeKey(scope);
  const linhas = await prisma.$queryRaw<{ revision: number }[]>`
    UPDATE "ContractPreparationDraft" SET "data" = NULL, "consumedAt" = NOW(), "revision" = "revision" + 1, "updatedAt" = NOW()
     WHERE "ownerId" = ${ownerId} AND "scopeKey" = ${key} AND "templateId" = ${scope.templateId} AND "userId" = ${scope.userId} AND "revision" = ${expectedRevision}
    RETURNING "revision"`;
  if (linhas.length === 1) return { ok: true, revision: linhas[0].revision };
  const atual = await prisma.contractPreparationDraft.findFirst({ where: { scopeKey: key }, select: { revision: true } });
  if (!atual && expectedRevision === 0) return { ok: true, revision: 0 };
  return { ok: false, code: "CONFLICT", revision: atual?.revision, error: "O rascunho mudou em outra aba. Recarregue." };
}

export class DraftConsumeConflict extends Error {
  constructor() {
    super("PREPARATION_DRAFT_CONFLICT");
  }
}

/**
 * Consome o rascunho DENTRO da transação da geração (com o dossiê já travado): confere a revisão que a tela usou e
 * avança, num `UPDATE … RETURNING`. Revisão diferente (outra aba salvou, ou já foi usado) → DraftConsumeConflict e a
 * geração inteira é desfeita. Sem rascunho salvo (revisão 0), grava um registro já consumido: um salvamento atrasado
 * com revisão 0 não o recria (ON CONFLICT) e, no dossiê, a base nova o recusa.
 */
export async function consumeDraftInTx(tx: Db, ownerId: string, scope: DraftScope, expectedRevision: number, caseId: string): Promise<void> {
  const key = draftScopeKey(scope);
  const linhas = await tx.$queryRaw<{ revision: number }[]>`
    UPDATE "ContractPreparationDraft" SET "data" = NULL, "consumedAt" = NOW(), "revision" = "revision" + 1, "updatedAt" = NOW()
     WHERE "ownerId" = ${ownerId} AND "scopeKey" = ${key} AND "templateId" = ${scope.templateId} AND "userId" = ${scope.userId} AND "revision" = ${expectedRevision}
    RETURNING "revision"`;
  if (linhas.length === 1) return;
  if (expectedRevision !== 0) throw new DraftConsumeConflict();
  const criado = await tx.$queryRaw<{ revision: number }[]>`
    INSERT INTO "ContractPreparationDraft" ("id", "ownerId", "scopeKey", "caseId", "templateId", "userId", "revision", "consumedAt", "createdAt", "updatedAt")
    VALUES (${randomUUID()}, ${ownerId}, ${key}, ${scope.caseId ?? caseId}, ${scope.templateId}, ${scope.userId}, 1, NOW(), NOW(), NOW())
    ON CONFLICT ("ownerId", "scopeKey") DO NOTHING
    RETURNING "revision"`;
  if (criado.length !== 1) throw new DraftConsumeConflict();
}
