import { describe, it, expect, vi, afterEach } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { NextRequest } from "next/server";
import { deploymentBuildScript, DEPLOY_PROJECTS } from "../scripts/build-aplicacao-seguro.mjs";
import { productionBuildPlan } from "../scripts/producao-build-seguro.mjs";
import { PUBLIC_PRIVACY_POLICY } from "@/lib/privacy/public-policy";
import PrivacyPage from "@/app/privacidade/page";
import { middleware } from "@/middleware";

afterEach(() => vi.unstubAllEnvs());

describe("preparação de produção sem publicação ou passos de banco", () => {
  const prod = { APP_ENV: "production", VERCEL_PROJECT_ID: DEPLOY_PROJECTS.production, VERCEL_ENV: "production", VERCEL_GIT_COMMIT_REF: "main", B2C_PRODUCTION_VERCEL_PROJECT_ID: DEPLOY_PROJECTS.production, NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br", B2C_SKIP_DB_STEPS: "20261029043000_contract_clicksign_production_provider" };
  it("seleciona apenas o projeto e ambiente correspondentes; etapas continuam só de código", () => {
    expect(deploymentBuildScript(prod)).toBe("scripts/producao-build-seguro.mjs");
    expect(deploymentBuildScript({ APP_ENV: "staging", VERCEL_PROJECT_ID: DEPLOY_PROJECTS.staging })).toBe("scripts/homologacao-build-seguro.mjs");
    expect(productionBuildPlan(prod, prod.B2C_SKIP_DB_STEPS)).toEqual([["run", "lint:tokens"], ["run", "n8n:check"], ["run", "build:ci"]]);
  });
  it.each([
    {}, { ...prod, APP_ENV: "staging" }, { ...prod, VERCEL_PROJECT_ID: DEPLOY_PROJECTS.staging },
    { ...prod, VERCEL_PROJECT_ID: "prj_outro" }, { ...prod, CONTRACT_FINANCE_INTEGRATION_ENABLED: "true" },
    { ...prod, CONTRACT_DRIVE_ARCHIVE_ENABLED: "true" },
  ])("recusa destino desconhecido/cruzado ou escopo ampliado %o", (env) => expect(() => deploymentBuildScript(env)).toThrow());
  it("mantém a trava de main e do marcador no segundo estágio", () => {
    expect(() => productionBuildPlan({ ...prod, VERCEL_GIT_COMMIT_REF: "feat/contratos-etapa-1-dominio" }, prod.B2C_SKIP_DB_STEPS)).toThrow();
    expect(() => productionBuildPlan({ ...prod, B2C_SKIP_DB_STEPS: "20260929091000_activity_source_telegram" }, prod.B2C_SKIP_DB_STEPS)).toThrow();
  });
});

describe("política pública acessível sem liberar o módulo", () => {
  it("renderiza identificação, contato, Google, cookies e limites reais sem solicitar consentimento genérico", () => {
    const html = renderToStaticMarkup(PrivacyPage());
    for (const text of [PUBLIC_PRIVACY_POLICY.document, PUBLIC_PRIVACY_POLICY.email, "Google", "180 dias", "24 horas", "não significam eliminação automática", "meta operacional"]) expect(html).toContain(text);
    expect(html).not.toMatch(/<form|type="checkbox"/);
    expect(html).toContain('href="/login"');
  });
  it.each(["GET", "HEAD"])("%s da política é público", async (method) => {
    const res = await middleware(new NextRequest("https://finance.b2cgestao.com.br/privacidade", { method }));
    expect(res.status).toBe(200); expect(res.headers.get("location")).toBeNull();
  });
  it.each(["/privacidade/falso", "/contratos", "/contratos/respostas"])("rota vizinha %s continua exigindo sessão", async (path) => {
    const res = await middleware(new NextRequest(`https://finance.b2cgestao.com.br${path}`));
    expect(res.status).toBe(307); expect(res.headers.get("location")).toContain("/login");
  });
  it("POST não recebe a exceção pública de leitura", async () => {
    const res = await middleware(new NextRequest("https://finance.b2cgestao.com.br/privacidade", { method: "POST", headers: { origin: "https://finance.b2cgestao.com.br" } }));
    expect(res.status).toBe(307); expect(res.headers.get("location")).toContain("/login");
  });
});
