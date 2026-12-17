"use client";
import Link from "next/link";
import { ArrowLeft, FileSignature, HandCoins, TrendingUp } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { PageHeader } from "@/components/page-header";
import { StatCard } from "@/components/metric-card";
import { formatBRL, formatDateBR } from "@/lib/format";
import { novoContratoHref } from "@/lib/contracts/links";
import type { ClientRiskProfile } from "@/lib/services/client-metrics";
import { ClientStatusCell } from "../status-change-dialog";
import { clientStatusPill } from "../_meta";
import { LifecycleActions } from "./lifecycle-actions";
import { ClientDialog } from "../client-dialog";
import { CoherencePanel, type CoherenceAlert } from "../coherence-badge";
import { UpsellDialog } from "@/app/upsell/upsell-dialog";
import { GenerateAllButton } from "@/app/acordos/generate-all-button";
import {
  AttachDocumentDialog,
  NoteDialog,
} from "./dossier-dialogs";

export interface ClientHeaderProps {
  client: {
    id: string;
    name: string;
    legalName: string | null;
    segment: string | null;
    city: string | null;
    state: string | null;
    status: string;
  };
  summary: {
    activeContracts: number;
    nextRenewal: Date | null;
    totalRevenue: number;
    openAmount: number;
    overdueAmount: number;
  };
  monthly: number;
  risk: ClientRiskProfile;
  /** Hoje (Bahia) e a próxima alteração programada — o seletor antigo de
   * status trocava o status "para sempre"; agora a troca tem vigência. */
  statusInfo: { today: string; scheduled: { status: string; from: string } | null };
  /** Incoerências status × cobrança (services/coherence-alerts). */
  coherence?: CoherenceAlert[];
  /** Viewer pode gerar cobranças (botão com prévia, escopo = este cliente). */
  podeGerarCobrancas?: boolean;
  /** Viewer com contratos.gerar_contrato: mostra o atalho "Gerar contrato". */
  canGenerateContract?: boolean;
  /** Opções do quick-add de upsell (null = viewer sem upsell.criar). */
  upsell?: {
    services: { id: string; name: string }[];
    offers: { id: string; name: string }[];
  } | null;
}

const RISK_BADGE: Record<ClientRiskProfile["riskLevel"], any> = {
  baixo: "success",
  medio: "warning",
  alto: "destructive",
  sem_historico: "secondary",
};

export function ClientHeader({ client, summary, monthly, risk, upsell, statusInfo, coherence, podeGerarCobrancas, canGenerateContract = false }: ClientHeaderProps) {
  const onTimePct =
    risk.onTimeRate != null ? Math.round(risk.onTimeRate * 100) : null;
  return (
    <>
      <div className="mb-4">
        <Link
          href="/clientes"
          className="inline-flex items-center text-sm text-muted-foreground hover:text-foreground"
        >
          <ArrowLeft className="h-4 w-4 mr-1" /> Voltar para clientes
        </Link>
      </div>

      <PageHeader
        title={client.name}
        description={[
          client.legalName,
          client.segment,
          client.city && `${client.city}/${client.state ?? ""}`,
        ]
          .filter(Boolean)
          .join(" · ")}
        actions={
          <div className="flex items-center gap-2">
            <LifecycleActions clientId={client.id} status={client.status} />
            <ClientStatusCell
              clientId={client.id}
              clientName={client.name}
              status={client.status}
              scheduled={statusInfo.scheduled}
              competence={statusInfo.today.slice(0, 7)}
              today={statusInfo.today}
              pillClass={clientStatusPill}
            />
            <ClientDialog
              initial={{
                ...client,
              }}
              trigger={<Button variant="outline">Editar</Button>}
            />
          </div>
        }
      />

      <CoherencePanel alerts={coherence} />

      {/* Atalhos rápidos */}
      <div className="flex flex-wrap items-center gap-2 mb-5 print:hidden">
        {canGenerateContract && (
          <Button size="sm" asChild>
            <Link href={novoContratoHref(client.id)}>
              <FileSignature className="h-3.5 w-3.5 mr-1" /> Gerar contrato
            </Link>
          </Button>
        )}
        <AttachDocumentDialog clientId={client.id} />
        <NoteDialog clientId={client.id} />
        <Button size="sm" variant="outline" asChild>
          <Link href={`/clientes/${client.id}?tab=cobrancas`}>
            <HandCoins className="h-3.5 w-3.5 mr-1" /> Nova cobrança
          </Link>
        </Button>
        {/* Fase 4 (pendência 3c): o mesmo diálogo com prévia de /cobrancas,
            com escopo só neste cliente. */}
        {podeGerarCobrancas && (
          <GenerateAllButton clientIds={[client.id]} label="Gerar cobranças" size="sm" />
        )}
        {upsell && (
          <UpsellDialog
            clients={[]}
            services={upsell.services}
            offers={upsell.offers}
            fixedClient={{ id: client.id, name: client.name }}
            trigger={
              <Button size="sm" variant="outline">
                <TrendingUp className="h-3.5 w-3.5 mr-1" /> Oportunidade de Upsell
              </Button>
            }
          />
        )}
      </div>

      {/* Mini-dashboard do cliente */}
      <div className="grid grid-cols-2 lg:grid-cols-3 gap-3 mb-3">
        <StatCard
          title="Mensal contratado"
          value={monthly > 0 ? formatBRL(monthly) : "—"}
          hint={
            summary.activeContracts > 0
              ? `${summary.activeContracts} contrato(s) ativo(s)`
              : "valor de referência do cadastro"
          }
        />
        <StatCard
          title="Total recebido (LTV)"
          value={summary.totalRevenue > 0 ? formatBRL(summary.totalRevenue) : "—"}
          intent="positive"
          hint="tudo que este cliente já pagou"
        />
        <StatCard
          title="Tempo de casa"
          value={
            risk.monthsActive != null
              ? `${risk.monthsActive} ${risk.monthsActive === 1 ? "mês" : "meses"}`
              : "—"
          }
          hint="ativo na base desde a entrada"
        />
        <StatCard
          title="Em aberto"
          value={summary.openAmount > 0 ? formatBRL(summary.openAmount) : "R$ 0,00"}
          intent={summary.overdueAmount > 0 ? "negative" : "default"}
          hint={
            summary.overdueAmount > 0
              ? `${formatBRL(summary.overdueAmount)} vencido`
              : undefined
          }
        />
        <StatCard
          title="Expectativa de renovação"
          value={summary.nextRenewal ? formatDateBR(summary.nextRenewal) : "—"}
        />
        {/* Perfil de pagamento / risco de inadimplência individual */}
        <div className="rounded-xl border bg-card p-4 flex flex-col justify-between">
          <p className="text-xs uppercase tracking-wide text-muted-foreground font-medium">
            Perfil de pagamento
          </p>
          <div className="mt-1.5 flex items-center gap-2">
            <Badge variant={RISK_BADGE[risk.riskLevel]} className="text-sm">
              {risk.payerLabel}
            </Badge>
          </div>
          <p className="mt-1 text-[11px] text-muted-foreground">
            {onTimePct != null
              ? `${onTimePct}% pagas no prazo · ${risk.paidCount} quitada(s)`
              : "sem pagamentos registrados"}
            {risk.overdueCount > 0 ? ` · ${risk.overdueCount} vencida(s)` : ""}
          </p>
        </div>
      </div>
    </>
  );
}
