import crypto from "crypto";
import { prisma } from "@/lib/prisma";
import { fillTemplate, type TemplateVariable } from "@/lib/docx/template";
import { getFile, putFile, removeFile, safeFileName } from "@/lib/storage";
import { auditEvent } from "@/lib/audit";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import { dateKeyToDate, dateToDateKey } from "@/lib/competence";
import { composeContract } from "@/lib/contracts/compose";
import { isFixedVariable, applyPartyField, effectiveField, fieldFamily, isCommercialVariable, partyFieldValue } from "@/lib/contracts/fields";
import { emptyParties, partiesFromClient, type ContractParties, type PartySourceClient } from "@/lib/contracts/parties";
import { centsToDecimal } from "@/lib/contracts/money";
import { documentTypeOf } from "@/lib/contracts/documents";
import { DEFAULT_BUSINESS_CALENDAR, type BusinessCalendar, type CommercialTerms } from "@/lib/contracts/terms";
import { isDerivedVariable } from "@/lib/contracts/fields";
import { publishedVersion } from "@/lib/contracts/template-versions";
import { validateVariableValue } from "@/lib/docx/variables";
import type { ClauseBlock } from "@/lib/docx/blocks";
import { prepareDocument, type GenerationFinding } from "@/lib/contracts/document-builder";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { enqueueRenderIfConfigured } from "@/lib/contract-render/finance";
import type { TextOverride } from "@/lib/docx/paragraph-edit";
import type {
  ContractCommercialTerms,
  ContractPartySnapshot,
  ContractPaymentScheduleItem,
  ContractSignatureState,
  ContractTemplate,
  Prisma,
} from "@prisma/client";

/**
 * GERAÇÃO DE CONTRATO SOBRE O DOSSIÊ (Etapa 1 do módulo de contratos).
 *
 * Cada geração grava, numa transação: revisão das partes, revisão da ficha
 * comercial + cronograma explícito, o DOCX preenchido (GeneratedContract,
 * para a biblioteca atual continuar funcionando) e a VERSÃO do dossiê que
 * congela tudo isso. A versão anterior vira SUPERSEDED e o dossiê volta a
 * DRAFT — edição invalida qualquer aprovação anterior.
 *
 * O ownerId é o do escopo atual (sessão ou runWithOwner), gravado em todo registro, e o
 * banco recusa filho com dono diferente do dossiê (FK composta).
 */

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

/** Depois destes estados o documento não é reemitido por aqui. */
const LOCKED_SIGNATURE: ContractSignatureState[] = [
  "QUEUED",
  "CREATING",
  "SENT",
  "PARTIALLY_SIGNED",
  "FULLY_SIGNED",
  "NEEDS_RECONCILIATION",
];

export type Actor = { id: string | null; email: string | null };

export type GenerateCaseDocumentInput = {
  template: ContractTemplate;
  name: string;
  clientId: string | null;
  parties: ContractParties;
  terms: CommercialTerms;
  /** Valores das variáveis NÃO mapeadas (rawName → valor). */
  freeValues: Record<string, string>;
  /** Continuação de um dossiê existente (entrada do formulário ou nova versão). */
  caseId?: string | null;
  /** Escolhas MANUAIS de cláusulas para este documento (Etapa 4). Não alteram o modelo. */
  clauseChoices?: Record<string, boolean>;
  actor: Actor;
  reason?: string | null;
  calendar?: BusinessCalendar;
  /**
   * Etapa 6 — concorrência: a versão que a pessoa (ou o pedido do chat) tinha
   * aberta. Se outra versão virou a atual nesse meio-tempo → CONFLICT (409),
   * nada é aplicado sobre versão diferente.
   */
  expectedCurrentVersionId?: string | null;
  /**
   * Rascunho da preparação ("Dados e modelo", 04/11/2026) que a tela usou: consumido NA MESMA transação da versão,
   * com a revisão conferida. Outra aba salvou depois (revisão diferente) → nada é gravado.
   */
  preparationDraft?: { scope: import("@/lib/contracts/preparation-draft").DraftScope; expectedRevision: number };
  /** Pré-condições da edição direta, revalidadas sob a trava do dossiê. */
  directEditBase?: { pdfHash: string; docxHash: string };
  /** Edições de texto por parágrafo. Sem informar, herda as da versão atual do dossiê. */
  textOverrides?: TextOverride[];
  /** GENERATED | CHAT_EDIT | PROPOSAL | RESTORE | TEMPLATE_UPGRADE */
  origin?: string;
  /**
   * Etapa 7 (correção da 6): versão EXATA do modelo a usar — a restauração fiel
   * usa a versão original, nunca troca em silêncio pela publicada hoje.
   */
  templateVersionId?: string;
  /**
   * Preparação simplificada (R2, 04/11/2026): versão PUBLICADA que a tela conferiu. Se outra foi publicada (antes ou
   * durante a geração), nada é gravado. Restauração/edição/chat internos não mandam e seguem como antes.
   */
  expectedTemplateVersionId?: string | null;
  /**
   * Preparação simplificada (R2): vínculo de cliente do dossiê que a tela VIU (null = sem vínculo). Outra aba/pessoa
   * vinculou outro cliente → nada é gravado (a ficha antiga não é aplicada ao cliente novo). Não mandar = como antes.
   */
  expectedCaseClientId?: string | null;
  /**
   * Restauração fiel: o texto do DOCX gerado precisa ser igual, parágrafo a
   * parágrafo, ao desta versão. Diferente → nada é gravado.
   */
  fidelityToVersionId?: string;
  /**
   * Escopo, exclusões, dependências, verba e exceções da ficha. Sem informar,
   * uma nova versão do mesmo dossiê HERDA os da ficha anterior (antes eram
   * perdidos na regeneração).
   */
  termsExtras?: TermsExtras;
};

