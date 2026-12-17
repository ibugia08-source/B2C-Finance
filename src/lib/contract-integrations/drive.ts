import { effectiveEnv } from "@/lib/env/environment";
import { createHash } from "crypto";
import type { ClientDriveFolder, ContractArtifact, ContractDriveRoot } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { getFile as getStoredFile, putFile } from "@/lib/storage";
import { enqueueTasks, type Db } from "@/lib/contract-automation/engine";
import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import {
  createFolder,
  findByAppProperty,
  uploadConverted,
  FOLDER_MIME,
  generateId,
  getFile,
  listChildren,
  listPermissions,
  parseDriveReference,
  uploadFile,
  type DriveFile,
  type DrivePermission,
} from "@/lib/google/drive";
import { GoogleError } from "@/lib/google/http";
import { googleMessage } from "./forms";
import { contractDriveArchiveEnabled, driveDisabled } from "./drive-policy";

/**
 * GOOGLE DRIVE — ARQUIVO DE CONTRATOS (Etapa 3).
 *
 *  · raiz configurável (referência: 19IXEfEbQWkVsTUsaGMuDSXi_Sta3KoNc), validada:
 *    é pasta, não está na lixeira, aceita filhos; permissões efetivas lidas;
 *  · pasta do cliente identificada por folderId (nomes não são identidade);
 *    toda pasta vinculada precisa estar DENTRO da raiz (subindo os pais);
 *  · homônimas (há duas "CONTRATO ÓTICA DIAMANTE"): a pessoa escolhe; o
 *    sistema não une, não escolhe e não exclui;
 *  · criação e upload: ID pré-alocado + appProperties do Finance. Depois de
 *    um timeout o adaptador CONFERE no Drive antes de qualquer nova escrita;
 *  · nada é movido, excluído ou tem permissão alterada; nenhum link público
 *    é criado. Pasta herdando "qualquer pessoa com o link" BLOQUEIA o arquivo;
 *  · análise interna (INTERNAL_ANALYSIS) fica só no storage privado (CHECK);
 *  · com drive.file o Finance enxerga só o que criou ou o que foi concedido ao
 *    app: o acervo antigo NÃO é visível por padrão (ver legacy.ts).
 */

type Actor = { userId: string; email: string };
const DRIVE_FILE_HINT =
  " Com a permissão drive.file, o Finance só enxerga pastas e arquivos que ele mesmo criou ou que foram concedidos ao app.";

export function folderNameFor(clientName: string): string {
  return `CONTRATO ${clientName.trim().toLocaleUpperCase("pt-BR")}`.slice(0, 200);
}

export function permissionsHash(perms: DrivePermission[]): string {
  const canon = perms.map((p) => `${p.type}|${p.role}|${p.who}|${p.inherited ? 1 : 0}`).sort().join("\n");
  return createHash("sha256").update(canon).digest("hex");
}

/** Permissões que impedem arquivar contrato na pasta. */
export function permissionBlockers(perms: DrivePermission[]): string[] {
  return perms.some((p) => p.type === "anyone") ? ["PUBLIC_LINK_ACCESS"] : [];
}

/** A pasta está dentro da raiz? Sobe os pais (máx. 8 níveis). Pai inacessível = não confirmado. */
export async function isInsideRoot(folder: DriveFile, rootId: string): Promise<"YES" | "NO" | "UNVERIFIABLE"> {
  if (folder.id === rootId) return "YES";
  let atual = folder;
  for (let i = 0; i < 8; i++) {
    if (atual.parents.includes(rootId)) return "YES";
    const pai = atual.parents[0];
    if (!pai) return "NO";
    try {
      atual = await getFile(pai);
    } catch (e) {
      if (e instanceof GoogleError && (e.kind === "NOT_FOUND" || e.kind === "FORBIDDEN")) return "UNVERIFIABLE";
      throw e;
    }
  }
  return "UNVERIFIABLE";
}

async function root(): Promise<ContractDriveRoot | null> {
  return prisma.contractDriveRoot.findFirst({});
}

// ---------------------------------------------------------------------------
// Raiz
// ---------------------------------------------------------------------------

