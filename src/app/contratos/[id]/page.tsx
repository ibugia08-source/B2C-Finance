import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { prisma } from "@/lib/prisma";
import { formatBRL, formatDateBR, formatInstantBR } from "@/lib/format";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { TemplateEditDialog, type TemplateLite } from "../template-actions";
import { GeneratedContractActions } from "../generated-actions";
import { VariablesEditor } from "./variables-editor";
import { variaveisDoEditor } from "./variaveis-do-editor";
import { FormLinkCard, type FormLinkRow } from "./form-link-card";
import { TemplateVersions, type VersionView } from "./template-versions";
import { ensureLegacyVersion } from "@/lib/contracts/template-versions";
import {
  COMMERCIAL_TYPE_LABEL,
  BILLING_MODEL_LABEL,
  DURATION_TYPE_LABEL,
  TEMPLATE_STATUS_LABEL,
  templateStatusVariant,
  GENERATED_STATUS_LABEL,
  generatedStatusVariant,
} from "../_meta";
import { ArrowLeft, Download, FileSignature, AlertTriangle } from "lucide-react";

/** Detalhe do modelo: metadados, variáveis mapeadas e contratos gerados. */
export default async function TemplateDetailPage(props: { params: Promise<{ id: string }> }) {
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.visualizar");
  const canManageLinks = can(viewer, "contratos.gerar_contrato");
  const workspaceRoot = viewer.workspaceOwnerId ?? viewer.id;

  const template = await prisma.contractTemplate.findUnique({
    where: { id: params.id },
    include: {
      generated: {
        orderBy: { generatedAt: "desc" },
        include: {
          client: { select: { id: true, name: true } },
          documentVersion: { select: { id: true } },
        },
      },
    },
  });
  if (!template) notFound();

  await ensureLegacyVersion(template);
  const versionsRaw = await prisma.contractTemplateVersion.findMany({ where: { templateId: template.id }, orderBy: { version: "desc" } });
  const versions: VersionView[] = versionsRaw.map((v) => ({
    id: v.id, version: v.version, status: v.status, originalFileName: v.originalFileName, fileHash: v.fileHash, origin: v.origin,
    createdAt: v.createdAt.toISOString(), updatedAt: v.updatedAt.toISOString(), publishedAt: v.publishedAt?.toISOString() ?? null, variables: v.variables as any, blocks: v.blocks as any,
    acknowledgedStatics: v.acknowledgedStatics as any, analysis: v.analysis as any,
  }));
  // Gerar exige versão PUBLICADA (decisão humana); um modelo novo nasce só com o rascunho v1.
  const publicada = versionsRaw.some((v) => v.status === "PUBLISHED");
  const podeGerar = template.status === "ACTIVE" && publicada;
  const rascunho = versionsRaw.find((v) => v.status === "DRAFT") ?? null;
  const [formLinksRaw, clientOptions] = await Promise.all([
    prisma.contractFormLink.findMany({
      where: { templateId: template.id, ownerId: workspaceRoot },
      orderBy: { createdAt: "desc" },
      include: { client: { select: { name: true } } },
    }),
    prisma.client.findMany({
      orderBy: { name: "asc" },
      select: { id: true, name: true },
      take: 2000,
    }),
  ]);
  const formLinks: FormLinkRow[] = formLinksRaw.map((l) => ({
    id: l.id,
    token: l.token,
    active: l.active,
    submissions: l.submissions,
    clientName: l.client?.name ?? null,
    createdAtBR: formatInstantBR(l.createdAt),
  }));

  const variables = variaveisDoEditor(template.variables, rascunho?.variables);
  const warnings = (template.warnings as unknown as string[]) ?? [];
  const lite: TemplateLite = {
    id: template.id,
    name: template.name,
    description: template.description,
    commercialType: template.commercialType,
    billingModel: template.billingModel,
    durationType: template.durationType,
    durationMonths: template.durationMonths,
    monthlyAmount: template.monthlyAmount != null ? Number(template.monthlyAmount) : null,
    totalAmount: template.totalAmount != null ? Number(template.totalAmount) : null,
    defaultDueDay: template.defaultDueDay,
    includedServices: Array.isArray(template.includedServices)
      ? (template.includedServices as string[])
      : [],
    internalNotes: template.internalNotes,
    status: template.status,
  };

  const facts: [string, string][] = [
    ["Tipo comercial", template.commercialType ? COMMERCIAL_TYPE_LABEL[template.commercialType] : "—"],
    ["Prazo", template.durationType ? DURATION_TYPE_LABEL[template.durationType] : "—"],
    ["Duração", template.durationMonths != null ? `${template.durationMonths} meses` : "—"],
    ["Valor mensal", lite.monthlyAmount ? formatBRL(lite.monthlyAmount) : "—"],
    ["Valor total", lite.totalAmount ? formatBRL(lite.totalAmount) : "—"],
    ["Forma de pagamento", template.billingModel ? BILLING_MODEL_LABEL[template.billingModel] : "—"],
    ["Dia de vencimento", template.defaultDueDay != null ? `Dia ${template.defaultDueDay}` : "—"],
    ["Arquivo", template.originalFileName],
    ["Enviado em", formatInstantBR(template.createdAt)],
    ["Última atualização", formatInstantBR(template.updatedAt)],
  ];

  return (
    <div>
      <div className="mb-2">
        <Link href="/contratos/modelos" className="text-sm text-muted-foreground hover:underline inline-flex items-center gap-1">
          <ArrowLeft className="h-3 w-3" /> Voltar para os modelos de contrato
        </Link>
      </div>
      <PageHeader
        title={template.name}
        description={template.description ?? "Modelo de contrato DOCX"}
        actions={
          <div className="flex items-center gap-2">
            <Button variant="outline" asChild>
              <a href={`/api/arquivos/modelo/${template.id}`}>
                <Download className="h-4 w-4 mr-1" /> Baixar modelo
              </a>
            </Button>
            <TemplateEditDialog template={lite} />
            {podeGerar && (
              <Button asChild>
                <Link href={`/contratos/${template.id}/gerar`}>
                  <FileSignature className="h-4 w-4 mr-1" /> Gerar contrato a partir de Modelo
                </Link>
              </Button>
            )}
          </div>
        }
      />
      {!publicada && (
        <p role="status" className="mb-3 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-sm text-warning-ink" data-testid="modelo-rascunho">
          {rascunho
            ? `Modelo em rascunho (v${rascunho.version}): ainda não gera contratos. Em “Versões do modelo”, confira variáveis, textos fixos (ex.: foro) e cláusulas, salve o rascunho e publique.`
            : "Este modelo não tem versão publicada: não gera contratos."}
        </p>
      )}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 mb-3">
        <Card className="lg:col-span-1">
          <CardHeader className="pb-2">
            <CardTitle className="text-base flex items-center justify-between">
              Metadados comerciais
              <Badge variant={templateStatusVariant(template.status)}>
                {TEMPLATE_STATUS_LABEL[template.status]}
              </Badge>
            </CardTitle>
          </CardHeader>
          <CardContent>
            <dl className="space-y-1.5 text-sm">
              {facts.map(([k, v]) => (
                <div key={k} className="flex justify-between gap-3">
                  <dt className="text-muted-foreground">{k}</dt>
                  <dd className="font-medium text-right truncate">{v}</dd>
                </div>
              ))}
            </dl>
            {lite.includedServices.length > 0 && (
              <div className="mt-3">
                <p className="text-xs text-muted-foreground mb-1">Serviços incluídos</p>
                <div className="flex flex-wrap gap-1">
                  {lite.includedServices.map((s) => (
                    <Badge key={s} variant="secondary">{s}</Badge>
                  ))}
                </div>
              </div>
            )}
            {template.internalNotes && (
              <p className="mt-3 text-xs text-muted-foreground whitespace-pre-wrap">
                {template.internalNotes}
              </p>
            )}
          </CardContent>
        </Card>

        <Card className="lg:col-span-2">
          <CardHeader className="pb-2">
            <CardTitle className="text-base">
              Variáveis do modelo ({variables.length})
            </CardTitle>
          </CardHeader>
          <CardContent>
            {warnings.length > 0 && (
              <div className="mb-3 space-y-1">
                {warnings.map((w, i) => (
                  <p key={i} className="text-xs text-amber-600 flex gap-1.5">
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" /> {w}
                  </p>
                ))}
              </div>
            )}
            {variables.length === 0 ? (
              <p className="text-sm text-muted-foreground py-6 text-center">
                Nenhuma variável foi identificada neste modelo.
                <br />
                Confira se o documento utiliza variáveis no formato {"{{Nome da variável}}"}.
              </p>
            ) : (
              <VariablesEditor templateId={template.id} variables={variables} draftUpdatedAt={rascunho?.updatedAt.toISOString() ?? ""} />
            )}
          </CardContent>
        </Card>
      </div>

      <TemplateVersions templateId={template.id} versions={versions} canEdit={can(viewer, "contratos.editar")} />

      <FormLinkCard
        templateId={template.id}
        links={formLinks}
        clients={clientOptions}
        canManage={canManageLinks}
      />

      <h2 className="text-lg font-semibold mb-3">Contratos gerados com este modelo</h2>
      <Card>
        <CardContent className="p-0">
          {template.generated.length === 0 ? (
            <p className="text-center text-muted-foreground py-10 text-sm">
              Nenhum contrato gerado a partir deste modelo ainda.
            </p>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Contrato</TableHead>
                  <TableHead>Cliente</TableHead>
                  <TableHead>Gerado em</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Ações</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {template.generated.map((g) => (
                  <TableRow key={g.id}>
                    <TableCell className="font-medium max-w-xs">
                      <span className="block truncate">{g.name}</span>
                      {g.formLinkId && (
                        <Badge variant="outline" className="mt-0.5 text-[10px]">
                          via formulário
                        </Badge>
                      )}
                    </TableCell>
                    <TableCell>
                      {g.client ? (
                        <Link href={`/clientes/${g.client.id}`} className="hover:underline">
                          {g.client.name}
                        </Link>
                      ) : (
                        <span className="text-muted-foreground">—</span>
                      )}
                    </TableCell>
                    <TableCell>{formatInstantBR(g.generatedAt)}</TableCell>
                    <TableCell>
                      <Badge variant={generatedStatusVariant(g.status)}>
                        {GENERATED_STATUS_LABEL[g.status]}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      <GeneratedContractActions contract={g} integrated={!!g.documentVersion} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
