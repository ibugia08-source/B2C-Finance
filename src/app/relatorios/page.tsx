import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { requirePagePermission } from "@/lib/auth/viewer";
import { REPORTS, canViewReport } from "@/lib/reports/registry";
import { Card, CardContent } from "@/components/ui/card";
import { FileBarChart2, ArrowRight } from "lucide-react";
import { ListasDoMes } from "@/components/listas-do-mes";
import { getRecebimentosMes } from "@/lib/metrics/recebimentos-mes";
import { clientesAtivosDoMes, pagouFaltaDoMes } from "@/lib/services/listas-do-mes";
import { parseMonthParam } from "@/lib/format";
import { mesCivilAtual } from "@/lib/civil-date";

export default async function RelatoriosPage(props: {
  searchParams?: Promise<{ mes?: string }>;
}) {
  // Next 15: searchParams é assíncrono.
  const searchParams = (await props.searchParams) ?? {};
  const viewer = await requirePagePermission("relatorios.visualizar");
  // Só lista o que o usuário pode abrir (permissão por relatório).
  const visiveis = REPORTS.filter((r) => canViewReport(viewer, r));
  const pode = (key: string) => visiveis.some((r) => r.key === key);

  // Listas do Israel (Fase 3, plano §6.3) do mês escolhido (?mes=) ou do
  // corrente — cada uma só aparece para quem pode abrir o relatório dela.
  const mes = parseMonthParam(searchParams.mes) ?? mesCivilAtual();
  const recebimentos = pode("recebimentos-mensal") ? await getRecebimentosMes(mes) : null;
  const ativos = pode("clientes-ativos-mes") ? await clientesAtivosDoMes(mes.year, mes.month) : null;
  const pagouFalta = pode("pagou-falta-mes") ? await pagouFaltaDoMes(mes.year, mes.month) : null;
  const temListas = recebimentos || ativos || pagouFalta;

  return (
    <div>
      <PageHeader
        title="Relatórios"
        description="Análises personalizáveis com filtros, agrupamento e exportação — sem alterar os dados originais"
      />
      {temListas ? (
        <section className="mb-6">
          <h2 className="mb-2 text-caption font-semibold uppercase tracking-[0.04em] text-muted-foreground">
            Listas do mês
          </h2>
          <ListasDoMes
            year={mes.year}
            month={mes.month}
            recebimentos={recebimentos}
            ativos={ativos}
            pagouFalta={pagouFalta}
          />
        </section>
      ) : null}
      <h2 className="mb-2 text-caption font-semibold uppercase tracking-[0.04em] text-muted-foreground">
        Todos os relatórios
      </h2>
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
        {visiveis.length === 0 && (
          <p className="text-sm text-muted-foreground">
            Nenhum relatório disponível para o seu perfil — fale com o administrador.
          </p>
        )}
        {visiveis.map((r) => (
          <Link key={r.key} href={`/relatorios/${r.key}${r.defaultPeriodo ? `?periodo=${r.defaultPeriodo}` : ""}`}>
            <Card className="h-full transition-all hover:-translate-y-0.5 hover:shadow-soft group">
              <CardContent className="p-5">
                <div className="flex items-start justify-between">
                  <FileBarChart2 className="h-5 w-5 text-primary mb-3" />
                  <ArrowRight className="h-4 w-4 text-muted-foreground opacity-0 group-hover:opacity-100 transition-opacity" />
                </div>
                <p className="font-semibold">{r.title}</p>
                <p className="text-sm text-muted-foreground mt-1">{r.description}</p>
              </CardContent>
            </Card>
          </Link>
        ))}
      </div>
    </div>
  );
}
