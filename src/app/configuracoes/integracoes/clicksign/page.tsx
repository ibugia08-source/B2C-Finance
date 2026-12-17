import { signatureConnectionAllowed, signatureEnvironment, signatureEnvironmentAllowed } from "@/lib/clicksign/environment";
import { PageHeader } from "@/components/page-header";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { sandboxRecipients } from "@/lib/clicksign/plan";
import { initialInviteMode, productionBlockers } from "@/lib/clicksign/notices";
import { IntegracoesTabs } from "../tabs";
import { ClicksignPanel } from "./clicksign-panel";
import { SIGNER_NAME_HELP, signerNameProblems } from "@/lib/clicksign/signer-name";

/**
 * CONFIGURAÇÕES → INTEGRAÇÕES → CLICKSIGN (Etapa 7).
 * Conexão do SANDBOX (produção desligada), URL do webhook, signatário da B2C
 * e padrões do envio. Token e segredo do webhook são gravados cifrados e
 * nunca voltam para a tela.
 */
export const dynamic = "force-dynamic";

export default async function ClicksignIntegrationPage() {
  const viewer = await requirePagePermission("integracoes.visualizar", "/configuracoes/integracoes/clicksign");
  const environment = signatureEnvironment();
  const [conn, cfg] = await Promise.all([
    prisma.contractIntegrationConnection.findFirst({ where: { provider: `CLICKSIGN_${environment.toUpperCase()}` }, select: { state: true, publicId: true, accountKey: true, connectedAt: true, connectedById: true } }),
    prisma.contractSignatureSettings.findFirst({}),
  ]);
  const base = (process.env.NEXT_PUBLIC_APP_URL || process.env.APP_URL || "").replace(/\/$/, "");
  return (
    <div>
      <PageHeader title="Integrações" description="Clicksign — assinatura eletrônica (API do Envelope v3)" />
      <IntegracoesTabs ativa="clicksign" />
      {cfg?.providerSignerName && signerNameProblems(cfg.providerSignerName).length > 0 && (
        // Configuração LEGADA (gravada antes da validação de 22/10/2026): pendência visível, nunca reescrita sozinha.
        <p role="alert" className="mb-3 rounded-md border border-warning p-3 text-sm text-warning-ink">
          Pendência: o nome do signatário da B2C gravado (“{cfg.providerSignerName}”) não é aceito pela Clicksign — {signerNameProblems(cfg.providerSignerName).join(" ")} Nenhum envio novo sai com ele. {SIGNER_NAME_HELP}
        </p>
      )}
      <ClicksignPanel
        environment={environment}
        connectionAllowed={signatureConnectionAllowed(environment)}
        sendAllowed={signatureEnvironmentAllowed(environment)}
        canManage={can(viewer, "integracoes.gerenciar")}
        connection={conn ? { state: conn.state, accountKey: conn.accountKey, connectedAt: conn.connectedAt?.toISOString() ?? null, webhookUrl: conn.publicId ? `${base || "https://<seu-finance>"}/api/webhooks/clicksign/${conn.publicId}` : null } : null}
        settings={{
          providerSignerName: cfg?.providerSignerName ?? "", providerSignerEmail: cfg?.providerSignerEmail ?? "", providerSignerRole: cfg?.providerSignerRole ?? "",
          defaultSubject: cfg?.defaultSubject ?? "", defaultMessage: cfg?.defaultMessage ?? "", defaultDeadlineDays: cfg?.defaultDeadlineDays ?? 15, remindInterval: cfg ? cfg.remindInterval : 3, // null gravado = "Sem lembretes"; o padrão só sem configuração
        }}
        testRecipients={sandboxRecipients()}
        inviteMode={initialInviteMode()}
        productionBlockers={productionBlockers()}
      />
    </div>
  );
}
