import { createHash, randomUUID } from "crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { getFile as getStoredFile, putFile } from "@/lib/storage";
import { enqueueTasks } from "@/lib/contract-automation/engine";
import { activeContent, openDocx, DocxSafetyError } from "@/lib/docx/ooxml";
import { findResidualData, findUnfilledPlaceholders } from "@/lib/docx/checks";
import { otherIdentities } from "@/lib/contracts/document-builder";
import { partiesFromSnapshot } from "@/lib/services/contract-generation";
import { DOCX_MIME, downloadContent, exportFile, getFile as getDriveFile, GOOGLE_DOC_MIME } from "@/lib/google/drive";
import { enqueueRenderIfConfigured } from "@/lib/contract-render/finance";
import { archiveBusinessKey, archivePreview, createVersionArtifact, permissionBlockers, permissionsHash } from "./drive";
import { googleMessage } from "./forms";
import { contractDriveArchiveEnabled, driveDisabled } from "./drive-policy";

/**
 * DOCUMENTOS DA VERSÃO NO DRIVE (Etapa 4).
 *
 *  · arquivar: DOCX da versão + PDF renderizado, na pasta do cliente,
 *    depois de mostrar as permissões (inclusive herdadas) — infraestrutura da
 *    Etapa 3 (ID pré-alocado, conferência de md5, nada público);
 *  · cópia editável Google Docs: conversão identificada como tal e marcada
 *    para CONFERÊNCIA VISUAL humana — layout idêntico não é prometido;
 *  · alteração feita no Drive (Docs/DOCX): vira NOVA VERSÃO CANDIDATA, com as
 *    mesmas partes/termos e as conferências de geração. Versão assinada nunca
 *    é tocada; o PDF congelado continua identificado pelo hash registrado.
 */

type Actor = { userId: string; email: string };
const SHA = (b: Buffer) => createHash("sha256").update(b).digest("hex");

/** Pasta de destino e permissões efetivas para arquivar a versão. */
export async function versionArchivePreview(versionId: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, include: { case: { select: { clientId: true } } } });
  if (!v) return { ok: false as const, error: "Versão não encontrada." };
  if (!v.case.clientId) return { ok: false as const, error: "Associe o dossiê a um cliente antes de arquivar." };
  const docx = await createVersionArtifact(versionId, "DRAFT", actor);
  if (!docx.ok) return docx;
  return archivePreview(docx.artifactId);
}

/** Arquiva DOCX e PDF (se renderizado) da versão. `ackHash` = permissões que a pessoa viu. */
export async function archiveVersionDocuments(versionId: string, ackHash: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const p = await versionArchivePreview(versionId, actor);
  if (!p.ok) return p;
  if (p.blockers.length) return { ok: false as const, error: "A pasta está aberta a qualquer pessoa com o link — nada será gravado nela." };
  if (p.ackHash !== ackHash) return { ok: false as const, error: "As permissões da pasta mudaram desde a prévia — confira de novo." };
  const arts = await prisma.contractArtifact.findMany({
    where: { versionId, format: { in: ["DOCX", "PDF"] }, visibility: "CLIENT_FOLDER", archiveState: { in: ["NOT_REQUESTED", "ERROR"] } },
  });
  const tasks: string[] = [];
  for (const a of arts) {
    const r = await prisma.contractArtifact.updateMany({
      where: { id: a.id, archiveState: { in: ["NOT_REQUESTED", "ERROR"] } },
      data: { archiveState: "PENDING", driveFolderId: p.folderId, permissionsAckHash: ackHash, archiveRequestedById: actor.userId, lastErrorCode: null },
    });
    if (r.count !== 1) continue;
    await enqueueTasks(prisma, [{ ownerId: a.ownerId, channel: "OPERATION", kind: "drive_archive_artifact", caseId: a.caseId, versionId: a.versionId, businessKey: archiveBusinessKey(a.id) }]);
    const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "drive_archive_artifact", businessKey: archiveBusinessKey(a.id) }, select: { id: true } });
    if (t) tasks.push(t.id);
  }
  return { ok: true as const, taskIds: tasks };
}

