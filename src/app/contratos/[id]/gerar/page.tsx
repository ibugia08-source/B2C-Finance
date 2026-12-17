import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { prisma } from "@/lib/prisma";
import { can, requirePagePermission } from "@/lib/auth/viewer";
import type { TemplateVariable } from "@/lib/docx/template";
import { GenerateWizard, type WizardCase, type WizardClient, type WizardTemplate } from "./generate-wizard";
import { candidatesForParties, clientForContract, type ClientCandidate } from "@/lib/contracts/client-lookup";
import { loadDraft, type DraftLoad } from "@/lib/contracts/preparation-draft";
import { partiesFromSnapshot, termsFromRows } from "@/lib/services/contract-generation";
import { COMMERCIAL_TYPE_LABEL } from "../../_meta";
import { ArrowLeft } from "lucide-react";
import { publishedVersion } from "@/lib/contracts/template-versions";
import type { ClauseBlock } from "@/lib/docx/blocks";

/** Geração de contrato: cliente → formulário dinâmico → revisão → DOCX. */
export default async function GerarContratoPage(
  props: {
    params: Promise<{ id: string }>;
    searchParams: Promise<{ cliente?: string; caso?: string }>;
  }
) {
  const searchParams = await props.searchParams;
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.gerar_contrato");

  // Preparação simplificada (04/11/2026): a tela NÃO recebe mais a lista inteira de clientes com contatos. Só o
  // cliente vinculado/pré-selecionado vem completo; o resto é busca sob demanda no servidor.
  const template = await prisma.contractTemplate.findUnique({ where: { id: params.id } });
  if (!template) notFound();
  // Etapa 4: o wizard mostra variáveis e cláusulas da versão PUBLICADA.
  const published = await publishedVersion(template);
  // Sem versão publicada (ex.: modelo novo em rascunho) não há o que gerar: aponta a revisão/publicação.
  if (!published) {
    return (
      <div className="space-y-3">
        <PageHeader title={`Gerar contrato — ${template.name}`} description="Este modelo ainda não tem versão publicada." />
        <p className="text-sm">
          Revise as variáveis, os textos fixos e as cláusulas do rascunho e publique a versão em{" "}
          <Link className="underline" href={`/contratos/${template.id}`}>Versões do modelo</Link>. Só modelos publicados geram contratos.
        </p>
      </div>
    );
  }

  // Metadados de preço/prazo do MODELO (26/10/2026): só os configurados EXPLICITAMENTE no cadastro do modelo,
  // como SUGESTÃO para campos vazios de um contrato novo (a tela diz a origem). Nunca sobre ficha gravada,
  // resposta do Forms ou decisão do cliente; nada inferido de nome de arquivo ou cláusula.
  const wizardTemplate: WizardTemplate = {
    id: template.id,
    name: template.name,
    description: template.description,
    commercialType: template.commercialType,
    variables: (published?.variables as unknown as TemplateVariable[]) ?? (template.variables as unknown as TemplateVariable[]) ?? [],
    blocks: (published?.blocks as unknown as ClauseBlock[]) ?? [],
    templateVersion: published?.version ?? null,
    defaults: {
      monthlyAmount: template.monthlyAmount != null ? Number(template.monthlyAmount) : null,
      totalAmount: template.totalAmount != null ? Number(template.totalAmount) : null,
      durationMonths: template.durationMonths ?? null,
      defaultDueDay: template.defaultDueDay ?? null,
    },
  };

  // Continuação de um dossiê (entrada do formulário ou nova versão).
  let caseData: WizardCase | null = null;
  let caseClientId: string | null = null;
  if (searchParams.caso) {
    const kase = await prisma.contractCase.findFirst({
      where: { id: searchParams.caso },
      include: {
        parties: { where: { role: "CLIENT" }, orderBy: { revision: "desc" }, take: 1 },
        terms: { orderBy: { revision: "desc" }, take: 1, include: { schedule: true } },
        sources: { where: { type: "FORM" }, orderBy: { receivedAt: "desc" }, take: 1 },
        versions: { where: { status: { not: "SUPERSEDED" } }, take: 1 },
      },
    });
    if (!kase) notFound();
    caseClientId = kase.clientId;
    const vars = wizardTemplate.variables;
    const known = new Set(vars.map((v) => v.rawName));
    const values: Record<string, string> = {};
    // Valores livres: da versão vigente; senão, das respostas do formulário.
    const fromVersion = (kase.versions[0]?.filledVariables ?? null) as Record<string, string> | null;
    const fromForm = ((kase.sources[0]?.payload as { answers?: Record<string, string> } | null)?.answers) ?? null;
    for (const [k, v] of Object.entries(fromVersion ?? fromForm ?? {})) {
      if (known.has(k) && typeof v === "string") values[k] = v;
    }
    caseData = {
      id: kase.id,
      title: kase.title,
      origin: kase.origin,
      currentVersionNumber: kase.currentVersionNumber,
      currentVersionId: kase.versions[0]?.id ?? null,
      parties: kase.parties[0] ? partiesFromSnapshot(kase.parties[0]) : null,
      terms: kase.terms[0] ? termsFromRows(kase.terms[0], kase.terms[0].schedule) : null,
      values,
    };
  }

  const wanted = caseClientId ?? searchParams.cliente ?? null;
  const escolhido = wanted ? await clientForContract(wanted) : null;
  const preselected = escolhido?.id ?? null;
  const clients: WizardClient[] = escolhido ? [escolhido] : [];
  // Forms sem vínculo: candidatos pelo documento normalizado (forte) e por nome/e-mail (só sugestão).
  const candidates: ClientCandidate[] = caseData?.origin === "FORM" && !caseClientId ? await candidatesForParties(caseData.parties) : [];
  const contextoAtual = { templateVersionId: published.id, templateVersion: published.version, caseVersionNumber: caseData ? caseData.currentVersionNumber : null, clientId: caseClientId };
  const draft: DraftLoad = await loadDraft({ caseId: caseData?.id ?? null, templateId: template.id, userId: viewer.id }, contextoAtual);

  return (
    <div>
      <div className="mb-2">
        <Link
          href={`/contratos/${template.id}`}
          className="text-sm text-muted-foreground hover:underline inline-flex items-center gap-1"
        >
          <ArrowLeft className="h-3 w-3" /> Voltar para o modelo
        </Link>
      </div>
      <PageHeader
        title={`Gerar contrato — ${template.name}`}
        description={[
          template.description,
          template.commercialType ? COMMERCIAL_TYPE_LABEL[template.commercialType] : null,
        ]
          .filter(Boolean)
          .join(" · ") || "Preencha as variáveis e baixe o DOCX pronto"}
      />
      <GenerateWizard
        template={wizardTemplate}
        clients={clients}
        preselectedClientId={preselected}
        caseData={caseData}
        candidates={candidates}
        draft={draft}
        draftContext={contextoAtual}
        permissions={{ createClient: can(viewer, "clientes.editar"), updateClient: can(viewer, "clientes.editar") }}
      />
    </div>
  );
}
