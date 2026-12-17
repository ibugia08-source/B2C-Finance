import { PageHeader } from "@/components/page-header";
import { StatCard } from "@/components/metric-card";
import { prisma } from "@/lib/prisma";
import { formatBRL, formatDateBR, monthRange, formatInstantBR } from "@/lib/format";
import {
  markOverdueBillings,
  getDelinquentClients,
  type AgingBucket,
} from "@/lib/services/billing-metrics";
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
import { Button } from "@/components/ui/button";
import {
  MobileCards,
  MobileCard,
  MobileCardHeader,
  MobileCardActions,
  Field,
  MobileEmpty,
} from "@/components/ui/record-card";
import Link from "next/link";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { MessageDialog } from "@/app/cobrancas/message-dialog";
import { PaymentDialog } from "@/app/cobrancas/payment-dialog";
import { COLLECTION_STATUS_LABEL } from "@/app/cobrancas/_meta";
import { MessageSquareText, DollarSign } from "lucide-react";
import { filaDeCobranca } from "@/lib/services/collection-tasks";
import { urlConfigurada, segredoConfigurado } from "@/lib/integrations/avancecrm";
import { emissaoConfigurada } from "@/lib/integrations/gateway";
import { ReguaDoDia } from "./regua-do-dia";
import { getRecebimentosPeriodo } from "@/lib/metrics/recebimentos-mes";

const BUCKET_META: Record<AgingBucket, { label: string; variant: any }> = {
  "1-15": { label: "1–15 dias", variant: "warning" },
  "16-30": { label: "16–30 dias", variant: "warning" },
  "31-60": { label: "31–60 dias", variant: "destructive" },
  "60+": { label: "60+ dias", variant: "destructive" },
};

