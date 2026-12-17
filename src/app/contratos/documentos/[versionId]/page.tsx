import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { renderConfig } from "@/lib/contract-render/config";
import { driveFolderUrl } from "@/lib/contract-integrations/version-documents";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { DocumentActions } from "./document-actions";
import { ReviewPanel } from "./review-panel";
import { PdfPreview } from "@/app/contratos/dossies/[caseId]/pdf-preview";
import { loadReviewData } from "./review-data";

/**
 * DOCUMENTO DE UMA VERSÃO (Etapa 4): modelo e versão usados, estado, hashes,
 * achados da geração, PDF autenticado, downloads, pasta do Drive e arquivo.
 * Etapa 5: revisão determinística e por agentes, com decisão humana por achado.
 * Nada aqui aprova: aprovação humana é da Etapa 7.
 */
export const dynamic = "force-dynamic";

const ESTADO: Record<string, string> = { DRAFT: "Rascunho", APPROVED: "Aprovada", SUPERSEDED: "Substituída", SIGNED: "Assinada" };
const DOC_STATE: Record<string, string> = {
  INTAKE: "Entrada", NEEDS_INFO: "Faltam dados", DRAFT: "Rascunho", IN_REVIEW: "Em revisão", CHANGES_REQUIRED: "Ajustes necessários",
  READY_FOR_APPROVAL: "Pronto para revisão humana (não aprovado)", APPROVED: "Aprovado", SUPERSEDED: "Substituído", CANCELED: "Cancelado",
};

