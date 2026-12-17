import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { legacyInventory } from "@/lib/contract-finance/legacy";
import { contractFinanceEnabled, FINANCE_DISABLED_NOTICE } from "@/lib/contract-finance/config";
import { LegacyPanel } from "./legacy-panel";

/**
 * CONTRATOS EXISTENTES × FINANCEIRO (Etapa 8). Inventário e prévia; a pessoa
 * decide cada vínculo e cada duplicidade. Nada é enviado, cobrado, renovado
 * ou mesclado; status manual "assinado" continua declaração legada.
 * Integração ADIADA (contract-finance/config): desligada, a tela não carrega o inventário.
 */
export const dynamic = "force-dynamic";

export default async function LegadoFinanceiroPage() {
  const viewer = await requirePagePermission("contratos.visualizar", "/contratos/legado-financeiro");
  if (!contractFinanceEnabled()) {
    return (
      <div className="space-y-4">
        <PageHeader title="Contratos existentes" description="Integração com o financeiro adiada" actions={<Link className="text-sm underline" href="/contratos">Voltar a Contratos</Link>} />
        <p role="status" className="text-sm text-muted-foreground">{FINANCE_DISABLED_NOTICE}</p>
      </div>
    );
  }
  const inv = await legacyInventory();
  return (
    <div className="space-y-4">
      <PageHeader title="Contratos existentes" description="Conciliação assistida entre acordos financeiros, documentos antigos e dossiês" actions={<Link className="text-sm underline" href="/contratos">Voltar a Contratos</Link>} />
      <LegacyPanel inv={JSON.parse(JSON.stringify(inv))} canEdit={can(viewer, "contratos.editar")} />
    </div>
  );
}