/** Prepara a cópia editável Google Docs (conversão do DOCX desta versão). */
export async function requestGoogleDocsCopy(versionId: string, ackHash: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const p = await versionArchivePreview(versionId, actor);
  if (!p.ok) return p;
  if (p.blockers.length) return { ok: false as const, error: "A pasta está aberta a qualquer pessoa com o link." };
  if (p.ackHash !== ackHash) return { ok: false as const, error: "As permissões da pasta mudaram desde a prévia — confira de novo." };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId } });
  if (!v?.docxPath || !v.docxHash) return { ok: false as const, error: "Versão sem DOCX." };
  if (v.status === "SIGNED") return { ok: false as const, error: "Versão assinada não ganha cópia editável." };
  const ja = await prisma.contractArtifact.findFirst({ where: { versionId, format: "GOOGLE_DOC" } });
  if (ja) return { ok: false as const, error: "Esta versão já tem cópia Google Docs." };
  const buf = await getStoredFile(v.docxPath);
  if (SHA(buf) !== v.docxHash) return { ok: false as const, error: "O DOCX guardado não confere com o hash da versão." };
  // Cópia privada própria (fonte da conversão) — o artefato DOCX original não é reutilizado.
  const storagePath = `contract-render/${v.ownerId}/${v.id}/gdoc-${randomUUID()}.docx`;
  await putFile(storagePath, buf, DOCX_MIME);
  const kase = await prisma.contractCase.findFirst({ where: { id: v.caseId }, select: { clientId: true } });
  const a = await prisma.contractArtifact.create({
    data: {
      ownerId: v.ownerId, caseId: v.caseId, versionId: v.id, clientId: kase?.clientId ?? null, role: "DRAFT", format: "GOOGLE_DOC",
      fileName: `CONTRATO - v${String(v.versionNumber).padStart(3, "0")} (Google Docs)`, mimeType: GOOGLE_DOC_MIME, sizeBytes: buf.length, sha256: SHA(buf),
      storagePath, archiveState: "PENDING", driveFolderId: p.folderId, permissionsAckHash: ackHash, archiveRequestedById: actor.userId,
      provenance: { source: "google_docs_conversion", fromDocxSha256: v.docxHash, note: "Conversão do Google: layout pode mudar — conferir visualmente." } as Prisma.InputJsonValue,
    },
  });
  await enqueueTasks(prisma, [{ ownerId: v.ownerId, channel: "OPERATION", kind: "drive_archive_artifact", caseId: v.caseId, versionId: v.id, businessKey: archiveBusinessKey(a.id) }]);
  const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "drive_archive_artifact", businessKey: archiveBusinessKey(a.id) }, select: { id: true } });
  return { ok: true as const, artifactId: a.id, taskId: t?.id ?? null };
}

/** Conferência visual da cópia Google Docs (humana). */
export async function recordVisualCheck(artifactId: string, result: "CONFIRMED" | "REJECTED", actor: Actor) {
  const a = await prisma.contractArtifact.findFirst({ where: { id: artifactId, format: "GOOGLE_DOC" } });
  if (!a) return { ok: false as const, error: "Cópia Google Docs não encontrada." };
  if (a.archiveState !== "SYNCED") return { ok: false as const, error: "A cópia ainda não foi criada no Drive." };
  await prisma.contractArtifact.update({ where: { id: a.id }, data: { visualCheckState: result, visualCheckedById: actor.userId, visualCheckedAt: new Date() } });
  await auditUpdate(prisma as any, "ContractArtifact", a.id, { visualCheckState: a.visualCheckState }, { visualCheckState: result }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "Conferência visual da conversão Google Docs" });
  return { ok: true as const };
}

/**
 * Houve alteração no Drive desde o arquivamento? PDF não é comparado como
 * "editável": o PDF congelado vale pelo hash registrado no Finance.
 */
export async function checkExternalChange(artifactId: string) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const a = await prisma.contractArtifact.findFirst({ where: { id: artifactId } });
  if (!a?.driveFileId) return { ok: false as const, error: "Arquivo não está no Drive." };
  if (a.format === "PDF") return { ok: true as const, changed: false, note: "PDF congelado: vale o hash registrado no Finance; mudanças no Drive não substituem o documento." };
  try {
    const f = await getDriveFile(a.driveFileId);
    const changed =
      (a.format === "DOCX" && !!f.md5Checksum && f.md5Checksum !== a.driveMd5) ||
      (!!f.version && !!a.driveVersion && f.version !== a.driveVersion && (a.format === "GOOGLE_DOC" || !f.md5Checksum)) ||
      (!!f.modifiedTime && !!a.driveModifiedTime && new Date(f.modifiedTime).getTime() > a.driveModifiedTime.getTime() && a.format === "GOOGLE_DOC");
    return { ok: true as const, changed, modifiedTime: f.modifiedTime, version: f.version, trashed: f.trashed };
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "arquivo") };
  }
}

/**
 * Importa a alteração externa como NOVA VERSÃO CANDIDATA (DRAFT): mesmas
 * partes/termos/plano, DOCX vindo do Drive, conferências de geração. A versão
 * vigente é substituída (aprovação, quando existir, deixa de valer); versão
 * ASSINADA nunca é substituída por aqui.
 */