export async function configureDriveRoot(input: string, environment: "PRODUCTION" | "HOMOLOGATION", actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  // Homologação nunca grava raiz de PRODUÇÃO (acervo real), nem por engano na tela.
  if (environment === "PRODUCTION" && effectiveEnv() === "staging") {
    return { ok: false as const, error: "Na homologação a pasta raiz só pode ser de HOMOLOGAÇÃO (pasta exclusiva de teste)." };
  }
  const id = parseDriveReference(input);
  if (!id) return { ok: false as const, error: "ID ou link de pasta do Drive inválido." };
  const conn = await prisma.contractIntegrationConnection.findFirst({ where: { provider: "GOOGLE" }, select: { id: true, ownerId: true } });
  if (!conn) return { ok: false as const, error: "Conecte a conta Google primeiro." };
  let f: DriveFile;
  let perms: DrivePermission[];
  try {
    f = await getFile(id);
    perms = await listPermissions(id);
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "pasta") + (e instanceof GoogleError && (e.kind === "NOT_FOUND" || e.kind === "FORBIDDEN") ? DRIVE_FILE_HINT : "") };
  }
  if (f.mimeType !== FOLDER_MIME) return { ok: false as const, error: "O item informado não é uma pasta." };
  if (f.trashed) return { ok: false as const, error: "A pasta está na lixeira." };
  const atual = await root();
  if (atual && atual.folderId !== f.id && (await prisma.clientDriveFolder.count({ where: { rootFolderId: atual.folderId } })) > 0) {
    return { ok: false as const, error: "Já existem pastas de clientes ligadas à raiz atual — trocar a raiz exige desvinculá-las antes." };
  }
  const data = {
    connectionId: conn.id, folderId: f.id, name: f.name, driveId: f.driveId, environment, canAddChildren: f.canAddChildren,
    permissionsSummary: perms as any, permissionsCheckedAt: new Date(), validatedAt: new Date(), configuredById: actor.userId,
    lastErrorCode: f.canAddChildren ? null : "ROOT_READ_ONLY",
  };
  const r = atual
    ? await prisma.contractDriveRoot.update({ where: { id: atual.id }, data })
    : await prisma.contractDriveRoot.create({ data: { ownerId: conn.ownerId, ...data } });
  await auditUpdate(prisma as any, "ContractDriveRoot", r.id, { folderId: atual?.folderId ?? null, environment: atual?.environment ?? null }, { folderId: f.id, environment }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "DRIVE_ROOT_CONFIGURED" });
  return { ok: true as const, name: f.name, canAddChildren: f.canAddChildren, permissions: perms, blockers: permissionBlockers(perms) };
}

// ---------------------------------------------------------------------------
// Pasta do cliente: vincular existente
// ---------------------------------------------------------------------------

async function validarPastaDoCliente(folderId: string, r: ContractDriveRoot): Promise<{ ok: true; f: DriveFile; perms: DrivePermission[] } | { ok: false; error: string }> {
  let f: DriveFile;
  try {
    f = await getFile(folderId);
  } catch (e) {
    return { ok: false, error: googleMessage(e, "pasta") + (e instanceof GoogleError && (e.kind === "NOT_FOUND" || e.kind === "FORBIDDEN") ? DRIVE_FILE_HINT : "") };
  }
  if (f.mimeType !== FOLDER_MIME) return { ok: false, error: "O item informado não é uma pasta." };
  if (f.trashed) return { ok: false, error: "A pasta está na lixeira." };
  if (f.id === r.folderId) return { ok: false, error: "A raiz não pode ser a pasta de um cliente." };
  const dentro = await isInsideRoot(f, r.folderId);
  if (dentro === "NO") return { ok: false, error: "A pasta está FORA da raiz configurada." };
  if (dentro === "UNVERIFIABLE") return { ok: false, error: "Não foi possível confirmar que a pasta está dentro da raiz (uma pasta intermediária não está acessível ao Finance)." };
  if (!f.canAddChildren) return { ok: false, error: "A conta conectada não pode gravar nesta pasta." };
  return { ok: true, f, perms: await listPermissions(f.id) };
}

