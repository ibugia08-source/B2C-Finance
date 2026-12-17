import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.fn();
vi.mock("@/lib/prisma", () => ({ prisma: { user: { findFirst: (...a: unknown[]) => findFirst(...a) } } }));

import { NextRequest } from "next/server";
import { bancoEhLocal, demoAcessoHabilitado } from "@/lib/auth/demo-access";
import { GET, POST } from "@/app/demo/route";
import { SESSION_COOKIE, verifySessionToken } from "@/lib/auth/session";

const LOCAL = "postgresql://u:p@127.0.0.1:55432/b2c?schema=public";
const ligado = { B2C_DEMO_ACESSO: "sim", POSTGRES_PRISMA_URL: LOCAL };

describe("demoAcessoHabilitado", () => {
  it("desligado por padrão", () => {
    expect(demoAcessoHabilitado({})).toBe(false);
    expect(demoAcessoHabilitado({ POSTGRES_PRISMA_URL: LOCAL })).toBe(false);
    expect(demoAcessoHabilitado({ ...ligado, B2C_DEMO_ACESSO: "true" })).toBe(false);
  });

  it("ligado com flag + banco local (127.0.0.1 e localhost)", () => {
    expect(demoAcessoHabilitado(ligado)).toBe(true);
    expect(
      demoAcessoHabilitado({ ...ligado, POSTGRES_PRISMA_URL: "postgresql://u:p@localhost:5432/db" })
    ).toBe(true);
  });

  it("next start local (NODE_ENV=production sem Vercel) não bloqueia", () => {
    expect(demoAcessoHabilitado({ ...ligado, NODE_ENV: "production" })).toBe(true);
  });

  it("desligado com banco remoto, ausente ou URL inválida", () => {
    for (const url of [
      "postgresql://u:p@db.abc.supabase.co:5432/postgres",
      "postgresql://u:p@127.0.0.1.evil.com:5432/db",
      "postgresql://u:p@10.0.0.5:5432/db",
      "",
      "não é url",
      undefined,
    ]) {
      expect(demoAcessoHabilitado({ ...ligado, POSTGRES_PRISMA_URL: url })).toBe(false);
    }
    expect(bancoEhLocal("postgresql://localhost@remoto.com/db")).toBe(false);
  });

  it("desligado com APP_ENV ou VERCEL_ENV production", () => {
    expect(demoAcessoHabilitado({ ...ligado, APP_ENV: "production" })).toBe(false);
    expect(demoAcessoHabilitado({ ...ligado, VERCEL_ENV: "production" })).toBe(false);
  });

  it("desligado no ref main", () => {
    expect(demoAcessoHabilitado({ ...ligado, VERCEL_GIT_COMMIT_REF: "main" })).toBe(false);
    expect(
      demoAcessoHabilitado({ ...ligado, VERCEL_GIT_COMMIT_REF: "reestruturacao-2026-12" })
    ).toBe(true);
  });

  it("NODE_ENV=production na Vercel fora de preview bloqueia; preview passa", () => {
    expect(demoAcessoHabilitado({ ...ligado, NODE_ENV: "production", VERCEL: "1" })).toBe(false);
    expect(
      demoAcessoHabilitado({ ...ligado, NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "development" })
    ).toBe(false);
    expect(
      demoAcessoHabilitado({ ...ligado, NODE_ENV: "production", VERCEL: "1", VERCEL_ENV: "preview" })
    ).toBe(true);
  });
});

describe("rota /demo", () => {
  const req = () => new NextRequest("http://127.0.0.1:3100/demo", { method: "POST" });

  beforeEach(() => {
    findFirst.mockReset();
    vi.unstubAllEnvs();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("desligada: 403 e não consulta o banco (POST e GET)", async () => {
    vi.stubEnv("B2C_DEMO_ACESSO", "");
    for (const h of [POST, GET]) {
      const res = await h(req());
      expect(res.status).toBe(403);
      expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
    }
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("flag ligada mas banco remoto: 403", async () => {
    vi.stubEnv("B2C_DEMO_ACESSO", "sim");
    vi.stubEnv("POSTGRES_PRISMA_URL", "postgresql://u:p@db.supabase.co:5432/postgres");
    const res = await POST(req());
    expect(res.status).toBe(403);
    expect(findFirst).not.toHaveBeenCalled();
  });

  it("flag ligada em produção: 403", async () => {
    vi.stubEnv("B2C_DEMO_ACESSO", "sim");
    vi.stubEnv("POSTGRES_PRISMA_URL", LOCAL);
    vi.stubEnv("VERCEL_ENV", "production");
    expect((await POST(req())).status).toBe(403);
  });

  it("ligada: cria a sessão do primeiro ADMIN ativo e redireciona", async () => {
    vi.stubEnv("B2C_DEMO_ACESSO", "sim");
    vi.stubEnv("POSTGRES_PRISMA_URL", LOCAL);
    vi.stubEnv("APP_ENV", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("VERCEL_GIT_COMMIT_REF", "");
    findFirst.mockResolvedValue({ id: "adm1", role: "ADMIN", workspaceOwnerId: null });
    const res = await POST(req());
    expect(res.status).toBe(303);
    // Location relativo (funciona atrás de túnel/proxy).
    expect(res.headers.get("location")).toBe("/dashboard");
    expect(findFirst).toHaveBeenCalledWith({
      where: { role: "ADMIN", active: true },
      orderBy: { createdAt: "asc" },
    });
    const sessao = verifySessionToken(res.cookies.get(SESSION_COOKIE)?.value);
    expect(sessao).toMatchObject({ uid: "adm1", role: "ADMIN", own: "adm1" });
  });

  it("ligada sem ADMIN ativo: 503, sem cookie", async () => {
    vi.stubEnv("B2C_DEMO_ACESSO", "sim");
    vi.stubEnv("POSTGRES_PRISMA_URL", LOCAL);
    vi.stubEnv("APP_ENV", "");
    vi.stubEnv("VERCEL_ENV", "");
    vi.stubEnv("VERCEL_GIT_COMMIT_REF", "");
    findFirst.mockResolvedValue(null);
    const res = await POST(req());
    expect(res.status).toBe(503);
    expect(res.cookies.get(SESSION_COOKIE)).toBeUndefined();
  });
});
