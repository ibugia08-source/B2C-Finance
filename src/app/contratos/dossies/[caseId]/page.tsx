import { signatureEnvironment } from "@/lib/clicksign/environment";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma, withTestRecords } from "@/lib/prisma";
import { formatDateKey } from "@/lib/competence";
import { formatInstantBR } from "@/lib/format";
import { formatCents } from "@/lib/contracts/money";
import { formatDocument } from "@/lib/contracts/documents";
import { partiesFromSnapshot, termsFromRows } from "@/lib/services/contract-generation";
import { approvalEligibility } from "@/lib/contract-review/approval";
import { diffVersions } from "@/lib/contract-review/diff";
import { failureCodeAtual, listMessages } from "@/lib/contract-chat/service";
import { sourceText } from "@/lib/contract-review/snapshot";
import { loadReviewData } from "../../documentos/[versionId]/review-data";
import { ReviewPanel } from "../../documentos/[versionId]/review-panel";
import { DossierChat } from "./dossier-chat";
import { ReviewLive } from "./review-live";
import { ApproveContract } from "./approve-contract";
import { SimplePreview } from "./simple-preview";
import { PdfPreview } from "./pdf-preview";
import { reviewPolicyOf } from "@/lib/contract-review/policy";
import { ApprovalPanel, ExternalEditPanel, RestoreButton, SourcesPanel, UpgradeTemplateButton } from "./dossier-panels";
import { SignaturePanel, type EnvelopeView } from "./signature-panel";
import { suggestedPlan } from "@/lib/clicksign/send";
import { sandboxRecipients } from "@/lib/clicksign/plan";
import { initialInviteMode } from "@/lib/clicksign/notices";
import { signerCorrectionPreview } from "@/lib/clicksign/signer-correction";
import { initialInvitePreview } from "@/lib/clicksign/invite-recovery";
import { derivePrivateFiles } from "@/lib/clicksign/archive-state";
import { FinancePanel, type FinanceView } from "./finance-panel";
import { buildProposal, proposalHashOf } from "@/lib/contract-finance/reconciliation";
import { renewalPolicyStatus, serviceEndImpact } from "@/lib/contract-finance/lifecycle";
import { contractFinanceEnabled, FINANCE_DISABLED_NOTICE } from "@/lib/contract-finance/config";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { approvalLiveStatus } from "@/lib/contracts/live-refresh";
import { JOURNEY_STAGES, stageFromLegacy, templateGaps, type JourneyStage } from "@/lib/contracts/journey";
import { publishedTemplates } from "@/lib/contracts/central";
import { reviewProgress, type StepState } from "@/lib/contracts/review-progress";
import type { TemplateVariable } from "@/lib/docx/template";

/**
 * ESPAÇO DO CONTRATO (25/10/2026) — três etapas:
 *  · Dados e modelo: dados da resposta (origem e revisão preservadas), partes,
 *    ficha comercial confirmada, modelo publicado e lacunas reais;
 *  · Revisão: PDF integral à esquerda e Chat IA à direita na MESMA tela
 *    (rolagens independentes; empilhados no celular), progresso da revisão
 *    automática, verificações recolhíveis, baixar e aprovar à mão;
 *  · Assinatura: plano, destinatários, autorização humana de envio,
 *    acompanhamento e arquivos privados no Finance.
 * Links antigos (`?aba=resumo|fontes|documento|revisao|versoes|chat|aprovacao|
 * assinatura|arquivos`) caem na etapa onde o conteúdo está. Os estados de
 * acesso, prontidão, elegibilidade e aprovação continuam separados.
 */
export const dynamic = "force-dynamic";

const PRONTIDAO: Record<string, string> = { NOT_RUN: "Verificações não executadas", OUTDATED: "Revisão desatualizada", BLOCKED: "Bloqueada (integridade)", READY_FOR_HUMAN_REVIEW: "Pronta para revisão humana" };
const ORIGEM: Record<string, string> = { GENERATED: "gerada", CHAT_EDIT: "pedido no chat", PROPOSAL: "proposta aplicada", RESTORE: "restauração", EXTERNAL_EDIT: "edição externa", TEMPLATE_UPGRADE: "atualização do modelo" };
const origemVersao = (v: { origin: string; reason: string | null }) => v.reason?.startsWith("DIRECT_EDIT:") ? "ajuste no documento" : ORIGEM[v.origin] ?? v.origin;
const RENOV: Record<string, string> = { NONE: "Sem renovação", EXPRESS: "Renovação expressa", AUTOMATIC: "Renovação automática" };
const PASSO: Record<StepState, { mark: string; cls: string }> = {
  done: { mark: "✓", cls: "text-success-ink" }, running: { mark: "…", cls: "text-muted-foreground" }, pending: { mark: "○", cls: "text-muted-foreground" }, problem: { mark: "!", cls: "text-warning-ink" },
};

type Search = { v?: string; aba?: string; etapa?: string; de?: string; secao?: string; visao?: string };

