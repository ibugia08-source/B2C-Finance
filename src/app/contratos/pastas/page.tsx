import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import type { DrivePermission } from "@/lib/google/drive";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { FoldersPanel, type FolderRow } from "./folders-panel";

/**
 * PASTAS DOS CLIENTES NO DRIVE (Etapa 3): vínculo cliente → folderId,
 * criação de "CONTRATO <cliente>", escolha entre homônimas e — só com raiz de
 * homologação — arquivo de teste para validar o arquivamento por versão.
 */
export const dynamic = "force-dynamic";

export default async function PastasPage() {
  const viewer = await requirePagePermission("contratos.visualizar", "/contratos/pastas");
  const [clients, folders, root, artifacts] = await Promise.all([
    prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.clientDriveFolder.findMany({}),
    prisma.contractDriveRoot.findFirst({ select: { folderId: true, name: true, environment: true, validatedAt: true } }),
    prisma.contractArtifact.findMany({
      where: { clientId: { not: null } },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: { id: true, clientId: true, fileName: true, role: true, archiveState: true, driveFileId: true, lastErrorCode: true },
    }),
  ]);
  const porCliente = new Map(folders.map((f) => [f.clientId, f]));
  const rows: FolderRow[] = clients.map((c) => {
    const f = porCliente.get(c.id);
    return {
      clientId: c.id,
      clientName: c.name,
      folder: f
        ? {
            state: f.state, folderId: f.folderId, folderName: f.folderName, origin: f.origin,
            candidates: f.candidates as { id: string; name: string }[], permissions: f.permissionsSummary as unknown as DrivePermission[],
            lastErrorCode: f.lastErrorCode,
          }
        : null,
      artifacts: artifacts.filter((a) => a.clientId === c.id).map((a) => ({ id: a.id, fileName: a.fileName, role: a.role, archiveState: a.archiveState, driveFileId: a.driveFileId, lastErrorCode: a.lastErrorCode })),
    };
  });
  return (
    <div>
      <PageHeader
        title="Pastas dos clientes (Drive)"
        description={root ? `Raiz: ${root.name ?? root.folderId} · ${root.environment === "HOMOLOGATION" ? "homologação" : "produção"}` : "Configure a pasta raiz em Configurações → Integrações → Google."}
        actions={<Link className="text-sm underline" href="/contratos">Voltar a Contratos</Link>}
      />
      <FoldersPanel rows={rows} canEdit={can(viewer, "contratos.editar") && !!root?.validatedAt} homologation={root?.environment === "HOMOLOGATION"} driveLigado={contractDriveArchiveEnabled()} />
    </div>
  );
}
