import { prisma } from "@/lib/prisma";
import { notFound } from "next/navigation";
import Link from "next/link";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { StatusHistoryPanel } from "./status-history-panel";
import { getClientStatusTimeline } from "@/lib/clients/status-history";
import { todayKey } from "@/lib/competence";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { formatBRL, formatDateBR, formatInstantBR } from "@/lib/format";
import { getClientSummaries } from "@/lib/services/client-metrics";
import { FileSignature, Download } from "lucide-react";
import { ClientDialog } from "../client-dialog";
import { ContactDialog, ContactActions } from "./contact-dialog";
import { CLIENT_STATUS_LABEL, clientStatusVariant } from "../_meta";
import {
  AttachDocumentDialog,
  DocumentDeleteButton,
  NoteDialog,
  NoteActions,
} from "./dossier-dialogs";
import { GeneratedContractActions } from "@/app/contratos/generated-actions";
import { ReceivablesTab, type ReceivableTabRow } from "./receivables-tab";
import {
  GENERATED_STATUS_LABEL,
  generatedStatusVariant,
  DOCUMENT_TYPE_LABEL,
  NOTE_TYPE_LABEL,
} from "@/app/contratos/_meta";
import { CONTRACT_STATUS_LABEL, contractStatusVariant } from "@/app/acordos/_meta";
import { PAYMENT_METHOD_LABEL, COLLECTION_STATUS_LABEL } from "@/app/cobrancas/_meta";
import { resolveClientTab } from "./tabs-meta";
import { linhaDoTempo } from "@/lib/services/client-timeline";
import { TimelineTab } from "./timeline-tab";
import { OnboardingBoard } from "./onboarding-board";
import { TermosTab } from "./termos-tab";
import { carregarQuadro } from "@/lib/services/onboarding";
import { prisma as db } from "@/lib/prisma";
import { listClientCaseRows } from "@/lib/contracts/central";
import { novoContratoHref } from "@/lib/contracts/links";

const CASE_TONE = { neutral: "secondary", attention: "warning", progress: "outline", done: "success" } as const;