export type TermsExtras = {
  scope?: string[];
  exclusions?: string[];
  dependencies?: string[];
  mediaBudgetNote?: string | null;
  negotiatedExceptions?: string[];
  notes?: string | null;
};

export type GenerateCaseDocumentResult =
  | { ok: true; id: string; caseId: string; versionNumber: number; versionId: string; findings: GenerationFinding[] }
  | { ok: false; error: string; blocking?: string[]; code?: "CONFLICT"; currentVersionId?: string | null };

function sha256(buf: Buffer | string): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/** Campos da ficha cuja mudança entre revisões vira evidência explícita. */
const TRACKED_TERMS: (keyof CommercialTerms)[] = [
  "modality",
  "totalCents",
  "monthlyCents",
  "installmentCount",
  "upfrontPayment",
  "signatureDate",
  "startDate",
  "durationValue",
  "durationUnit",
  "endDate",
  "dueDay",
  "businessDayRule",
  "renewalPolicy",
  "renewalNoticeDays",
];

class GenerationLocked extends Error {}
class TemplateVersionChanged extends Error {}
class CaseClientChanged extends Error {}
const MODELO_MUDOU = "O modelo ganhou uma versão publicada nova depois que esta tela abriu. Nenhuma versão do contrato foi gravada: recarregue e confira antes de gerar.";

class VersionConflict extends Error {
  constructor(public currentVersionId: string | null) {
    super("VERSION_CONFLICT");
  }
}

export function generateErrorFor(templateStatus: string): string | null {
  if (templateStatus === "ACTIVE") return null;
  return templateStatus === "DRAFT"
    ? "Este modelo está em rascunho — publique uma versão dele (Modelos de contrato → o modelo → Versões) antes de gerar contratos."
    : "Este modelo está arquivado — não gera novos contratos.";
}