export default async function DocumentoPage(props: { params: Promise<{ versionId: string }> }) {
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.visualizar", `/contratos/documentos/${params.versionId}`);
  const v = await prisma.contractDocumentVersion.findFirst({
    where: { id: params.versionId },
    include: {
      case: { select: { id: true, title: true, documentState: true, signatureState: true, clientId: true, client: { select: { name: true } } } },
      templateVersion: { select: { version: true, fileHash: true, status: true, template: { select: { id: true, name: true } } } },
      renderJobs: { orderBy: { attempt: "desc" }, take: 3 },
      artifacts: { orderBy: { createdAt: "desc" } },
    },
  });
  if (!v) notFound();
  const outras = await prisma.contractDocumentVersion.findMany({ where: { caseId: v.caseId }, orderBy: { versionNumber: "desc" }, select: { id: true, versionNumber: true, status: true, origin: true, createdAt: true } });
  const pasta = v.case.clientId ? await prisma.clientDriveFolder.findFirst({ where: { clientId: v.case.clientId }, select: { folderId: true, folderName: true, state: true } }) : null;
  const job = v.renderJobs[0] ?? null;
  const previews = v.artifacts.filter((a) => a.format === "PNG").map((a) => (a.provenance as any)?.page as number).filter(Boolean).sort((a, b) => a - b);
  const findings = ((v.generationFindings as any[]) ?? []).filter((f) => f.code !== "CLAUSE_EXCLUDED");
  const plan = v.clausePlan as any;
  const canDownload = can(viewer, "contratos.baixar_contrato");
  const revisao = await loadReviewData(v.id, v.caseId);
  const linha = (rotulo: string, valor: React.ReactNode) => (
    <div><dt className="text-xs text-muted-foreground">{rotulo}</dt><dd className="text-sm break-all">{valor}</dd></div>
  );
  return (
    <div>
      <PageHeader
        title={`${v.case.title} — v${v.versionNumber}`}
        description={v.case.client?.name ?? "Dossiê sem cliente"}
        actions={<><Link className="text-sm underline" href={`/contratos/dossies/${v.case.id}?v=${v.id}`}>Abrir o dossiê integrado</Link><Link className="text-sm underline" href="/contratos">Voltar a Contratos</Link></>}
      />
      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-1">
          <CardContent className="p-4 space-y-3">
            <div className="flex flex-wrap gap-1.5">
              <Badge variant="secondary">{ESTADO[v.status] ?? v.status}</Badge>
              {v.origin === "EXTERNAL_EDIT" && <Badge variant="outline">Alteração externa (candidata)</Badge>}
              <Badge variant="outline">Documento: {DOC_STATE[v.case.documentState] ?? v.case.documentState}</Badge>
            </div>
            <dl className="grid gap-2">
              {linha("Modelo", v.templateVersion ? <Link className="underline" href={`/contratos/${v.templateVersion.template.id}`}>{v.templateVersion.template.name} · versão {v.templateVersion.version}</Link> : "modelo anterior à biblioteca versionada")}
              {linha("Gerado em", v.createdAt.toLocaleString("pt-BR"))}
              {linha("Hash do DOCX (sha256)", v.docxHash ?? "—")}
              {linha("Hash do PDF (sha256)", v.pdfHash ? <span>{v.pdfHash} <span className="text-xs text-muted-foreground">(congelado)</span></span> : "ainda não renderizado")}
              {linha("Hash do modelo", v.templateFileHash ?? "—")}
              {linha("Renderizador", v.renderer ?? (job ? `job ${job.state}${job.failureCode ? ` (${job.failureCode})` : ""}` : renderConfig().ok ? "não solicitado" : "worker não configurado"))}
              {job?.fontsMissing && (job.fontsMissing as string[]).length > 0 && linha("Fontes substituídas", <span className="text-warning-ink">{(job.fontsMissing as string[]).join(", ")}</span>)}
              {plan && linha("Cláusulas", <span>{(plan.included ?? []).join(", ") || "—"}{(plan.excluded ?? []).length ? ` · fora: ${plan.excluded.map((x: any) => x.id).join(", ")}` : ""}</span>)}
              {linha("Pasta do cliente no Drive", pasta?.state === "ACTIVE" && pasta.folderId ? <a className="underline" href={driveFolderUrl(pasta.folderId)} target="_blank" rel="noopener noreferrer">{pasta.folderName}</a> : "não vinculada")}
            </dl>
            {canDownload && (
              <div className="flex flex-wrap gap-2 text-sm">
                <a className="underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=docx&baixar=1`}>Baixar DOCX</a>
                {v.pdfHash && <a className="underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1`}>Baixar PDF</a>}
              </div>
            )}
            <div>
              <p className="text-xs text-muted-foreground mb-1">Versões do dossiê</p>
              <ul className="text-sm">
                {outras.map((o) => (
                  <li key={o.id}>
                    {o.id === v.id ? <strong>v{o.versionNumber}</strong> : <Link className="underline" href={`/contratos/documentos/${o.id}`}>v{o.versionNumber}</Link>} · {ESTADO[o.status] ?? o.status}
                    {o.origin === "EXTERNAL_EDIT" ? " · externa" : ""} · {o.createdAt.toLocaleDateString("pt-BR")}
                  </li>
                ))}
              </ul>
            </div>
          </CardContent>
        </Card>
        <Card className="lg:col-span-2">
          <CardContent className="p-4 space-y-3">
            {findings.length > 0 && (
              <div className="rounded-md border p-3">
                <p className="text-sm font-medium">Achados para revisão ({findings.length})</p>
                <ul className="list-disc pl-5 text-sm">{findings.map((f, i) => <li key={i}>{f.message}</li>)}</ul>
                <p className="text-[11px] text-muted-foreground mt-1">A busca por dados de outros clientes é heurística: não garante encontrar todo dado residual.</p>
              </div>
            )}
            {v.pdfHash && canDownload ? (
              <PdfPreview key={v.id} title={`PDF da versão ${v.versionNumber}`} src={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf`} downloadUrl={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1`} />
            ) : (
              <p className="text-sm text-muted-foreground">PDF ainda não disponível. A renderização acontece no worker privado; nenhum serviço público de conversão é usado.</p>
            )}
            {previews.length > 0 && canDownload && (
              <div className="flex flex-wrap gap-2">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                {previews.map((n) => <img key={n} alt={`Prévia da página ${n}`} src={`/api/contratos/documentos/${v.id}/arquivo?tipo=pagina&n=${n}`} className="h-40 rounded border" />)}
              </div>
            )}
            {can(viewer, "contratos.editar") && (
              <DocumentActions
                versionId={v.id}
                hasPdf={!!v.pdfHash}
                superseded={v.status === "SUPERSEDED"}
                signed={v.status === "SIGNED"}
                hasClientFolder={pasta?.state === "ACTIVE"}
                driveLigado={contractDriveArchiveEnabled()}
                artifacts={v.artifacts.filter((a) => a.format !== "PNG").map((a) => ({ id: a.id, fileName: a.fileName, format: a.format, archiveState: a.archiveState, driveFileId: a.driveFileId, visualCheckState: a.visualCheckState, lastErrorCode: a.lastErrorCode }))}
              />
            )}
            <ReviewPanel versionId={v.id} data={revisao} canEdit={can(viewer, "contratos.editar")} canReview={can(viewer, "contratos.revisar")} superseded={v.status === "SUPERSEDED"} />
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