export async function importExternalEdit(artifactId: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const a = await prisma.contractArtifact.findFirst({ where: { id: artifactId } });
  if (!a?.driveFileId || !a.versionId) return { ok: false as const, error: "Arquivo não está no Drive." };
  if (a.format !== "GOOGLE_DOC" && a.format !== "DOCX") return { ok: false as const, error: "Só DOCX ou Google Docs editáveis viram versão candidata." };
  const base = await prisma.contractDocumentVersion.findFirst({ where: { id: a.versionId }, include: { clientParty: true } });
  if (!base) return { ok: false as const, error: "Versão de origem não encontrada." };
  const vigente = await prisma.contractDocumentVersion.findFirst({ where: { caseId: base.caseId, status: { not: "SUPERSEDED" } } });
  if (vigente?.status === "SIGNED" || base.status === "SIGNED") return { ok: false as const, error: "Contrato assinado não é alterado — correção exige aditivo/novo contrato." };
  const kase = await prisma.contractCase.findFirst({ where: { id: base.caseId } });
  if (kase && ["SENT", "PARTIALLY_SIGNED", "FULLY_SIGNED", "QUEUED", "CREATING"].includes(kase.signatureState)) {
    return { ok: false as const, error: "Contrato já enviado para assinatura — decidir cancelar/reemitir antes de importar alteração." };
  }
  let buf: Buffer;
  let driveMeta;
  try {
    driveMeta = await getDriveFile(a.driveFileId);
    buf = a.format === "GOOGLE_DOC" ? await exportFile(a.driveFileId, DOCX_MIME) : await downloadContent(a.driveFileId, 15 * 1024 * 1024);
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "arquivo") };
  }
  return criarVersaoExterna({ base, kase, buf, origem: a.format === "GOOGLE_DOC" ? "Google Docs" : "DOCX no Drive", actor, artefato: { id: a.id, driveMeta } });
}

/**
 * Núcleo comum (Drive ou upload): DOCX externo → NOVA versão candidata com as
 * mesmas partes/termos/plano, conferências de segurança e de dado residual.
 * Nunca substitui versão assinada nem contrato já enviado.
 */
