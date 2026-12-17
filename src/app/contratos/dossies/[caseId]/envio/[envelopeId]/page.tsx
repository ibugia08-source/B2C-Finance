import { notFound } from "next/navigation";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { loadSendResult } from "@/lib/clicksign/send-result";
import { SendResultView } from "./send-result-view";

/**
 * RESULTADO DO ENVIO PARA ASSINATURA (04/11/2026). Destino automático depois que a pessoa autoriza o envio.
 * SÓ LEITURA: sessão + `contratos.visualizar`, escopo do dono; envelope de outro dossiê/dono → 404.
 * Recarregar, voltar ou abrir o link de novo não envia nada — a página só lê o envelope gravado.
 */
export const dynamic = "force-dynamic";

export default async function SendResultPage(props: { params: Promise<{ caseId: string; envelopeId: string }> }) {
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.visualizar", `/contratos/dossies/${params.caseId}/envio/${params.envelopeId}`);
  const result = await loadSendResult(params.caseId, params.envelopeId, { canViewPdf: can(viewer, "contratos.baixar_contrato"), canSend: can(viewer, "contratos.enviar") });
  if (!result) notFound();
  // key: outro envelope = estado novo (o retrato anterior não sobrevive à navegação).
  return <SendResultView key={`${params.caseId}:${params.envelopeId}`} caseId={params.caseId} envelopeId={params.envelopeId} initial={result} />;
}
