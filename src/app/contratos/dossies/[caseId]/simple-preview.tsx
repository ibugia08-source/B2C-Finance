import type { ReactNode } from "react";
import { PdfPreview } from "./pdf-preview";
import { EditableDocument } from "./editable-document";
import { DocumentEditingBoundary } from "./document-edit-context";

/**
 * PRÉVIA E AJUSTES (fluxo "modelo aprovado", 26/10/2026): estado em uma linha, aviso curto de fonte
 * substituída (não é bloqueio), o PDF integral da versão aberta e — ABAIXO dele, na mesma tela — o chat que
 * aplica pedidos expressos; a confirmação "Contrato revisado e aprovado" junto do documento. Sem painéis técnicos abertos.
 * Sem PDF desta versão: diz que está sendo preparado (ou o erro real) — nunca mostra o PDF de outra versão.
 * Com PDF: carregando / erro recuperável / sem visualizador são ditos (PdfPreview) — nunca uma área vazia.
 */
export function SimplePreview(p: {
  versionNumber: number;
  approved: boolean;
  status: { text: string; problem: boolean };
  fontWarnings: string[];
  pdfUrl: string | null;
  pdfDownloadUrl: string | null;
  docxDownloadUrl: string | null;
  pdfUnavailable: string;
  chat: ReactNode;
  approve: ReactNode;
  live?: ReactNode;
  editContext?: { caseId: string; versionId: string };
  detailsHref: string;
}) {
  return (
    <DocumentEditingBoundary><div className="space-y-4" data-testid="previa-simples">
      <p role="status" data-testid="estado-previa" className={`text-sm ${p.status.problem ? "text-warning-ink" : "text-muted-foreground"}`}>
        v{p.versionNumber}: {p.status.text}
      </p>
      {p.live}
      <section aria-labelledby="pdf-t" className="space-y-2" data-testid="previa-pdf">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="pdf-t" className="text-base font-semibold">Documento — v{p.versionNumber}{p.approved ? " (aprovado)" : ""}</h2>
          <span className="flex flex-wrap gap-3 text-sm">
            {p.pdfDownloadUrl && <a className="underline" href={p.pdfDownloadUrl}>Baixar PDF</a>}
            {p.docxDownloadUrl && <a className="underline" href={p.docxDownloadUrl}>Baixar DOCX</a>}
          </span>
        </div>
        {p.fontWarnings.map((f, i) => (
          <p key={i} role="note" data-testid="aviso-fontes" className="rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-ink">
            {f} O PDF pode diferir do Word nessas fontes (espaçamento e quebras) — confira a prévia. Não é bloqueio.
          </p>
        ))}
        {p.pdfUrl ? (
          p.editContext ? <EditableDocument key={p.pdfUrl} {...p.editContext} title={`Documento da versão ${p.versionNumber}`} src={p.pdfUrl} downloadUrl={p.pdfDownloadUrl} /> : <PdfPreview key={p.pdfUrl} title={`PDF da versão ${p.versionNumber}`} src={p.pdfUrl} downloadUrl={p.pdfDownloadUrl} />
        ) : (
          <p className="rounded-md border p-6 text-center text-sm text-muted-foreground" data-testid="pdf-indisponivel">{p.pdfUnavailable}</p>
        )}
      </section>
      {p.approve}
      <section aria-label="Chat do contrato" data-testid="chat-abaixo">{p.chat}</section>
      <p className="text-xs text-muted-foreground">
        <a className="underline" href={p.detailsHref}>Versões, comparação e detalhes técnicos</a>
      </p>
    </div></DocumentEditingBoundary>
  );
}