async function criarVersaoExterna(p: {
  base: NonNullable<Awaited<ReturnType<typeof prisma.contractDocumentVersion.findFirst>>> & { clientParty: any };
  kase: Awaited<ReturnType<typeof prisma.contractCase.findFirst>>;
  buf: Buffer;
  origem: string;
  actor: Actor;
  artefato?: { id: string; driveMeta: { modifiedTime?: string | null; version?: string | null } };
  expectedCurrentVersionId?: string;
}) {
  const { base, kase, buf, actor } = p;
  const a = p.artefato;
  const driveMeta = a?.driveMeta;
  let zip;
  try {
    zip = openDocx(buf);
  } catch (e) {
    return { ok: false as const, error: e instanceof DocxSafetyError ? e.message : "DOCX inválido." };
  }
  if (activeContent(zip).length) return { ok: false as const, error: "O arquivo alterado tem conteúdo não permitido (macro/objeto/recurso externo)." };
  const docxHash = SHA(buf);
  if (docxHash === base.docxHash) return { ok: false as const, error: "O conteúdo é igual ao da versão — nada a importar." };
  const pend = findUnfilledPlaceholders(zip).filter((u) => /\{\{|\}\}/.test(u.snippet));
  const parties = partiesFromSnapshot(base.clientParty);
  const findings = [
    ...pend.map((u) => ({ code: "UNFILLED_AFTER_EXTERNAL_EDIT", severity: "WARNING", part: u.part, match: u.snippet, source: null, message: `Marca {{ }} no arquivo editado (${u.part}).` })),
    ...findResidualData(zip, { others: await otherIdentities({ caseId: base.caseId, clientId: kase?.clientId ?? null }), current: [parties.company.legalName, parties.company.tradeName, parties.company.documentNumber, parties.representative.name, parties.representative.cpf].filter(Boolean), acknowledged: [] }),
    { code: "EXTERNAL_EDIT", severity: "WARNING", part: null, match: p.origem, source: p.artefato ? "drive" : "upload", message: `Versão vinda de edição externa (${p.origem}): texto e layout não passaram pelo gerador — revisar por inteiro.` },
  ];
  const docxPath = `generated-contracts/${randomUUID()}/externa-${base.versionNumber}.docx`;
  await putFile(docxPath, buf, DOCX_MIME);
  const res = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${base.caseId} FOR UPDATE`;
    const atual = await tx.contractDocumentVersion.findFirst({ where: { caseId: base.caseId, status: { not: "SUPERSEDED" } } });
    if (atual?.status === "SIGNED") throw new Error("SIGNED");
    if (p.expectedCurrentVersionId && atual?.id !== p.expectedCurrentVersionId) throw new Error("CONFLICT");
    const num = (await tx.contractCase.findFirstOrThrow({ where: { id: base.caseId } })).currentVersionNumber + 1;
    if (atual) await tx.contractDocumentVersion.update({ where: { id: atual.id }, data: { status: "SUPERSEDED", supersededAt: new Date() } });
    const nova = await tx.contractDocumentVersion.create({
      data: {
        ownerId: base.ownerId, caseId: base.caseId, versionNumber: num, termsId: base.termsId, clientPartyId: base.clientPartyId,
        templateId: base.templateId, templateFileHash: base.templateFileHash, templateVersionId: base.templateVersionId, filledVariables: base.filledVariables as Prisma.InputJsonValue,
        clausePlan: (base.clausePlan ?? undefined) as Prisma.InputJsonValue | undefined, generationFindings: findings as unknown as Prisma.InputJsonValue,
        origin: "EXTERNAL_EDIT", docxPath, docxHash, previousVersionId: atual?.id ?? null, authorId: actor.userId,
        reason: `Alteração externa (${p.origem}) — candidata; base v${base.versionNumber}${driveMeta ? `, Drive versão ${driveMeta.version ?? "?"}` : ""}`,
      },
    });
    await tx.contractCase.update({ where: { id: base.caseId }, data: { currentVersionNumber: num, documentState: "DRAFT" } });
    await tx.contractIntegrationOutbox.create({ data: { ownerId: base.ownerId, eventType: "contract.version_created", caseId: base.caseId, versionId: nova.id, dedupeKey: `version_created:${nova.id}`, payload: { versionNumber: num, origin: "EXTERNAL_EDIT" } } });
    if (a && driveMeta) await tx.contractArtifact.update({ where: { id: a.id }, data: { driveModifiedTime: driveMeta.modifiedTime ? new Date(driveMeta.modifiedTime) : null, driveVersion: driveMeta.version ?? null } });
    const { revokeApprovals } = await import("@/lib/contract-review/approval");
    await revokeApprovals(tx as any, base.caseId, "NEW_VERSION", actor.email);
    await enqueueRenderIfConfigured(tx as any, { ownerId: base.ownerId, caseId: base.caseId, versionId: nova.id });
    await auditEvent(tx as any, "ContractDocumentVersion", nova.id, "CREATE", { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: `Versão ${num} importada de alteração externa`, correlationId: base.caseId });
    return { versionId: nova.id, versionNumber: num };
  }).catch((e) => (e?.message === "SIGNED" || e?.message === "CONFLICT" ? e.message : Promise.reject(e)));
  if (res === "SIGNED") return { ok: false as const, error: "Contrato assinado não é alterado." };
  if (res === "CONFLICT") return { ok: false as const, error: "Outra versão passou a ser a atual: atualize a tela antes de importar." };
  return { ok: true as const, ...res, findings };
}


/**
 * Upload de DOCX editado fora do Finance (Word) → NOVA versão candidata.
 * Caminho oficial para o que o chat não edita (tabelas, caixas de texto,
 * campos). Passa pelas mesmas conferências e pela revisão do zero.
 */
export async function importUploadedDocx(caseId: string, buf: Buffer, fileName: string, expectedCurrentVersionId: string, actor: Actor) {
  if (buf.length === 0 || buf.length > 15 * 1024 * 1024) return { ok: false as const, error: "Arquivo vazio ou acima de 15 MB." };
  if (!/\.docx$/i.test(fileName)) return { ok: false as const, error: "Envie um arquivo .docx." };
  const kase = await prisma.contractCase.findFirst({ where: { id: caseId } });
  if (!kase) return { ok: false as const, error: "Dossiê não encontrado." };
  if (["SENT", "PARTIALLY_SIGNED", "FULLY_SIGNED", "QUEUED", "CREATING"].includes(kase.signatureState)) {
    return { ok: false as const, error: "Contrato já enviado para assinatura — decidir cancelar/reemitir antes de importar alteração." };
  }
  const base = await prisma.contractDocumentVersion.findFirst({ where: { id: expectedCurrentVersionId, caseId }, include: { clientParty: true } });
  if (!base) return { ok: false as const, error: "Versão de base não encontrada." };
  if (base.status === "SUPERSEDED") return { ok: false as const, error: "Outra versão passou a ser a atual: atualize a tela antes de importar." };
  return criarVersaoExterna({ base, kase, buf, origem: `upload "${fileName.slice(0, 80)}"`, actor, expectedCurrentVersionId });
}
/** Link da pasta do cliente no Drive (abre na interface do Google). */
export function driveFolderUrl(folderId: string) {
  return `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;
}

export { permissionBlockers, permissionsHash };
