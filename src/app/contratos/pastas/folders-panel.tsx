"use client";
import { useMemo, useState, useTransition } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { confirmAction } from "@/components/ui/confirm-dialog";
import {
  archivePreviewAction,
  chooseHomonymFolderAction,
  createClientFolderAction,
  createTestArtifactAction,
  linkClientFolderAction,
  requestArchiveAction,
  unlinkClientFolderAction,
} from "@/lib/actions/contract-integrations";
import type { DrivePermission } from "@/lib/google/drive";
import { Permissoes } from "@/app/configuracoes/integracoes/google/google-panel";
import { GooglePickerButton } from "@/components/google-picker-button";
import { DRIVE_DISABLED_NOTICE } from "@/lib/contract-integrations/drive-policy";

export type FolderRow = {
  clientId: string;
  clientName: string;
  folder: {
    state: string;
    folderId: string | null;
    folderName: string;
    origin: string;
    candidates: { id: string; name: string }[];
    permissions: DrivePermission[];
    lastErrorCode: string | null;
  } | null;
  artifacts: { id: string; fileName: string; role: string; archiveState: string; driveFileId: string | null; lastErrorCode: string | null }[];
};

const ESTADO: Record<string, string> = {
  ACTIVE: "Pasta vinculada",
  PENDING_CREATE: "Criação pendente",
  NEEDS_CHOICE: "Escolher entre homônimas",
  ERROR: "Erro",
};

export function FoldersPanel({ rows, canEdit, homologation, driveLigado }: { rows: FolderRow[]; canEdit: boolean; homologation: boolean; driveLigado: boolean }) {
  const [filtro, setFiltro] = useState("");
  const vis = useMemo(() => rows.filter((r) => r.clientName.toLowerCase().includes(filtro.toLowerCase())).slice(0, 60), [rows, filtro]);
  return (
    <div className="space-y-3">
      {!driveLigado && <p className="text-sm text-muted-foreground">{DRIVE_DISABLED_NOTICE} Vincular, escolher, criar e arquivar ficam indisponíveis; os vínculos existentes continuam listados e podem ser desfeitos.</p>}
      <Input placeholder="Filtrar clientes" value={filtro} onChange={(e) => setFiltro(e.target.value)} className="max-w-sm" />
      {vis.map((r) => <FolderCard key={r.clientId} r={r} canEdit={canEdit} drive={canEdit && driveLigado} homologation={homologation} />)}
    </div>
  );
}

