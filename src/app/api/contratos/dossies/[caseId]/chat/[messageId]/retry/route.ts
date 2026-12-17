import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { ChatError, retryAnswer } from "@/lib/contract-chat/service";

/** Nova tentativa EXPLÍCITA de uma resposta interrompida ou com falha (nunca automática). */
export const dynamic = "force-dynamic";

export async function POST(
  _req: NextRequest,
  props: { params: Promise<{ caseId: string; messageId: string }> }
) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ success: false }, { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return NextResponse.json({ success: false }, { status: 403 });
  const m = await prisma.contractMessage.findFirst({ where: { id: params.messageId, caseId: params.caseId }, select: { id: true } });
  if (!m) return NextResponse.json({ success: false }, { status: 404 });
  try {
    const n = await retryAnswer(m.id);
    return NextResponse.json({ success: true, data: { id: n.id } }, { status: 201 });
  } catch (e) {
    if (e instanceof ChatError) return NextResponse.json({ success: false, error: { code: e.code, message: e.message } }, { status: e.status });
    throw e;
  }
}