export async function linkClientFolder(clientId: string, folderRef: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const id = parseDriveReference(folderRef);
  if (!id) return { ok: false as const, error: "ID ou link de pasta do Drive inválido." };
  const r = await root();
  if (!r?.validatedAt) return { ok: false as const, error: "Configure e valide a pasta raiz antes." };
  const client = await prisma.client.findFirst({ where: { id: clientId }, select: { id: true, name: true } });
  if (!client) return { ok: false as const, error: "Cliente não encontrado." };
  const atual = await prisma.clientDriveFolder.findFirst({ where: { clientId } });
  if (atual?.state === "ACTIVE" && atual.folderId !== id) return { ok: false as const, error: "Este cliente já tem pasta vinculada — desvincule antes de trocar." };
  if (atual?.state === "PENDING_CREATE") return { ok: false as const, error: "Há uma criação de pasta em andamento para este cliente." };
  const outro = await prisma.clientDriveFolder.findFirst({ where: { folderId: id, clientId: { not: clientId } }, select: { id: true } });
  if (outro) return { ok: false as const, error: "Esta pasta já está vinculada a OUTRO cliente." };
  let v: Awaited<ReturnType<typeof validarPastaDoCliente>>;
  try {
    v = await validarPastaDoCliente(id, r);
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "pasta") };
  }
  if (!v.ok) return v;
  const data = {
    rootFolderId: r.folderId, folderId: v.f.id, folderName: v.f.name, origin: "LINKED" as const, state: "ACTIVE" as const,
    candidates: [], canAddChildren: v.f.canAddChildren, permissionsSummary: v.perms as any, permissionsCheckedAt: new Date(),
    validatedAt: new Date(), linkedById: actor.userId, lastErrorCode: null,
  };
  const row = atual
    ? await prisma.clientDriveFolder.update({ where: { id: atual.id }, data })
    : await prisma.clientDriveFolder.create({ data: { ownerId: r.ownerId, clientId, ...data } });
  await auditUpdate(prisma as any, "ClientDriveFolder", row.id, { folderId: atual?.folderId ?? null, state: atual?.state ?? null }, { folderId: v.f.id, state: "ACTIVE" }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "DRIVE_FOLDER_LINKED" });
  return { ok: true as const, folderName: v.f.name, permissions: v.perms, blockers: permissionBlockers(v.perms) };
}

/** Desfaz só o VÍNCULO no Finance. A pasta no Drive não é tocada. */
export async function unlinkClientFolder(clientId: string, actor: Actor) {
  const atual = await prisma.clientDriveFolder.findFirst({ where: { clientId } });
  if (!atual) return { ok: false as const, error: "Cliente sem pasta vinculada." };
  if (atual.state === "PENDING_CREATE") return { ok: false as const, error: "Criação em andamento — aguarde ou concilie a tarefa." };
  await prisma.clientDriveFolder.delete({ where: { id: atual.id } });
  await auditEvent(prisma as any, "ClientDriveFolder", atual.id, "DELETE", { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "DRIVE_FOLDER_UNLINKED (pasta no Drive mantida)" });
  return { ok: true as const };
}

// ---------------------------------------------------------------------------
// Pasta do cliente: criar "CONTRATO <cliente>" quando necessário
// ---------------------------------------------------------------------------

export const folderBusinessKey = (rowId: string) => `drive_folder:${rowId}`;

/**
 * Pede a criação. Antes, procura homônimas visíveis na raiz: se houver,
 * NÃO cria — a pessoa escolhe (ou confirma criar mesmo assim).
 * `confirmNoLegacyFolder`: com drive.file pastas antigas podem existir sem
 * aparecer aqui; a pessoa confirma que conferiu no Drive.
 */
