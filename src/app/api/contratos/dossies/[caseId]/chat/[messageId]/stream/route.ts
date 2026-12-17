import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { streamAnswer } from "@/lib/contract-chat/service";

/**
 * RESPOSTA PROGRESSIVA (SSE) de uma pergunta do chat (Etapa 6).
 * A geração não depende desta conexão: se o navegador fechar, o servidor
 * continua e grava; outra aba ou a recarga acompanham pelo banco. Texto
 * recebido aqui é provisório até o evento `state: COMPLETED`.
 */
export const dynamic = "force-dynamic";

export async function GET(
  _req: NextRequest,
  props: { params: Promise<{ caseId: string; messageId: string }> }
) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return new NextResponse("Não autenticado.", { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return new NextResponse("Sem permissão.", { status: 403 });
  const m = await prisma.contractMessage.findFirst({ where: { id: params.messageId, caseId: params.caseId, role: "ASSISTANT" }, select: { id: true } });
  if (!m) return new NextResponse("Não encontrado.", { status: 404 });
  const enc = new TextEncoder();
  let aberto = true;
  const stream = new ReadableStream({
    start(controller) {
      const enviar = (evento: string, data: unknown) => {
        if (!aberto) return;
        try {
          controller.enqueue(enc.encode(`event: ${evento}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          aberto = false; // navegador saiu: a geração segue e grava no banco
        }
      };
      void streamAnswer(m.id, { delta: (text) => enviar("delta", { text }), state: (state, extra) => enviar("state", { state, ...(extra ?? {}) }) })
        .catch(() => enviar("state", { state: "INTERRUPTED", failureCode: "SERVER_ERROR" }))
        .finally(() => {
          if (aberto) {
            aberto = false;
            try {
              controller.close();
            } catch {
              /* já fechado */
            }
          }
        });
    },
    cancel() {
      aberto = false;
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store", "x-accel-buffering": "no" } });
}
