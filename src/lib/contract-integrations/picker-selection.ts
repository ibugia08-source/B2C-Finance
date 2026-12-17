import { prisma } from "@/lib/prisma";
import { auditEvent } from "@/lib/audit";
import { FOLDER_MIME, getFile, isDriveId, type DriveFile } from "@/lib/google/drive";
import { GoogleError } from "@/lib/google/http";
import type { PickerPurpose } from "@/lib/google/picker";
import { configureDriveRoot, linkClientFolder } from "./drive";
import { legacyCandidates, legacyKind, startLegacyInventory } from "./legacy";
import { googleMessage } from "./forms";
import { contractDriveArchiveEnabled, driveDisabled } from "./drive-policy";

/**
 * O QUE FOI ESCOLHIDO NO PICKER (complemento da Etapa 3).
 *
 * Cada ID é revalidado com a conexão do PRÓPRIO Finance (servidor): se o
 * Finance não enxerga, é recusado — seleção feita com outra conta Google, ID
 * forjado ou item sem acesso não entra. Depois segue as mesmas regras de
 * sempre: raiz validada; pasta do cliente dentro da raiz, gravável e não
 * ligada a outro cliente; acervo só INVENTARIADO (sem mover, sem assinar).
 * Uma pasta escolhida entra na fila do inventário, mas o que estiver dentro
 * só aparece se o Finance tiver acesso a cada item — sem presumir recursão.
 */

type Actor = { userId: string; email: string };
export type PickResult = { ok: true; accepted: { id: string; name: string }[]; rejected: { id: string; reason: string }[]; note?: string } | { ok: false; error: string; code?: string };

async function verificar(id: string): Promise<{ f: DriveFile } | { reason: string }> {
  if (!isDriveId(id)) return { reason: "ID inválido" };
  try {
    const f = await getFile(id);
    if (f.trashed) return { reason: "está na lixeira" };
    return { f };
  } catch (e) {
    if (e instanceof GoogleError && (e.kind === "NOT_FOUND" || e.kind === "FORBIDDEN")) {
      return { reason: "o Finance não tem acesso com a conta conectada (escolhido com outra conta?)" };
    }
    return { reason: googleMessage(e, "item") };
  }
}

export async function registerPickedItems(t: { purpose: PickerPurpose; clientId: string | null; environment: string | null }, idsRaw: unknown, actor: Actor): Promise<PickResult> {
  // Antes de consultar qualquer ID no Google.
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const ids = [...new Set((Array.isArray(idsRaw) ? idsRaw : []).map(String))];
  if (ids.length === 0) return { ok: false, error: "Nada foi escolhido." };
  const limite = t.purpose === "legacy" ? 50 : 1;
  if (ids.length > limite) return { ok: false, error: t.purpose === "legacy" ? "Escolha no máximo 50 itens por vez." : "Escolha uma única pasta." };

  if (t.purpose === "root" || t.purpose === "client_folder") {
    const v = await verificar(ids[0]);
    if ("reason" in v) return { ok: true, accepted: [], rejected: [{ id: ids[0], reason: v.reason }] };
    if (v.f.mimeType !== FOLDER_MIME) return { ok: true, accepted: [], rejected: [{ id: ids[0], reason: "não é uma pasta" }] };
    if (t.purpose === "root") {
      const r = await configureDriveRoot(v.f.id, t.environment === "PRODUCTION" ? "PRODUCTION" : "HOMOLOGATION", actor);
      return r.ok ? { ok: true, accepted: [{ id: v.f.id, name: v.f.name }], rejected: [] } : { ok: false, error: r.error };
    }
    if (!t.clientId) return { ok: false, error: "Cliente não informado." };
    const r = await linkClientFolder(t.clientId, v.f.id, actor);
    return r.ok ? { ok: true, accepted: [{ id: v.f.id, name: v.f.name }], rejected: [] } : { ok: false, error: r.error };
  }

  // Acervo: pastas entram na fila do inventário; arquivos Docs/DOCX/PDF entram direto.
  const s = await startLegacyInventory(actor);
  if (!s.ok) return s;
  const imp = await prisma.contractLegacyImport.findFirstOrThrow({ where: { id: s.importId } });
  const clients = await prisma.client.findMany({ select: { id: true, name: true, legalName: true } });
  const accepted: { id: string; name: string }[] = [];
  const rejected: { id: string; reason: string }[] = [];
  const pend = (imp.pendingFolders as { id: string; name: string; depth: number }[]) ?? [];
  for (const id of ids) {
    const v = await verificar(id);
    if ("reason" in v) {
      rejected.push({ id, reason: v.reason });
      continue;
    }
    const f = v.f;
    if (f.mimeType === FOLDER_MIME) {
      if (!pend.some((p) => p.id === f.id)) pend.push({ id: f.id, name: f.name, depth: 1 });
      accepted.push({ id: f.id, name: f.name });
      continue;
    }
    const kind = legacyKind(f.mimeType);
    if (kind === "OTHER") {
      rejected.push({ id, reason: "tipo não é Google Docs, DOCX nem PDF" });
      continue;
    }
    let paiNome: string | null = null;
    if (f.parents[0]) paiNome = await getFile(f.parents[0]).then((p) => p.name).catch(() => null);
    const base = {
      name: f.name.slice(0, 300), mimeType: f.mimeType, kind, parentFolderId: f.parents[0] ?? null, parentFolderName: paiNome,
      sizeBytes: f.size, md5Checksum: f.md5Checksum, sha256Checksum: f.sha256Checksum, modifiedTime: f.modifiedTime ? new Date(f.modifiedTime) : null, driveVersion: f.version,
    };
    const ja = await prisma.contractLegacyFile.findFirst({ where: { driveFileId: f.id }, select: { id: true } });
    if (ja) await prisma.contractLegacyFile.update({ where: { id: ja.id }, data: base });
    else await prisma.contractLegacyFile.create({ data: { ownerId: imp.ownerId, importId: imp.id, driveFileId: f.id, ...base, candidates: legacyCandidates([paiNome ?? "", f.name], clients) as any } });
    accepted.push({ id: f.id, name: f.name });
  }
  await prisma.contractLegacyImport.update({ where: { id: imp.id }, data: { pendingFolders: pend as any, state: pend.length ? "RUNNING" : imp.state, accessMode: "drive.file+picker" } });
  await auditEvent(prisma as any, "ContractLegacyImport", imp.id, "CREATE", { origin: "UI", actorId: actor.userId, actorEmail: actor.email, reason: `PICKER: ${accepted.length} aceito(s), ${rejected.length} recusado(s)` });
  return {
    ok: true,
    accepted,
    rejected,
    note: "Pastas escolhidas entram no inventário, mas só aparecem os itens que o Finance consegue acessar — selecione explicitamente os arquivos antigos que faltarem.",
  };
}
