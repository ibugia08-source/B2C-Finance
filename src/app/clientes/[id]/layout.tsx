import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { ClientHeader } from "./client-header";
import { TabsNavigation, type TabsCount } from "./tabs-navigation";
import { getClientSummaries, getClientRiskProfile } from "@/lib/services/client-metrics";

export const revalidate = 60;

export default async function ClientDetailLayout(
  props: {
    params: Promise<{ id: string }>;
    children: React.ReactNode;
  }
) {
  const params = await props.params;

  const {
    children
  } = props;

  const viewer = await requirePagePermission("clientes.visualizar");
  const canUpsell = can(viewer, "upsell.criar");
  // Dossiês da central só entram no contador para quem vê contratos.
  const canViewContracts = can(viewer, "contratos.visualizar");
  const canGenerateContract = can(viewer, "contratos.gerar_contrato");

  const [client, contracts, contractCases, billings, payments, generatedContracts, documents, notes, history, summaries] =
    await Promise.all([
      prisma.client.findUnique({
        where: { id: params.id },
      }),
      prisma.contract.count({
        where: { clientId: params.id },
      }),
      canViewContracts
        ? prisma.contractCase.count({ where: { clientId: params.id } })
        : Promise.resolve(0),
      prisma.billing.count({
        where: { clientId: params.id, status: { not: "CANCELED" } },
      }),
      prisma.payment.count({
        where: { billing: { clientId: params.id } },
      }),
      prisma.generatedContract.count({
        where: { clientId: params.id },
      }),
      prisma.clientDocument.count({
        where: { clientId: params.id },
      }),
      prisma.clientNote.count({
        where: { clientId: params.id },
      }),
      prisma.collectionHistory.count({
        where: { clientId: params.id },
      }),
      getClientSummaries([params.id]),
    ]);

  if (!client) notFound();

  const risk = await getClientRiskProfile(params.id, client.startedAt);

  // Opções para o quick-add de upsell do header (só se o viewer pode criar).
  const [upsellServices, upsellOffers] = canUpsell
    ? await Promise.all([
        prisma.service.findMany({
          where: { active: true },
          orderBy: { name: "asc" },
          select: { id: true, name: true },
        }),
        prisma.offer.findMany({
          where: { active: true },
          orderBy: { name: "asc" },
          select: { id: true, name: true },
        }),
      ])
    : [[], []];

  const summary = summaries.get(params.id) || {
    activeContracts: 0,
    nextRenewal: null,
    totalRevenue: 0,
    openAmount: 0,
    overdueAmount: 0,
  };

  const monthly = client.monthlyValue != null ? Number(client.monthlyValue) : 0;

  // O contador do onboarding mostra o que FALTA, não o total: a aba
  // existe para chamar atenção do que está pendente.
  const onboardingPendentes = await prisma.onboardingTask.count({
    where: { relationship: { clientId: params.id }, doneAt: null },
  });

  const tabCounts: TabsCount = {
    // Aba Contratos: dossiês da central + acordos comerciais (financeiro).
    contratos: contractCases + contracts,
    cobrancas: billings,
    pagamentos: payments,
    documentos: generatedContracts + documents,
    contexto: notes,
    historico: history,
    onboarding: onboardingPendentes,
  };

  const { todayKey } = await import("@/lib/competence");
  const { getNextScheduledStatusChange } = await import("@/lib/clients/status-history");
  const hoje = todayKey();
  const programada = await getNextScheduledStatusChange(client.id, hoje);
  // Incoerências status × cobrança (aviso na ficha; só sinaliza).
  const { carregarAlertasDoCliente } = await import("@/lib/services/coherence-alerts");
  const incoerencias = await carregarAlertasDoCliente(client.id, { today: hoje });

  return (
    <div>
      <ClientHeader
        client={client}
        summary={summary}
        monthly={monthly}
        risk={risk}
        statusInfo={{
          today: hoje,
          scheduled: programada ? { status: programada.status, from: programada.from } : null,
        }}
        coherence={incoerencias}
        podeGerarCobrancas={can(viewer, "recebimentos.gerar_cobranca")}
        canGenerateContract={canGenerateContract}
        upsell={
          canUpsell
            ? { services: upsellServices, offers: upsellOffers }
            : null
        }
      />

      <TabsNavigation clientId={params.id} counts={tabCounts} />

      {children}
    </div>
  );
}
