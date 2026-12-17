import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { advancePreview } from "@/lib/contract-render/advance";
import { safeErrorCode } from "@/lib/contract-automation/operations";

export const dynamic = "force-dynamic";

/** POST de acompanhamento da conversão já pedida: sessão, edição, mesma origem e versão do mesmo dono. */
export async function POST(req: NextRequest, props: { params: Promise<{ caseId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  if (!hasPermission(user, "contratos.editar")) return NextResponse.json({ error: "Sem permissão." }, { status: 403 });
  if (req.headers.get("origin") !== req.nextUrl.origin) return NextResponse.json({ error: "Origem inválida." }, { status: 403 });
  let body: unknown;
  try { body = await req.json(); } catch { return NextResponse.json({ error: "Pedido inválido." }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => k !== "versionId") || !("versionId" in body) || typeof body.versionId !== "string" || !/^[a-zA-Z0-9_-]{8,80}$/.test(body.versionId)) return NextResponse.json({ error: "Pedido inválido." }, { status: 400 });
  try {
    const r = await advancePreview(params.caseId, body.versionId, { userId: user.id, email: user.email });
    return NextResponse.json(r, { status: r.state === "NOT_FOUND" ? 404 : 200, headers: { "Cache-Control": "private, no-store" } });
  } catch (e) {
    console.error(`[render/previa] avanço interrompido (code=${safeErrorCode(e)})`);
    return NextResponse.json({ error: "A preparação continua pela fila. Acompanhe novamente em instantes." }, { status: 503 });
  }
}