export async function requestClientFolderCreation(
  clientId: string,
  opts: { confirmNoLegacyFolder: boolean; createDespiteHomonyms?: boolean },
  actor: Actor
): Promise<{ ok: true; taskId: string } | { ok: false; error: string; candidates?: { id: string; name: string }[] }> {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  if (!opts.confirmNoLegacyFolder) {
    return { ok: false, error: "Confirme que conferiu no Drive que não há pasta antiga deste cliente (o Finance não enxerga o acervo antigo)." };
  }
  const r = await root();
  if (!r?.validatedAt) return { ok: false, error: "Configure e valide a pasta raiz antes." };
  if (!r.canAddChildren) return { ok: false, error: "A conta conectada não pode criar pastas na raiz." };
  if (permissionBlockers(r.permissionsSummary as unknown as DrivePermission[]).length) return { ok: false, error: "A raiz está aberta a qualquer pessoa com o link — corrija o compartilhamento antes." };
  const client = await prisma.client.findFirst({ where: { id: clientId }, select: { id: true, name: true } });
  if (!client) return { ok: false, error: "Cliente não encontrado." };
  const atual = await prisma.clientDriveFolder.findFirst({ where: { clientId } });
  if (atual?.state === "ACTIVE") return { ok: false, error: "Este cliente já tem pasta vinculada." };
  if (atual?.state === "PENDING_CREATE") return { ok: false, error: "Criação já pedida para este cliente." };
  const nome = folderNameFor(client.name);

  let homonimas: DriveFile[];
  try {
    homonimas = (await listChildren({ folderId: r.folderId, onlyFolders: true, name: nome })).files;
  } catch (e) {
    return { ok: false, error: googleMessage(e, "pasta raiz") };
  }
  const candidatos = homonimas.map((h) => ({ id: h.id, name: h.name }));
  if (candidatos.length && !opts.createDespiteHomonyms) {
    const data = { rootFolderId: r.folderId, folderId: null, folderName: nome, origin: "LINKED" as const, state: "NEEDS_CHOICE" as const, candidates: candidatos, lastErrorCode: "HOMONYM_FOLDERS" };
    if (atual) await prisma.clientDriveFolder.update({ where: { id: atual.id }, data });
    else await prisma.clientDriveFolder.create({ data: { ownerId: r.ownerId, clientId, ...data } });
    return { ok: false, error: `Já existe(m) ${candidatos.length} pasta(s) com o nome "${nome}" na raiz. Escolha qual usar.`, candidates: candidatos };
  }
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    if (atual) await tx.clientDriveFolder.delete({ where: { id: atual.id } });
    const row = await tx.clientDriveFolder.create({
      data: { ownerId: r.ownerId, clientId, rootFolderId: r.folderId, folderName: nome, origin: "CREATED", state: "PENDING_CREATE", candidates: candidatos, linkedById: actor.userId },
    });
    await enqueueTasks(tx, [{ ownerId: r.ownerId, channel: "OPERATION", kind: "drive_ensure_folder", caseId: null, versionId: null, businessKey: folderBusinessKey(row.id) }]);
    const t = (await tx.contractAutomationTask.findFirst({ where: { kind: "drive_ensure_folder", businessKey: folderBusinessKey(row.id) }, select: { id: true } }))!;
    await auditEvent(tx as any, "ClientDriveFolder", row.id, "CREATE", { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: candidatos.length ? "DRIVE_FOLDER_CREATE_REQUESTED_DESPITE_HOMONYMS" : "DRIVE_FOLDER_CREATE_REQUESTED" });
    return { ok: true as const, taskId: t.id };
  });
}

/** Escolha humana entre homônimas: vincula a escolhida (validada); as outras ficam como estão. */
export async function chooseHomonymFolder(clientId: string, folderId: string, actor: Actor) {
  // Antes de desfazer a escolha pendente: com o Drive desligado, nada muda.
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const atual = await prisma.clientDriveFolder.findFirst({ where: { clientId } });
  if (!atual || atual.state !== "NEEDS_CHOICE") return { ok: false as const, error: "Não há escolha pendente para este cliente." };
  if (!(atual.candidates as { id: string }[]).some((c) => c.id === folderId)) return { ok: false as const, error: "Pasta fora da lista de candidatas." };
  await prisma.clientDriveFolder.delete({ where: { id: atual.id } });
  const r = await linkClientFolder(clientId, folderId, actor);
  if (!r.ok) {
    await prisma.clientDriveFolder.create({ data: { ownerId: atual.ownerId, clientId, rootFolderId: atual.rootFolderId, folderName: atual.folderName, origin: atual.origin, state: "NEEDS_CHOICE", candidates: atual.candidates as any, lastErrorCode: atual.lastErrorCode } });
  }
  return r;
}

const appProps = (kind: string, id: string) => ({ b2cFinance: "1", b2cKind: kind, b2cRef: id });

