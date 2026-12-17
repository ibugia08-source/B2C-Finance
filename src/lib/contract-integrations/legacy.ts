import { createHash } from "crypto";
import type { ContractLegacyFileKind } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { DOCX_MIME, downloadContent, exportFile, FOLDER_MIME, getFile, GOOGLE_DOC_MIME, listChildren, PDF_MIME, type DriveFile } from "@/lib/google/drive";
import { googleMessage } from "./forms";
import { linkClientFolder } from "./drive";
import { contractDriveArchiveEnabled, driveDisabled } from "./drive-policy";

/**
 * IMPORTAÇÃO ASSISTIDA DO ACERVO DE CONTRATOS (Etapa 3).
 *
 *  · inventário RETOMÁVEL: fila de pastas + pageToken gravados a cada página;
 *    "Continuar" retoma de onde parou (inclusive depois de erro/timeout);
 *  · só LÊ: nada é movido, renomeado, excluído ou compartilhado; nenhum
 *    contrato é enviado, nenhuma cobrança é gerada, nenhum dossiê é criado
 *    (o vínculo financeiro do legado é da Etapa 8);
 *  · Google Docs, DOCX e PDF são tipos DIFERENTES (pelo mimeType, nunca pelo
 *    nome/ícone). Hash: sha256 do Drive (binários) ou do conteúdo baixado;
 *    Google Docs: sha256 da EXPORTAÇÃO DOCX, com formato e versão anotados;
 *  · cliente e pasta: SUGESTÕES; quem decide é uma pessoa;
 *  · assinatura: nunca inferida do nome ("assinado") nem da existência do
 *    arquivo — signatureEvidence fica NOT_ASSESSED (CHECK no banco);
 *  · com drive.file, só aparecem itens criados pelo Finance ou concedidos ao
 *    app — a tela avisa que o inventário pode estar INCOMPLETO.
 */

type Actor = { userId: string; email: string };
const MAX_DEPTH = 2; // raiz → pasta do cliente → subpasta
const MAX_HASH_BYTES = 15 * 1024 * 1024;

export function legacyKind(mimeType: string): ContractLegacyFileKind {
  if (mimeType === GOOGLE_DOC_MIME) return "GOOGLE_DOC";
  if (mimeType === DOCX_MIME) return "DOCX";
  if (mimeType === PDF_MIME) return "PDF";
  return "OTHER";
}

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(contrato|ltda|me|eireli|assinado|v\d+)\b/g, " ").replace(/[^a-z0-9]+/g, " ").trim();

/** Sugestões de cliente pelo nome da pasta/arquivo — nunca decisão. */
export function legacyCandidates(names: string[], clients: { id: string; name: string; legalName: string | null }[]) {
  const alvos = names.map(norm).filter((n) => n.length >= 3);
  const out: { clientId: string; name: string; reason: string }[] = [];
  for (const c of clients) {
    const cn = [c.name, c.legalName ?? ""].map(norm).filter((n) => n.length >= 3);
    if (cn.some((n) => alvos.some((a) => a.includes(n)))) out.push({ clientId: c.id, name: c.name, reason: "NOME_DA_PASTA_OU_ARQUIVO" });
  }
  return out.slice(0, 5);
}

export async function startLegacyInventory(actor: Actor) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const r = await prisma.contractDriveRoot.findFirst({});
  if (!r?.validatedAt) return { ok: false as const, error: "Configure e valide a pasta raiz antes." };
  const emCurso = await prisma.contractLegacyImport.findFirst({ where: { state: "RUNNING" }, select: { id: true } });
  if (emCurso) return { ok: true as const, importId: emCurso.id, resumed: true };
  const imp = await prisma.contractLegacyImport.create({
    data: { ownerId: r.ownerId, rootFolderId: r.folderId, pendingFolders: [{ id: r.folderId, name: r.name ?? "raiz", depth: 0 }], accessMode: "drive.file", startedById: actor.userId },
  });
  return { ok: true as const, importId: imp.id, resumed: false };
}

