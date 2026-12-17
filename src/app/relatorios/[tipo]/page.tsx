import Link from "next/link";
import { formatInstantBR } from "@/lib/format";
import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { prisma } from "@/lib/prisma";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { markOverdueBillings } from "@/lib/services/billing-metrics";
import { acessoAoRelatorio, executarRelatorio } from "@/lib/reports/run";
import { domainContextFor } from "@/lib/auth/domain-session";
import { parseReportQuery, parsePresentation, type SearchParams } from "@/lib/reports/query";
import { periodLabel } from "@/lib/period";
import { presentReport } from "@/lib/reports/present";
import { responsaveisCadastrados, opcoesDaCarteira } from "@/lib/reports/options";
import { ReportControls } from "@/components/report/report-controls";
import { ReportTable } from "@/components/report/report-table";
import { SavedViews } from "@/components/saved-views";
import { ChartCard, HBarList } from "@/components/charts";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { ArrowLeft } from "lucide-react";
import { BrandLogo } from "@/components/brand";

export default async function RelatorioPage(
  props: {
    params: Promise<{ tipo: string }>;
    searchParams?: Promise<SearchParams>;
  }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const viewer = await requirePagePermission("relatorios.visualizar");
  // Existe + permissão por relatório (ex.: folha exige folha.visualizar):
  // a MESMA pergunta da exportação e da futura API (lib/reports/run).
  const ctx = await domainContextFor(viewer);
  const acesso = acessoAoRelatorio(ctx, params.tipo);
  if (!acesso.ok && acesso.code === "NAO_ENCONTRADO") notFound();
  if (!acesso.ok) redirect("/acesso-restrito");
  const def = acesso.def;

  await markOverdueBillings();

  const sp = searchParams ?? {};
  const query = parseReportQuery(sp);
  const pres = parsePresentation(sp);
  const rows = await executarRelatorio(ctx, def, query);
  const presented = presentReport(def, rows, pres);

  // Opções dos selects (pequenas, só id+nome)
  const needs = (f: string) => def.filterFields.includes(f as any);
  const precisaCarteira = needs("segmento") || needs("origem") || needs("uf");
  const [clients, services, contracts, categories, responsaveis, carteira] = await Promise.all([
    needs("cliente") ? prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
    needs("servico") ? prisma.service.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
    needs("contrato") ? prisma.contract.findMany({ select: { id: true, title: true }, orderBy: { title: "asc" } }) : [],
    needs("categoria") ? prisma.category.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [],
    // Responsável é LISTA do que já existe na plataforma, não campo livre.
    needs("responsavel") ? responsaveisCadastrados() : ([] as string[]),
    precisaCarteira ? opcoesDaCarteira() : { segmentos: [], origens: [], ufs: [] },
  ]);

  // Gráfico: distribuição da 1ª coluna monetária pela 1ª coluna de texto
  // (ou pelos grupos, quando agrupado).
  const moneyCol = presented.columns.find((c) => c.kind === "money" && c.total);
  const labelCol = presented.columns.find((c) => c.kind === "text");
  let chartItems: { label: string; value: number }[] = [];
  if (pres.grafico && moneyCol) {
    const grouped = presented.groups[0]?.label !== null;
    if (grouped) {
      chartItems = presented.groups.map((g) => ({
        label: g.label ?? "—",
        value: Math.abs(g.subtotals[moneyCol.key] ?? 0),
      }));
    } else if (labelCol) {
      const map = new Map<string, number>();
      for (const r of rows) {
        const label = String(r[labelCol.key] ?? "—");
        map.set(label, (map.get(label) ?? 0) + Math.abs(Number(r[moneyCol.key] ?? 0)));
      }
      chartItems = Array.from(map.entries())
        .map(([label, value]) => ({ label, value }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 8);
    }
  }

  return (
    <div>
      <div className="print:hidden">
        <PageHeader
          title={def.title}
          description={`${def.description} · ${periodLabel(query.period)}`}
          actions={
            <Button variant="outline" size="sm" asChild>
              <Link href="/relatorios"><ArrowLeft className="h-4 w-4 mr-1" /> Relatórios</Link>
            </Button>
          }
        />
        <div className="mb-3">
          <SavedViews module={`relatorio-${def.key}`} />
        </div>
        <Card className="mb-5">
          <CardContent className="p-4">
            <ReportControls
              reportKey={def.key}
              canExport={can(viewer, "relatorios.exportar")}
              filterFields={def.filterFields}
              columns={def.columns.map((c) => ({ key: c.key, label: c.label }))}
              groupOptions={def.groupOptions.map((k) => ({
                key: k,
                label: def.columns.find((c) => c.key === k)?.label ?? k,
              }))}
              statusOptions={def.statusOptions}
              tipoOptions={def.tipoOptions}
              clients={clients}
              services={services}
              contracts={contracts.map((c: any) => ({ id: c.id, name: c.title }))}
              categories={categories}
              responsaveis={responsaveis}
              segmentos={carteira.segmentos}
              origens={carteira.origens}
              ufs={carteira.ufs}
            />
          </CardContent>
        </Card>
      </div>

      {/* Cabeçalho de impressão — logo, título e período, na ordem que o
          manual de marca fixa para documento gerado. */}
      <div className="mb-4 hidden print:block">
        <BrandLogo height={32} className="mb-3" />
        <h1 className="text-xl font-semibold">{def.title} — B2C Finance</h1>
        <p className="text-sm text-muted-foreground">
          {def.description} · {periodLabel(query.period)} · gerado em {formatInstantBR(new Date())}
        </p>
      </div>

      {pres.grafico && chartItems.length > 0 && (
        <div className="mb-5">
          <ChartCard title={`${moneyCol!.label} por ${pres.agrupar ? presented.columns.find((c) => c.key === pres.agrupar)?.label ?? "grupo" : labelCol?.label ?? ""}`}>
            <HBarList items={chartItems} />
          </ChartCard>
        </div>
      )}

      <Card>
        <CardContent className="p-0 overflow-x-auto">
          <ReportTable presented={presented} showTotals={pres.totais} />
        </CardContent>
      </Card>

      {/* Rodapé de impressão — assinatura institucional. A paginação em si
          fica com o diálogo de impressão do navegador: HTML não numera
          página sem motor de mídia paginada. */}
      <p className="mt-4 hidden border-t pt-2 text-caption text-muted-foreground print:block">
        B2C Finance · Um produto B2C Gestão
      </p>
    </div>
  );
}
