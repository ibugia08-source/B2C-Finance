import { PageHeader } from "@/components/page-header";
import { SavedViews } from "@/components/saved-views";
import { StatCard, MetricCard } from "@/components/metric-card";
import { prisma } from "@/lib/prisma";
import { formatBRL, formatDateBR, formatPercent, parseMonthParam } from "@/lib/format";
import { getPayrollSummary } from "@/lib/services/finance-metrics";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { EstadoDaTela } from "@/components/ui/estado";
import {
  MobileCards, MobileCard, MobileCardHeader, MobileCardActions, Field,
} from "@/components/ui/record-card";
import { requirePagePermission } from "@/lib/auth/viewer";
import {
  EmployeeDialog, EmployeeActions, GeneratePayrollButton,
  PayrollItemDialog, DeleteItemButton, PayrollStatusButtons,
  CommissionDialog, DeleteCommissionButton, PayPendingItemsButton, EditItemDialog,
} from "./dialogs";
import { diaMesCivil, rotuloDaFolha } from "@/lib/folha-regras";
import { Button } from "@/components/ui/button";
import { Percent } from "lucide-react";
import { EMPLOYEE_TYPE_LABEL, ITEM_KIND_LABEL } from "./_meta";

const RUN_STATUS: Record<string, { label: string; variant: any }> = {
  DRAFT: { label: "Rascunho", variant: "secondary" },
  APPROVED: { label: "Aprovada", variant: "warning" },
  PAID: { label: "Paga", variant: "success" },
};

type Search = { mes?: string };