/**
 * Adaptador drive_ensure_folder — CONFERE antes de escrever:
 *  1. ID pré-alocado gravado no banco antes de qualquer criação;
 *  2. se o ID já existe no Drive com a marca do Finance → era o efeito de uma
 *     tentativa anterior (timeout): só confirma;
 *  3. senão cria com esse ID. Timeout → AMBIGUOUS; a próxima tentativa volta
 *     ao passo 2 (nunca cria uma segunda pasta).
 */
export async function runDriveEnsureFolder(ctx: OperationContext): Promise<OperationOutcome> {
  const m = /^drive_folder:(.+)$/.exec(ctx.task.businessKey);
  if (!m) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_BAD_TASK_KEY" };
  const row = await prisma.clientDriveFolder.findFirst({ where: { id: m[1] } });
  if (!row) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_FOLDER_REQUEST_GONE" };
  if (row.state === "ACTIVE" && row.folderId) return { type: "SUCCEEDED", externalId: row.folderId, checkpoint: { alreadyActive: true } };
  if (row.state !== "PENDING_CREATE") return { type: "FAILED", failureClass: "DATA", code: "DRIVE_FOLDER_NOT_PENDING" };
  const r = await root();
  if (!r || r.folderId !== row.rootFolderId) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_ROOT_CHANGED" };
  try {
    let id = row.preallocatedId;
    if (!id) {
      id = await generateId();
      await prisma.clientDriveFolder.update({ where: { id: row.id }, data: { preallocatedId: id } });
    }
    let f = await existente(id);
    if (f && f.appProperties.b2cRef !== row.id) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_ID_TAKEN_BY_OTHER_FILE" };
    if (!f) {
      try {
        f = await createFolder({ id, name: row.folderName, parent: row.rootFolderId, appProperties: appProps("client_folder", row.id) });
      } catch (e) {
        if (e instanceof GoogleError && e.kind === "CONFLICT") f = await existente(id);
        else throw e;
        if (!f) return { type: "AMBIGUOUS", code: "DRIVE_CREATE_CONFLICT_UNCONFIRMED" };
      }
    }
    if (!f.parents.includes(row.rootFolderId)) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_FOLDER_OUTSIDE_ROOT" };
    const perms = await listPermissions(f.id);
    await prisma.clientDriveFolder.update({
      where: { id: row.id },
      data: { state: "ACTIVE", folderId: f.id, folderName: f.name, canAddChildren: f.canAddChildren, permissionsSummary: perms as any, permissionsCheckedAt: new Date(), validatedAt: new Date(), lastErrorCode: null },
    });
    return { type: "SUCCEEDED", externalId: f.id, checkpoint: { folderId: f.id } };
  } catch (e) {
    return driveFailure(e, "DRIVE_FOLDER");
  }
}

async function existente(id: string): Promise<DriveFile | null> {
  try {
    const f = await getFile(id);
    return f.trashed ? null : f;
  } catch (e) {
    if (e instanceof GoogleError && e.kind === "NOT_FOUND") return null;
    throw e;
  }
}

function driveFailure(e: unknown, prefix: string): OperationOutcome {
  if (e instanceof GoogleError) {
    // Escrita sem resposta: não se sabe se aconteceu — a próxima tentativa confere pelo ID.
    if (e.kind === "TIMEOUT" || e.kind === "TRANSIENT") return { type: "AMBIGUOUS", code: `${prefix}_${e.kind}` };
    if (e.kind === "RATE_LIMIT") return { type: "FAILED", failureClass: "TRANSIENT", code: `${prefix}_RATE_LIMIT` };
    if (e.kind === "AUTH" || e.kind === "INSUFFICIENT_SCOPE" || e.kind === "NOT_CONFIGURED") return { type: "FAILED", failureClass: "AUTH", code: `GOOGLE_${e.kind}` };
    return { type: "FAILED", failureClass: "DATA", code: `${prefix}_${e.kind}` };
  }
  return { type: "AMBIGUOUS", code: `${prefix}_UNEXPECTED` };
}

// ---------------------------------------------------------------------------
// Arquivamento por versão
// ---------------------------------------------------------------------------

