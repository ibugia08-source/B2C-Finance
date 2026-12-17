import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import { OAUTH_COOKIE, OAUTH_STATE_TTL_SECONDS, startGoogleAuthorization } from "@/lib/google/connection";
import { REQUESTABLE_FEATURES, type GoogleFeature } from "@/lib/google/config";
import { GoogleError } from "@/lib/google/http";

/**
 * INÍCIO DO OAUTH GOOGLE (Etapa 3) — sessão do Finance, não token de API.
 * Fica fora de /api/v1 de propósito: lá só vale Bearer de conta de serviço.
 *
 * POST de formulário da tela (mesma origem conferida), permissão
 * `integracoes.gerenciar`. Grava o state (só hash) e um nonce em cookie
 * httpOnly que prende o retorno a ESTE navegador; redireciona ao Google.
 */
export const dynamic = "force-dynamic";

const TELA = "/configuracoes/integracoes/google";

function voltar(req: NextRequest, code: string) {
  const u = req.nextUrl.clone();
  u.pathname = TELA;
  u.search = `?google=${encodeURIComponent(code)}`;
  return NextResponse.redirect(u, 303);
}

export async function POST(req: NextRequest) {
  const origem = req.headers.get("origin");
  if (!origem || new URL(origem).host !== req.nextUrl.host) return new NextResponse("Origem inválida.", { status: 403 });
  const user = await getCurrentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  if (!hasPermission(user, "integracoes.gerenciar")) return voltar(req, "SEM_PERMISSAO");
  const ownerId = await resolveOwnerId();
  if (!ownerId) return voltar(req, "SEM_DONO");

  const form = await req.formData();
  const features = form.getAll("feature").map(String).filter((f): f is GoogleFeature => (REQUESTABLE_FEATURES as string[]).includes(f));
  try {
    const { url, browserNonce } = await startGoogleAuthorization({ ownerId, userId: user.id, features });
    const res = NextResponse.redirect(url, 303);
    res.cookies.set(OAUTH_COOKIE, browserNonce, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/api/integrations/google",
      maxAge: OAUTH_STATE_TTL_SECONDS,
    });
    return res;
  } catch (e) {
    return voltar(req, e instanceof GoogleError ? (e.kind === "NOT_CONFIGURED" ? "NAO_CONFIGURADO" : "SEM_FUNCIONALIDADE") : "ERRO");
  }
}