/** Processa até `maxPages` páginas e grava o progresso a cada uma. */
export async function continueLegacyInventory(importId: string, maxPages = 5) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const imp = await prisma.contractLegacyImport.findFirst({ where: { id: importId } });
  if (!imp) return { ok: false as const, error: "Importação não encontrada." };
  if (imp.state === "COMPLETED") return { ok: true as const, done: true, filesFound: imp.filesFound };
  const clients = await prisma.client.findMany({ select: { id: true, name: true, legalName: true } });
  let pending = (imp.pendingFolders as { id: string; name: string; depth: number }[]) ?? [];
  let pageToken = imp.pageToken;
  let found = 0;
  for (let i = 0; i < maxPages && pending.length; i++) {
    const pasta = pending[0];
    let page: { files: DriveFile[]; nextPageToken: string | null };
    try {
      page = await listChildren({ folderId: pasta.id, pageToken });
    } catch (e) {
      // Progresso preservado: "Continuar" tenta de novo a mesma página.
      await prisma.contractLegacyImport.update({ where: { id: imp.id }, data: { lastErrorCode: googleMessage(e, "pasta").slice(0, 120) } });
      return { ok: false as const, error: googleMessage(e, "pasta") };
    }
    const novasPastas: { id: string; name: string; depth: number }[] = [];
    for (const f of page.files) {
      if (f.mimeType === FOLDER_MIME) {
        if (pasta.depth + 1 <= MAX_DEPTH) novasPastas.push({ id: f.id, name: f.name, depth: pasta.depth + 1 });
        continue;
      }
      const kind = legacyKind(f.mimeType);
      if (kind === "OTHER") continue;
      const base = {
        name: f.name.slice(0, 300), mimeType: f.mimeType, kind, parentFolderId: pasta.id, parentFolderName: pasta.name.slice(0, 300),
        sizeBytes: f.size, md5Checksum: f.md5Checksum, sha256Checksum: f.sha256Checksum,
        modifiedTime: f.modifiedTime ? new Date(f.modifiedTime) : null, driveVersion: f.version,
      };
      const ja = await prisma.contractLegacyFile.findFirst({ where: { driveFileId: f.id }, select: { id: true } });
      if (ja) {
        // Retomada/repetição: só atualiza metadados de origem; decisões humanas ficam.
        await prisma.contractLegacyFile.update({ where: { id: ja.id }, data: base });
      } else {
        await prisma.contractLegacyFile.create({
          data: { ownerId: imp.ownerId, importId: imp.id, driveFileId: f.id, ...base, candidates: legacyCandidates([pasta.name, f.name], clients) as any },
        });
        found++;
      }
    }
    if (page.nextPageToken) {
      pageToken = page.nextPageToken;
      // A pasta atual continua na frente até acabarem as páginas dela.
      pending = [pending[0], ...novasPastas, ...pending.slice(1)];
    } else {
      pageToken = null;
      pending = [...novasPastas, ...pending.slice(1)];
    }
    await prisma.contractLegacyImport.update({
      where: { id: imp.id },
      data: {
        pendingFolders: pending as any, pageToken, foldersScanned: { increment: page.nextPageToken ? 0 : 1 }, filesFound: { increment: found },
        lastErrorCode: null, ...(pending.length === 0 ? { state: "COMPLETED", completedAt: new Date() } : {}),
      },
    });
    found = 0;
  }
  const atual = (await prisma.contractLegacyImport.findFirst({ where: { id: imp.id } }))!;
  return { ok: true as const, done: atual.state === "COMPLETED", filesFound: atual.filesFound, foldersScanned: atual.foldersScanned };
}