export default async function ClientDetailPage(
  props: {
    params: Promise<{ id: string }>;
    searchParams?: Promise<{ tab?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const viewer = await requirePagePermission("clientes.visualizar");
  const canEditBillings = can(viewer, "recebimentos.editar");
  const canDeleteBillings = can(viewer, "recebimentos.excluir");
  // Dossiês da central: só com contratos.visualizar (sem ela, nada é consultado).
  const canViewContracts = can(viewer, "contratos.visualizar");
  const canGenerateContract = can(viewer, "contratos.gerar_contrato");

  const client = await prisma.client.findUnique({
    where: { id: params.id },
    include: {
      contacts: { orderBy: [{ isPrimary: "desc" }, { name: "asc" }] },
    },
  });
  if (!client) notFound();
  const hojeStatus = todayKey();
  const statusTimeline = await getClientStatusTimeline(client.id);

  const [
    contracts,
    billings,
    payments,
    history,
    incomes,
    summaryMap,
    generatedContracts,
    documents,
    contextNotes,
    services,
    renewals,
  ] =
    await Promise.all([
      prisma.contract.findMany({
        where: { clientId: client.id },
        orderBy: [{ status: "asc" }, { startDate: "desc" }],
        include: { services: { include: { service: true } } },
      }),
      // Cobranças excluídas (CANCELED) somem da aba — soft-delete auditado.
      prisma.billing.findMany({
        where: { clientId: client.id, status: { not: "CANCELED" } },
        orderBy: { dueDate: "desc" },
        take: 60,
      }),
      prisma.payment.findMany({
        where: { billing: { clientId: client.id } },
        orderBy: { paidAt: "desc" },
        take: 60,
        include: { billing: { select: { description: true } }, account: true },
      }),
      prisma.collectionHistory.findMany({
        where: { clientId: client.id },
        orderBy: { contactedAt: "desc" },
        take: 40,
      }),
      prisma.income.findMany({
        where: { clientId: client.id },
        orderBy: { receivedAt: "desc" },
        take: 40,
      }),
      getClientSummaries([params.id]),
      prisma.generatedContract.findMany({
        where: { clientId: params.id },
        orderBy: { generatedAt: "desc" },
        include: {
          template: { select: { name: true } },
          // Versão do dossiê (envio/assinatura vêm do Clicksign, não do seletor): só
          // consultada com contratos.visualizar; sem ela, o documento segue como antes.
          documentVersion: canViewContracts ? { select: { id: true, caseId: true, versionNumber: true } } : false,
        },
      }),
      prisma.clientDocument.findMany({
        where: { clientId: params.id },
        orderBy: { createdAt: "desc" },
      }),
      prisma.clientNote.findMany({
        where: { clientId: params.id },
        orderBy: { updatedAt: "desc" },
      }),
      prisma.service.findMany({
        where: { active: true },
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
      // Histórico de renovações — cada "Sim, renovou" registrado.
      prisma.clientRenewal.findMany({
        where: { clientId: params.id },
        orderBy: { renewedAt: "desc" },
        take: 20,
      }),
    ]);

  const summary = summaryMap.get(client.id)!;
  const dossies = canViewContracts ? await listClientCaseRows(client.id) : null;

  const serial = {
    ...client,
    monthlyValue: client.monthlyValue != null ? Number(client.monthlyValue) : null,
  };

  // Linhas da aba Recebimentos (Decimal→number, Date→string p/ o client component).
  const receivableRows: ReceivableTabRow[] = billings.map((b) => ({
    id: b.id,
    description: b.description,
    competenceMonth: b.competenceMonth,
    competenceYear: b.competenceYear,
    dueDate: b.dueDate.toISOString(),
    amount: Number(b.amount),
    paidTotal: Number(b.paidTotal),
    status: b.status,
    collectionStatus: b.collectionStatus,
    revenueType: b.revenueType,
    contractId: b.contractId,
    serviceId: b.serviceId,
    collector: b.collector,
    notes: b.notes,
  }));
  const contractOptions = contracts.map((c) => ({
    id: c.id,
    title: c.title,
    clientId: client.id,
  }));

  const activeServiceNames =
    summary.activeServices.length > 0 ? summary.activeServices : [];

  // A aba ativa vem da URL (?tab=) — mesma resolução da TabsNavigation do
  // layout (fonte única em tabs-meta.ts, aliases antigos inclusos).
  const activeTab = resolveClientTab(searchParams?.tab);

  // F1.18 — o onboarding pertence à RELAÇÃO cliente↔agência, não ao
  // cliente: é ela que tem data de entrada e agência responsável.
  const relacao = await db.clientAgencyRelationship.findFirst({
    where: { clientId: client.id },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  const quadroOnboarding = relacao ? await carregarQuadro(relacao.id) : null;

  // F1.16 — histórico de preço e de gestores. Só passou a existir depois
  // da F1.2/F1.3: antes o valor e o responsável eram campos do cliente, e
  // a alteração SOBRESCREVIA o passado.
  const [termosDb, gestoresDb] = relacao
    ? await Promise.all([
        db.commercialTerm.findMany({
          where: { relationshipId: relacao.id },
          orderBy: { validFrom: "desc" },
        }),
        db.clientManagerAssignment.findMany({
          where: { relationshipId: relacao.id },
          orderBy: { validFrom: "desc" },
          include: { manager: { select: { name: true } } },
        }),
      ])
    : [[], []];

  return (
    <div>
      {/* Header, mini-dashboard e barra de abas vivem no layout (client-header
          + tabs-navigation) — esta página renderiza SÓ o conteúdo da aba. */}
      <Tabs value={activeTab}>

        {/* ---------- Visão geral ---------- */}
        <TabsContent value="visao-geral">
          {/* Linha do tempo de status com vigência (26/09/2026). */}
          <div className="mb-4">
            <StatusHistoryPanel
              clientId={client.id}
              clientName={client.name}
              timeline={statusTimeline.map((i) => ({
                status: i.status, from: i.from, to: i.to, reason: i.reason,
                origin: i.origin, needsReview: i.needsReview,
              }))}
              today={hojeStatus}
              canChange={can(viewer, "clientes.alterar_status")}
              canSchedule={can(viewer, "clientes.programar_status")}
            />
          </div>
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card>
              <CardContent className="p-5 space-y-2">
                <h2 className="font-semibold mb-2">Dados cadastrais</h2>
                <Info label="Status">
                  <Badge variant={clientStatusVariant(client.status)}>
                    {CLIENT_STATUS_LABEL[client.status]}
                  </Badge>
                </Info>
                <Info label="Razão social">{client.legalName ?? "—"}</Info>
                <Info label="CNPJ / CPF">{client.document ?? "—"}</Info>
                <Info label="Nicho">{client.segment ?? "—"}</Info>
                <Info label="Cidade/UF">
                  {client.city ? `${client.city}${client.state ? `/${client.state}` : ""}` : "—"}
                </Info>
                <Info label="Origem">{client.origin ?? "—"}</Info>
                <Info label="Resp. comercial">{client.salesOwner ?? "—"}</Info>
                <Info label="Resp. operacional">{client.opsOwner ?? "—"}</Info>
                <Info label="Expectativa de renovação">
                  {client.expectedRenewalAt ? formatDateBR(client.expectedRenewalAt) : "—"}
                  {client.contractIndefinite ? (
                    <span className="block text-caption text-muted-foreground">
                      prazo indeterminado — só entra em Renovações se for agendado
                    </span>
                  ) : client.startedAt && client.contractMonths ? (
                    <span className="block text-caption text-muted-foreground">
                      entrada {formatDateBR(client.startedAt)} + {client.contractMonths} meses
                    </span>
                  ) : null}
                </Info>
                <Info label="Dia de pagamento">
                  {client.paymentDay != null ? `dia ${client.paymentDay}` : "—"}
                </Info>
                <Info label="Entrada">
                  {client.startedAt ? formatDateBR(client.startedAt) : "—"}
                </Info>
                {client.churnedAt && (
                  <Info label="Saída (churn)">{formatDateBR(client.churnedAt)}</Info>
                )}
                <Info label="E-mail">{client.email ?? "—"}</Info>
                <Info label="WhatsApp">{client.phone ?? "—"}</Info>
                {client.tags.length > 0 && (
                  <Info label="Tags">
                    <span className="flex flex-wrap gap-1 justify-end">
                      {client.tags.map((t) => (
                        <Badge key={t} variant="outline">
                          {t}
                        </Badge>
                      ))}
                    </span>
                  </Info>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Contatos</h2>
                  <ContactDialog clientId={client.id} />
                </div>
                {client.contacts.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-6 text-center">
                    Nenhum contato cadastrado ainda.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {client.contacts.map((ct) => (
                      <div
                        key={ct.id}
                        className="flex items-start justify-between gap-2 rounded-lg border p-3"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-sm">
                            {ct.name}{" "}
                            {ct.isPrimary && <Badge variant="default">principal</Badge>}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {[ct.role, ct.email, ct.phone].filter(Boolean).join(" · ") ||
                              "—"}
                          </p>
                        </div>
                        <ContactActions contact={ct} />
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ---------- Contratos ---------- */}
        <TabsContent value="contratos">
          {dossies && (
            <Card className="mb-4">
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Contratos (dossiês)</h2>
                  {canGenerateContract && (
                    <Button size="sm" asChild>
                      <Link href={novoContratoHref(client.id)}>
                        <FileSignature className="h-3.5 w-3.5 mr-1" /> Novo contrato
                      </Link>
                    </Button>
                  )}
                </div>
                {dossies.rows.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-6 text-center">
                    Nenhum contrato da central vinculado a este cliente.
                  </p>
                ) : (
                  <ul className="divide-y">
                    {dossies.rows.map((c) => (
                      <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                        <div className="min-w-0 flex-1">
                          <Link href={`/contratos/dossies/${c.id}?etapa=${c.situation.stage}`} className="block truncate font-medium text-sm hover:underline">{c.title}</Link>
                          <p className="text-xs text-muted-foreground">
                            {c.versionNumber ? `v${c.versionNumber}` : "sem documento"}{c.templateName ? ` · ${c.templateName}` : ""} · {c.origin === "FORM" ? "formulário" : c.origin === "LEGACY" ? "acervo" : "manual"} · atualizado {formatInstantBR(new Date(c.updatedAt))}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant={CASE_TONE[c.situation.tone]}>{c.situation.label}</Badge>
                          <Button size="sm" variant={c.situation.tone === "attention" ? "default" : "outline"} asChild>
                            <Link href={`/contratos/dossies/${c.id}?etapa=${c.situation.stage}`}>{c.situation.next}</Link>
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
                {dossies.total > dossies.rows.length && (
                  <p className="pt-2 text-xs text-muted-foreground">
                    Mostrando os {dossies.rows.length} mais recentes de {dossies.total}.
                  </p>
                )}
              </CardContent>
            </Card>
          )}
          <Card>
            <CardContent className="p-0">
              <div className="px-5 pt-5">
                <h2 className="font-semibold">Acordos comerciais (financeiro)</h2>
                <p className="text-xs text-muted-foreground">
                  Valores e vigência usados no financeiro. Não são os documentos da central de contratos.
                </p>
              </div>
              {contracts.length === 0 ? (
                <Empty>
                  Nenhum acordo comercial cadastrado para este cliente.
                </Empty>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Contrato</TableHead>
                      <TableHead>Status</TableHead>
                      <TableHead className="text-right">Mensal</TableHead>
                      <TableHead className="text-right">Total (TCV)</TableHead>
                      <TableHead>Início</TableHead>
                      <TableHead>Renovação</TableHead>
                      <TableHead>Serviços</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {contracts.map((ct) => (
                      <TableRow key={ct.id}>
                        <TableCell className="font-medium">
                          {ct.title}
                        </TableCell>
                        <TableCell>
                          <Badge variant={contractStatusVariant(ct.status)}>
                            {CONTRACT_STATUS_LABEL[ct.status] ?? ct.status}
                          </Badge>
                        </TableCell>
                        <TableCell className="text-right">
                          {formatBRL(Number(ct.monthlyValue))}
                        </TableCell>
                        <TableCell className="text-right">
                          {formatBRL(Number(ct.totalValue))}
                        </TableCell>
                        <TableCell>{formatDateBR(ct.startDate)}</TableCell>
                        <TableCell>
                          {ct.renewalDate ? formatDateBR(ct.renewalDate) : "—"}
                        </TableCell>
                        <TableCell className="text-sm">
                          {ct.services.map((s) => s.service.name).join(", ") || "—"}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ---------- Documentos e Contratos ---------- */}
        <TabsContent value="documentos">
          <div className="space-y-4">
            <Card>
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Contratos gerados</h2>
                  {canGenerateContract && (
                    <Button size="sm" asChild>
                      <Link href={novoContratoHref(client.id)}>
                        <FileSignature className="h-3.5 w-3.5 mr-1" /> Gerar novo contrato
                      </Link>
                    </Button>
                  )}
                </div>
                {generatedContracts.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-6 text-center">
                    Este cliente ainda não possui contratos gerados.
                    <br />
                    Você pode gerar um novo contrato a partir de um modelo cadastrado.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {generatedContracts.map((g) => (
                      <div
                        key={g.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-sm truncate">{g.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {g.template?.name ? `modelo ${g.template.name} · ` : ""}
                            gerado em {formatInstantBR(g.generatedAt)}
                            {g.documentVersion && (
                              <>
                                {" · "}
                                <Link href={`/contratos/dossies/${g.documentVersion.caseId}?v=${g.documentVersion.id}`} className="text-primary hover:underline">
                                  Dossiê · v{g.documentVersion.versionNumber}
                                </Link>
                              </>
                            )}
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <Badge variant={generatedStatusVariant(g.status)}>
                            {GENERATED_STATUS_LABEL[g.status]}
                          </Badge>
                          <GeneratedContractActions contract={{ id: g.id, name: g.name, status: g.status }} integrated={!!g.documentVersion} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Documentos anexados</h2>
                  <AttachDocumentDialog clientId={client.id} />
                </div>
                {documents.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-6 text-center">
                    Nenhum documento anexado a este cliente.
                    <br />
                    Adicione contratos, comprovantes ou arquivos importantes para manter o histórico organizado.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {documents.map((d) => (
                      <div
                        key={d.id}
                        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-3"
                      >
                        <div className="min-w-0">
                          <p className="font-medium text-sm truncate">{d.name}</p>
                          <p className="text-xs text-muted-foreground">
                            {DOCUMENT_TYPE_LABEL[d.documentType]} · {formatInstantBR(d.createdAt)}
                            {d.description ? ` · ${d.description}` : ""}
                          </p>
                        </div>
                        <div className="flex items-center gap-1">
                          <Button size="icon" variant="ghost" asChild title="Baixar documento">
                            <a href={`/api/arquivos/documento/${d.id}`}>
                              <Download className="h-4 w-4" />
                            </a>
                          </Button>
                          <DocumentDeleteButton id={d.id} name={d.name} />
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ---------- Cobranças (Recebimentos) ---------- */}
        <TabsContent value="cobrancas">
          <ReceivablesTab
            clientId={client.id}
            clientName={client.name}
            rows={receivableRows}
            contracts={contractOptions}
            services={services}
            canEdit={canEditBillings}
            canDelete={canDeleteBillings}
          />
        </TabsContent>

        {/* ---------- Pagamentos ---------- */}
        <TabsContent value="pagamentos">
          <Card>
            <CardContent className="p-0">
              {payments.length === 0 ? (
                <Empty>Nenhum pagamento registrado para este cliente.</Empty>
              ) : (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Data</TableHead>
                      <TableHead>Referente a</TableHead>
                      <TableHead>Método</TableHead>
                      <TableHead>Conta</TableHead>
                      <TableHead className="text-right">Valor</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {payments.map((p) => (
                      <TableRow key={p.id}>
                        <TableCell>{formatDateBR(p.paidAt)}</TableCell>
                        <TableCell className="max-w-xs truncate">
                          {p.billing.description}
                        </TableCell>
                        <TableCell>{PAYMENT_METHOD_LABEL[p.method] ?? p.method}</TableCell>
                        <TableCell>{p.account?.name ?? "—"}</TableCell>
                        <TableCell className="text-right font-medium text-emerald-600">
                          +{formatBRL(Number(p.amount))}
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ---------- Serviços ---------- */}
        <TabsContent value="servicos">
          <Card>
            <CardContent className="p-5">
              {activeServiceNames.length === 0 ? (
                <Empty>
                  Nenhum serviço ativo. Serviços ficam ativos quando vinculados a
                  um contrato ativo do cliente.
                </Empty>
              ) : (
                <div className="flex flex-wrap gap-2">
                  {activeServiceNames.map((s) => (
                    <Badge key={s} variant="default">
                      {s}
                    </Badge>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ---------- Histórico financeiro ---------- */}
        <TabsContent value="historico">
          {/* Renovações — cada "Sim, renovou" registrado (Gestão do Mês / Renovações) */}
          <Card className="mb-4">
            <CardContent className="p-5">
              <h2 className="font-semibold mb-3">Renovações de contrato</h2>
              {renewals.length === 0 ? (
                <p className="text-sm text-muted-foreground py-4 text-center">
                  Nenhuma renovação registrada ainda.
                </p>
              ) : (
                <div className="space-y-2">
                  {renewals.map((r) => (
                    <div
                      key={r.id}
                      className="flex flex-wrap items-center justify-between gap-2 text-sm border-b border-border/50 pb-2 last:border-0"
                    >
                      <div className="min-w-0">
                        <p className="font-medium">
                          {formatDateBR(r.renewedAt)} — {r.months != null ? `${r.months} mês(es)` : "prazo indeterminado"}
                          {r.modality ? ` · ${r.modality}` : ""}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {r.paymentMethod ? `${r.paymentMethod}` : ""}
                          {r.paymentMode ? ` (${r.paymentMode.replace("_", " ")})` : ""}
                          {r.billingMonth
                            ? ` · lançado em ${String(r.billingMonth).padStart(2, "0")}/${r.billingYear}`
                            : " · sem lançamento"}
                          {r.keptMonthly === false ? " · saiu da lista mensal" : ""}
                          {r.notes ? ` · ${r.notes}` : ""}
                        </p>
                      </div>
                      <span className="font-medium text-emerald-600 dark:text-emerald-300 shrink-0">
                        {formatBRL(Number(r.totalValue))}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <Card>
              <CardContent className="p-5">
                <h2 className="font-semibold mb-3">Interações de cobrança</h2>
                {history.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4 text-center">
                    Nenhuma interação registrada.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {history.map((h) => (
                      <div key={h.id} className="rounded-lg border p-3 text-sm">
                        <div className="flex items-center justify-between">
                          <Badge variant="outline">
                            {COLLECTION_STATUS_LABEL[h.status] ?? h.status}
                          </Badge>
                          <span className="text-xs text-muted-foreground">
                            {formatDateBR(h.contactedAt)}
                            {h.channel ? ` · ${h.channel}` : ""}
                          </span>
                        </div>
                        {h.message && (
                          <p className="mt-2 text-muted-foreground whitespace-pre-wrap">
                            {h.message}
                          </p>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5">
                <h2 className="font-semibold mb-3">Receitas recebidas (caixa)</h2>
                {incomes.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-4 text-center">
                    Nenhuma receita vinculada a este cliente ainda.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {incomes.map((i) => (
                      <div
                        key={i.id}
                        className="flex items-center justify-between text-sm border-b border-border/50 pb-2 last:border-0"
                      >
                        <div className="min-w-0">
                          <p className="truncate">{i.description || "Receita"}</p>
                          <p className="text-xs text-muted-foreground">
                            {formatDateBR(i.receivedAt)}
                          </p>
                        </div>
                        <span className="font-medium text-emerald-600 shrink-0">
                          +{formatBRL(i.amount)}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {/* ---------- Contexto do Cliente ---------- */}
        <TabsContent value="linha-do-tempo">
          <TimelineTab
            eventos={(await linhaDoTempo(client.id)).map((e) => ({
              ...e,
              quando: e.quando.toISOString(),
            }))}
          />
        </TabsContent>

        <TabsContent value="contexto">
          <div className="space-y-4">
            <Card>
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-3">
                  <h2 className="font-semibold">Contexto do Cliente</h2>
                  <NoteDialog clientId={client.id} />
                </div>
                {contextNotes.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-6 text-center">
                    Nenhuma observação de contexto ainda. Registre histórico
                    comercial, particularidades do contrato, dados de negociação
                    e alertas internos para o time.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {contextNotes.map((n) => (
                      <div key={n.id} className="rounded-lg border p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="font-medium text-sm">{n.title}</p>
                            <p className="text-xs text-muted-foreground">
                              {(n.type && NOTE_TYPE_LABEL[n.type]) || "Observação"} ·{" "}
                              {formatInstantBR(n.updatedAt)}
                            </p>
                          </div>
                          <NoteActions clientId={client.id} note={n} />
                        </div>
                        <p className="mt-2 text-sm text-muted-foreground whitespace-pre-wrap">
                          {n.content}
                        </p>
                      </div>
                    ))}
                  </div>
                )}
              </CardContent>
            </Card>

            <Card>
              <CardContent className="p-5">
                <div className="flex items-center justify-between mb-2">
                  <h2 className="font-semibold">Observações do cadastro</h2>
                  <ClientDialog
                    initial={serial}
                    trigger={
                      <Button variant="outline" size="sm">
                        Editar
                      </Button>
                    }
                  />
                </div>
                <p className="text-sm text-muted-foreground whitespace-pre-wrap">
                  {client.notes || "Sem observações registradas."}
                </p>
              </CardContent>
            </Card>
          </div>
        </TabsContent>
        {/* ---------- Preço e termos ---------- */}
        <TabsContent value="termos">
          <TermosTab
            termos={termosDb.map((t) => ({
              id: t.id,
              modality: String(t.modality),
              monthlyValue: t.monthlyValue == null ? null : Number(t.monthlyValue),
              totalContractValue:
                t.totalContractValue == null ? null : Number(t.totalContractValue),
              contractMonths: t.contractMonths,
              validFrom: t.validFrom.toISOString(),
              validTo: t.validTo ? t.validTo.toISOString() : null,
              reason: t.reason,
            }))}
            gestores={gestoresDb.map((g) => ({
              id: g.id,
              nome: g.manager.name,
              role: String(g.role),
              validFrom: g.validFrom.toISOString(),
              validTo: g.validTo ? g.validTo.toISOString() : null,
              reason: g.reason,
            }))}
          />
        </TabsContent>

        {/* ---------- Onboarding ---------- */}
        <TabsContent value="onboarding">
          <OnboardingBoard
            quadro={quadroOnboarding}
            clientId={client.id}
            podeEditar={can(viewer, "clientes.editar")}
          />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function Info({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-4 text-sm border-b border-border/50 pb-2 last:border-0">
      <span className="text-muted-foreground shrink-0">{label}</span>
      <span className="font-medium text-right min-w-0 break-words">{children}</span>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return (
    <div className="py-12 px-6 text-center text-sm text-muted-foreground">
      {children}
    </div>
  );
}
