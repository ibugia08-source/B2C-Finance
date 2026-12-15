import { NextResponse, type NextRequest } from "next/server";
import { prisma } from "@/lib/prisma";
import { createSessionToken, SESSION_COOKIE } from "@/lib/auth/session";
import { demoAcessoHabilitado } from "@/lib/auth/demo-access";

/**
 * /demo — "Entrar como demonstração" (preview com banco FICTÍCIO).
 *
 * A decisão é SÓ do servidor (demoAcessoHabilitado, lendo o ambiente a cada
 * requisição). Desligado → 403, sem tocar no banco. Ligado → sessão do
 * primeiro ADMIN ativo, pelo MESMO mecanismo do login (cookie assinado).
 *
 * POST é o caminho do botão do /login. GET existe por conveniência no
 * preview (link direto); como só funciona com banco local e fictício, o
 * "login forçado" por link não expõe dado real.
 */
export const dynamic = "force-dynamic";

async function entrar(req: NextRequest) {
  if (!demoAcessoHabilitado()) {
    return new NextResponse("Acesso de demonstração desligado.", { status: 403 });
  }

  const admin = await prisma.user.findFirst({
    where: { role: "ADMIN", active: true },
    orderBy: { createdAt: "asc" },
  });
  if (!admin) {
    return new NextResponse("Nenhum usuário ADMIN ativo no banco de demonstração.", { status: 503 });
  }

  const token = createSessionToken({
    uid: admin.id,
    role: admin.role ?? "ADMIN",
    own: admin.workspaceOwnerId ?? admin.id,
  });

  // Location relativo: atrás de túnel/proxy, req.url traz o host interno
  // (localhost), e um redirect absoluto mandaria o navegador para lá.
  const res = new NextResponse(null, { status: 303, headers: { Location: "/dashboard" } });
  const proto = req.headers.get("x-forwarded-proto") ?? req.nextUrl.protocol.replace(":", "");
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    secure: proto === "https",
    maxAge: 60 * 60 * 24, // 1 dia basta para uma demonstração
  });
  return res;
}

export const GET = entrar;
export const POST = entrar;
