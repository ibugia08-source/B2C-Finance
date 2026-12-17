"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import {
  archiveVersionDocumentsAction,
  checkExternalChangeAction,
  googleDocsCopyAction,
  importExternalEditAction,
  renderVersionNowAction,
  versionArchivePreviewAction,
  visualCheckAction,
} from "@/lib/actions/contract-integrations";
import { Permissoes } from "@/app/configuracoes/integracoes/google/google-panel";
import { DRIVE_DISABLED_NOTICE } from "@/lib/contract-integrations/drive-policy";
import type { DrivePermission } from "@/lib/google/drive";

type Art = { id: string; fileName: string; format: string; archiveState: string; driveFileId: string | null; visualCheckState: string | null; lastErrorCode: string | null };

const FORMATO: Record<string, string> = { DOCX: "DOCX", PDF: "PDF", GOOGLE_DOC: "Google Docs (cópia convertida)", BINARY: "Arquivo" };

/** `driveLigado` falso: arquivar, cópia Google Docs e "Verificar alteração" somem; PDF privado e conferência visual seguem. */
export function DocumentActions({ versionId, hasPdf, superseded, signed, hasClientFolder, driveLigado, artifacts }: { versionId: string; hasPdf: boolean; superseded: boolean; signed: boolean; hasClientFolder: boolean; driveLigado: boolean; artifacts: Art[] }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [preview, setPreview] = useState<{ folderName: string; permissions: DrivePermission[]; blockers: string[]; ackHash: string; para: "arquivo" | "gdoc" } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, ok: (r: any) => string) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: ok(r) } : { ok: false, text: r.error ?? "Falha." });
    });
  const prever = (para: "arquivo" | "gdoc") =>
    start(async () => {
      setMsg(null);
      const r: any = await versionArchivePreviewAction(versionId);
      if (!r.ok) return setMsg({ ok: false, text: r.error });
      setPreview({ folderName: r.folderName, permissions: r.permissions, blockers: r.blockers, ackHash: r.ackHash, para });
    });
  return (
    <div className="space-y-3 border-t pt-3">
      <div className="flex flex-wrap gap-2">
        {!hasPdf && !superseded && (
          <Button size="sm" disabled={pending} onClick={() => run(() => renderVersionNowAction(versionId), (r) => (r.lastState === "COMPLETED" ? "PDF pronto." : `Renderização em andamento (${r.lastState}). Recarregue em instantes.`))}>
            Gerar PDF (worker privado)
          </Button>
        )}
        {driveLigado && hasClientFolder && !superseded && (
          <>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => prever("arquivo")}>Arquivar DOCX/PDF no Drive…</Button>
            {!signed && <Button size="sm" variant="outline" disabled={pending} onClick={() => prever("gdoc")}>Preparar cópia editável no Google Docs…</Button>}
          </>
        )}
      </div>
      {!driveLigado && <p className="text-xs text-muted-foreground">{DRIVE_DISABLED_NOTICE}</p>}
      {driveLigado && !hasClientFolder && <p className="text-xs text-muted-foreground">Vincule a pasta do cliente em Contratos → Pastas dos clientes para arquivar no Drive.</p>}
      {preview && (
        <div className="rounded-md border p-3 space-y-2">
          <p className="text-sm font-medium">Quem enxerga a pasta “{preview.folderName}” (inclui permissões herdadas)</p>
          <Permissoes perms={preview.permissions} />
          {preview.para === "gdoc" && (
            <p className="text-xs text-warning-ink">A conversão para Google Docs pode alterar o layout. A cópia fica marcada para conferência visual; o PDF congelado continua sendo a referência.</p>
          )}
          {preview.blockers.length > 0 ? (
            <p className="text-sm text-destructive">A pasta está aberta a qualquer pessoa com o link — nada será gravado nela.</p>
          ) : (
            <Button
              size="sm"
              disabled={pending}
              onClick={() =>
                run(
                  () => (preview.para === "arquivo" ? archiveVersionDocumentsAction(versionId, preview.ackHash) : googleDocsCopyAction(versionId, preview.ackHash)),
                  (r) => (preview.para === "arquivo" ? `Arquivamento: ${(r.states ?? []).join(", ") || "nada pendente"}.` : `Cópia Google Docs: ${r.lastState}.`)
                )
              }
            >
              Confirmo — gravar nesta pasta
            </Button>
          )}
        </div>
      )}
      {artifacts.length > 0 && (
        <ul className="divide-y text-sm">
          {artifacts.map((a) => (
            <li key={a.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="block truncate">{a.fileName}</span>
                <span className="text-xs text-muted-foreground">{FORMATO[a.format] ?? a.format} · Drive: {a.archiveState}{a.lastErrorCode ? ` (${a.lastErrorCode})` : ""}</span>
              </span>
              <span className="flex flex-wrap items-center gap-2">
                {a.format === "GOOGLE_DOC" && a.visualCheckState && <Badge variant="outline">Conferência visual: {a.visualCheckState === "PENDING" ? "pendente" : a.visualCheckState === "CONFIRMED" ? "conferida" : "reprovada"}</Badge>}
                {a.format === "GOOGLE_DOC" && a.archiveState === "SYNCED" && a.visualCheckState === "PENDING" && (
                  <>
                    <a className="text-xs underline" href={`https://docs.google.com/document/d/${a.driveFileId}/edit`} target="_blank" rel="noopener noreferrer">Abrir no Google Docs</a>
                    <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => visualCheckAction(a.id, "CONFIRMED"), () => "Conversão conferida.")}>Layout conferido</Button>
                    <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => visualCheckAction(a.id, "REJECTED"), () => "Conversão reprovada (use o DOCX/PDF).")}>Layout diferente</Button>
                  </>
                )}
                {driveLigado && (a.format === "GOOGLE_DOC" || a.format === "DOCX") && a.archiveState === "SYNCED" && !signed && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      start(async () => {
                        setMsg(null);
                        const c: any = await checkExternalChangeAction(a.id);
                        if (!c.ok) return setMsg({ ok: false, text: c.error });
                        if (!c.changed) return setMsg({ ok: true, text: "Sem alteração no Drive." });
                        if (!window.confirm("O arquivo foi alterado no Drive. Importar como NOVA versão candidata? A versão atual será substituída (nada assinado é tocado).")) return;
                        const r: any = await importExternalEditAction(a.id);
                        setMsg(r.ok ? { ok: true, text: `Versão ${r.versionNumber} criada a partir da alteração externa — revise.` } : { ok: false, text: r.error });
                      })
                    }
                  >
                    Verificar alteração no Drive
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-success-ink" : "text-destructive"}`}>{msg.text}</p>}
    </div>
  );
}
