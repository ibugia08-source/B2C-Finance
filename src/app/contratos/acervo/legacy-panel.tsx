"use client";
import { useState, useTransition } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatInstantBR } from "@/lib/format";
import { confirmLegacyFileAction, ignoreLegacyFileAction, legacyHashAction, legacyInventoryAction } from "@/lib/actions/contract-integrations";
import { GooglePickerButton } from "@/components/google-picker-button";
import { DRIVE_DISABLED_NOTICE } from "@/lib/contract-integrations/drive-policy";

type FileRow = {
  id: string;
  name: string;
  kind: string;
  parentFolderName: string | null;
  parentFolderId: string | null;
  sizeBytes: number | null;
  hash: string | null;
  modifiedTime: string | null;
  status: string;
  candidates: { clientId: string; name: string }[];
  confirmedClientId: string | null;
};

const TIPO: Record<string, string> = { GOOGLE_DOC: "Google Docs", DOCX: "DOCX", PDF: "PDF" };

export function LegacyPanel({
  canEdit,
  driveLigado,
  imp,
  files,
  clients,
}: {
  canEdit: boolean;
  /** Desligado: inventário, seletor, hash e "usar a pasta" (consultam o Drive) somem; confirmar/ignorar seguem. */
  driveLigado: boolean;
  imp: { state: string; filesFound: number; foldersScanned: number; pending: number; lastErrorCode: string | null; accessMode: string } | null;
  files: FileRow[];
  clients: { id: string; name: string }[];
}) {
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <div className="space-y-3">
      <Card>
        <CardContent className="p-4 space-y-2 text-sm">
          <p className="text-xs text-muted-foreground">
            Com a permissão <code>drive.file</code>, o Finance só lista o que ele criou ou o que foi concedido ao app (selecionado no seletor do Google) — o
            inventário pode estar INCOMPLETO. Escolher uma pasta não garante acesso ao que está dentro dela: selecione explicitamente os arquivos que faltarem. Nada é movido, excluído,
            compartilhado, enviado ou cobrado. A assinatura de um arquivo antigo nunca é presumida pelo nome.
          </p>
          {imp && (
            <p>
              Inventário: {imp.state === "COMPLETED" ? "concluído" : imp.state === "RUNNING" ? "em andamento" : imp.state} · {imp.filesFound} arquivo(s) · {imp.foldersScanned} pasta(s) lidas
              {imp.pending ? ` · ${imp.pending} pasta(s) na fila` : ""}{imp.lastErrorCode ? ` · último erro: ${imp.lastErrorCode}` : ""}
            </p>
          )}
          {!driveLigado && <p className="text-muted-foreground">{DRIVE_DISABLED_NOTICE} O inventário não é atualizado; os arquivos já listados podem ser confirmados ou ignorados.</p>}
          {canEdit && driveLigado && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => start(async () => { setMsg(null); const r = await legacyInventoryAction(); setMsg(r.ok ? "Inventário atualizado." : String(r.error)); })}>
              {imp?.state === "RUNNING" ? "Continuar inventário" : "Iniciar / atualizar inventário"}
            </Button>
          )}
          {canEdit && driveLigado && <GooglePickerButton purpose="legacy" label="Selecionar pastas/arquivos antigos no Drive…" />}
          {msg && <p role="status">{msg}</p>}
        </CardContent>
      </Card>
      {files.map((f) => <LegacyFile key={f.id} f={f} clients={clients} canEdit={canEdit} driveLigado={driveLigado} />)}
    </div>
  );
}

function LegacyFile({ f, clients, canEdit, driveLigado }: { f: FileRow; clients: { id: string; name: string }[]; canEdit: boolean; driveLigado: boolean }) {
  const [cliente, setCliente] = useState(f.confirmedClientId ?? f.candidates[0]?.clientId ?? "");
  const [pasta, setPasta] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) => start(async () => { setMsg(null); const r = await fn(); if (!r.ok) setMsg(r.error ?? "Falha."); });
  return (
    <Card>
      <CardContent className="p-3 space-y-1 text-sm">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium min-w-0 truncate">{f.name}</span>
          <span className="flex gap-1.5"><Badge variant="outline">{TIPO[f.kind] ?? f.kind}</Badge><Badge variant="secondary">{f.status}</Badge></span>
        </div>
        <p className="text-xs text-muted-foreground">
          Pasta: {f.parentFolderName ?? "—"} · {f.modifiedTime ? `modificado ${formatInstantBR(new Date(f.modifiedTime))}` : ""} · {f.hash ?? "hash não calculado"} · assinatura: não avaliada
        </p>
        {f.candidates.length > 0 && f.status === "DISCOVERED" && <p className="text-xs">Sugestão: {f.candidates.map((c) => c.name).join("; ")}</p>}
        {canEdit && f.status !== "IGNORED" && (
          <div className="flex flex-wrap items-center gap-2">
            {!f.hash && driveLigado && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => legacyHashAction(f.id))}>Calcular hash</Button>}
            {f.status !== "LINKED" && (
              <>
                <select className="h-9 max-w-xs rounded-md border border-input bg-background px-2 text-sm" value={cliente} onChange={(e) => setCliente(e.target.value)}>
                  <option value="">Cliente…</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                {f.parentFolderId && driveLigado && (
                  <label className="flex items-center gap-1.5 text-xs"><input type="checkbox" checked={pasta} onChange={(e) => setPasta(e.target.checked)} /> usar a pasta deste arquivo como pasta do cliente</label>
                )}
                <Button size="sm" variant="outline" disabled={pending || !cliente} onClick={() => run(() => confirmLegacyFileAction(f.id, cliente, pasta && driveLigado))}>Confirmar</Button>
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => ignoreLegacyFileAction(f.id))}>Ignorar</Button>
              </>
            )}
          </div>
        )}
        {msg && <p className="text-destructive">{msg}</p>}
      </CardContent>
    </Card>
  );
}