const MD5 = (b: Buffer) => createHash("md5").update(b).digest("hex");
const SHA = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const data10 = (d: Date) => d.toISOString().slice(0, 10);
/** Nome de arquivo no Drive na convenção "CONTRATO - CLIENTE - data - v001" (mantém espaços e acentos). */
export const driveFileName = (s: string) => s.replace(/[\u0000-\u001f\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);

/** Artefato a partir do DOCX de uma versão do dossiê (infraestrutura; a renderização final é da Etapa 4). */
export async function createVersionArtifact(versionId: string, role: "DRAFT" | "APPROVED", actor: Actor) {
  const v = await prisma.contractDocumentVersion.findFirst({
    where: { id: versionId },
    include: { case: { select: { id: true, clientId: true, client: { select: { name: true } } } }, generatedContract: { select: { generatedFilePath: true } } },
  });
  const docxPath = v?.docxPath ?? v?.generatedContract?.generatedFilePath ?? null;
  if (!v || !docxPath) return { ok: false as const, error: "Versão sem documento gerado." };
  if (role === "APPROVED" && v.status !== "APPROVED") return { ok: false as const, error: "Só versão aprovada gera artefato APROVADO." };
  const buf = await getStoredFile(docxPath);
  if (v.docxHash && SHA(buf) !== v.docxHash) return { ok: false as const, error: "O DOCX guardado não confere com o hash da versão." };
  const cliente = v.case.client?.name ?? "CLIENTE";
  const fileName = `CONTRATO - ${cliente.toLocaleUpperCase("pt-BR")} - ${data10(v.createdAt)} - v${String(v.versionNumber).padStart(3, "0")}.docx`;
  const existente = await prisma.contractArtifact.findFirst({ where: { versionId, role, format: "DOCX" } });
  if (existente) return { ok: true as const, artifactId: existente.id };
  const a = await prisma.contractArtifact.create({
    data: {
      ownerId: v.ownerId, caseId: v.caseId, versionId, clientId: v.case.clientId, role, format: "DOCX", fileName: driveFileName(fileName),
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", sizeBytes: buf.length, sha256: SHA(buf),
      storagePath: docxPath, provenance: { source: "contract_version", versionNumber: v.versionNumber, docxHash: v.docxHash, createdBy: actor.email },
    },
  });
  return { ok: true as const, artifactId: a.id };
}

/** PDF mínimo válido — ARQUIVO DE TESTE da homologação (sem dado de cliente). */
export function testPdf(label: string): Buffer {
  const texto = label.replace(/[()\\]/g, "").slice(0, 80);
  const conteudo = `BT /F1 14 Tf 72 720 Td (${texto}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${conteudo.length} >>\nstream\n${conteudo}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offs: number[] = [];
  objs.forEach((o, i) => {
    offs.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

/** Artefato de TESTE para o cliente (só com raiz de HOMOLOGAÇÃO). */
export async function createTestArtifact(clientId: string, actor: Actor, now: Date = new Date()) {
  const r = await root();
  if (r?.environment !== "HOMOLOGATION") return { ok: false as const, error: "Arquivos de teste só com pasta raiz de HOMOLOGAÇÃO (nunca no acervo real)." };
  const client = await prisma.client.findFirst({ where: { id: clientId }, select: { id: true } });
  if (!client) return { ok: false as const, error: "Cliente não encontrado." };
  const buf = testPdf(`ARQUIVO DE TESTE - B2C Finance - ${now.toISOString()}`);
  const ownerId = r.ownerId;
  const storagePath = `contract-artifacts/${ownerId}/test/${now.getTime()}-${SHA(buf).slice(0, 8)}.pdf`;
  await putFile(storagePath, buf, "application/pdf");
  const a = await prisma.contractArtifact.create({
    data: {
      ownerId, clientId, role: "TEST", fileName: `TESTE - B2C Finance - ${data10(now)} - ${SHA(buf).slice(0, 6)}.pdf`, mimeType: "application/pdf",
      sizeBytes: buf.length, sha256: SHA(buf), storagePath, provenance: { source: "homologation_test", createdBy: actor.email },
    },
  });
  return { ok: true as const, artifactId: a.id };
}

/**
 * Prévia do arquivamento: pasta de destino e permissões EFETIVAS (lidas
 * agora). A pessoa confirma vendo isto; o hash garante que nada mudou.
 */
export async function archivePreview(artifactId: string) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const a = await prisma.contractArtifact.findFirst({ where: { id: artifactId } });
  if (!a) return { ok: false as const, error: "Arquivo não encontrado." };
  if (a.visibility !== "CLIENT_FOLDER" || a.role === "INTERNAL_ANALYSIS") return { ok: false as const, error: "Análise interna fica só no armazenamento privado — não vai para o Drive." };
  if (!a.clientId) return { ok: false as const, error: "Arquivo sem cliente." };
  const pasta = await prisma.clientDriveFolder.findFirst({ where: { clientId: a.clientId } });
  if (pasta?.state !== "ACTIVE" || !pasta.folderId) return { ok: false as const, error: "O cliente não tem pasta do Drive vinculada e validada." };
  let perms: DrivePermission[];
  try {
    perms = await listPermissions(pasta.folderId);
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "pasta") };
  }
  await prisma.clientDriveFolder.update({ where: { id: pasta.id }, data: { permissionsSummary: perms as any, permissionsCheckedAt: new Date() } });
  return { ok: true as const, folderName: pasta.folderName, folderId: pasta.folderId, permissions: perms, inherited: perms.filter((p) => p.inherited), blockers: permissionBlockers(perms), ackHash: permissionsHash(perms) };
}

export const archiveBusinessKey = (artifactId: string) => `drive_archive:${artifactId}`;

export async function requestArtifactArchive(artifactId: string, ackHash: string, actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const p = await archivePreview(artifactId);
  if (!p.ok) return p;
  if (p.blockers.length) return { ok: false as const, error: "A pasta está aberta a qualquer pessoa com o link — o arquivo não será gravado nela." };
  if (ackHash !== p.ackHash) return { ok: false as const, error: "As permissões da pasta mudaram desde a prévia — confira de novo.", stale: true };
  return prisma.$transaction(async (txRaw) => {
    const tx = txRaw as unknown as Db;
    const r = await tx.contractArtifact.updateMany({
      where: { id: artifactId, archiveState: { in: ["NOT_REQUESTED", "ERROR"] } },
      data: { archiveState: "PENDING", driveFolderId: p.folderId, permissionsAckHash: ackHash, archiveRequestedById: actor.userId, lastErrorCode: null },
    });
    if (r.count !== 1) return { ok: false as const, error: "Arquivamento já pedido ou concluído." };
    const a = (await tx.contractArtifact.findFirst({ where: { id: artifactId } }))!;
    await enqueueTasks(tx, [{ ownerId: a.ownerId, channel: "OPERATION", kind: "drive_archive_artifact", caseId: a.caseId, versionId: a.versionId, businessKey: archiveBusinessKey(a.id) }]);
    const t = (await tx.contractAutomationTask.findFirst({ where: { kind: "drive_archive_artifact", businessKey: archiveBusinessKey(a.id) }, select: { id: true } }))!;
    return { ok: true as const, taskId: t.id };
  });
}

/**
 * Adaptador drive_archive_artifact — upload binário com ID pré-alocado.
 * Confere antes de escrever (ID + appProperties); depois confere o md5 do
 * Drive com o arquivo privado. Nunca converte, nunca compartilha.
 */
export async function runDriveArchiveArtifact(ctx: OperationContext): Promise<OperationOutcome> {
  const m = /^drive_archive:(.+)$/.exec(ctx.task.businessKey);
  if (!m) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_BAD_TASK_KEY" };
  const a = await prisma.contractArtifact.findFirst({ where: { id: m[1] } });
  if (!a) return { type: "FAILED", failureClass: "DATA", code: "ARTIFACT_NOT_FOUND" };
  if (a.archiveState === "SYNCED" && a.driveFileId) return { type: "SUCCEEDED", externalId: a.driveFileId, checkpoint: { alreadySynced: true } };
  if (a.visibility !== "CLIENT_FOLDER" || a.role === "INTERNAL_ANALYSIS") return bloquear(a, "INTERNAL_ANALYSIS_PRIVATE");
  if (a.archiveState !== "PENDING" || !a.driveFolderId) return { type: "FAILED", failureClass: "DATA", code: "ARTIFACT_NOT_PENDING" };
  const pasta = a.clientId ? await prisma.clientDriveFolder.findFirst({ where: { clientId: a.clientId } }) : null;
  if (pasta?.state !== "ACTIVE" || pasta.folderId !== a.driveFolderId) return bloquear(a, "CLIENT_FOLDER_CHANGED");
  try {
    const buf = await getStoredFile(a.storagePath);
    if (SHA(buf) !== a.sha256) return bloquear(a, "PRIVATE_COPY_HASH_MISMATCH");
    // A pasta continua acessível e gravável, e não ficou pública desde a prévia?
    const folder = await getFile(a.driveFolderId);
    if (folder.trashed || !folder.canAddChildren) return bloquear(a, "CLIENT_FOLDER_NOT_WRITABLE");
    const perms = await listPermissions(a.driveFolderId);
    if (permissionBlockers(perms).length) return bloquear(a, "PUBLIC_LINK_ACCESS");
    if (a.permissionsAckHash && permissionsHash(perms) !== a.permissionsAckHash) return bloquear(a, "PERMISSIONS_CHANGED_SINCE_ACK");

    if (a.format === "GOOGLE_DOC") {
      // Conversão: sem ID pré-alocado (o Google não aceita) — a retomada procura pela marca do Finance.
      const ja = await findByAppProperty(a.driveFolderId, "b2cRef", a.id);
      const g = ja[0] ?? (await uploadConverted({ name: a.fileName, parent: a.driveFolderId, sourceMimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", data: buf, appProperties: appProps("gdoc_copy", a.id) }));
      await prisma.contractArtifact.update({
        where: { id: a.id },
        data: { archiveState: "SYNCED", driveFileId: g.id, archivedAt: new Date(), lastErrorCode: null, visualCheckState: "PENDING", driveModifiedTime: g.modifiedTime ? new Date(g.modifiedTime) : null, driveVersion: g.version },
      });
      return { type: "SUCCEEDED", externalId: g.id, checkpoint: { driveFileId: g.id, converted: true } };
    }
    let id = a.drivePreallocatedId;
    if (!id) {
      id = await generateId();
      await prisma.contractArtifact.update({ where: { id: a.id }, data: { drivePreallocatedId: id } });
    }
    let f = await existente(id);
    if (f && f.appProperties.b2cRef !== a.id) return bloquear(a, "DRIVE_ID_TAKEN_BY_OTHER_FILE");
    if (!f) {
      try {
        f = await uploadFile({ id, name: a.fileName, parent: a.driveFolderId, mimeType: a.mimeType, data: buf, appProperties: appProps("artifact", a.id) });
      } catch (e) {
        if (e instanceof GoogleError && e.kind === "CONFLICT") f = await existente(id);
        else throw e;
        if (!f) return { type: "AMBIGUOUS", code: "DRIVE_UPLOAD_CONFLICT_UNCONFIRMED" };
      }
    }
    if (f.md5Checksum && f.md5Checksum !== MD5(buf)) {
      // Conteúdo no Drive diferente do privado: não declara arquivado.
      await prisma.contractArtifact.update({ where: { id: a.id }, data: { archiveState: "ERROR", driveFileId: f.id, driveMd5: f.md5Checksum, lastErrorCode: "DRIVE_MD5_MISMATCH" } });
      return { type: "FAILED", failureClass: "DATA", code: "DRIVE_MD5_MISMATCH" };
    }
    await prisma.contractArtifact.update({
      where: { id: a.id },
      data: { archiveState: "SYNCED", driveFileId: f.id, driveMd5: f.md5Checksum, archivedAt: new Date(), lastErrorCode: null, driveModifiedTime: f.modifiedTime ? new Date(f.modifiedTime) : null, driveVersion: f.version },
    });
    return { type: "SUCCEEDED", externalId: f.id, checkpoint: { driveFileId: f.id } };
  } catch (e) {
    return driveFailure(e, "DRIVE_UPLOAD");
  }
}

async function bloquear(a: ContractArtifact, code: string): Promise<OperationOutcome> {
  await prisma.contractArtifact.update({ where: { id: a.id }, data: { archiveState: "BLOCKED", lastErrorCode: code } });
  return { type: "FAILED", failureClass: "DATA", code };
}

/** Pastas por cliente para a tela. */
export async function listClientFolders(): Promise<(ClientDriveFolder & { client: { id: string; name: string } })[]> {
  return prisma.clientDriveFolder.findMany({ include: { client: { select: { id: true, name: true } } }, orderBy: { updatedAt: "desc" } });
}