/** Hash do conteúdo (sob demanda). Google Docs: exportação DOCX, registrada como tal. */
export async function computeLegacyHash(fileId: string) {
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const f = await prisma.contractLegacyFile.findFirst({ where: { id: fileId } });
  if (!f) return { ok: false as const, error: "Arquivo não encontrado." };
  try {
    if (f.kind === "GOOGLE_DOC") {
      const atual = await getFile(f.driveFileId);
      const buf = await exportFile(f.driveFileId, DOCX_MIME);
      await prisma.contractLegacyFile.update({
        where: { id: f.id },
        data: { exportMimeType: DOCX_MIME, exportSha256: createHash("sha256").update(buf).digest("hex"), driveVersion: atual.version, modifiedTime: atual.modifiedTime ? new Date(atual.modifiedTime) : f.modifiedTime },
      });
      return { ok: true as const };
    }
    if (f.sha256Checksum) return { ok: true as const };
    if ((f.sizeBytes ?? 0) > MAX_HASH_BYTES) return { ok: false as const, error: "Arquivo grande demais para calcular o hash aqui." };
    const buf = await downloadContent(f.driveFileId, MAX_HASH_BYTES);
    await prisma.contractLegacyFile.update({ where: { id: f.id }, data: { sha256Checksum: createHash("sha256").update(buf).digest("hex") } });
    return { ok: true as const };
  } catch (e) {
    return { ok: false as const, error: googleMessage(e, "arquivo") };
  }
}

/**
 * Confirmação MANUAL: cliente (e, opcionalmente, a pasta do arquivo como
 * pasta do cliente — validada dentro da raiz). Não cria dossiê, não envia,
 * não cobra, não marca assinatura.
 */
export async function confirmLegacyFile(fileId: string, p: { clientId: string; linkParentFolder: boolean }, actor: Actor) {
  // Pedir a pasta do arquivo como pasta do cliente é vínculo de Drive: com o Drive desligado, recusa tudo
  // (mesmo se a pasta já for a do cliente ou o arquivo não tiver pasta). Só o cliente continua possível.
  if (p.linkParentFolder && !contractDriveArchiveEnabled()) return driveDisabled();
  const f = await prisma.contractLegacyFile.findFirst({ where: { id: fileId } });
  if (!f) return { ok: false as const, error: "Arquivo não encontrado." };
  const client = await prisma.client.findFirst({ where: { id: p.clientId }, select: { id: true } });
  if (!client) return { ok: false as const, error: "Cliente não encontrado." };
  let pasta: string | null = null;
  if (p.linkParentFolder && f.parentFolderId) {
    const atual = await prisma.clientDriveFolder.findFirst({ where: { clientId: p.clientId } });
    if (atual?.state === "ACTIVE" && atual.folderId !== f.parentFolderId) {
      return { ok: false as const, error: "O cliente já tem OUTRA pasta vinculada. Confirme só o cliente, ou desvincule a pasta atual antes." };
    }
    if (!(atual?.state === "ACTIVE" && atual.folderId === f.parentFolderId)) {
      const l = await linkClientFolder(p.clientId, f.parentFolderId, actor);
      if (!l.ok) return l;
    }
    pasta = f.parentFolderId;
  }
  await prisma.contractLegacyFile.update({
    where: { id: f.id },
    data: { status: "LINKED", confirmedClientId: p.clientId, confirmedFolderId: pasta, confirmedById: actor.userId, confirmedAt: new Date() },
  });
  await auditUpdate(prisma as any, "ContractLegacyFile", f.id, { status: f.status, confirmedClientId: f.confirmedClientId }, { status: "LINKED", confirmedClientId: p.clientId }, { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: "LEGACY_FILE_CONFIRMED" });
  return { ok: true as const };
}

export async function ignoreLegacyFile(fileId: string, actor: Actor) {
  const r = await prisma.contractLegacyFile.updateMany({ where: { id: fileId, status: { in: ["DISCOVERED", "ERROR"] } }, data: { status: "IGNORED", confirmedById: actor.userId, confirmedAt: new Date() } });
  return r.count === 1 ? { ok: true as const } : { ok: false as const, error: "Só arquivos não confirmados podem ser ignorados." };
}
