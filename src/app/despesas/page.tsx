import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { EmptyState } from "@/components/empty-state";
import { SavedViews } from "@/components/saved-views";
import { StatCard } from "@/components/metric-card";
import { prisma } from "@/lib/prisma";
import { formatBRL, formatDateBR, monthRange, monthLabel, toNumber as n } from "@/lib/format";
import { getExpenseSummary } from "@/lib/services/expense-metrics";
import { Card, CardContent } from "@/components/ui/card";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import {
  MobileCards,
  MobileCard,
  MobileCardHeader,
  MobileCardActions,
  Field,
  MobileEmpty,
} from "@/components/ui/record-card";
import { cn } from "@/lib/utils";
import { ExpenseDialog } from "./expense-dialog";
import { EXPENSE_TYPE_LABEL, RECURRENCE_LABEL } from "./_meta";
import { ExpenseActions } from "./row-actions";
import { ExpenseFilters } from "./filters";
import { Repeat2 } from "lucide-react";
import { requirePagePermission } from "@/lib/auth/viewer";
import { hojeCivil, mesCivilAtual } from "@/lib/civil-date";
import { despesasVencidas, saldoDaDespesa } from "@/lib/services/despesas-vencidas";

type Search = {
  aba?: string; // despesas | cartoes | resumo
  mes?: string;
  status?: string;
  tipo?: string;
  recorrente?: string;
};

function parseMonthRef(mes?: string): Date {
  if (mes && /^\d{4}-\d{2}$/.test(mes)) {
    const [y, m] = mes.split("-").map(Number);
    return new Date(y, m - 1, 1);
  }
  return new Date();
}

// "Vencida" é derivada: pendente/devendo com vencimento antes de hoje (dia civil).
function statusInfo(status: string, dueDate: Date | null): { label: string; variant: any } {
  if (status === "pago") return { label: "Paga", variant: "success" };
  if (status === "cancelado") return { label: "Cancelada", variant: "outline" };
  if (dueDate && dueDate < hojeCivil()) return { label: "Vencida", variant: "destructive" };
  return { label: "Pendente", variant: "warning" };
}

function mesmoMesQueHoje(ref: Date): boolean {
  const h = mesCivilAtual();
  return ref.getFullYear() === h.year && ref.getMonth() + 1 === h.month;
}

const FORMA_LABEL: Record<string, string> = {
  cartao: "Cartão", pix: "Pix", debito: "Débito", boleto: "Boleto", dinheiro: "Dinheiro",
};

/** Valor da linha: o valor, e o saldo quando há pagamento parcial. */
function ValorDaDespesa({ e }: { e: { amount: unknown; paidAmount: unknown; status: string } }) {
  const parcial = e.status !== "pago" && e.status !== "cancelado" && n(e.paidAmount ?? 0) > 0;
  return (
    <>
      -{formatBRL(n(e.amount))}
      {parcial && (
        <span className="block text-xs font-normal text-muted-foreground">
          pago {formatBRL(n(e.paidAmount))} · falta {formatBRL(saldoDaDespesa(e))}
        </span>
      )}
    </>
  );
}

// A aba "Cartões e Contas" SAIU em 02/09 por decisão da direção: cadastrar
// conta bancária à mão deixou de ser o fluxo. A despesa continua aceitando
// cartão/conta quando o registro existir por outro caminho (importação).
const TABS = [
  { key: "despesas", label: "Despesas" },
  { key: "resumo", label: "Resumo" },
] as const;

export default async function DespesasPage({ searchParams }: { searchParams: Search }) {
  await requirePagePermission("despesas.visualizar");

  const aba = TABS.some((t) => t.key === searchParams.aba) ? searchParams.aba! : "despesas";
  const ref = parseMonthRef(searchParams.mes);

  function tabHref(key: string) {
    const params = new URLSearchParams(searchParams as Record<string, string>);
    params.set("aba", key);
    return `/despesas?${params.toString()}`;
  }

  return (
    <div>
      <PageHeader
        title="Contas a Pagar"
        description={`Contas, despesas e cartões da agência · ${monthLabel(ref)}`}
        actions={aba === "despesas" ? <NewExpenseButton /> : undefined}
      />

      <div className="mb-3 print:hidden">
        <SavedViews module="despesas" />
      </div>

      {/* Abas (estilo segmented control) */}
      <div className="mb-4 inline-flex rounded-lg border bg-muted/40 p-1 print:hidden">
        {TABS.map((t) => (
          <Link
            key={t.key}
            href={tabHref(t.key)}
            className={cn(
              "inline-flex min-h-touch items-center px-4 py-1.5 text-sm font-medium rounded-md transition-colors md:min-h-0",
              aba === t.key
                ? "bg-background shadow-sm text-foreground"
                : "text-muted-foreground hover:text-foreground"
            )}
          >
            {t.label}
          </Link>
        ))}
      </div>

      {aba !== "cartoes" && (
        <div className="mb-4 print:hidden">
        </div>
      )}

      {aba === "despesas" && <ExpensesTab searchParams={searchParams} refDate={ref} />}
      {aba === "resumo" && <ResumoTab refDate={ref} />}
    </div>
  );
}

