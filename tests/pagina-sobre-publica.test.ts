import { describe, it, expect } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import AboutPage from "@/app/sobre/page";
import { PUBLIC_PRIVACY_POLICY } from "@/lib/privacy/public-policy";
import { middleware } from "@/middleware";

/** Página inicial pública para o OAuth (/sobre): só o caminho exato e só leitura; o resto segue protegido. */

const req = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) => new NextRequest(`https://finance.b2cgestao.com.br${path}`, init);

describe("página /sobre", () => {
  it("descreve o Finance e a leitura do Google Forms, com links para a política e o login, sem formulário", () => {
    const html = renderToStaticMarkup(AboutPage());
    for (const t of ["B2C Finance", PUBLIC_PRIVACY_POLICY.controller, PUBLIC_PRIVACY_POLICY.document, "Google Forms", "somente de leitura", "revogada na conta Google", PUBLIC_PRIVACY_POLICY.email]) expect(html).toContain(t);
    expect(html).toContain('href="/privacidade"');
    expect(html).toContain('href="/login"');
    expect(html).not.toMatch(/<form|<input|type="checkbox"|<script/);
    // Nenhum CPF ou e-mail além do contato da política; nada de Drive, IA ou assinatura nesta página.
    expect(html).not.toMatch(/\d{3}\.\d{3}\.\d{3}-\d{2}/);
    expect((html.match(/[\w.+-]+@[\w-]+\.[\w.]+/g) ?? []).every((e) => e === PUBLIC_PRIVACY_POLICY.email)).toBe(true);
    expect(html).not.toMatch(/Drive|OpenAI|Clicksign/);
  });
});

describe("middleware: exceção pública só para GET/HEAD de /sobre", () => {
  it.each(["GET", "HEAD"])("%s /sobre é público, sem redirecionar", async (method) => {
    const res = await middleware(req("/sobre", { method }));
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });
  it("POST /sobre não recebe a exceção", async () => {
    const res = await middleware(req("/sobre", { method: "POST", headers: { origin: "https://finance.b2cgestao.com.br" } }));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login");
  });
  it.each(["/sobre/", "/sobre/x", "/sobres", "/Sobre", "/sobre.json", "/", "/dashboard", "/contratos", "/contratos/entradas", "/configuracoes/integracoes/google"])(
    "%s continua exigindo sessão",
    async (path) => {
      const res = await middleware(req(path));
      expect(res.status).toBe(307);
      expect(res.headers.get("location")).toContain("/login");
    }
  );
  it("/login e /privacidade continuam como antes", async () => {
    expect((await middleware(req("/login"))).status).toBe(200);
    expect((await middleware(req("/privacidade"))).status).toBe(200);
  });
});
