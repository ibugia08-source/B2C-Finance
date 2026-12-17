import { NextResponse, type NextRequest } from "next/server";
import { boundedTextBody } from "@/lib/api/bounded-body";
import { handleRenderCallback } from "@/lib/contract-render/finance";

/**
 * CALLBACK DO WORKER DE RENDERIZAÇÃO (Etapa 4). Sem sessão: autentica pela
 * assinatura HMAC do corpo bruto (tempo constante, janela de 5 min). O
 * corpo traz só metadados; o Finance busca o PDF no worker e confere os
 * hashes. Repetido = sem efeito novo.
 */
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, props: { params: Promise<{ callbackId: string }> }) {
  const params = await props.params;
  const rawBody = await boundedTextBody(req, 16 * 1024);
  if (rawBody === null) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const r = await handleRenderCallback({
    callbackId: params.callbackId,
    rawBody,
    timestamp: req.headers.get("x-b2c-render-timestamp"),
    signature: req.headers.get("x-b2c-render-signature"),
  });
  return NextResponse.json(r.body, { status: r.status, headers: { "Cache-Control": "no-store" } });
}
