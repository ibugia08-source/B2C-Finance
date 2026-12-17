import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { ChatError, currentVersionId, failureCodeAtual, listMessages, sendMessage } from "@/lib/contract-chat/service";

/**
 * CHAT DO DOSSIÊ (Etapa 6) — só com sessão; dono vem da sessão (outro dono = 404).
 *  GET  → mensagens + versão atual (a tela acompanha o estado por aqui).
 *  POST → { clientMessageId, text, baseVersionId }: idempotente; 409 se a
 *         versão-base não é mais a atual. Pergunta exige `contratos.visualizar`;
 *         pedido de edição, `contratos.editar`. Nenhuma credencial de IA sai daqui.
 */
export const dynamic = "force-dynamic";

const erro = (e: unknown) =>
  e instanceof ChatError
    ? NextResponse.json({ success: false, error: { code: e.code, message: e.message, ...(e.data ?? {}) } }, { status: e.status })
    : NextResponse.json({ success: false, error: { code: "internal", message: "Falha ao processar a mensagem." } }, { status: 500 });

const vista = (m: any) => ({
  id: m.id, role: m.role, content: m.content, state: m.state, intent: m.intent, authorLabel: m.authorLabel, createdAt: m.createdAt, baseVersionId: m.baseVersionId,
  replyToId: m.replyToId, resultVersionId: m.resultVersionId, questions: m.questions, details: m.details, failureCode: failureCodeAtual(m), clientMessageId: m.clientMessageId,
  provider: m.provider, model: m.model, inputTokens: m.inputTokens, outputTokens: m.outputTokens, costMicros: m.costMicros, estimatedCostMicros: m.estimatedCostMicros, latencyMs: m.latencyMs,
});

export async function GET(_req: NextRequest, props: { params: Promise<{ caseId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ success: false, error: { code: "unauthenticated" } }, { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return NextResponse.json({ success: false, error: { code: "forbidden" } }, { status: 403 });
  try {
    const ms = await listMessages(params.caseId);
    return NextResponse.json({ success: true, data: { currentVersionId: await currentVersionId(params.caseId), messages: ms.map(vista) } }, { headers: { "cache-control": "no-store" } });
  } catch (e) {
    return erro(e);
  }
}

export async function POST(req: NextRequest, props: { params: Promise<{ caseId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ success: false, error: { code: "unauthenticated" } }, { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return NextResponse.json({ success: false, error: { code: "forbidden" } }, { status: 403 });
  let body: any;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ success: false, error: { code: "invalid_json" } }, { status: 400 });
  }
  const extras = Object.keys(body ?? {}).filter((k) => !["clientMessageId", "text", "baseVersionId"].includes(k));
  if (extras.length) return NextResponse.json({ success: false, error: { code: "unexpected_fields", fields: extras } }, { status: 400 });
  try {
    const r = await sendMessage(params.caseId, { clientMessageId: String(body.clientMessageId ?? ""), text: String(body.text ?? ""), baseVersionId: body.baseVersionId ?? null }, { id: user.id, label: user.email, canEdit: hasPermission(user, "contratos.editar") });
    return NextResponse.json({ success: true, data: { duplicate: r.duplicate, message: vista(r.message), reply: r.reply ? vista(r.reply) : null } }, { status: r.duplicate ? 200 : 201 });
  } catch (e) {
    return erro(e);
  }
}