export async function generateCaseDocument(
  input: GenerateCaseDocumentInput
): Promise<GenerateCaseDocumentResult> {
  // Restauração fiel de um contrato já existente pode usar modelo arquivado (a versão fica fixada).
  const templateError = input.templateVersionId ? null : generateErrorFor(input.template.status);
  if (templateError) return { ok: false, error: templateError };
  // Dono do ESCOPO atual (sessão/runWithOwner) — gravado explicitamente em
  // todo registro do dossiê; o banco confere filho × dossiê pela FK composta.
  const ownerId = await resolveOwnerId();
  if (!ownerId) return { ok: false, error: "Sessão sem dono — operação recusada." };

  // Etapa 4: o documento usa a versão PUBLICADA do modelo, fixada na versão —
  // ou, na restauração fiel, a versão EXATA pedida (Etapa 7).
  const templateVersion = input.templateVersionId
    ? await prisma.contractTemplateVersion.findFirst({ where: { id: input.templateVersionId, templateId: input.template.id } })
    : await publishedVersion(input.template);
  if (!templateVersion) return { ok: false, error: input.templateVersionId ? "A versão do modelo usada no original não existe mais: restauração fiel impossível." : "Este modelo não tem versão publicada." };
  if (input.templateVersionId && templateVersion.status === "DRAFT") return { ok: false, error: "A versão do modelo pedida é rascunho: não gera contrato." };
  const conferirModelo = !input.templateVersionId && input.expectedTemplateVersionId != null;
  if (conferirModelo && templateVersion.id !== input.expectedTemplateVersionId) return { ok: false, code: "CONFLICT", error: MODELO_MUDOU };
  const variables = (templateVersion.variables as unknown as TemplateVariable[]) ?? [];
  const composed = composeContract(
    variables,
    input.parties,
    input.terms,
    input.freeValues,
    input.calendar ?? DEFAULT_BUSINESS_CALENDAR
  );
  const typed = variables
    .filter((v) => !isDerivedVariable(v))
    .map((v) => validateVariableValue(v, composed.values[v.rawName] ?? ""))
    .filter((m): m is string => !!m);
  // Restauração FIEL de uma versão histórica reproduz o que já existia (inclusive o foro digitado antes de o
  // modelo ter texto fixo); qualquer outra geração exige o modelo configurado.
  const blockingAll = [
    ...composed.issues.filter((i) => i.severity === "BLOCKER" && !(input.fidelityToVersionId && i.code === "TEMPLATE_FIXED_TEXT_PENDING")).map((i) => i.message),
    ...typed,
  ];
  if (blockingAll.length > 0) {
    return {
      ok: false,
      error: `Corrija antes de gerar: ${blockingAll.join(" ")}`,
      blocking: blockingAll,
    };
  }

  // Dossiê existente: carregado ESCOPADO antes de qualquer arquivo.
  const existing = input.caseId
    ? await prisma.contractCase.findFirst({ where: { id: input.caseId } })
    : null;
  if (input.caseId && !existing) return { ok: false, error: "Dossiê do contrato não encontrado." };
  if (existing && LOCKED_SIGNATURE.includes(existing.signatureState)) {
    return {
      ok: false,
      error:
        "Este contrato já foi enviado ou consta como assinado — uma alteração exige decidir cancelar/reemitir ou fazer aditivo.",
    };
  }

  const vigente = existing
    ? await prisma.contractDocumentVersion.findFirst({ where: { caseId: existing.id, status: { not: "SUPERSEDED" } }, select: { id: true, textOverrides: true } })
    : null;
  if (input.expectedCurrentVersionId !== undefined && (vigente?.id ?? null) !== input.expectedCurrentVersionId) {
    return { ok: false, code: "CONFLICT", currentVersionId: vigente?.id ?? null, error: "Outra versão passou a ser a atual. Atualize o contexto antes de alterar." };
  }
  const textOverrides = input.textOverrides ?? ((vigente?.textOverrides as unknown as TextOverride[] | null) ?? []);

  let original: Buffer;
  try {
    original = await getFile(templateVersion.filePath);
  } catch {
    return { ok: false, error: `O arquivo da versão ${templateVersion.version} do modelo não está no armazenamento: ${input.templateVersionId ? "restauração fiel impossível" : "geração impossível"}.` };
  }
  if (sha256(original) !== templateVersion.fileHash && templateVersion.origin !== "LEGACY_BACKFILL") {
    return { ok: false, error: "O arquivo do modelo não confere com o hash da versão publicada." };
  }
  const prepared = await prepareDocument({
    original,
    templateBlocks: (templateVersion.blocks as unknown as ClauseBlock[]) ?? [],
    values: composed.values,
    terms: input.terms,
    clauseChoices: input.clauseChoices ?? {},
    acknowledged: (templateVersion.acknowledgedStatics as unknown as string[]) ?? [],
    parties: input.parties,
    caseId: input.caseId ?? null,
    clientId: input.clientId,
    textOverrides,
    // Fluxo "modelo aprovado" (26/10/2026): o texto fixo da versão preenche {{…}} (composeContract), mas um
    // ajuste literal pedido expressamente ao contrato gerado (chat/proposta) ou a retirada de cláusula não é
    // vetado aqui — o modelo de origem nunca muda e a versão anterior fica preservada.
    fixedTexts: [],
  });
  if (!prepared.ok) return { ok: false, error: `Corrija antes de gerar: ${prepared.blocking.join(" ")}`, blocking: prepared.blocking };
  const filled = prepared.docx;
  if (input.fidelityToVersionId) {
    // Restauração fiel: o texto reproduzido tem de ser o do original, parágrafo a parágrafo.
    const alvo = await prisma.contractDocumentVersion.findFirst({ where: { id: input.fidelityToVersionId }, select: { docxPath: true, docxHash: true } });
    let origTexto: string | null = null;
    try {
      if (alvo?.docxPath) {
        const buf = await getFile(alvo.docxPath);
        if (sha256(buf) === alvo.docxHash) origTexto = JSON.stringify(partTexts(openDocx(buf)));
      }
    } catch {
      origTexto = null;
    }
    if (origTexto === null) return { ok: false, error: "O DOCX da versão a restaurar não está íntegro no armazenamento: restauração fiel impossível." };
    if (JSON.stringify(partTexts(openDocx(filled))) !== origTexto) {
      return { ok: false, error: "A regeneração não reproduziu exatamente o texto da versão original (modelo, ficha ou edições divergem): restauração fiel bloqueada. Nada foi gravado." };
    }
  }
  const fileName = `${safeFileName(input.name) || "contrato"}.docx`;
  const generatedFilePath = `generated-contracts/${crypto.randomUUID()}/${fileName}`;
  await putFile(generatedFilePath, filled, DOCX_MIME);

  const t = input.terms;
  const p = input.parties;
  try {
    const resultado = await prisma.$transaction(async (tx) => {
      // Etapa 6: uma mudança de versão por vez no dossiê (edição, restauração, aprovação).
      if (existing) await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${existing.id} AND "ownerId" = ${ownerId} FOR UPDATE`;
      if (conferirModelo) {
        // A publicação arquiva a versão anterior com UPDATE na mesma linha: segurar FOR SHARE aqui faz a publicação
        // em curso terminar antes (e então vemos ARQUIVADA) ou esperar esta geração (que usou a que ainda vale).
        const [vigente] = await tx.$queryRaw<{ status: string }[]>`SELECT "status" FROM "ContractTemplateVersion" WHERE "id" = ${templateVersion.id} AND "templateId" = ${input.template.id} AND "ownerId" = ${ownerId} FOR SHARE`;
        if (vigente?.status !== "PUBLISHED") throw new TemplateVersionChanged();
      }
      if (existing && input.expectedCaseClientId !== undefined) {
        const vinculo = await tx.contractCase.findFirst({ where: { id: existing.id }, select: { clientId: true } });
        if ((vinculo?.clientId ?? null) !== (input.expectedCaseClientId ?? null)) throw new CaseClientChanged();
      }
      if (existing) {
        // A assinatura pode ter começado enquanto o DOCX era preparado fora da transação.
        const estadoAgora = await tx.contractCase.findFirst({ where: { id: existing.id }, select: { signatureState: true } });
        if (!estadoAgora || LOCKED_SIGNATURE.includes(estadoAgora.signatureState) || (input.directEditBase && estadoAgora.signatureState !== "NOT_SENT")) throw new GenerationLocked();
        if (input.directEditBase) {
          const baseAgora = await tx.contractDocumentVersion.findFirst({ where: { id: input.expectedCurrentVersionId! }, select: { status: true, pdfHash: true, docxHash: true } });
          if (!baseAgora || baseAgora.status === "SIGNED" || baseAgora.pdfHash !== input.directEditBase.pdfHash || baseAgora.docxHash !== input.directEditBase.docxHash) throw new VersionConflict(null);
        }
        if (input.expectedCurrentVersionId !== undefined) {
          const agora = await tx.contractDocumentVersion.findFirst({ where: { caseId: existing.id, status: { not: "SUPERSEDED" } }, select: { id: true } });
          if ((agora?.id ?? null) !== input.expectedCurrentVersionId) throw new VersionConflict(agora?.id ?? null);
        }
      }
      const kase =
        existing ??
        (await tx.contractCase.create({
          data: {
            ownerId,
            title: input.name,
            clientId: input.clientId,
            origin: "INTERNAL",
            modality: t.modality,
            templateId: input.template.id,
            responsibleUserId: input.actor.id,
          },
        }));

      if (input.preparationDraft) {
        const { consumeDraftInTx } = await import("@/lib/contracts/preparation-draft");
        await consumeDraftInTx(tx as any, ownerId, input.preparationDraft.scope, input.preparationDraft.expectedRevision, kase.id);
      }
      const partiesRevision = kase.partiesRevision + 1;
      const termsRevision = kase.termsRevision + 1;
      const versionNumber = kase.currentVersionNumber + 1;

      const party = await tx.contractPartySnapshot.create({
        data: { ownerId, ...snapshotData(kase.id, partiesRevision, p, input.actor.id) },
      });

      const previousTerms = await tx.contractCommercialTerms.findFirst({
        where: { caseId: kase.id },
        orderBy: { revision: "desc" },
        include: { schedule: { orderBy: { sequence: "asc" } } },
      });

      const herdado = previousTerms
        ? { scope: previousTerms.scope, exclusions: previousTerms.exclusions, dependencies: previousTerms.dependencies, mediaBudgetNote: previousTerms.mediaBudgetNote, negotiatedExceptions: previousTerms.negotiatedExceptions, notes: previousTerms.notes }
        : {};
      const extras = { ...herdado, ...(input.termsExtras ?? {}) } as Record<string, unknown>;
      const terms = await tx.contractCommercialTerms.create({
        data: {
          ownerId,
          caseId: kase.id,
          revision: termsRevision,
          ...(extras.scope !== undefined ? { scope: extras.scope as Prisma.InputJsonValue } : {}),
          ...(extras.exclusions !== undefined ? { exclusions: extras.exclusions as Prisma.InputJsonValue } : {}),
          ...(extras.dependencies !== undefined ? { dependencies: extras.dependencies as Prisma.InputJsonValue } : {}),
          ...(extras.negotiatedExceptions !== undefined ? { negotiatedExceptions: extras.negotiatedExceptions as Prisma.InputJsonValue } : {}),
          ...(extras.mediaBudgetNote !== undefined ? { mediaBudgetNote: (extras.mediaBudgetNote as string | null) ?? null } : {}),
          ...(extras.notes !== undefined ? { notes: (extras.notes as string | null) ?? null } : {}),
          modality: t.modality,
          totalCents: t.totalCents,
          monthlyCents: t.monthlyCents,
          installmentCount: t.installmentCount,
          upfrontPayment: t.upfrontPayment,
          signatureDate: t.signatureDate ? dateKeyToDate(t.signatureDate) : null,
          startDate: dateKeyToDate(t.startDate),
          durationValue: t.durationValue,
          durationUnit: t.durationUnit,
          endDate: dateKeyToDate(t.endDate),
          dueDay: t.dueDay,
          businessDayRule: t.businessDayRule,
          holidayCalendar: [...(input.calendar ?? DEFAULT_BUSINESS_CALENDAR).holidays],
          renewalPolicy: t.renewalPolicy,
          renewalNoticeDays: t.renewalNoticeDays,
          paymentMethods: t.paymentMethods,
          validationIssues: composed.issues as unknown as Prisma.InputJsonValue,
          createdById: input.actor.id,
          reason: input.reason ?? null,
        },
      });
      await tx.contractPaymentScheduleItem.createMany({
        data: t.schedule.map((s) => ({
          ownerId,
          termsId: terms.id,
          sequence: s.sequence,
          amountCents: s.amountCents,
          originalDueDate: dateKeyToDate(s.originalDueDate),
          adjustedDueDate: dateKeyToDate(s.adjustedDueDate),
          servicePeriodStart: s.servicePeriodStart ? dateKeyToDate(s.servicePeriodStart) : null,
          servicePeriodEnd: s.servicePeriodEnd ? dateKeyToDate(s.servicePeriodEnd) : null,
        })),
      });

      // Mudança explícita de valor entre revisões fica registrada como decisão.
      if (previousTerms) {
        const before = termsFromRows(previousTerms, previousTerms.schedule);
        const source = await tx.contractSource.create({
          data: {
            ownerId,
            caseId: kase.id,
            type: "USER_DECISION",
            label: `Ficha comercial — revisão ${termsRevision}`,
            payload: { reason: input.reason ?? null },
            createdById: input.actor.id,
          },
        });
        const changes = TRACKED_TERMS.filter((k) => JSON.stringify(before[k]) !== JSON.stringify(t[k]));
        if (changes.length > 0) {
          await tx.contractFieldEvidence.createMany({
            data: changes.map((k) => ({
              ownerId,
              caseId: kase.id,
              sourceId: source.id,
              fieldPath: `terms.${k}`,
              previousValue: before[k] == null ? null : String(before[k]),
              value: t[k] == null ? null : String(t[k]),
              decision: "OVERRIDDEN",
              decidedById: input.actor.id,
              decidedAt: new Date(),
              note: input.reason ?? null,
            })),
          });
        }
      }

      const previous = await tx.contractDocumentVersion.findFirst({
        where: { caseId: kase.id, status: { not: "SUPERSEDED" } },
      });
      if (previous) {
        await tx.contractDocumentVersion.update({
          where: { id: previous.id },
          data: { status: "SUPERSEDED", supersededAt: new Date() },
        });
      }

      const firstDue = t.schedule[0]?.originalDueDate ?? null;
      const generated = await tx.generatedContract.create({
        data: {
          templateId: input.template.id,
          clientId: input.clientId,
          name: input.name,
          // Metadados da FICHA (antes: do modelo, desconectados do texto).
          commercialType: t.modality,
          amount: centsToDecimal(t.totalCents),
          startDate: dateKeyToDate(t.startDate),
          dueDay: t.dueDay ?? (firstDue ? +firstDue.slice(8, 10) : null),
          filledVariables: composed.values,
          generatedFileName: fileName,
          generatedFilePath,
          formLinkId: kase.formLinkId ?? null,
        },
      });

      const version = await tx.contractDocumentVersion.create({
        data: {
          ownerId,
          caseId: kase.id,
          versionNumber,
          termsId: terms.id,
          clientPartyId: party.id,
          templateId: input.template.id,
          templateFileHash: templateVersion.fileHash,
          templateVersionId: templateVersion.id,
          clausePlan: prepared.plan as unknown as Prisma.InputJsonValue,
          generationFindings: prepared.findings as unknown as Prisma.InputJsonValue,
          filledVariables: composed.values,
          textOverrides: textOverrides.length ? (textOverrides as unknown as Prisma.InputJsonValue) : undefined,
          origin: input.origin ?? "GENERATED",
          docxPath: generatedFilePath,
          docxHash: sha256(filled),
          generatedContractId: generated.id,
          previousVersionId: previous?.id ?? null,
          authorId: input.actor.id,
          reason: input.reason ?? (previous ? "Nova versão" : "Primeira versão"),
        },
      });

      // Nova versão revoga a aprovação anterior (Etapa 6), na mesma transação.
      const { revokeApprovals } = await import("@/lib/contract-review/approval");
      await revokeApprovals(tx as any, kase.id, "NEW_VERSION", input.actor.email ?? "sistema");

      // Fato para a automação (Etapa 2), na MESMA transação da versão: a agenda
      // só enfileira a revisão se a automação estiver ligada para o workspace.
      await tx.contractIntegrationOutbox.create({
        data: {
          ownerId,
          eventType: "contract.version_created",
          caseId: kase.id,
          versionId: version.id,
          dedupeKey: `version_created:${version.id}`,
          payload: { versionNumber },
        },
      });

      await tx.contractCase.update({
        where: { id: kase.id },
        data: {
          clientId: input.clientId,
          modality: t.modality,
          templateId: input.template.id,
          documentState: "DRAFT",
          currentVersionNumber: versionNumber,
          termsRevision,
          partiesRevision,
        },
      });

      const ctx = {
        origin: "UI" as const,
        actorId: input.actor.id,
        actorEmail: input.actor.email,
        correlationId: kase.id,
      };
      if (!existing) await auditEvent(tx, "ContractCase", kase.id, "CREATE", { ...ctx, reason: "Dossiê criado" });
      await auditEvent(tx, "ContractDocumentVersion", version.id, "CREATE", {
        ...ctx,
        reason: `Versão ${versionNumber}${previous ? ` substitui a ${previous.versionNumber}` : ""}`,
      });

      // Renderização DOCX→PDF pelo worker privado (Etapa 4), na fila da Etapa 2.
      await enqueueRenderIfConfigured(tx as any, { ownerId, caseId: kase.id, versionId: version.id });

      return { ok: true as const, id: generated.id, caseId: kase.id, versionNumber, versionId: version.id, findings: prepared.findings };
    }, {
      // A geração grava um agregado inteiro (partes, ficha, parcelas, versão,
      // auditoria e fila). O limite padrão de 5 s expirou na homologação
      // remota antes do commit. Mantém atomicidade e um teto explícito;
      // arquivos e chamadas externas continuam fora desta transação.
      timeout: 30_000,
    });
    // Regras determinísticas da Etapa 5 já sobre o DOCX (o PDF chega depois e roda de novo).
    // Falha aqui nunca desfaz a versão: a tela oferece rodar de novo.
    const { runDeterministicReviewSafe } = await import("@/lib/contract-review/runs");
    await runDeterministicReviewSafe(resultado.versionId, { id: input.actor.id, label: input.actor.email ?? "sistema", origin: "UI" });
    return resultado;
  } catch (e) {
    await removeFile(generatedFilePath).catch(() => undefined);
    if (e instanceof TemplateVersionChanged) return { ok: false, code: "CONFLICT", error: MODELO_MUDOU };
    if (e instanceof CaseClientChanged) return { ok: false, code: "CONFLICT", error: "Este contrato foi vinculado a outro cliente em outra aba ou por outra pessoa depois que esta tela abriu. Nenhuma versão foi gravada: recarregue e confira a ficha antes de gerar." };
    if (e instanceof GenerationLocked) return { ok: false, code: "CONFLICT", error: "Este contrato entrou no fluxo de assinatura durante o ajuste. Nenhuma nova versão foi gravada." };
    if ((e as Error)?.message === "PREPARATION_DRAFT_CONFLICT") {
      return { ok: false, code: "CONFLICT", error: "O rascunho desta preparação mudou em outra aba (ou já foi usado). Nenhuma versão foi gravada: recarregue e confira antes de gerar." };
    }
    if (e instanceof VersionConflict) {
      return { ok: false, code: "CONFLICT", currentVersionId: e.currentVersionId, error: "Outra versão passou a ser a atual. Atualize o contexto antes de alterar." };
    }
    throw e;
  }
}

export function snapshotData(caseId: string, revision: number, p: ContractParties, actorId: string | null) {
  const doc = p.company.documentNumber || null;
  return {
    caseId,
    role: "CLIENT" as const,
    revision,
    tradeName: p.company.tradeName || null,
    legalName: p.company.legalName || null,
    documentType: doc ? documentTypeOf(doc) : null,
    documentNumber: doc,
    email: p.company.email || null,
    phone: p.company.phone || null,
    address: p.company.address || null,
    postalCode: p.company.postalCode || null,
    city: p.company.city || null,
    state: p.company.state || null,
    segment: p.company.segment || null,
    representativeName: p.representative.name || null,
    representativeCpf: p.representative.cpf || null,
    representativeEmail: p.representative.email || null,
    representativePhone: p.representative.phone || null,
    representativeRole: p.representative.role || null,
    createdById: actorId,
  };
}

// ---------------------------------------------------------------------------
// Leitura: linhas do banco → tipos de domínio
// ---------------------------------------------------------------------------

export function partiesFromSnapshot(s: ContractPartySnapshot): ContractParties {
  return {
    company: {
      tradeName: s.tradeName ?? "",
      legalName: s.legalName ?? "",
      documentNumber: s.documentNumber ?? "",
      email: s.email ?? "",
      phone: s.phone ?? "",
      address: s.address ?? "",
      postalCode: s.postalCode ?? "",
      city: s.city ?? "",
      state: s.state ?? "",
      segment: s.segment ?? "",
    },
    representative: {
      name: s.representativeName ?? "",
      cpf: s.representativeCpf ?? "",
      email: s.representativeEmail ?? "",
      phone: s.representativePhone ?? "",
      role: s.representativeRole ?? "",
    },
  };
}

export function termsFromRows(t: ContractCommercialTerms, schedule: ContractPaymentScheduleItem[]): CommercialTerms {
  const k = (d: Date | null) => (d ? dateToDateKey(d) : null);
  return {
    modality: t.modality,
    totalCents: t.totalCents,
    monthlyCents: t.monthlyCents,
    installmentCount: t.installmentCount,
    upfrontPayment: t.upfrontPayment,
    signatureDate: k(t.signatureDate),
    startDate: dateToDateKey(t.startDate),
    durationValue: t.durationValue,
    durationUnit: t.durationUnit,
    endDate: dateToDateKey(t.endDate),
    dueDay: t.dueDay,
    businessDayRule: t.businessDayRule,
    renewalPolicy: t.renewalPolicy,
    renewalNoticeDays: t.renewalNoticeDays,
    paymentMethods: t.paymentMethods,
    schedule: [...schedule]
      .sort((a, b) => a.sequence - b.sequence)
      .map((s) => ({
        sequence: s.sequence,
        amountCents: s.amountCents,
        originalDueDate: dateToDateKey(s.originalDueDate),
        adjustedDueDate: dateToDateKey(s.adjustedDueDate),
        servicePeriodStart: k(s.servicePeriodStart),
        servicePeriodEnd: k(s.servicePeriodEnd),
      })),
  };
}

// ---------------------------------------------------------------------------
// Entrada pelo formulário público: dossiê em INTAKE, sem gerar documento
// ---------------------------------------------------------------------------

export type FormIntakeInput = {
  formLinkId: string;
  clientId: string | null;
  template: ContractTemplate;
  /** Respostas (rawName → valor), JÁ filtradas às variáveis do modelo. */
  answers: Record<string, string>;
  client: PartySourceClient | null;
};

export type FormIntakeResult =
  | { ok: true; caseId: string; duplicate: boolean }
  | { ok: false; error: string };

/**
 * Resposta do formulário público vira ENTRADA do dossiê: partes (empresa e
 * representante) + a resposta original preservada + evidência por campo.
 * Condições comerciais NÃO são aceitas aqui (C19) — a equipe completa a
 * ficha comercial e gera o documento pelo wizard interno.
 */
export async function createCaseFromFormSubmission(input: FormIntakeInput): Promise<FormIntakeResult> {
  const ownerId = await resolveOwnerId();
  if (!ownerId) return { ok: false, error: "Link sem dono — operação recusada." };
  const variables = (input.template.variables as unknown as TemplateVariable[]) ?? [];
  const byRaw = new Map(variables.map((v) => [v.rawName, v]));
  const commercial = Object.keys(input.answers).filter((k) => {
    const v = byRaw.get(k);
    return !v || isCommercialVariable(v);
  });
  if (commercial.length > 0) {
    return { ok: false, error: "O formulário não aceita condições comerciais (preço, prazo, datas ou escopo)." };
  }

  const canonical = JSON.stringify(Object.keys(input.answers).sort().map((k) => [k, input.answers[k]]));
  const contentHash = sha256(`${input.template.id}\n${canonical}`);
  const dup = await prisma.contractSource.findFirst({
    where: { type: "FORM", externalRef: input.formLinkId, contentHash },
    select: { caseId: true },
  });
  if (dup) return { ok: true, caseId: dup.caseId, duplicate: true };

  const fromClient = input.client ? partiesFromClient(input.client) : emptyParties();
  const parties = partiesFromClient(input.client);
  const evidences: { fieldPath: string; value: string; previousValue: string | null; location: string; conflict: boolean }[] = [];
  for (const [raw, value] of Object.entries(input.answers)) {
    const v = byRaw.get(raw)!;
    const field = effectiveField(v);
    const fam = fieldFamily(field);
    if (!field || (fam !== "company" && fam !== "representative")) continue;
    if (!value.trim()) continue;
    const before = partyFieldValue(field, fromClient) ?? "";
    applyPartyField(parties, field, value);
    const after = partyFieldValue(field, parties) ?? "";
    evidences.push({
      fieldPath: field,
      value: after,
      previousValue: before || null,
      location: `Pergunta "${v.label}" (${v.originalToken})`,
      conflict: !!before && before !== after,
    });
  }

  const respondent = parties.company.tradeName || parties.company.legalName || "formulário";
  return prisma.$transaction(async (tx) => {
    const kase = await tx.contractCase.create({
      data: {
        ownerId,
        title: `${input.template.name} — ${respondent}`,
        clientId: input.clientId,
        origin: "FORM",
        documentState: "INTAKE",
        templateId: input.template.id,
        formLinkId: input.formLinkId,
        partiesRevision: 1,
      },
    });
    await tx.contractPartySnapshot.create({
      data: { ownerId, ...snapshotData(kase.id, 1, parties, null) },
    });
    const source = await tx.contractSource.create({
      data: {
        ownerId,
        caseId: kase.id,
        type: "FORM",
        label: `Formulário público — ${input.template.name}`,
        externalRef: input.formLinkId,
        contentHash,
        payload: { answers: input.answers },
      },
    });
    await tx.contractIntegrationOutbox.create({
      data: {
        ownerId,
        eventType: "contract.intake_received",
        caseId: kase.id,
        dedupeKey: `intake_received:${source.id}`,
        payload: { sourceId: source.id },
      },
    });
    if (evidences.length > 0) {
      await tx.contractFieldEvidence.createMany({
        data: evidences.map((e) => ({ ...e, ownerId, caseId: kase.id, sourceId: source.id })),
      });
    }
    await auditEvent(tx, "ContractCase", kase.id, "CREATE", {
      origin: "API",
      reason: "Entrada pelo formulário público",
      actorEmail: "sistema:formulario-publico",
      correlationId: kase.id,
    });
    return { ok: true as const, caseId: kase.id, duplicate: false };
  });
}