export default async function FolhaPage(props: { searchParams: Promise<Search> }) {
  const searchParams = await props.searchParams;
  await requirePagePermission("folha.visualizar");

  const now = new Date();
  let month = now.getMonth() + 1;
  let year = now.getFullYear();
  const mesParam = parseMonthParam(searchParams.mes);
  if (mesParam) {
    year = mesParam.year;
    month = mesParam.month;
  }

  const [summary, run, employeesRaw, commissionsRaw, clients, historicoRaw] = await Promise.all([
    getPayrollSummary(month, year),
    prisma.payroll.findFirst({
      where: { month, year },
      include: {
        items: {
          orderBy: { createdAt: "asc" },
          include: { employee: { select: { name: true } } },
        },
      },
    }),
    prisma.employee.findMany({ orderBy: [{ active: "desc" }, { name: "asc" }] }),
    prisma.commission.findMany({
      where: { month, year },
      orderBy: { createdAt: "asc" },
      include: {
        employee: { select: { name: true } },
        client: { select: { name: true } },
      },
    }),
    prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }),
    prisma.employeeSalaryHistory.findMany({
      orderBy: [{ validFrom: "desc" }, { createdAt: "desc" }],
      select: { id: true, employeeId: true, baseSalary: true, validFrom: true, reason: true },
    }),
  ]);
  // Histórico de salário por colaborador (serializado para o diálogo).
  const historicoPorColaborador = new Map<
    string,
    { id: string; baseSalary: number; validFrom: string; reason: string | null }[]
  >();
  for (const h of historicoRaw) {
    const lista = historicoPorColaborador.get(h.employeeId) ?? [];
    lista.push({
      id: h.id,
      baseSalary: Number(h.baseSalary),
      validFrom: h.validFrom.toISOString(),
      reason: h.reason,
    });
    historicoPorColaborador.set(h.employeeId, lista);
  }
  const rotulo = rotuloDaFolha(month, year);
  /** Situação de pagamento de cada item: "Pago em DD/MM" ou "A pagar". */
  const situacao = (settledAt: Date | null) =>
    settledAt ? `Pago em ${diaMesCivil(settledAt)}` : "A pagar";
  const commissions = commissionsRaw.map((c) => ({
    ...c,
    amount: Number(c.amount),
    basisAmount: c.basisAmount != null ? Number(c.basisAmount) : null,
    rate: c.rate != null ? Number(c.rate) : null,
  }));
  const totalComissoes = commissions
    .filter((c) => c.status !== "CANCELED")
    .reduce((s, c) => s + c.amount, 0);
  const comissoesPendentes = commissions.filter((c) => c.status === "PENDING").length;

  const employees = employeesRaw.map((e) => ({
    ...e,
    baseSalary: Number(e.baseSalary),
    salaryHistory: historicoPorColaborador.get(e.id) ?? [],
  }));
  const activeEmployees = employees.filter((e) => e.active);
  const monthValue = `${year}-${String(month).padStart(2, "0")}`;
  const pct = Math.round(summary.folhaSobreReceita * 100);

  return (
    <div>
      <PageHeader
        title="Folha de pagamento"
        description={
          run?.paidAt
            ? `Folha de ${rotulo} (mês trabalhado) — paga em ${formatDateBR(run.paidAt)}`
            : `Folha de ${rotulo} (mês trabalhado)`
        }
        actions={
          <div className="flex flex-wrap items-end gap-2">
            <EmployeeDialog />
            <CommissionDialog
              employees={activeEmployees.map((e) => ({ id: e.id, name: e.name }))}
              clients={clients}
              defaultMonth={monthValue}
            />
            <GeneratePayrollButton month={month} year={year} exists={!!run} />
          </div>
        }
      />

      <div className="mb-3 print:hidden">
        <SavedViews module="folha" />
      </div>

      <div className="grid grid-cols-2 lg:grid-cols-5 gap-3 mb-3">
        {/* DA-02: folha não gerada não é folha de R$ 0,00. Zero aqui lê como
            economia — o oposto do que está acontecendo. */}
        <MetricCard
          title="Total da folha"
          value={run ? formatBRL(summary.total) : null}
          nullReason="folha não gerada nesta competência"
        />
        <StatCard
          title="Comissões do mês"
          value={formatBRL(totalComissoes)}
          intent={comissoesPendentes > 0 ? "warning" : "default"}
          hint={comissoesPendentes > 0 ? `${comissoesPendentes} aguardando “Atualizar folha”` : `${commissions.length} registrada(s)`}
        />
        <MetricCard
          title="Folha / receita do mês"
          value={run ? `${pct}%` : null}
          nullReason="depende da folha gerada"
          metrica="percentual_folha"
          tone={pct > 40 ? "negative" : pct > 25 ? "warning" : "positive"}
        />
        <StatCard title="Colaboradores ativos" value={String(activeEmployees.length)} />
        <StatCard
          title="Status da folha"
          value={run ? RUN_STATUS[run.status]?.label ?? run.status : "Não gerada"}
        />
      </div>

      {/* Folha do mês */}
      <Card className="mb-3">
        <CardContent className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              {/* Mês de referência × data do pagamento: os dados existentes não
                  são renumerados; a tela só mostra as duas datas. */}
              <h2 className="font-semibold">Referente a {rotulo} (mês trabalhado)</h2>
              {run && (
                <Badge variant={RUN_STATUS[run.status]?.variant ?? "secondary"}>
                  {RUN_STATUS[run.status]?.label ?? run.status}
                </Badge>
              )}
              {run?.paidAt && (
                <span className="text-xs text-muted-foreground">
                  · paga em {formatDateBR(run.paidAt)}
                </span>
              )}
            </div>
            {run && (
              <div className="flex flex-wrap items-center gap-2">
                <PayrollItemDialog
                  payrollId={run.id}
                  paid={run.status === "PAID"}
                  employees={activeEmployees.map((e) => ({ id: e.id, name: e.name }))}
                />
                {run.status === "PAID" && summary.pendingTotal > 0 && (
                  <PayPendingItemsButton
                    runId={run.id}
                    amount={summary.pendingTotal}
                    competencia={rotulo}
                  />
                )}
                <PayrollStatusButtons runId={run.id} status={run.status} />
              </div>
            )}
          </div>

          {!run ? (
            <EstadoDaTela
              tipo="nao-gerado"
              titulo="Folha ainda não gerada para esta competência"
              descricao={
                <>
                  Nada foi apurado neste mês — não é uma folha de R$ 0,00. Ao
                  gerar, os salários dos {activeEmployees.length} colaborador
                  {activeEmployees.length === 1 ? "" : "es"} ativo
                  {activeEmployees.length === 1 ? "" : "s"} entram automaticamente
                  e as comissões do período são anexadas.
                </>
              }
            />
          ) : run.items.length === 0 ? (
            <EstadoDaTela
              tipo="primeiro-uso"
              titulo="Folha gerada, mas sem nenhum item"
              descricao="Adicione salários, comissões e bônus para ela ter o que somar."
            />
          ) : (
            <>
            <MobileCards>
              {run.items.map((item) => {
                const negative = item.kind === "DEDUCTION";
                return (
                  <MobileCard key={item.id}>
                    <MobileCardHeader
                      title={item.employee.name}
                      aside={
                        <span className="flex items-center gap-1">
                          <Badge variant={item.settledAt ? "success" : "warning"}>
                            {situacao(item.settledAt)}
                          </Badge>
                          <Badge variant={negative ? "destructive" : "outline"}>
                            {ITEM_KIND_LABEL[item.kind] ?? item.kind}
                          </Badge>
                        </span>
                      }
                    />
                    <Field label="Valor">
                      {negative ? "−" : ""}
                      {formatBRL(Number(item.amount))}
                    </Field>
                    {item.notes ? <Field label="Observação">{item.notes}</Field> : null}
                    <MobileCardActions>
                      <EditItemDialog item={{
                        id: item.id, kind: item.kind, amount: Number(item.amount),
                        notes: item.notes, paid: !!item.settledAt, employeeName: item.employee.name,
                      }} />
                      {!item.settledAt && <DeleteItemButton id={item.id} kind={item.kind} />}
                    </MobileCardActions>
                  </MobileCard>
                );
              })}
              <p className="px-1 text-right text-dense font-semibold">
                Total: {formatBRL(summary.total)}
              </p>
              {run.status === "PAID" && summary.pendingTotal > 0 && (
                <p className="px-1 text-right text-dense font-medium text-warning-ink">
                  Itens a pagar: {formatBRL(summary.pendingTotal)}
                </p>
              )}
            </MobileCards>
            <div className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Colaborador</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead>Observação</TableHead>
                  <TableHead>Pagamento</TableHead>
                  <TableHead className="text-right">Valor</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {run.items.map((item) => {
                  const negative = item.kind === "DEDUCTION";
                  return (
                    <TableRow key={item.id}>
                      <TableCell className="font-medium">{item.employee.name}</TableCell>
                      <TableCell>
                        <span className="flex items-center gap-1.5">
                          <Badge variant={negative ? "destructive" : "outline"}>
                            {ITEM_KIND_LABEL[item.kind] ?? item.kind}
                          </Badge>
                        </span>
                      </TableCell>
                      <TableCell className="text-sm text-muted-foreground">
                        {item.notes ?? "—"}
                      </TableCell>
                      <TableCell>
                        <Badge variant={item.settledAt ? "success" : "warning"}>
                          {situacao(item.settledAt)}
                        </Badge>
                      </TableCell>
                      <TableCell
                        className={`text-right font-medium ${negative ? "text-red-600" : ""}`}
                      >
                        {negative ? "−" : ""}
                        {formatBRL(Number(item.amount))}
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="flex justify-end gap-1">
                          <EditItemDialog item={{
                            id: item.id, kind: item.kind, amount: Number(item.amount),
                            notes: item.notes, paid: !!item.settledAt, employeeName: item.employee.name,
                          }} />
                          {!item.settledAt && <DeleteItemButton id={item.id} kind={item.kind} />}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
                <TableRow>
                  <TableCell colSpan={4} className="font-semibold text-right">
                    Total
                  </TableCell>
                  <TableCell className="text-right font-bold">
                    {formatBRL(summary.total)}
                  </TableCell>
                  <TableCell />
                </TableRow>
                {run.status === "PAID" && summary.pendingTotal > 0 && (
                  <TableRow>
                    <TableCell colSpan={4} className="text-right font-medium text-warning-ink">
                      Itens a pagar (lançados depois do pagamento da folha)
                    </TableCell>
                    <TableCell className="text-right font-semibold text-warning-ink">
                      {formatBRL(summary.pendingTotal)}
                    </TableCell>
                    <TableCell />
                  </TableRow>
                )}
              </TableBody>
            </Table>
            </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* Comissões da competência */}
      <h2 className="text-sm font-medium text-muted-foreground uppercase tracking-wide mb-2">
        Comissões {String(month).padStart(2, "0")}/{year}
      </h2>
      <Card className="mb-3">
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Colaborador</TableHead>
                <TableHead>Cliente</TableHead>
                <TableHead>Base × %</TableHead>
                <TableHead>Observação</TableHead>
                <TableHead className="text-right">Valor</TableHead>
                <TableHead>Status</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {commissions.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-muted-foreground py-8">
                    Nenhuma comissão registrada nesta competência. Use{" "}
                    <strong>Nova comissão</strong> (ou o botão % na linha do colaborador).
                  </TableCell>
                </TableRow>
              )}
              {commissions.map((c) => {
                const st =
                  c.status === "PENDING"
                    ? { label: "Aguardando folha", variant: "warning" as const }
                    : c.status === "APPROVED"
                      ? { label: "Na folha", variant: "default" as const }
                      : c.status === "PAID"
                        ? { label: "Paga", variant: "success" as const }
                        : { label: "Cancelada", variant: "secondary" as const };
                return (
                  <TableRow key={c.id}>
                    <TableCell className="font-medium">{c.employee.name}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">{c.client?.name ?? "—"}</TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {c.basisAmount != null && c.rate != null
                        ? `${formatBRL(c.basisAmount)} × ${formatPercent(c.rate)}`
                        : "—"}
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">{c.notes ?? "—"}</TableCell>
                    <TableCell className="text-right font-medium">{formatBRL(c.amount)}</TableCell>
                    <TableCell>
                      <Badge variant={st.variant as any}>{st.label}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      {c.status === "PENDING" && <DeleteCommissionButton id={c.id} />}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      {/* Colaboradores */}
      <h2 className="text-sm font-medium text-muted-foreground uppercase tracking-wide mb-2">
        Colaboradores
      </h2>
      <Card>
        <CardContent className="p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Nome</TableHead>
                <TableHead>Cargo</TableHead>
                <TableHead>Vínculo</TableHead>
                <TableHead className="text-right">Salário fixo</TableHead>
                <TableHead>Início</TableHead>
                <TableHead>Status</TableHead>
                <TableHead></TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {employees.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="text-center text-muted-foreground py-10">
                    Nenhum colaborador cadastrado.
                  </TableCell>
                </TableRow>
              )}
              {employees.map((e) => (
                <TableRow key={e.id}>
                  <TableCell className="font-medium">{e.name}</TableCell>
                  <TableCell>{e.role ?? "—"}</TableCell>
                  <TableCell>{EMPLOYEE_TYPE_LABEL[e.type] ?? e.type}</TableCell>
                  <TableCell className="text-right">
                    {e.baseSalary > 0 ? formatBRL(e.baseSalary) : "—"}
                  </TableCell>
                  <TableCell>{e.startedAt ? formatDateBR(e.startedAt) : "—"}</TableCell>
                  <TableCell>
                    <Badge variant={e.active ? "success" : "secondary"}>
                      {e.active ? "Ativo" : "Desligado"}
                    </Badge>
                  </TableCell>
                  <TableCell className="text-right">
                    <div className="flex justify-end items-center gap-1">
                      {e.active && (
                        <CommissionDialog
                          employees={activeEmployees.map((a) => ({ id: a.id, name: a.name }))}
                          clients={clients}
                          defaultMonth={monthValue}
                          defaultEmployeeId={e.id}
                          trigger={
                            <Button variant="ghost" size="icon" title="Registrar comissão para este colaborador">
                              <Percent className="h-4 w-4 text-primary" />
                            </Button>
                          }
                        />
                      )}
                      <EmployeeActions employee={e} />
                    </div>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