/** `canEdit`: ações locais (desvincular, arquivo de teste privado). `drive`: as que consultam ou mudam o Drive. */
function FolderCard({ r, canEdit, drive, homologation }: { r: FolderRow; canEdit: boolean; drive: boolean; homologation: boolean }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [ref, setRef] = useState("");
  const [semAntiga, setSemAntiga] = useState(false);
  const [preview, setPreview] = useState<{ artifactId: string; folderName: string; permissions: DrivePermission[]; blockers: string[]; ackHash: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, okText: string | ((r: any) => string), after?: (r: any) => void) =>
    start(async () => {
      setMsg(null);
      const res = await fn();
      if (res.ok) {
        setMsg({ ok: true, text: typeof okText === "function" ? okText(res) : okText });
        after?.(res);
      } else setMsg({ ok: false, text: res.error ?? "Falha." });
    });
  const f = r.folder;
  async function criarMesmoAssim() {
    const ok = await confirmAction({
      title: "Criar outra pasta com o mesmo nome?",
      description: "Já existem pastas com este nome na raiz. Uma nova pasta será criada ao lado delas — nenhuma é unida, movida ou excluída.",
      confirmLabel: "Criar nova pasta",
    });
    if (ok) run(() => createClientFolderAction(r.clientId, true, true), (x) => (x.lastState === "COMPLETED" ? "Pasta criada." : `Criação não concluída agora (${x.lastState}).`));
  }
  return (
    <Card>
      <CardContent className="p-4 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="font-medium">{r.clientName}</p>
          <Badge variant={f?.state === "ACTIVE" ? "secondary" : "outline"}>{f ? ESTADO[f.state] ?? f.state : "Sem pasta"}</Badge>
        </div>
        {f?.state === "ACTIVE" && (
          <div className="text-sm">
            <p>{f.folderName} <code className="text-[11px] text-muted-foreground">{f.folderId}</code> · {f.origin === "CREATED" ? "criada pelo Finance" : "vinculada"}</p>
            <Permissoes perms={f.permissions} />
          </div>
        )}
        {f?.state === "NEEDS_CHOICE" && (
          <div className="space-y-1 text-sm">
            <p className="text-warning-ink">Há {f.candidates.length} pasta(s) chamada(s) “{f.folderName}”. Escolha pelo ID — o Finance não une nem escolhe sozinho.</p>
            {drive && f.candidates.map((c) => (
              <div key={c.id} className="flex flex-wrap items-center gap-2">
                <code className="text-xs">{c.id}</code>
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => chooseHomonymFolderAction(r.clientId, c.id), "Pasta escolhida e validada.")}>Usar esta</Button>
              </div>
            ))}
            {drive && <Button size="sm" variant="outline" disabled={pending} onClick={criarMesmoAssim}>Nenhuma destas — criar nova</Button>}
            {drive && <GooglePickerButton purpose="client_folder" clientId={r.clientId} label="Escolher outra pasta no Drive…" />}
          </div>
        )}
        {f?.state === "PENDING_CREATE" && <p className="text-sm text-warning-ink">Criação pendente{f.lastErrorCode ? ` (${f.lastErrorCode})` : ""} — veja a fila de atenção em Contratos.</p>}
        {drive && (!f || f.state === "ERROR") && (
          <div className="space-y-2">
            <div className="flex flex-wrap gap-2">
              <Input className="max-w-md" placeholder="ID ou link da pasta existente do cliente" value={ref} onChange={(e) => setRef(e.target.value)} />
              <Button size="sm" variant="outline" disabled={pending || !ref.trim()} onClick={() => run(() => linkClientFolderAction(r.clientId, ref), "Pasta validada e vinculada.")}>Vincular pasta</Button>
              <GooglePickerButton purpose="client_folder" clientId={r.clientId} label="Escolher pasta no Drive…" />
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs">
                <input type="checkbox" checked={semAntiga} onChange={(e) => setSemAntiga(e.target.checked)} /> Conferi no Drive: não há pasta antiga deste cliente para usar
              </label>
              <Button size="sm" variant="outline" disabled={pending || !semAntiga} onClick={() => run(() => createClientFolderAction(r.clientId, semAntiga, false), (x) => (x.lastState === "COMPLETED" ? "Pasta criada." : `Criação não concluída agora (${x.lastState}).`))}>
                Criar “CONTRATO {r.clientName.toLocaleUpperCase("pt-BR")}”
              </Button>
            </div>
          </div>
        )}
        {canEdit && f?.state === "ACTIVE" && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => unlinkClientFolderAction(r.clientId), "Vínculo desfeito (a pasta continua no Drive).")}>Desvincular</Button>
            {homologation && (
              <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => createTestArtifactAction(r.clientId), "Arquivo de teste criado no armazenamento privado.")}>Gerar arquivo de teste</Button>
            )}
          </div>
        )}
        {r.artifacts.length > 0 && (
          <ul className="text-sm divide-y">
            {r.artifacts.map((a) => (
              <li key={a.id} className="py-1 flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 truncate">{a.fileName} <span className="text-xs text-muted-foreground">· {a.role} · {a.archiveState}{a.lastErrorCode ? ` · ${a.lastErrorCode}` : ""}</span></span>
                {drive && (a.archiveState === "NOT_REQUESTED" || a.archiveState === "ERROR") && (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => archivePreviewAction(a.id), "Confira as permissões antes de arquivar.", (p) => setPreview({ artifactId: a.id, ...p }))}>
                    Arquivar no Drive…
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {preview && (
          <div className="rounded-md border p-3 space-y-2">
            <p className="text-sm font-medium">Quem enxerga a pasta “{preview.folderName}”</p>
            <Permissoes perms={preview.permissions} />
            {preview.blockers.length > 0 ? (
              <p className="text-sm text-destructive">A pasta está aberta a qualquer pessoa com o link — o arquivo NÃO será gravado nela.</p>
            ) : (
              <Button size="sm" disabled={pending} onClick={() => run(() => requestArchiveAction(preview.artifactId, preview.ackHash), (x) => (x.lastState === "COMPLETED" ? "Arquivado no Drive (conteúdo conferido)." : `Arquivamento não concluído agora (${x.lastState}) — veja a fila de atenção.`), () => setPreview(null))}>
                Confirmo — arquivar nesta pasta
              </Button>
            )}
          </div>
        )}
        {msg && <p className={`text-sm ${msg.ok ? "text-success-ink" : "text-destructive"}`}>{msg.text}</p>}
      </CardContent>
    </Card>
  );
}