async function InadimplenciaPageInner() {
  const viewer = await requirePagePermission("recebimentos.ver_inadimplencia");
  const canPay = can(viewer, "recebimentos.registrar_pagamento");
  const podeCobrar = can(viewer, "recebimentos.gerar_cobranca");
  await markOverdueBillings();

  const { start, end } = monthRange();
  const [clients, recebimentos, regua] = await Promise.all([
    getDelinquentClients(),
    // Recuperação pela FONTE ÚNICA (recebimentos-mes.ts): o que foi APLICADO
    // no mês a cobranças de competências anteriores e a parcelas de acordo.
    // Antes somava o Income RECOVERY, que leva o valor cheio do pagamento —
    // um pagamento a maior inflava o "Recuperado" com o excedente (crédito).
    getRecebimentosPeriodo(start, end),
    // A régua PRIORIZADA (F3.9) vive aqui desde que o Modo Fila saiu: é a
    // mesma fila de score e tons, servida como lista de trabalho.
    filaDeCobranca(),
  ]);
  // Contas para o dialog de recebimento (baixa direta na tela).
  const accounts = canPay
    ? await prisma.account.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      })
    : [];

  const totalVencido = clients.reduce((s, c) => s + c.totalOverdue, 0);
  const recuperado = recebimentos.recuperacaoInadimplentes;
  const buckets = clients.reduce(
    (acc, c) => ((acc[c.bucket] = (acc[c.bucket] ?? 0) + c.totalOverdue), acc),
    {} as Record<AgingBucket, number>
  );

  return (
    <div>
      <PageHeader
        title="Inadimplência"
        description="Clientes com cobranças vencidas no mês e ações de recuperação"
      />

      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
        <StatCard title="Total vencido" value={formatBRL(totalVencido)}
          intent={totalVencido > 0 ? "negative" : "positive"} />
        <StatCard title="Clientes inadimplentes" value={String(clients.length)}
          intent={clients.length > 0 ? "negative" : "positive"} />
        <StatCard title="Recuperado no mês" value={formatBRL(recuperado)} intent="positive"
          hint={recebimentos.legendas.recuperacaoInadimplentes} />
        <StatCard
          title="Crítico (31+ dias)"
          value={formatBRL((buckets["31-60"] ?? 0) + (buckets["60+"] ?? 0))}
          intent={(buckets["31-60"] ?? 0) + (buckets["60+"] ?? 0) > 0 ? "negative" : "default"}
        />
      </div>

      {/* Aging */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 mb-3">
        {(Object.keys(BUCKET_META) as AgingBucket[]).map((b) => (
          <Card key={b}>
            <CardContent className="p-4">
              <p className="text-xs uppercase tracking-wide text-muted-foreground">
                {BUCKET_META[b].label}
              </p>
              <p className="text-lg font-bold mt-1">{formatBRL(buckets[b] ?? 0)}</p>
              <p className="text-xs text-muted-foreground">
                {clients.filter((c) => c.bucket === b).length} cliente(s)
              </p>
            </CardContent>
          </Card>
        ))}
      </div>

      <ReguaDoDia
        tarefas={regua.tarefas}
        suprimidas={regua.suprimidas}
        podeCobrar={podeCobrar}
        envioIntegrado={!!urlConfigurada() && !!segredoConfigurado()}
        gatewayAtivo={emissaoConfigurada()}
      />

      <h2 className="mb-2 text-caption font-semibold uppercase tracking-[0.04em] text-muted-foreground">
        Clientes com dívida vencida
      </h2>
      <Card>
        <CardContent className="p-0">
          <div className="hidden md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Cliente</TableHead>
                  <TableHead className="text-right">Total vencido</TableHead>
                  <TableHead>Cobranças</TableHead>
                  <TableHead>Vencida mais antiga</TableHead>
                  <TableHead>Atraso</TableHead>
                  <TableHead>Último contato</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {clients.length === 0 && (
                  <TableRow>
                    <TableCell colSpan={7} className="text-center text-muted-foreground py-12">
                      🎉 Nenhum cliente inadimplente no momento.
                    </TableCell>
                  </TableRow>
                )}
                {clients.map((c) => (
                  <TableRow key={c.clientId}>
                    <TableCell>
                      <Link href={`/clientes/${c.clientId}`} className="font-medium hover:underline">
                        {c.clientName}
                      </Link>
                    </TableCell>
                    <TableCell className="text-right font-medium text-red-600">
                      {formatBRL(c.totalOverdue)}
                    </TableCell>
                    <TableCell>{c.billingCount}</TableCell>
                    <TableCell>{formatDateBR(c.oldestDueDate)}</TableCell>
                    <TableCell>
                      <Badge variant={BUCKET_META[c.bucket].variant}>
                        {c.daysOverdue} dias
                      </Badge>
                    </TableCell>
                    <TableCell className="text-sm text-muted-foreground">
                      {c.lastContactAt
                        ? `${formatInstantBR(c.lastContactAt)} · ${COLLECTION_STATUS_LABEL[c.lastContactStatus ?? ""] ?? ""}`
                        : "nunca contatado"}
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="flex gap-1 justify-end">
                        {canPay && (
                          <PaymentDialog
                            billing={{
                              id: c.oldestBillingId,
                              openAmount: c.oldestOpenAmount,
                              description: `Vencida mais antiga de ${c.clientName} (${formatDateBR(c.oldestDueDate)})${c.billingCount > 1 ? ` — as demais ficam na ficha do cliente` : ""}`,
                            }}
                            accounts={accounts}
                            trigger={
                              <Button variant="outline" size="sm">
                                <DollarSign className="h-4 w-4 mr-1" /> Receber
                              </Button>
                            }
                          />
                        )}
                        <MessageDialog
                          input={{
                            clientName: c.clientName,
                            openAmount: formatBRL(c.totalOverdue),
                            dueDate: formatDateBR(c.oldestDueDate),
                            daysOverdue: c.daysOverdue,
                            serviceNames: [],
                            hasPromise: c.lastContactStatus === "PROMISED",
                            contactCount: c.lastContactAt ? 1 : 0,
                          }}
                          phone={c.phone}
                          trigger={
                            <Button variant="outline" size="sm">
                              <MessageSquareText className="h-4 w-4 mr-1" /> Cobrar
                            </Button>
                          }
                        />
                        <Button variant="ghost" size="sm" asChild>
                          <Link href={`/clientes/${c.clientId}?tab=cobrancas`}>
                            Ver recebimentos
                          </Link>
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>

          <MobileCards>
            {clients.length === 0 ? (
              <MobileEmpty>🎉 Nenhum cliente inadimplente no momento.</MobileEmpty>
            ) : (
              clients.map((c) => (
                <MobileCard key={c.clientId}>
                  <MobileCardHeader
                    title={c.clientName}
                    aside={
                      <span className="font-semibold text-red-600">
                        {formatBRL(c.totalOverdue)}
                      </span>
                    }
                  />
                  <div className="space-y-1.5">
                    <Field label="Atraso">
                      <Badge variant={BUCKET_META[c.bucket].variant}>
                        {c.daysOverdue} dias
                      </Badge>
                    </Field>
                    <Field label="Cobranças">{c.billingCount}</Field>
                    <Field label="Último contato">
                      {c.lastContactAt ? formatInstantBR(c.lastContactAt) : "nunca"}
                    </Field>
                  </div>
                  <MobileCardActions>
                    {canPay && (
                      <PaymentDialog
                        billing={{
                          id: c.oldestBillingId,
                          openAmount: c.oldestOpenAmount,
                          description: `Vencida mais antiga de ${c.clientName} (${formatDateBR(c.oldestDueDate)})`,
                        }}
                        accounts={accounts}
                        trigger={
                          <Button variant="outline" size="sm">
                            <DollarSign className="h-4 w-4 mr-1" /> Receber
                          </Button>
                        }
                      />
                    )}
                    <MessageDialog
                      input={{
                        clientName: c.clientName,
                        openAmount: formatBRL(c.totalOverdue),
                        dueDate: formatDateBR(c.oldestDueDate),
                        daysOverdue: c.daysOverdue,
                        serviceNames: [],
                        hasPromise: c.lastContactStatus === "PROMISED",
                        contactCount: c.lastContactAt ? 1 : 0,
                      }}
                      phone={c.phone}
                      trigger={
                        <Button variant="outline" size="sm">
                          <MessageSquareText className="h-4 w-4 mr-1" /> Cobrar
                        </Button>
                      }
                    />
                  </MobileCardActions>
                </MobileCard>
              ))
            )}
          </MobileCards>
        </CardContent>
      </Card>
    </div>
  );
}

// T7 — o p95 desta tela é medido contra o orçamento de 03 §4.7. Ela herdou a
// régua do dia quando o Modo Fila saiu, então herdou também o cronômetro.
export default async function InadimplenciaPage() {
  const { medir } = await import("@/lib/observability");
  return medir("page:inadimplencia", () => InadimplenciaPageInner());
}
