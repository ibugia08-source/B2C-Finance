import { NextResponse, type NextRequest } from "next/server";
import { MAX_WEBHOOK_BYTES, processEventNow, receiveClicksignWebhook } from "@/lib/clicksign/events";
import { boundedTextBody } from "@/lib/api/bounded-body";

/**
 * WEBHOOK DO CLICKSIGN (Etapa 7) — direto no Finance, sem n8n.
 * Sem sessão: autentica pelo HMAC SHA256 do corpo bruto (`Content-Hmac`),
 * com comparação em tempo constante. Responde 2xx só depois de gravar na
 * inbox. O dono vem da conexão identificada pelo publicId da URL.
 *
 * Processamento (24/10/2026): o evento é processado DENTRO da requisição,
 * antes da resposta, e só ele (sem encadear a coleta de arquivos, que fica
 * com a fila). Antes era `setTimeout` depois da resposta: na Vercel a função
 * pode ser congelada logo após responder, e o trabalho em segundo plano —
 * inclusive transações abertas — só continuava quando outra requisição
 * descongelava a instância (transações "expiradas" de 10,8 s e 53,7 s e
 * lease vencido no ensaio de 24/10). Falhou aqui → 2xx assim mesmo: o evento
 * já está na inbox e a fila retoma.
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, props: { params: Promise<{ publicId: string }> }) {
  const params = await props.params;
  const rawBody = await boundedTextBody(req, MAX_WEBHOOK_BYTES);
  if (rawBody === null) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const r = await receiveClicksignWebhook({ publicId: params.publicId, rawBody, hmac: req.headers.get("content-hmac"), eventHeader: req.headers.get("event") });
  if (r.process) {
    const { ownerId, taskId } = r.process;
    try {
      await processEventNow(ownerId, taskId, { chain: false });
    } catch (e) {
      const { safeErrorCode } = await import("@/lib/contract-automation/operations");
      console.error(`[webhook clicksign] evento gravado; processamento fica com a fila (taskId=${taskId}, code=${safeErrorCode(e)})`);
    }
  }
  return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