export default async function DossiePage(
  props: { params: Promise<{ caseId: string }>; searchParams: Promise<Search> }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.visualizar", `/contratos/dossies/${params.caseId}`);
  const kase = await prisma.contractCase.findFirst({
    where: { id: params.caseId },
    include: {
      client: { select: { id: true, name: true } },
      versions: { orderBy: { versionNumber: "desc" }, select: { id: true, versionNumber: true, status: true, origin: true, createdAt: true, reason: true, pdfHash: true } },
      parties: { where: { role: "CLIENT" }, orderBy: { revision: "desc" }, take: 1 },
      terms: { orderBy: { revision: "desc" }, take: 1, select: { id: true } },
      formSubmissions: { orderBy: { revision: "desc" }, select: { id: true, responseId: true, revision: true, state: true, formConnection: { select: { title: true, formId: true } } } },
    },
  });
  if (!kase) notFound();
  const legado = stageFromLegacy(searchParams);
  const etapa: JourneyStage = legado.stage;
  const secao = searchParams.secao ?? legado.section;
  const atual = kase.versions.find((v) => v.status !== "SUPERSEDED") ?? null;
  const aberta = kase.versions.find((v) => v.id === searchParams.v) ?? atual ?? kase.versions[0] ?? null;
  const financeiroLigado = contractFinanceEnabled();
  const permissoes = { editar: can(viewer, "contratos.editar"), revisar: can(viewer, "contratos.revisar"), aprovar: can(viewer, "contratos.aprovar"), baixar: can(viewer, "contratos.baixar_contrato"), enviar: can(viewer, "contratos.enviar"), cancelar: can(viewer, "contratos.cancelar_assinatura"), gerar: can(viewer, "contratos.gerar_contrato") };
  const href = (q: Partial<Search>) => `/contratos/dossies/${kase.id}?${new URLSearchParams(Object.entries({ v: aberta && aberta.id !== atual?.id ? aberta.id : undefined, etapa, visao: searchParams.visao === "completa" ? "completa" : undefined, ...q }).filter(([, x]) => x) as [string, string][]).toString()}`;
  const linha = (rotulo: string, valor: React.ReactNode) => (
    <div><dt className="text-xs text-muted-foreground">{rotulo}</dt><dd className="text-sm">{valor || "—"}</dd></div>
  );
  const resposta = kase.formSubmissions[0] ?? null;

  const cabecalho = (
    <>
      <PageHeader title={kase.title} description={kase.client?.name ?? "Contrato sem cliente vinculado"} actions={<Link className="text-sm underline" href="/contratos">Voltar à central</Link>} />
      <nav aria-label="Etapas do contrato" className="flex flex-wrap gap-1 rounded-md bg-muted p-1">
        {JOURNEY_STAGES.map((s, i) => (
          <Link key={s.key} href={href({ etapa: s.key, secao: undefined, de: undefined, visao: undefined })} aria-current={etapa === s.key ? "step" : undefined} className={`rounded-sm px-3 py-1.5 text-sm font-medium ${etapa === s.key ? "bg-background text-foreground shadow-sm" : "text-muted-foreground"}`}>
            {i + 1}. {s.label}
          </Link>
        ))}
      </nav>
    </>
  );

  // ----- Sem documento ainda (dados recebidos): Dados e modelo é a única etapa possível. -----
  if (!aberta) {
    const modelos = await publishedTemplates();
    const partes = kase.parties[0] ? partiesFromSnapshot(kase.parties[0]) : null;
    return (
      <div className="space-y-4">
        {cabecalho}
        {etapa !== "dados" && <p role="status" className="rounded-md border border-warning p-2 text-sm text-warning-ink">Este contrato ainda não tem documento: escolha o modelo e preencha antes da prévia e da assinatura.</p>}
        <Card>
          <CardContent className="space-y-4 p-4">
            <DadosRecebidos resposta={resposta} partes={partes} linha={linha} />
            <section aria-labelledby="modelo-t" className="space-y-2">
              <h2 id="modelo-t" className="text-base font-semibold">Modelo publicado</h2>
              <p className="text-xs text-muted-foreground">Escolha o modelo. As condições comerciais (serviços, valores, MRR/TCV, vigência, vencimentos e parcelas) são confirmadas pela equipe no preenchimento; o formulário não as define.</p>
              {modelos.length === 0 ? (
                <p className="text-sm text-muted-foreground">Nenhum modelo publicado. Publique um em <Link className="underline" href="/contratos/modelos">Modelos e configuração</Link>.</p>
              ) : (
                <ul className="space-y-2">
                  {modelos.map((m) => {
                    const lacunas = m.variables ? templateGaps(m.variables as unknown as TemplateVariable[], partes, { hasConfirmedTerms: kase.terms.length > 0 }) : [];
                    return (
                      <li key={m.id} className="space-y-1 rounded-md border p-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-sm"><span className="font-medium">{m.name}</span> <span className="text-xs text-muted-foreground">· versão publicada {m.version}{m.description ? ` · ${m.description}` : ""}</span></p>
                          {permissoes.gerar && (
                            <Button size="sm" asChild>
                              <Link href={`/contratos/${m.id}/gerar?caso=${kase.id}`}>Preencher e gerar a prévia</Link>
                            </Button>
                          )}
                        </div>
                        {lacunas.length > 0 ? (
                          <ul className="list-disc pl-5 text-xs text-warning-ink">{lacunas.map((g) => <li key={`${g.group}:${g.label}`}>{g.group === "comercial" ? g.label : `${g.group === "cadastro" ? "Falta no cadastro/resposta" : g.group === "livre" ? "Campo do modelo a preencher" : "Conferir"}: ${g.label}`}</li>)}</ul>
                        ) : (
                          <p className="text-xs text-success-ink">Os dados recebidos cobrem as variáveis do modelo.</p>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </CardContent>
        </Card>
      </div>
    );
  }

  const v = await prisma.contractDocumentVersion.findFirstOrThrow({
    where: { id: aberta.id },
    include: { terms: { include: { schedule: true } }, clientParty: true, templateVersion: { select: { version: true, blocks: true, template: { select: { id: true, name: true } } } }, artifacts: { orderBy: { createdAt: "desc" } } },
  });
  const ehAtual = atual?.id === v.id;
  const p = partiesFromSnapshot(v.clientParty);
  const t = termsFromRows(v.terms, v.terms.schedule);
  const [elegib, aprovacoes] = await Promise.all([approvalEligibility(v.id), prisma.contractApproval.findMany({ where: { caseId: kase.id }, orderBy: { approvedAt: "desc" }, include: { version: { select: { versionNumber: true } } } })]);
  const ativa = aprovacoes.find((a) => a.state === "ACTIVE");

  const estados = (
    <>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={ehAtual ? "success" : "warning"}>Versão aberta: v{v.versionNumber}{ehAtual ? " (atual)" : ""}</Badge>
        {!ehAtual && atual && <Link className="underline" href={`/contratos/dossies/${kase.id}?v=${atual.id}&etapa=${etapa}`}>Abrir a versão atual (v{atual.versionNumber})</Link>}
        <span className="text-xs text-muted-foreground">Origem: {origemVersao(v)} · {formatInstantBR(v.createdAt)}{v.templateVersion ? ` · modelo ${v.templateVersion.template.name} v${v.templateVersion.version}` : ""}</span>
      </div>
      {!ehAtual && <p className="rounded-md border border-warning p-2 text-sm text-warning-ink">Você está vendo uma versão ANTERIOR (v{v.versionNumber}). Ela não pode ser alterada nem aprovada; o documento e o PDF dela ficam preservados.</p>}
    </>
  );

  if (etapa === "dados") {
    const fontes = secao === "fontes" ? await prisma.contractSource.findMany({ where: { caseId: kase.id }, orderBy: { receivedAt: "asc" } }) : null;
    const publicado = v.templateId ? await prisma.contractTemplateVersion.findFirst({ where: { templateId: v.templateId, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { id: true, version: true } }) : null;
    const financeiro = secao === "financeiro" && financeiroLigado ? await withTestRecords(() => dadosFinanceiro(kase.id, { edit: permissoes.editar, bill: can(viewer, "recebimentos.gerar_cobranca"), editBilling: can(viewer, "recebimentos.editar") })) : null;
    return (
      <div className="space-y-4">
        {cabecalho}
        {estados}
        <Card>
          <CardContent className="space-y-4 p-4">
            <DadosRecebidos resposta={resposta} partes={null} linha={linha} />
            <div className="grid gap-4 lg:grid-cols-2">
              <section aria-labelledby="partes-t" className="space-y-2">
                <h2 id="partes-t" className="text-base font-semibold">Partes (v{v.versionNumber})</h2>
                <dl className="grid gap-2 sm:grid-cols-2">
                  {linha("Razão social", p.company.legalName)}
                  {linha("Nome fantasia", p.company.tradeName)}
                  {linha("CNPJ/CPF do contratante", p.company.documentNumber ? formatDocument(p.company.documentNumber) : "")}
                  {linha("Endereço", [p.company.address, p.company.postalCode, p.company.city, p.company.state].filter(Boolean).join(", "))}
                  {linha("Representante (assina)", p.representative.name)}
                  {linha("CPF do representante", p.representative.cpf ? formatDocument(p.representative.cpf) : "")}
                  {linha("E-mail de assinatura", p.representative.email)}
                  {linha("Qualidade", p.representative.role)}
                </dl>
                <p className="text-xs text-muted-foreground">Cliente cadastrado: {kase.client ? <Link className="underline" href={`/clientes/${kase.client.id}`}>{kase.client.name}</Link> : "nenhum vínculo confirmado (a resposta do formulário não cria nem altera cadastro)"}.</p>
              </section>
              <section aria-labelledby="ficha-t" className="space-y-2">
                <h2 id="ficha-t" className="text-base font-semibold">Condições comerciais confirmadas (v{v.versionNumber})</h2>
                <dl className="grid gap-2 sm:grid-cols-2">
                  {linha("Modalidade", t.modality)}
                  {linha("Preço total", formatCents(t.totalCents))}
                  {linha("Mensalidade", t.monthlyCents != null ? formatCents(t.monthlyCents) : "")}
                  {linha("Prazo", `${t.durationValue} ${t.durationUnit === "MONTH" ? "mês(es)" : "dia(s)"}`)}
                  {linha("Início → término", `${formatDateKey(t.startDate)} → ${formatDateKey(t.endDate)}`)}
                  {linha("Assinatura", t.signatureDate ? formatDateKey(t.signatureDate) : "")}
                  {linha("Renovação", reviewPolicyOf(v) === "MODELO_APROVADO" && !((v.templateVersion?.blocks as { condition?: { type?: string; rule?: string } }[] | null) ?? []).some((b) => b.condition?.type === "TERMS" && /RENEWAL/.test(b.condition.rule ?? ""))
                    ? "Conforme o texto do modelo"
                    : `${RENOV[t.renewalPolicy]}${t.renewalNoticeDays != null ? ` · aviso ${t.renewalNoticeDays} dias` : ""}`)}
                  {linha("Escopo/plataformas", ((v.terms.scope as string[]) ?? []).join(", "))}
                </dl>
                <p className="text-xs text-muted-foreground">Parcelas: {t.schedule.map((s) => `${s.sequence}) ${formatCents(s.amountCents)} em ${formatDateKey(s.adjustedDueDate)}`).join(" · ")}</p>
              </section>
            </div>
            <section aria-labelledby="modelo-t" className="space-y-2">
              <h2 id="modelo-t" className="text-base font-semibold">Modelo</h2>
              <p className="text-sm">{v.templateVersion ? `${v.templateVersion.template.name} · versão ${v.templateVersion.version}` : "anterior à biblioteca versionada"}{publicado && v.templateVersionId && publicado.id !== v.templateVersionId ? ` · publicada agora: versão ${publicado.version}` : ""}</p>
              <div className="flex flex-wrap gap-2">
                {ehAtual && v.status !== "SIGNED" && permissoes.gerar && v.templateId && (
                  <Button size="sm" variant="outline" asChild>
                    <Link href={`/contratos/${v.templateId}/gerar?caso=${kase.id}`}>Ajustar dados e gerar nova versão</Link>
                  </Button>
                )}
                {ehAtual && publicado && v.templateVersionId && publicado.id !== v.templateVersionId && v.status !== "SIGNED" && permissoes.editar && (
                  <UpgradeTemplateButton caseId={kase.id} currentVersionId={v.id} current={`a versão ${v.templateVersion?.version ?? "?"} do modelo`} published={`a versão ${publicado.version}`} />
                )}
                <Button size="sm" asChild>
                  <Link href={href({ etapa: "revisao" })}>Ir para a revisão</Link>
                </Button>
              </div>
            </section>
            <details open={secao === "fontes"} className="rounded-md border p-3">
              <summary className="cursor-pointer text-sm font-medium"><Link href={href({ secao: "fontes" })}>Fontes e histórico de dados</Link></summary>
              {fontes ? (
                <div className="mt-3">
                  <SourcesPanel caseId={kase.id} canEdit={permissoes.editar} sources={fontes.map((s) => ({ id: s.id, type: s.type, label: s.label, text: sourceText(s), createdAt: s.createdAt.toISOString(), supersededAt: s.supersededAt?.toISOString() ?? null, supersededReason: s.supersededReason, replacedById: s.replacedById, accepted: kase.acceptedProposalSourceId === s.id }))} />
                </div>
              ) : (
                <p className="mt-2 text-xs text-muted-foreground">Abra para ver as fontes (formulário, proposta, transcrições) usadas nas revisões.</p>
              )}
            </details>
            {financeiroLigado && secao !== "financeiro" && <Link className="text-sm underline" href={href({ secao: "financeiro" })}>Financeiro do contrato</Link>}
            {secao === "financeiro" && (financeiro ? <FinancePanel f={financeiro} /> : <p role="status" className="text-sm text-muted-foreground">{FINANCE_DISABLED_NOTICE}</p>)}
          </CardContent>
        </Card>
      </div>
    );
  }

  // Fluxo "modelo aprovado" (contract-review/policy): prévia + chat abaixo + um "Aprovar contrato".
  const politica = reviewPolicyOf(v);
  if (etapa === "revisao" && politica === "MODELO_APROVADO" && kase.signatureState === "NOT_SENT" && searchParams.visao !== "completa") {
    const [mensagens, pronto] = await Promise.all([listMessages(kase.id), import("@/lib/contract-review/runs").then((m) => m.reviewReadiness(v.id, undefined, { withFindings: true, policy: politica }))]);
    // Aviso de fidelidade (não bloqueio): fonte do modelo ausente no conversor e substituída no PDF.
    const fontes = (pronto.currentFindings ?? []).filter((f) => f.runId === pronto.deterministicRunId && f.code === "FONTS_SUBSTITUTED" && f.status !== "RESOLVED");
    const progresso = await reviewProgress({ ownerId: kase.ownerId, caseId: kase.id, versionId: v.id, hasPdf: !!v.pdfHash, readiness: pronto.state, documentState: kase.documentState, policy: politica });
    const aprovadaEsta = !!ativa && ativa.versionId === v.id;
    const approvalStatus = approvalLiveStatus(elegib);
    const pdfStep = progresso.steps.find((x) => x.key === "pdf");
    const estado = progresso.problems.length ? progresso.problems[0] : !v.pdfHash ? "Preparando PDF…" : progresso.complete ? "Pronto para conferir" : "Conferindo o documento…";
    return (
      <div className="space-y-4">
        {cabecalho}
        {estados}
        <SimplePreview
          versionNumber={v.versionNumber}
          editContext={permissoes.editar && permissoes.baixar && ehAtual && kase.signatureState === "NOT_SENT" && v.status !== "SIGNED" ? { caseId: kase.id, versionId: v.id } : undefined}
          approved={aprovadaEsta}
          status={{ text: estado, problem: progresso.problems.length > 0 }}
          fontWarnings={fontes.map((f) => f.description)}
          pdfUrl={v.pdfHash && permissoes.baixar ? `/api/contratos/documentos/${v.id}/arquivo?tipo=pdf` : null}
          pdfDownloadUrl={v.pdfHash && permissoes.baixar ? `/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1` : null}
          docxDownloadUrl={permissoes.baixar ? `/api/contratos/documentos/${v.id}/arquivo?tipo=docx&baixar=1` : null}
          pdfUnavailable={v.pdfHash ? "Sem permissão para visualizar o PDF." : `PDF da v${v.versionNumber} ${pdfStep?.state === "problem" ? `indisponível: ${pdfStep.detail}` : "sendo preparado — a prévia aparece aqui sozinha quando ficar pronta."}`}
          live={
            <ReviewLive
              key={`${v.id}:${v.pdfHash}:${approvalStatus}`}
              caseId={kase.id}
              accelerateRender={permissoes.editar && ehAtual && !v.pdfHash}
              initial={{ versionId: v.id, currentVersionId: atual?.id ?? null, hasPdf: !!v.pdfHash, pdfSha256: v.pdfHash, steps: progresso.steps.map((x) => ({ key: x.key, state: x.state })), complete: progresso.complete, approvalStatus }}
            />
          }
          chat={
            <DossierChat
              userId={viewer.id}
              followEdits={ehAtual && permissoes.editar}
              caseId={kase.id}
              openVersionId={v.id}
              currentVersionId={atual?.id ?? null}
              canEdit={permissoes.editar}
              initial={mensagens.map((m) => ({ ...m, failureCode: failureCodeAtual(m), createdAt: m.createdAt.toISOString(), questions: (m.questions as string[]) ?? [], details: m.details as any })) as any}
            />
          }
          approve={
            elegib ? (
              <ApproveContract
                caseId={kase.id}
                versionId={v.id}
                versionNumber={v.versionNumber}
                isCurrent={ehAtual}
                canApprove={permissoes.aprovar}
                eligible={elegib.eligible}
                pdfSha256={elegib.pdfSha256}
                fingerprint={elegib.fingerprint}
                approvedBy={elegib.activeApproval?.approvedByLabel ?? null}
                reasons={elegib.reasons.map((r) => ({ code: r.code, title: r.title, details: r.details }))}
                signatureHref={href({ etapa: "assinatura", secao: undefined, visao: undefined })}
              />
            ) : null
          }
          detailsHref={href({ visao: "completa", secao: "versoes" })}
        />
      </div>
    );
  }

  if (etapa === "revisao") {
    const [revisao, mensagens] = await Promise.all([loadReviewData(v.id, kase.id), listMessages(kase.id)]);
    const progresso = await reviewProgress({ ownerId: kase.ownerId, caseId: kase.id, versionId: v.id, hasPdf: !!v.pdfHash, readiness: revisao.readiness.state, documentState: kase.documentState, agentRuns: revisao.readiness.agentRuns.map((a) => {
      const lacunas = elegib?.coverageGaps.filter((g) => g.runId === a.id) ?? [];
      return { ...a, coverageReviewed: lacunas.length > 0 && lacunas.every((g) => !!g.review) };
    }) });
    const anterior = kase.versions.find((x) => x.versionNumber < v.versionNumber);
    const deId = searchParams.de ?? anterior?.id;
    const diff = secao === "versoes" && deId ? await diffVersions(deId, v.id) : null;
    const abertos = revisao.findings.filter((f) => f.status === "OPEN");
    const impedimentos = abertos.filter((f) => f.severity === "BLOCKER" || f.blocksHumanReview).length;
    const sugestoes = abertos.length - impedimentos;
    const aprovadaEsta = !!ativa && ativa.versionId === v.id;
    const rascunho = !aprovadaEsta && v.status !== "SIGNED";
    return (
      <div className="space-y-4">
        {cabecalho}
        {estados}
        <div className="flex flex-wrap items-center gap-2" aria-label="Saídas da revisão">
          {permissoes.baixar && v.pdfHash && (
            <>
              <Button size="sm" variant="outline" asChild>
                <a href={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1`}>{rascunho ? "Baixar PDF (rascunho)" : "Baixar PDF revisado"}</a>
              </Button>
              <a className="text-sm underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf`} target="_blank" rel="noopener">Abrir PDF em outra aba</a>
            </>
          )}
          {politica !== "MODELO_APROVADO" && ehAtual && !aprovadaEsta && v.status !== "SIGNED" && (
            <Button size="sm" asChild>
              <a href="#aprovacao">Aprovar documento e continuar</a>
            </Button>
          )}
          {aprovadaEsta && (
            <Button size="sm" asChild>
              <Link href={href({ etapa: "assinatura" })}>Continuar para a assinatura</Link>
            </Button>
          )}
          <a href="#progresso" className={`text-xs underline ${progresso.problems.length ? "text-warning-ink" : "text-muted-foreground"}`}>Revisão automática: {progresso.complete ? "concluída" : progresso.problems.length ? `${progresso.problems.length} pendência(s)` : "em andamento"}</a>
          <span className="text-xs text-muted-foreground">Baixar não envia, não aprova e não muda o contrato para enviado ou assinado.</span>
        </div>
        <ReviewLive
          key={v.id}
          caseId={kase.id}
          initial={{ versionId: v.id, currentVersionId: atual?.id ?? null, hasPdf: !!v.pdfHash, pdfSha256: v.pdfHash, steps: progresso.steps.map((x) => ({ key: x.key, state: x.state })), complete: progresso.complete }}
        />

        <div className="grid gap-4 lg:grid-cols-2" aria-label="Documento e chat">
          <section aria-labelledby="pdf-t" className="min-w-0 space-y-2">
            <h2 id="pdf-t" className="text-base font-semibold">Documento integral — v{v.versionNumber}{rascunho ? " (rascunho)" : ""}</h2>
            {v.pdfHash && permissoes.baixar ? (
              <PdfPreview key={v.id} title={`PDF da versão ${v.versionNumber}`} src={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf`} downloadUrl={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1`} />
            ) : (
              <p className="rounded-md border p-3 text-sm text-muted-foreground">{v.pdfHash ? "Sem permissão para visualizar o PDF." : "PDF ainda não disponível. Sem ele a revisão humana não começa (veja o progresso acima)."}</p>
            )}
          </section>
          <div className="min-w-0 lg:max-h-[86vh] lg:overflow-y-auto">
            <DossierChat
              userId={viewer.id}
              caseId={kase.id}
              openVersionId={v.id}
              currentVersionId={atual?.id ?? null}
              canEdit={permissoes.editar}
              initial={mensagens.map((m) => ({ ...m, failureCode: failureCodeAtual(m), createdAt: m.createdAt.toISOString(), questions: (m.questions as string[]) ?? [], details: m.details as any })) as any}
            />
          </div>
        </div>

        <details id="progresso" className="rounded-md border p-3" open={progresso.problems.length > 0 && !aprovadaEsta}>
          <summary className="cursor-pointer text-sm font-medium">
            Preenchimento e revisão automática: {progresso.complete ? "concluídos" : progresso.problems.length ? `${progresso.problems.length} pendência(s)` : "em andamento"}
          </summary>
          <ol className="mt-2 space-y-1 text-sm">
            {progresso.steps.map((s) => (
              <li key={s.key} className="flex gap-2">
                <span aria-hidden className={`w-4 text-center font-semibold ${PASSO[s.state].cls}`}>{PASSO[s.state].mark}</span>
                <span><span className={s.state === "problem" ? "text-warning-ink" : ""}>{s.label}</span>{s.detail ? <span className="block text-xs text-muted-foreground">{s.detail}</span> : null}</span>
              </li>
            ))}
          </ol>
          <p className="mt-2 text-xs text-muted-foreground">A IA não inventa dados, não aprova, não autoriza envio e não assina. Revisão incompleta ou com falha é pendência, nunca aprovação.</p>
        </details>

        <dl className="grid gap-2 rounded-md border p-3 sm:grid-cols-4" aria-label="Estados do contrato">
          {linha("Acesso", [permissoes.editar && "editar", permissoes.revisar && "revisar", permissoes.aprovar && "aprovar"].filter(Boolean).join(", ") || "somente leitura")}
          {linha("Prontidão para revisão humana", <span className={revisao.readiness.state === "READY_FOR_HUMAN_REVIEW" ? "" : "text-warning-ink"}>{PRONTIDAO[revisao.readiness.state]}</span>)}
          {linha("Elegibilidade para aprovar", elegib?.activeApproval ? "Já aprovada" : elegib?.eligible ? "Elegível" : <span className="text-warning-ink">Não elegível ({elegib?.reasons.length ?? 0} pendência[s])</span>)}
          {linha("Aprovação registrada", ativa ? `v${ativa.version.versionNumber} por ${ativa.approvedByLabel}` : "Nenhuma vigente")}
        </dl>

        <details id="verificacoes" open={secao === "verificacoes"} className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">Verificações e pendências: {impedimentos} impedimento(s), {sugestoes} sugestão(ões) opcional(is)</summary>
          <div className="mt-3"><ReviewPanel versionId={v.id} data={revisao} canEdit={permissoes.editar} canReview={permissoes.revisar} superseded={!ehAtual} /></div>
        </details>

        <Card id="aprovacao">
          <CardContent className="p-4">
            {elegib && (
              politica === "MODELO_APROVADO" && kase.signatureState === "NOT_SENT" ? (
                <ApproveContract caseId={kase.id} versionId={v.id} versionNumber={v.versionNumber} isCurrent={ehAtual} canApprove={permissoes.aprovar} eligible={elegib.eligible} pdfSha256={elegib.pdfSha256} fingerprint={elegib.fingerprint} approvedBy={elegib.activeApproval?.approvedByLabel ?? null} reasons={elegib.reasons.map((r) => ({ code: r.code, title: r.title, details: r.details }))} signatureHref={href({ etapa: "assinatura", secao: undefined, visao: undefined })} />
              ) : <ApprovalPanel
                caseId={kase.id}
                versionId={v.id}
                versionNumber={v.versionNumber}
                isCurrent={ehAtual}
                canApprove={permissoes.aprovar}
                canReviewGaps={permissoes.revisar}
                e={{ ...elegib, coverageGaps: elegib.coverageGaps.map((g) => ({ ...g, review: g.review ? { ...g.review, createdAt: g.review.createdAt.toISOString() } : null })), activeApproval: elegib.activeApproval ? { ...elegib.activeApproval, approvedAt: elegib.activeApproval.approvedAt.toISOString() } : null }}
                history={aprovacoes.map((a) => ({ id: a.id, versionNumber: a.version.versionNumber, state: a.state, approvedByLabel: a.approvedByLabel, approvedAt: a.approvedAt.toISOString(), revokedAt: a.revokedAt?.toISOString() ?? null, revokedReason: a.revokedReason, pdfSha256: a.pdfSha256 }))}
              />
            )}
            <p className="mt-2 text-xs text-muted-foreground">Aprovar o documento e autorizar o envio são decisões humanas distintas: depois de aprovar, o plano de assinatura é apresentado para autorização específica na etapa Assinatura.</p>
          </CardContent>
        </Card>

        <details id="versoes" open={secao === "versoes"} className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">Versões e comparação ({kase.versions.length})</summary>
          <div className="mt-3 space-y-3">
            <ul className="divide-y rounded-md border text-sm">
              {kase.versions.map((x) => (
                <li key={x.id} className="flex flex-wrap items-center gap-2 p-2">
                  {x.id === v.id ? <strong>v{x.versionNumber}</strong> : <Link className="underline" href={`/contratos/dossies/${kase.id}?v=${x.id}&etapa=revisao&secao=versoes`}>v{x.versionNumber}</Link>}
                  <Badge variant={x.status === "SUPERSEDED" ? "secondary" : x.status === "APPROVED" ? "success" : "outline"}>{x.status === "SUPERSEDED" ? "substituída" : x.status === "APPROVED" ? "aprovada" : x.status === "SIGNED" ? "assinada" : "atual"}</Badge>
                  <span className="text-xs text-muted-foreground">{origemVersao(x)} · {formatInstantBR(x.createdAt)}{x.reason && !x.reason.startsWith("DIRECT_EDIT:") ? ` · ${x.reason.slice(0, 120)}` : ""}</span>
                  {x.id !== v.id && <Link className="text-xs underline" href={`/contratos/dossies/${kase.id}?v=${v.id}&etapa=revisao&secao=versoes&de=${x.id}`}>comparar com v{v.versionNumber}</Link>}
                  {permissoes.editar && atual && x.id !== atual.id && x.status !== "SIGNED" && <RestoreButton caseId={kase.id} fromVersionId={x.id} fromNumber={x.versionNumber} currentVersionId={atual.id} />}
                </li>
              ))}
            </ul>
            {secao !== "versoes" ? (
              <p className="text-xs text-muted-foreground"><Link className="underline" href={href({ secao: "versoes" })}>Mostrar o antes/depois</Link></p>
            ) : diff ? (
              <div className="space-y-3">
                <h3 className="text-sm font-semibold">Antes (v{diff.fromNumber}) → depois (v{diff.toNumber})</h3>
                {diff.fields.length === 0 && diff.clauses.length === 0 && diff.paragraphs.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma diferença de conteúdo.</p>}
                {diff.fields.length > 0 && (
                  <table className="w-full text-sm">
                    <thead><tr className="text-left text-xs text-muted-foreground"><th className="p-1">Campo</th><th className="p-1">Antes</th><th className="p-1">Depois</th><th className="p-1">Impacto</th></tr></thead>
                    <tbody>
                      {diff.fields.map((f) => (
                        <tr key={f.field} className="border-t align-top"><td className="p-1">{f.group}: {f.label}</td><td className="p-1 text-muted-foreground line-through">{f.before}</td><td className="p-1">{f.after}</td><td className="p-1"><Badge variant={f.impact === "other" ? "secondary" : "warning"}>{{ price: "preço", term: "prazo", scope: "escopo", identity: "partes", other: "—" }[f.impact]}</Badge></td></tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {diff.clauses.length > 0 && <ul className="text-sm">{diff.clauses.map((c) => <li key={c.id}>Cláusula <strong>{c.id}</strong>: {c.before} → {c.after}</li>)}</ul>}
                {diff.paragraphs.map((d, i) => (
                  <div key={i} className="rounded-md border p-2 text-sm">
                    <p className="mb-1 text-xs text-muted-foreground">{d.clause ?? "Sem cláusula"} · {d.location} · {d.kind === "changed" ? "alterado" : d.kind === "added" ? "incluído" : "retirado"}</p>
                    {d.words ? (
                      <p className="whitespace-pre-wrap">{d.words.map((w, k) => (w.op === "=" ? <span key={k}>{w.text}</span> : w.op === "-" ? <del key={k} className="bg-destructive/10 text-destructive">{w.text}</del> : <ins key={k} className="bg-success-soft text-success no-underline">{w.text}</ins>))}</p>
                    ) : (
                      <p className={`whitespace-pre-wrap ${d.kind === "removed" ? "text-muted-foreground line-through" : ""}`}>{d.kind === "removed" ? d.before : d.after}</p>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">Primeira versão: nada a comparar.</p>
            )}
          </div>
        </details>

        <details className="rounded-md border p-3">
          <summary className="cursor-pointer text-sm font-medium">Documento técnico (hashes, DOCX e edição externa)</summary>
          <div className="mt-3 space-y-3">
            <dl className="grid gap-2 sm:grid-cols-2">
              {linha("PDF (sha256)", v.pdfHash ? <span className="break-all">{v.pdfHash} <span className="text-xs text-muted-foreground">(congelado)</span></span> : "ainda não renderizado")}
              {linha("DOCX (sha256)", <span className="break-all">{v.docxHash}</span>)}
              {linha("Edições de texto nesta versão", String(((v.textOverrides as unknown[]) ?? []).length))}
            </dl>
            {permissoes.baixar && <a className="text-sm underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=docx&baixar=1`}>Baixar DOCX</a>}
            {ehAtual && v.status !== "SIGNED" && <ExternalEditPanel caseId={kase.id} currentVersionId={v.id} canImport={permissoes.editar} />}
          </div>
        </details>
      </div>
    );
  }

  // ----- Assinatura -----
  const driveLigado = contractDriveArchiveEnabled();
  const assinatura = await dadosAssinatura(kase.id, v.id);
  return (
    <div className="space-y-4">
      {cabecalho}
      {estados}
      {!ativa && v.status !== "SIGNED" && !assinatura.envelopes.length && (
        <p role="status" className="rounded-md border border-warning p-2 text-sm text-warning-ink">
          O envio só é liberado com a versão atual aprovada. <Link className="underline" href={`${href({ etapa: "revisao", secao: "aprovacao" })}#aprovacao`}>Ir para a aprovação</Link>.
        </p>
      )}
      <Card>
        <CardContent className="p-4">
          <SignaturePanel
            environment={signatureEnvironment()}
            caseId={kase.id}
            versionId={v.id}
            versionNumber={v.versionNumber}
            isCurrent={ehAtual}
            approved={v.status === "APPROVED" && !!ativa && ativa.versionId === v.id}
            pdfSha256={v.pdfHash}
            connected={assinatura.connected}
            canSend={permissoes.enviar}
            canCancel={permissoes.cancelar}
            suggested={assinatura.suggested}
            testRecipients={sandboxRecipients()}
            serviceTerm={`${formatDateKey(t.startDate)} a ${formatDateKey(t.endDate)}`}
            envelopes={assinatura.envelopes}
            inviteMode={initialInviteMode()}
            driveEnabled={driveLigado}
            simple={politica === "MODELO_APROVADO"}
          />
        </CardContent>
      </Card>
      <details id="arquivos" open={secao === "arquivos"} className="rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">Arquivos desta versão (v{v.versionNumber})</summary>
        <ul className="mt-2 text-sm">
          {permissoes.baixar && <li><a className="underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=docx&baixar=1`}>DOCX gerado</a>{v.pdfHash && <> · <a className="underline" href={`/api/contratos/documentos/${v.id}/arquivo?tipo=pdf&baixar=1`}>PDF da versão</a></>}</li>}
          {v.artifacts.filter((a) => a.format !== "PNG").map((a) => <li key={a.id} className="text-muted-foreground">{a.fileName} · {a.format} · sha256 {a.sha256.slice(0, 12)}…{a.driveFileId ? " · também no Drive (histórico)" : ""}</li>)}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">Os arquivos ficam no armazenamento privado do Finance; o acesso confere usuário, workspace e contrato.{driveLigado ? "" : " O arquivamento no Google Drive está desligado e não é necessário."}</p>
      </details>
    </div>
  );
}

/** Origem dos dados: a resposta do formulário (ID e revisão preservados) e, sem documento, os dados recebidos. */
function DadosRecebidos({ resposta, partes, linha }: { resposta: { id: string; responseId: string; revision: number; state: string; formConnection: { title: string | null; formId: string } } | null; partes: ReturnType<typeof partiesFromSnapshot> | null; linha: (r: string, v: React.ReactNode) => React.ReactNode }) {
  return (
    <section aria-labelledby="origem-t" className="space-y-2">
      <h2 id="origem-t" className="text-base font-semibold">Dados recebidos</h2>
      {resposta ? (
        <p className="text-sm">
          Resposta do formulário <strong>{resposta.formConnection.title ?? resposta.formConnection.formId}</strong> · ID {resposta.responseId} · revisão {resposta.revision}
          {resposta.state === "UPDATE_PENDING" ? " · editada depois — diferenças como evidências pendentes" : ""} ·{" "}
          <Link className="underline" href={`/contratos/respostas/${resposta.id}`}>ver todas as perguntas e respostas</Link>
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">Contrato manual (sem resposta de formulário).</p>
      )}
      {partes && (
        <dl className="grid gap-2 sm:grid-cols-4">
          {linha("Empresa", partes.company.tradeName || partes.company.legalName)}
          {linha("CNPJ/CPF", partes.company.documentNumber ? formatDocument(partes.company.documentNumber) : "")}
          {linha("Representante", partes.representative.name)}
          {linha("E-mail de assinatura", partes.representative.email)}
        </dl>
      )}
    </section>
  );
}

/** Dados da etapa Assinatura: envelopes do dossiê, passos, eventos e arquivos (nada de token). */
async function dadosAssinatura(caseId: string, versionId: string): Promise<{ connected: boolean; suggested: Awaited<ReturnType<typeof suggestedPlan>>; envelopes: EnvelopeView[] }> {
  const [conn, envs] = await Promise.all([
    prisma.contractIntegrationConnection.findFirst({ where: { provider: `CLICKSIGN_${signatureEnvironment().toUpperCase()}`, state: "ACTIVE" }, select: { id: true } }),
    prisma.contractSignatureEnvelope.findMany({ where: { caseId }, orderBy: { createdAt: "desc" }, include: { signers: { orderBy: { createdAt: "asc" } }, authorization: true, notices: { orderBy: { createdAt: "asc" } } } }),
  ]);
  const envelopes: EnvelopeView[] = [];
  for (const e of envs) {
    const [tarefas, eventos, ver, arts] = await Promise.all([
      prisma.contractAutomationTask.findMany({ where: { kind: { startsWith: "clicksign_" }, businessKey: { contains: e.id } }, orderBy: { createdAt: "asc" }, select: { id: true, kind: true, state: true, failureCode: true } }),
      prisma.contractIntegrationInbox.findMany({ where: { provider: "CLICKSIGN", payload: { path: ["b2cEnvelope"], equals: e.id } }, orderBy: { receivedAt: "asc" }, select: { eventType: true, state: true, receivedAt: true, errorCode: true } }),
      prisma.contractDocumentVersion.findFirst({ where: { id: e.versionId }, select: { versionNumber: true } }),
      prisma.contractArtifact.findMany({ where: { id: { in: [e.signedArtifactId, e.evidenceArtifactId, e.eventsLogArtifactId].filter(Boolean) as string[] } }, select: { id: true, ownerId: true, caseId: true, versionId: true, role: true, format: true, mimeType: true, storagePath: true, fileName: true, sha256: true, archiveState: true, lastErrorCode: true } }),
    ]);
    const art = (id: string | null) => {
      const a = arts.find((x) => x.id === id);
      return a ? { id: a.id, fileName: a.fileName, sha256: a.sha256, archiveState: a.archiveState, lastErrorCode: a.lastErrorCode } : null;
    };
    envelopes.push({
      id: e.id, state: e.state, step: e.step, environment: e.environment, marker: e.marker, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId,
      sentPdfSha256: e.sentPdfSha256, activatedAt: e.activatedAt?.toISOString() ?? null, notifiedAt: e.notifiedAt?.toISOString() ?? null, completedAt: e.completedAt?.toISOString() ?? null,
      deadlineAt: e.deadlineAt.toISOString(), partialPolicy: e.partialPolicy, archiveState: e.archiveState, archiveError: e.archiveError, attentionReason: e.attentionReason,
      authorizedBy: e.authorization.authorizedByLabel, authorizedAt: e.authorization.authorizedAt.toISOString(), authorizationState: e.authorization.state, versionNumber: ver?.versionNumber ?? 0,
      signers: e.signers.map((s) => ({ id: s.id, partyRole: s.partyRole, name: s.name, email: s.email, qualification: s.qualification, auth: s.auth, state: s.state, signedAt: s.signedAt?.toISOString() ?? null })),
      tasks: tarefas.filter((t) => t.kind !== "clicksign_process_event"),
      correction: await signerCorrectionPreview(e.id),
      invite: await initialInvitePreview(e.id),
      events: eventos.map((x) => ({ name: x.eventType, state: x.state, at: x.receivedAt.toISOString(), error: x.errorCode })),
      signedArtifact: art(e.signedArtifactId), evidenceArtifact: art(e.evidenceArtifactId), eventsLogArtifact: art(e.eventsLogArtifactId),
      privateFiles: derivePrivateFiles(e, arts),
      notices: e.notices.map((n) => ({ id: n.id, kind: n.kind, origin: n.origin, status: n.status, recipient: n.recipient, note: n.note, at: n.createdAt.toISOString(), observedAt: n.observedAt?.toISOString() ?? null, observedByLabel: n.observedByLabel, observedNote: n.observedNote })),
    });
  }
  return { connected: !!conn, suggested: await suggestedPlan(versionId), envelopes };
}

/** Dados do financeiro do contrato (integração ADIADA: só carrega com a configuração ligada). */
async function dadosFinanceiro(caseId: string, perms: FinanceView["perms"]): Promise<FinanceView> {
  const k = await prisma.contractCase.findFirstOrThrow({ where: { id: caseId }, include: { renewalOf: { select: { id: true, title: true } }, renewalCases: { select: { id: true, title: true, documentState: true } } } });
  const versoes = await prisma.contractDocumentVersion.findMany({ where: { caseId }, orderBy: { versionNumber: "desc" }, include: { generatedContract: { select: { status: true } }, terms: { select: { renewalPolicy: true, endDate: true } } } });
  const assinada = versoes.find((x) => x.status === "SIGNED") ?? versoes.find((x) => x.generatedContract?.status === "SIGNED") ?? null;
  const rec = assinada ? await prisma.contractFinancialReconciliation.findFirst({ where: { versionId: assinada.id, state: { in: ["PROPOSED", "CONFIRMED"] } }, orderBy: { createdAt: "desc" } }) : null;
  const proposal = assinada && rec ? await buildProposal(assinada.id) : null;
  const contrato = k.financialContractId ? await prisma.contract.findFirst({ where: { id: k.financialContractId }, select: { id: true, title: true, type: true, status: true, isTest: true, renewalOfContractId: true } }) : null;
  const bills = await prisma.billing.findMany({ where: { contractObligationKey: { startsWith: `case:${caseId}:seq:` } }, orderBy: { installmentNumber: "asc" } });
  const termos = (assinada ?? versoes[0])?.terms ?? null;
  const fim = termos ? termos.endDate.toISOString().slice(0, 10) : null;
  const imp = fim ? await serviceEndImpact(caseId, k.serviceEndDate ? k.serviceEndDate.toISOString().slice(0, 10) : fim) : null;
  const pol = renewalPolicyStatus(termos?.renewalPolicy ?? "NONE");
  return {
    caseId,
    signedVersion: assinada ? { id: assinada.id, number: assinada.versionNumber, source: assinada.status === "SIGNED" ? "CLICKSIGN" : "LEGACY_DECLARATION" } : null,
    reconciliation: rec ? { id: rec.id, state: rec.state, decision: rec.decision, confirmedByLabel: rec.confirmedByLabel, confirmedAt: rec.confirmedAt?.toISOString() ?? null } : null,
    proposal, proposalHash: proposal ? proposalHashOf(proposal) : null,
    contract: contrato,
    billings: bills.map((b) => ({ id: b.id, sequence: b.installmentNumber, description: b.description, competence: `${b.competenceYear}-${String(b.competenceMonth).padStart(2, "0")}`, dueDate: b.dueDate.toISOString().slice(0, 10), amountCents: Math.round(Number(b.amount) * 100), paidCents: Math.round(Number(b.paidTotal) * 100), status: b.status, isTest: b.isTest })),
    renewal: { policy: termos?.renewalPolicy ?? "NONE", ...pol, renewalOf: k.renewalOf, renewals: k.renewalCases },
    service: { state: k.serviceState, endDate: k.serviceEndDate ? k.serviceEndDate.toISOString().slice(0, 10) : null, termsEnd: fim, impact: imp?.lines ?? [], notice: imp?.notice ?? "" },
    perms,
  };
}