/** Botão "Nova despesa" com a lista de cartões (para o tipo Cartão). */
async function NewExpenseButton() {
  const [cards, categories] = await Promise.all([
    prisma.creditCard.findMany({
      where: { active: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.category.findMany({
      where: { kind: { in: ["despesa", "mista"] } },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
  ]);
  return <ExpenseDialog cards={cards} categories={categories} />;
}

// ===================================================================
// Aba 1 — Despesas
// ===================================================================

async function ExpensesTab({
  searchParams,
  refDate,
}: {
  searchParams: Search;
  refDate: Date;
}) {
  const { start, end } = monthRange(refDate);
  // "Hoje" civil (Bahia), o mesmo do Caixa e da API.
  const today = hojeCivil();
  // "Todas as vencidas": sem limite de mês, pela MESMA função do Caixa.
  const todasVencidas = searchParams.status === "todas_vencidas";

  const where: any = {
    type: "despesa",
    date: { gte: start, lt: end },
  };
  if (searchParams.tipo) where.expenseType = searchParams.tipo;
  if (searchParams.recorrente === "sim") where.recurrenceGroupId = { not: null };
  if (searchParams.recorrente === "nao") where.recurrenceGroupId = null;
  if (searchParams.status === "vencida") {
    where.status = { in: ["pendente", "devendo"] };
    where.dueDate = { lt: today };
  } else if (searchParams.status === "pendente") {
    where.status = { in: ["pendente", "devendo"] };
    where.OR = [{ dueDate: null }, { dueDate: { gte: today } }];
  } else if (searchParams.status && !todasVencidas) {
    where.status = searchParams.status;
  } else {
    // Sem filtro: cancelada fica de fora (antes, "excluir" apagava a linha;
    // agora ela vira "cancelado" — e aparece no filtro "Cancelada").
    where.status = { not: "cancelado" };
  }

  const [listaDoMes, cards, categories, monthAgg, vencidas] = await Promise.all([
    todasVencidas
      ? Promise.resolve([])
      : prisma.transaction.findMany({
          where,
          orderBy: [{ dueDate: "asc" }, { date: "desc" }],
          take: 300,
        }),
    prisma.creditCard.findMany({
      where: { active: true },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.category.findMany({
      where: { kind: { in: ["despesa", "mista"] } },
      orderBy: { name: "asc" },
      select: { id: true, name: true },
    }),
    prisma.transaction.findMany({
      where: { type: "despesa", status: { not: "cancelado" }, date: { gte: start, lt: end } },
      select: { id: true, amount: true, paidAmount: true, status: true, dueDate: true },
    }),
    despesasVencidas(),
  ]);

  // Lista: do mês, ou TODAS as vencidas (mesma função do Caixa; tipo e
  // recorrência ainda filtram a lista, mas o total do topo é o do Caixa).
  const expenses = todasVencidas
    ? vencidas.itens.filter(
        (e) =>
          (!searchParams.tipo || e.expenseType === searchParams.tipo) &&
          (searchParams.recorrente !== "sim" || e.recurrenceGroupId) &&
          (searchParams.recorrente !== "nao" || !e.recurrenceGroupId)
      )
    : listaDoMes;

  const totalMes = monthAgg.reduce((s, e) => s + n(e.amount), 0);
  // Pago = o que saiu de fato (parcial conta pelo valor pago).
  const totalPago = monthAgg.reduce(
    (s, e) => s + (e.status === "pago" ? n(e.amount) : n(e.paidAmount ?? 0)),
    0
  );
  const vencidasDoMes = monthAgg.filter(
    (e) => e.status !== "pago" && e.dueDate && e.dueDate < today
  );
  const totalVencido = vencidasDoMes.reduce((s, e) => s + saldoDaDespesa(e), 0);
  const totalPendente = totalMes - totalPago - totalVencido;
  // Vencidas de OUTROS meses (fora deste mês e da lista dele): o card avisa.
  const idsDoMes = new Set(monthAgg.map((e) => e.id));
  const vencidasDeOutrosMeses = vencidas.itens.filter((v) => !idsDoMes.has(v.id));
  const totalOutrosMeses = vencidasDeOutrosMeses.reduce((s, v) => s + v.saldo, 0);
  const cardName = new Map(cards.map((c) => [c.id, c.name]));

  return (
    <>
      <Card className="mb-3">
        <CardContent className="p-4">
          <ExpenseFilters />
        </CardContent>
      </Card>

      {todasVencidas ? (
        <Card className="mb-3 border-destructive/40">
          <CardContent className="p-4 text-sm">
            <p className="font-medium">
              Todas as vencidas, de qualquer mês: {vencidas.quantidade} despesa(s) ·{" "}
              {formatBRL(vencidas.total)}
            </p>
            <p className="text-muted-foreground mt-1">
              {vencidas.mesesAnteriores.quantidade} de meses anteriores (
              {formatBRL(vencidas.mesesAnteriores.total)}) e {vencidas.doMes.quantidade} deste
              mês ({formatBRL(vencidas.doMes.total)}). É o mesmo número da linha de vencidas do{" "}
              <Link href="/caixa" className="underline underline-offset-2">Caixa</Link>. O valor
              mostrado é o saldo (pagamento parcial já descontado).
            </p>
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
            <StatCard title="Total do mês" value={formatBRL(totalMes)} intent="negative" />
            <StatCard title="Pagas" value={formatBRL(totalPago)} intent="positive" />
            <StatCard title="Pendentes" value={formatBRL(Math.max(0, totalPendente))} intent="warning" />
            <StatCard
              title="Vencidas"
              value={formatBRL(totalVencido)}
              intent={totalVencido > 0 ? "negative" : "default"}
              hint={vencidasDoMes.length > 0 ? `${vencidasDoMes.length} despesa(s) deste mês` : undefined}
            />
          </div>
          {vencidasDeOutrosMeses.length > 0 && (
            <p className="mb-3 text-sm text-destructive">
              <Link href="/despesas?status=todas_vencidas" className="underline underline-offset-2">
                + {vencidasDeOutrosMeses.length} vencida(s){" "}
                {mesmoMesQueHoje(refDate) ? "de meses anteriores" : "de outros meses"} (
                {formatBRL(totalOutrosMeses)})
              </Link>{" "}
              — não aparecem na lista deste mês, mas continuam devidas.
            </p>
          )}
        </>
      )}

      <Card>
        <CardContent className="p-0">
          <div className="hidden md:block overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Despesa</TableHead>
                  <TableHead>Tipo</TableHead>
                  <TableHead>Recorrência</TableHead>
                  <TableHead>Vencimento</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Valor</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {expenses.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="p-0">
                      <EmptyState
                        title="Nenhuma despesa neste período"
                        passo="despesas"
                      />
                    </TableCell>
                  </TableRow>
                )}
                {expenses.map((e) => {
                  const st = statusInfo(e.status, e.dueDate);
                  return (
                    <TableRow key={e.id}>
                      <TableCell className="font-medium max-w-xs">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate">{e.description}</span>
                          {e.recurrenceGroupId && (
                            <Repeat2 className="h-3.5 w-3.5 text-sky-500 shrink-0" aria-label="Recorrente" />
                          )}
                        </span>
                        {e.expenseType === "CARD" && e.cardId && (
                          <p className="text-xs text-muted-foreground">
                            {cardName.get(e.cardId) ?? "cartão"}
                            {e.cardInvoiceMonth
                              ? ` · fatura ${String(e.cardInvoiceMonth).padStart(2, "0")}/${e.cardInvoiceYear}`
                              : ""}
                          </p>
                        )}
                        {(e.supplier || e.origin || e.paidAt) && (
                          <p className="text-xs text-muted-foreground">
                            {[
                              e.supplier,
                              e.origin ? FORMA_LABEL[e.origin] ?? e.origin : null,
                              e.paidAt ? `pago em ${formatDateBR(e.paidAt)}` : null,
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </p>
                        )}
                        {!e.categoryId && e.status !== "cancelado" && (
                          <p className="text-xs text-warning">sem categoria</p>
                        )}
                      </TableCell>
                      <TableCell>
                        {e.expenseType ? EXPENSE_TYPE_LABEL[e.expenseType] ?? e.expenseType : "—"}
                      </TableCell>
                      <TableCell className="text-sm">
                        {e.recurrenceGroupId
                          ? RECURRENCE_LABEL[e.recurrence ?? "MONTHLY"] ?? "Recorrente"
                          : "—"}
                      </TableCell>
                      <TableCell>{e.dueDate ? formatDateBR(e.dueDate) : "—"}</TableCell>
                      <TableCell>
                        <Badge variant={st.variant}>{st.label}</Badge>
                      </TableCell>
                      <TableCell className="text-right font-medium text-red-600 dark:text-red-400">
                        <ValorDaDespesa e={e} />
                      </TableCell>
                      <TableCell className="text-right">
                        <ExpenseActions expense={e} cards={cards} categories={categories} />
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>

          <MobileCards>
            {expenses.length === 0 ? (
              <MobileEmpty>Nenhuma despesa neste período.</MobileEmpty>
            ) : (
              expenses.map((e) => {
                const st = statusInfo(e.status, e.dueDate);
                return (
                  <MobileCard key={e.id}>
                    <MobileCardHeader
                      title={
                        <span className="flex items-center gap-1.5">
                          {e.description}
                          {e.recurrenceGroupId && (
                            <Repeat2 className="h-3.5 w-3.5 text-sky-500 shrink-0" />
                          )}
                        </span>
                      }
                      aside={
                        <span className="font-semibold text-red-600 dark:text-red-400 text-right">
                          <ValorDaDespesa e={e} />
                        </span>
                      }
                    />
                    <div className="space-y-1.5">
                      <Field label="Tipo">
                        {e.expenseType ? EXPENSE_TYPE_LABEL[e.expenseType] ?? e.expenseType : "—"}
                      </Field>
                      <Field label="Vencimento">
                        {e.dueDate ? formatDateBR(e.dueDate) : "—"}
                      </Field>
                      {e.supplier && <Field label="Fornecedor">{e.supplier}</Field>}
                      {e.origin && <Field label="Forma">{FORMA_LABEL[e.origin] ?? e.origin}</Field>}
                      {e.paidAt && <Field label="Pago em">{formatDateBR(e.paidAt)}</Field>}
                      <Field label="Status">
                        <Badge variant={st.variant}>{st.label}</Badge>
                      </Field>
                    </div>
                    <MobileCardActions>
                      <ExpenseActions expense={e} cards={cards} categories={categories} />
                    </MobileCardActions>
                  </MobileCard>
                );
              })
            )}
          </MobileCards>
        </CardContent>
      </Card>
    </>
  );
}

// ===================================================================
// Aba 3 — Resumo (mini dashboard de despesas)
// ===================================================================

async function ResumoTab({ refDate }: { refDate: Date }) {
  const s = await getExpenseSummary(refDate);

  return (
    <>
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-3 mb-3">
        <StatCard title="Total do mês" value={formatBRL(s.total)} intent="negative"
          hint={`${s.count} despesa(s)`} />
        <StatCard title="Pagas" value={formatBRL(s.paid)} intent="positive" />
        <StatCard title="Pendentes" value={formatBRL(s.pending)} intent="warning" />
        <StatCard title="Vencidas" value={formatBRL(s.overdue)}
          intent={s.overdue > 0 ? "negative" : "default"}
          hint={s.overdueCount > 0 ? `${s.overdueCount} despesa(s)` : undefined} />
        <StatCard title="Recorrentes do mês" value={formatBRL(s.recurring)}
          hint={`${s.recurringCount} despesa(s)`} />
        <StatCard title="Total em cartão" value={formatBRL(s.cardExpenses)} />
        <StatCard title="Débitos em faturas" value={formatBRL(s.invoiceOpenTotal)}
          intent={s.invoiceOpenTotal > 0 ? "warning" : "default"} />
        <StatCard title="Limite disponível" value={formatBRL(s.creditLimitAvailable)}
          hint={`de ${formatBRL(s.creditLimitTotal)} · usado ${formatBRL(s.creditLimitUsed)}`} />
      </div>

      <Card>
        <CardContent className="p-4">
          <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium mb-2">
            Próximos vencimentos (7 dias)
          </p>
          {s.upcoming.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nada vencendo nos próximos 7 dias.</p>
          ) : (
            <ul className="space-y-1.5 text-sm">
              {s.upcoming.map((u) => (
                <li key={u.id} className="flex justify-between gap-2">
                  <span className="truncate">{u.description}</span>
                  <span className="whitespace-nowrap text-muted-foreground">
                    {formatDateBR(u.dueDate)} ·{" "}
                    <strong className="text-foreground">{formatBRL(u.amount)}</strong>
                  </span>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
    </>
  );
}
