import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { resolveOwnerId } from "@/lib/auth/owner-scope";
import { completeGoogleAuthorization, OAUTH_COOKIE } from "@/lib/google/connection";

/**
 * RETORNO DO OAUTH GOOGLE (Etapa 3). URL a registrar no Google Cloud como
 * "Authorized redirect URI" (= GOOGLE_OAUTH_REDIRECT_URI).
 *
 * Confere state (uso único, prazo, usuário e navegador), troca o código no
 * servidor e grava os tokens CIFRADOS. A resposta ao navegador é só um
 * redirecionamento com um código de resultado — nenhum token, nenhum erro
 * técnico do Google.
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const destino = req.nextUrl.clone();
  destino.pathname = "/configuracoes/integracoes/google";
  destino.search = "";
  const fim = (code: string) => {
    destino.searchParams.set("google", code);
    const res = NextResponse.redirect(destino, 303);
    res.cookies.set(OAUTH_COOKIE, "", { httpOnly: true, path: "/api/integrations/google", maxAge: 0 });
    // Nada deste redirecionamento deve ficar em cache ou ir como Referer.
    res.headers.set("Cache-Control", "no-store");
    res.headers.set("Referrer-Policy", "no-referrer");
    return res;
  };
  const user = await getCurrentUser();
  if (!user) return NextResponse.redirect(new URL("/login", req.url), 303);
  if (!hasPermission(user, "integracoes.gerenciar")) return fim("SEM_PERMISSAO");
  const ownerId = await resolveOwnerId();
  if (!ownerId) return fim("SEM_DONO");
  try {
    const r = await completeGoogleAuthorization({
      ownerId,
      userId: user.id,
      userEmail: user.email,
      params: req.nextUrl.searchParams,
      browserNonce: req.cookies.get(OAUTH_COOKIE)?.value,
    });
    return fim(r.ok ? r.state : r.code);
  } catch {
    return fim("ERRO");
  }
}
