import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { getCurrentUser } from "@/lib/auth/current-user";
import { getPrincipal } from "@/lib/auth/owner-scope";
import { hasPermission } from "@/lib/permissions";
import { EditError, editView, saveEdit } from "@/lib/contract-edit/service";
import { safeErrorCode } from "@/lib/contract-automation/operations";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store" };
async function user() {
  const p = getPrincipal(), u = await getCurrentUser();
  if (!u) return new NextResponse("Não autenticado.", { status: 401, headers });
  if ((p && (p.kind !== "user" || p.origin !== "UI")) || !hasPermission(u, "contratos.editar") || !hasPermission(u, "contratos.baixar_contrato")) return new NextResponse("Sem permissão para editar este documento.", { status: 403, headers });
  return u;
}
function error(e: unknown, versionId: string) {
  if (e instanceof EditError) return NextResponse.json({ error: e.message, code: e.code }, { status: e.status, headers });
  console.error(`[contratos/edicao] versionId=${versionId} code=${safeErrorCode(e)}`);
  return NextResponse.json({ error: "Não foi possível confirmar o ajuste agora. Confira a versão atual antes de repetir; seu texto foi mantido.", code: "EDIT_UNCERTAIN" }, { status: 503, headers });
}
export async function GET(_req: NextRequest, props: { params: Promise<{ versionId: string }> }) {
  const params = await props.params;
  const u = await user();if (u instanceof Response) return u;
  try { return NextResponse.json(await editView(params.versionId), { headers }); } catch (e) { return error(e, params.versionId); }
}
const input = z.object({ requestId: z.string().regex(/^[A-Za-z0-9_-]{8,80}$/), expectedPdfHash: z.string().regex(/^[a-f0-9]{64}$/), expectedDocxHash: z.string().regex(/^[a-f0-9]{64}$/), location: z.string().regex(/^corpo §[1-9]\d{0,4}$/), before: z.string().min(1).max(6000), after: z.string().min(1).max(6000) }).strict();
export async function POST(req: NextRequest, props: { params: Promise<{ versionId: string }> }) {
  const params = await props.params;
  const u = await user();if (u instanceof Response) return u;
  if (req.headers.get("origin") !== req.nextUrl.origin) return new NextResponse("Origem recusada.", { status: 403, headers });
  try {
    if (Number(req.headers.get("content-length") ?? 0) > 65536) return new NextResponse("Ajuste muito grande.", { status: 413, headers });
    const text = await req.text(); if (text.length > 20000) return new NextResponse("Ajuste muito grande.", { status: 413, headers });
    const p = input.safeParse(JSON.parse(text));
    if (!p.success) return NextResponse.json({ error: "Ajuste inválido. Confira o trecho e tente novamente." }, { status: 400, headers });
    return NextResponse.json(await saveEdit(params.versionId, p.data, { id: u.id, email: u.email }), { headers });
  } catch (e) { if (e instanceof SyntaxError) return new NextResponse("JSON inválido.", { status: 400, headers }); return error(e, params.versionId); }
}
