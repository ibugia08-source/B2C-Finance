import { NextResponse } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { loadSendResult } from "@/lib/clicksign/send-result";
import { safeErrorCode } from "@/lib/contract-automation/operations";

/**
 * RESULTADO DO ENVIO — SÓ LEITURA, para o acompanhamento limitado da tela. Sessão + `contratos.visualizar`,
 * escopo do dono (outro dono ou outro dossiê = 404). Não enfileira, não retoma, não reenvia, não concilia.
 */
export const dynamic = "force-dynamic";

export async function GET(_req: Request, props: { params: Promise<{ caseId: string; envelopeId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return NextResponse.json({ error: "Sem permissão." }, { status: 403 });
  try {
    const r = await loadSendResult(params.caseId, params.envelopeId, { canViewPdf: hasPermission(user, "contratos.baixar_contrato"), canSend: hasPermission(user, "contratos.enviar") });
    if (!r) return NextResponse.json({ error: "Não encontrado." }, { status: 404 });
    return NextResponse.json(r, { headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    // Falha ao CONSULTAR não é falha do envio: nada é gravado; a tela conta o erro e tenta de novo no limite.
    console.error(`[envio/resultado] leitura interrompida (code=${safeErrorCode(e)})`);
    return NextResponse.json({ error: "Não foi possível consultar o envio agora." }, { status: 503, headers: { "Cache-Control": "private, no-store" } });
  }
}
