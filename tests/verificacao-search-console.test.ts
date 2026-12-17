import { describe, it, expect } from "vitest";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { middleware } from "@/middleware";

/** Verificação do Search Console: só o nome exato do arquivo e só leitura; o resto segue protegido. */

const ARQUIVO = "/google159f549eb451952a.html";
const req = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest(`https://finance.b2cgestao.com.br${path}`, init);

describe("arquivo de verificação do Search Console", () => {
  it("public/ guarda o arquivo oficial intacto (53 bytes, hash conferido)", () => {
    const bytes = readFileSync(`public${ARQUIVO}`);
    expect(bytes.length).toBe(53);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe("98d30dc46e451fcd26192b69d760cfe05f5e711d8dce99bf35e722b60a700411");
    expect(bytes.toString("utf8")).toBe("google-site-verification: google159f549eb451952a.html");
  });

  it.each(["GET", "HEAD"])("%s do caminho exato passa sem sessão e sem redirecionar", async (method) => {
    const res = await middleware(req(ARQUIVO, { method }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("POST no mesmo caminho não recebe a exceção", async () => {
    const res = await middleware(req(ARQUIVO, { method: "POST", headers: { origin: "https://finance.b2cgestao.com.br" } }));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });

  it.each([
    "/google159f549eb451952a.htm",
    "/google159f549eb451952a.html/",
    "/google159f549eb451952a.html/x",
    "/Google159f549eb451952a.html",
    "/google0000000000000000.html",
    "/x/google159f549eb451952a.html",
    "/google159f549eb451952a",
    "/index.html",
    "/dashboard",
    "/contratos",
    "/configuracoes/integracoes/google",
  ])("%s continua exigindo sessão", async (path) => {
    const res = await middleware(req(path));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });

  it("/login, /privacidade e /sobre continuam como antes", async () => {
    for (const p of ["/login", "/privacidade", "/sobre"]) expect((await middleware(req(p))).status).toBe(200);
  });
});
