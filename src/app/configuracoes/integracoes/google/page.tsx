import { PageHeader } from "@/components/page-header";
import { draftFromEntries } from "@/lib/contract-integrations/form-mapping-view";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { connectionStatus } from "@/lib/google/connection";
import { GOOGLE_FEATURES } from "@/lib/google/config";
import { effectiveEnv } from "@/lib/env/environment";
import { leaseSecretSource } from "@/lib/contract-automation/lease";
import { FORM_FIELD_OPTIONS, structureProblems, unmappedQuestions, type MappingEntry } from "@/lib/contract-integrations/forms";
import type { FormQuestion } from "@/lib/google/forms";
import type { DrivePermission } from "@/lib/google/drive";
import { IntegracoesTabs } from "../tabs";
import { GooglePanel, type FormView } from "./google-panel";
import { AutomationFlagPanel } from "./automation-flag-panel";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { automationFlagStatus } from "@/lib/contract-automation/flag-admin";

/**
 * CONFIGURAÇÕES → INTEGRAÇÕES → GOOGLE (Etapa 3).
 * Conta conectada, permissões concedidas e estado; formulário + mapeamento;
 * pasta raiz do Drive. Nada aqui mostra token ou segredo — só o estado.
 */
export const dynamic = "force-dynamic";

const RESULTADO: Record<string, string> = {
  ACTIVE: "Conta Google conectada.",
  INSUFFICIENT_SCOPE: "Conectada, mas sem todas as permissões pedidas — veja abaixo o que ficou de fora e reconecte marcando as caixas.",
  CONSENT_DENIED: "Consentimento negado no Google. Nada foi alterado.",
  STATE_INVALID: "Retorno do Google inválido, vencido ou já usado. Comece de novo.",
  STATE_BINDING: "O retorno do Google não pertence a esta sessão/navegador. Comece de novo.",
  ACCOUNT_MISMATCH: "Esta conta Google é diferente da já conectada. Desconecte a atual antes de trocar.",
  NO_REFRESH_TOKEN: "O Google não liberou acesso contínuo. Remova o app em myaccount.google.com/permissions e conecte de novo.",
  EXCHANGE_FAILED: "O Google recusou a troca do código. Confira a configuração do cliente OAuth.",
  PREVIOUS_ACCESS_REJECTED: "O Google não enviou um acesso contínuo novo e o acesso anterior não vale para o cliente OAuth atual. Nada foi alterado. Conecte de novo; se continuar, peça ao administrador para conferir o cliente OAuth.",
  PREVIOUS_ACCESS_UNVERIFIED: "Não foi possível conferir o acesso com o Google agora. Nada foi alterado; tente conectar de novo em instantes.",
  OAUTH_CONFIG_REJECTED: "O Google recusou a configuração do cliente OAuth ao conferir o acesso. Nada foi alterado; peça ao administrador para conferir o cliente OAuth.",
  ID_TOKEN_INVALID: "Não foi possível confirmar a conta Google conectada.",
  OAUTH_ERROR: "O Google devolveu um erro na autorização.",
  NOT_CONFIGURED: "Integração Google não configurada neste ambiente.",
  NAO_CONFIGURADO: "Integração Google não configurada neste ambiente.",
  SEM_FUNCIONALIDADE: "Escolha ao menos uma funcionalidade.",
  SEM_PERMISSAO: "Você não tem permissão para conectar integrações.",
  ERRO: "Falha inesperada. Tente de novo.",
};

export default async function GoogleIntegrationPage(props: { searchParams: Promise<{ google?: string }> }) {
  const searchParams = await props.searchParams;
  const viewer = await requirePagePermission("integracoes.visualizar", "/configuracoes/integracoes/google");
  const gerencia = can(viewer, "integracoes.gerenciar");
  const [status, forms, root, flag] = await Promise.all([
    connectionStatus(),
    prisma.contractFormConnection.findMany({
      orderBy: { createdAt: "asc" },
      include: {
        mappings: { orderBy: { version: "desc" }, take: 5, select: { version: true, entries: true, createdAt: true } },
        windows: { orderBy: { createdAt: "desc" }, take: 3, select: { mode: true, state: true, pagesDone: true, responsesSeen: true, revisionsCreated: true, failureCode: true, createdAt: true, filterFrom: true } },
        _count: { select: { submissions: true } },
      },
    }),
    prisma.contractDriveRoot.findFirst({}),
    automationFlagStatus(viewer.workspaceOwnerId ?? viewer.id),
  ]);

  const formViews: FormView[] = forms.map((f) => {
    const questions = f.questions as unknown as FormQuestion[];
    const atual = f.mappings.find((m) => m.version === f.currentMappingVersion);
    const entries = (atual?.entries as unknown as MappingEntry[]) ?? [];
    return {
      id: f.id,
      formId: f.formId,
      title: f.title,
      responderUri: f.responderUri,
      state: f.state,
      cutoffAt: f.cutoffAt?.toISOString() ?? null,
      cursorAt: f.cursorAt?.toISOString() ?? null,
      lastSyncCompletedAt: f.lastSyncCompletedAt?.toISOString() ?? null,
      historyImportedAt: f.historyImportedAt?.toISOString() ?? null,
      lastErrorCode: f.lastErrorCode,
      mappingVersion: f.currentMappingVersion,
      versions: f.mappings.map((m) => ({ version: m.version, createdAt: m.createdAt.toISOString(), count: (m.entries as unknown as unknown[]).length })),
      questions,
      // Todos os destinos de cada pergunta (uma pergunta pode preencher mais de um campo): nada se perde ao ler.
      mapping: draftFromEntries(entries),
      problems: structureProblems(questions, atual ? { entries } : null),
      unmapped: atual ? unmappedQuestions(questions, { entries }).map((q) => q.title) : [],
      submissions: f._count.submissions,
      windows: f.windows.map((w) => ({ ...w, createdAt: w.createdAt.toISOString(), filterFrom: w.filterFrom?.toISOString() ?? null })),
    };
  });

  return (
    <div>
      <PageHeader title="Integrações · Google" description="Conexão própria do Finance com Google Forms e Google Drive." />
      <IntegracoesTabs ativa="google" />
      {searchParams.google && (
        <p role="status" className="mb-4 rounded-md border bg-muted px-3 py-2 text-sm">
          {RESULTADO[searchParams.google] ?? "Retorno do Google processado."}
        </p>
      )}
      <AutomationFlagPanel enabled={flag.enabled} updatedAt={flag.updatedAt} workspace={flag.workspace} canManage={gerencia} />
      <GooglePanel
        ambiente={effectiveEnv()}
        gerencia={gerencia}
        status={status}
        featureLabels={Object.fromEntries(Object.entries(GOOGLE_FEATURES).map(([k, v]) => [k, v.label]))}
        fieldOptions={FORM_FIELD_OPTIONS}
        forms={formViews}
        root={
          root
            ? {
                folderId: root.folderId,
                name: root.name,
                environment: root.environment,
                canAddChildren: root.canAddChildren,
                validatedAt: root.validatedAt?.toISOString() ?? null,
                permissions: root.permissionsSummary as unknown as DrivePermission[],
                lastErrorCode: root.lastErrorCode,
              }
            : null
        }
        driveLigado={contractDriveArchiveEnabled()}
        health={{ leaseSecret: leaseSecretSource() }}
      />
    </div>
  );
}
