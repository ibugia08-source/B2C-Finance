import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { LegacyPanel } from "./legacy-panel";

/**
 * ACERVO DE CONTRATOS EXISTENTES (Etapa 3): inventário assistido do Drive.
 * Só leitura no Google; vínculo de cliente/pasta é decisão humana; nada é
 * enviado, cobrado ou marcado como assinado.
 */
export const dynamic = "force-dynamic";

export default async function AcervoPage() {
  const viewer = await requirePagePermission("contratos.visualizar", "/contratos/acervo");
  const [imp, files, clients] = await Promise.all([
    prisma.contractLegacyImport.findFirst({ orderBy: { createdAt: "desc" } }),
    prisma.contractLegacyFile.findMany({ orderBy: [{ status: "asc" }, { parentFolderName: "asc" }, { name: "asc" }], take: 300 }),
    prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
  ]);
  return (
    <div>
      <PageHeader
        title="Acervo de contratos (Drive)"
        description="Inventário dos arquivos existentes, com sugestões de cliente e confirmação manual."
        actions={<Link className="text-sm underline" href="/contratos">Voltar a Contratos</Link>}
      />
      <LegacyPanel
        canEdit={can(viewer, "contratos.editar")}
        driveLigado={contractDriveArchiveEnabled()}
        imp={imp ? { state: imp.state, filesFound: imp.filesFound, foldersScanned: imp.foldersScanned, pending: (imp.pendingFolders as unknown[]).length, lastErrorCode: imp.lastErrorCode, accessMode: imp.accessMode } : null}
        files={files.map((f) => ({
          id: f.id, name: f.name, kind: f.kind, parentFolderName: f.parentFolderName, parentFolderId: f.parentFolderId, sizeBytes: f.sizeBytes,
          hash: f.kind === "GOOGLE_DOC" ? (f.exportSha256 ? `sha256(export DOCX) ${f.exportSha256.slice(0, 12)}…` : null) : f.sha256Checksum ? `sha256 ${f.sha256Checksum.slice(0, 12)}…` : f.md5Checksum ? `md5 ${f.md5Checksum.slice(0, 12)}…` : null,
          modifiedTime: f.modifiedTime?.toISOString() ?? null, status: f.status, candidates: f.candidates as { clientId: string; name: string }[],
          confirmedClientId: f.confirmedClientId,
        }))}
        clients={clients}
      />
    </div>
  );
}
