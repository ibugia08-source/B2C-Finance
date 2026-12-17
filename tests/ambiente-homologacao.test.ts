import { describe, expect, it } from "vitest";
import { spawnSync } from "child_process";
import { randomBytes } from "crypto";
import { dbIdentity, disposableDatabase, effectiveEnv, hasPlaceholder, homologAuthorization } from "@/lib/env/environment";
import { checkDestructive, checkNotProduction, resolveTarget } from "../scripts/guard";
import { contemMarcador, formatar, poolLimit, preflightEstatico } from "../scripts/homologacao-preflight";
import { etapas, travas } from "../scripts/homologacao-implantar-banco";
import { ultimaMigration } from "../scripts/vercel-build.mjs";

/**
 * ETAPAS 9A/9B.1 — identificação do ambiente e guardas, só com URLs SINTÉTICAS.
 *
 * Nenhum teste aqui conecta a banco ou executa o Prisma: as guardas são
 * funções puras, e o único processo disparado (scripts/db-descartavel.ts)
 * roda com --verificar ou é recusado antes de chamar o Prisma.
 *
 * Os identificadores são opacos de propósito — nenhum contém "homolog" ou
 * "staging" — para provar que o NOME não decide nada.
 */

const HREF = "qwertyuiopasdfghjklz"; // projeto Supabase "de homologação" (sintético)
const PREF = "zxcvbnmlkjhgfdsapoiu"; // projeto Supabase "de produção" (sintético)
const OUTRO = "mnbvcxzlkjhgfdsaqwer"; // projeto desconhecido
const jwt = (payload: object) =>
  [{ alg: "HS256", typ: "JWT" }, payload].map((p) => Buffer.from(JSON.stringify(p)).toString("base64url")).join(".") + ".assinatura-sintetica";

const pooler = (ref: string, porta = 6543, q = "?pgbouncer=true") => `postgres://postgres.${ref}:senha-sintetica@aws-0-sa-east-1.pooler.supabase.com:${porta}/postgres${q}`;
const direta = (ref: string) => `postgres://postgres:senha-sintetica@db.${ref}.supabase.co:5432/postgres`;

const HOMOLOG: Record<string, string> = {
  APP_ENV: "staging",
  NODE_ENV: "production",
  POSTGRES_PRISMA_URL: pooler(HREF),
  POSTGRES_URL_NON_POOLING: direta(HREF),
  NEXT_PUBLIC_SUPABASE_URL: `https://${HREF}.supabase.co`,
  SUPABASE_SERVICE_ROLE_KEY: jwt({ iss: "supabase", ref: HREF, role: "service_role" }),
  B2C_STORAGE_BUCKET: "contratos-privados",
  B2C_HOMOLOG_STORAGE_BUCKET: "contratos-privados",
  NEXT_PUBLIC_APP_URL: "https://b2c-x7k2.vercel.app",
  B2C_HOMOLOG_APP_HOST: "b2c-x7k2.vercel.app",
  B2C_HOMOLOG_SUPABASE_PROJECT_REF: HREF,
  B2C_PRODUCTION_SUPABASE_PROJECT_REFS: PREF,
  B2C_KNOWN_PRODUCTION_MARKERS: "finance.b2cgestao.com.br,b2c-finance-files",
  SESSION_SECRET: randomBytes(32).toString("hex"),
  CONTRACT_INTEGRATION_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
  CONTRACT_AUTOMATION_LEASE_SECRET: randomBytes(32).toString("hex"),
  CRON_SECRET: randomBytes(32).toString("hex"),
  ADMIN_EMAIL: "admin@b2c.test",
  B2C_SKIP_DB_STEPS: ultimaMigration() ?? "",
};

const DEV = "postgres://b2cdev:b2cdev@127.0.0.1:55432/b2c_finance_dev";
const DESCARTAVEL = "postgres://b2cdev:b2cdev@127.0.0.1:55432/b2c_rascunho_9b1";
const local = (url: string, extra: Record<string, string> = {}) => ({ APP_ENV: "local", ALLOW_DESTRUCTIVE: "true", POSTGRES_PRISMA_URL: url, POSTGRES_URL_NON_POOLING: url, ...extra });

describe("identidade das conexões Supabase", () => {
  it("lê o projeto do host direto e do usuário do pooler; nunca do nome", () => {
    expect(dbIdentity(direta(HREF))).toMatchObject({ kind: "supabase", ref: HREF, mode: "direct", database: "postgres" });
    expect(dbIdentity(pooler(HREF))).toMatchObject({ kind: "supabase", ref: HREF, mode: "transaction-pooler", pgbouncer: true });
    expect(dbIdentity(pooler(HREF, 5432, ""))).toMatchObject({ kind: "supabase", ref: HREF, mode: "session-pooler" });
    expect(dbIdentity("postgres://u:p@db-homolog.exemplo.com:5432/b2c_homolog")).toMatchObject({ kind: "other" });
    expect(dbIdentity("não é url")).toBeNull();
  });
});

describe("homologação só por configuração explícita", () => {
  it("recursos autorizados e coerentes → staging (sem 'homolog' em nenhum nome)", () => {
    const a = homologAuthorization(HOMOLOG);
    expect(a.checks.filter((c) => !c.ok)).toEqual([]);
    expect(effectiveEnv(HOMOLOG)).toBe("staging");
    expect(resolveTarget(HOMOLOG)).toBe("staging");
  });

  it("APP_ENV=staging sozinho não autoriza, nem com 'homolog' no host e no banco", () => {
    expect(effectiveEnv({ APP_ENV: "staging", POSTGRES_PRISMA_URL: "postgres://u:p@db-homolog.exemplo.com:5432/b2c_homolog", POSTGRES_URL_NON_POOLING: "postgres://u:p@db-homolog.exemplo.com:5432/b2c_homolog" })).toBe("production");
    expect(effectiveEnv({ ...HOMOLOG, B2C_HOMOLOG_SUPABASE_PROJECT_REF: "" })).toBe("production");
  });

  it("recurso desconhecido, incoerente ou de produção → tratado como produção", () => {
    const casos: Record<string, Record<string, string>> = {
      "aplicação em projeto de produção": { POSTGRES_PRISMA_URL: pooler(PREF) },
      "migração em projeto desconhecido": { POSTGRES_URL_NON_POOLING: direta(OUTRO) },
      "migração no pooler de transação": { POSTGRES_URL_NON_POOLING: pooler(HREF) },
      "aplicação no pooler sem pgbouncer": { POSTGRES_PRISMA_URL: pooler(HREF, 6543, "") },
      "bancos diferentes no mesmo projeto": { POSTGRES_URL_NON_POOLING: direta(HREF).replace(/\/postgres$/, "/outro") },
      "DATABASE_URL divergente": { DATABASE_URL: direta(OUTRO) },
      "Storage de outro projeto": { NEXT_PUBLIC_SUPABASE_URL: `https://${OUTRO}.supabase.co` },
      "Storage de produção": { NEXT_PUBLIC_SUPABASE_URL: `https://${PREF}.supabase.co` },
      "bucket padrão (produção)": { B2C_STORAGE_BUCKET: "b2c-finance-files", B2C_HOMOLOG_STORAGE_BUCKET: "b2c-finance-files" },
      "bucket diferente do esperado": { B2C_STORAGE_BUCKET: "outro-bucket" },
      "host do app diferente": { NEXT_PUBLIC_APP_URL: "https://finance.b2cgestao.com.br" },
      "host do app sem HTTPS": { NEXT_PUBLIC_APP_URL: "http://b2c-x7k2.vercel.app" },
      "projeto esperado listado como produção": { B2C_PRODUCTION_SUPABASE_PROJECT_REFS: `${PREF},${HREF}` },
      "sem lista de produção": { B2C_PRODUCTION_SUPABASE_PROJECT_REFS: "" },
      "sem marcadores de produção": { B2C_KNOWN_PRODUCTION_MARKERS: "" },
      "host autorizado é marcador de produção": { B2C_KNOWN_PRODUCTION_MARKERS: "vercel.app" },
      "APP_ENV=production": { APP_ENV: "production" },
    };
    for (const [nome, c] of Object.entries(casos)) expect(effectiveEnv({ ...HOMOLOG, ...c }), nome).toBe("production");
  });

  it("marcador de preenchimento nas conexões ([YOUR-PASSWORD] etc.) é recusado sem conectar e sem imprimir a URL", () => {
    const comMarca = (u: string) => u.replace("senha-sintetica", "[YOUR-PASSWORD]");
    for (const k of ["POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING"]) {
      const env = { ...HOMOLOG, [k]: comMarca(HOMOLOG[k]) };
      const a = homologAuthorization(env);
      const c = a.checks.find((x) => x.item === "Conexões sem marcador de preenchimento")!;
      expect(c.ok, k).toBe(false);
      expect(c.detail).toContain(k);
      expect(JSON.stringify(a)).not.toContain("[YOUR-PASSWORD]@");
      expect(effectiveEnv(env)).toBe("production");
      expect(preflightEstatico(env, ["base"]).some((l) => l.resultado === "FALHA" && l.item === "Conexões sem marcador de preenchimento")).toBe(true);
      expect(travas(env, [`--projeto=${HREF}`]).join(" ")).toMatch(/marcador/);
    }
    for (const v of ["postgres://u:%5BYOUR-PASSWORD%5D@h/db", "postgres://u:<password>@h/db", "postgres://postgres.[YOUR-PROJECT-REF]:x@h/db", "postgres://u:YOUR_PASSWORD@h/db"]) expect(hasPlaceholder(v), v).toBe(true);
    // Senha real com colchetes, já codificada, não é marcador.
    expect(hasPlaceholder(`postgres://u:${encodeURIComponent("a[b]c@1")}@h/db`)).toBe(false);
    expect(hasPlaceholder(HOMOLOG.POSTGRES_PRISMA_URL)).toBe(false);
  });

  it("local exige todas as URLs locais no mesmo banco", () => {
    expect(effectiveEnv(local(DESCARTAVEL))).toBe("local");
    expect(effectiveEnv({ ...local(DESCARTAVEL), DATABASE_URL: direta(PREF) })).toBe("production");
    expect(effectiveEnv({ ...local(DESCARTAVEL), POSTGRES_URL_NON_POOLING: DEV })).toBe("production");
    expect(effectiveEnv({ APP_ENV: "local", POSTGRES_PRISMA_URL: direta(HREF) })).toBe("production");
  });
});

describe("guardas dos scripts", () => {
  it("banco de desenvolvimento recusado para comando destrutivo, mesmo listado como descartável", () => {
    const r = checkDestructive({ script: "x", kind: "apaga" }, local(DEV, { B2C_DISPOSABLE_DATABASES: "127.0.0.1:55432/b2c_finance_dev" }));
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).toMatch(/PROTEGIDO/);
    expect(disposableDatabase(local(DEV, { B2C_DISPOSABLE_DATABASES: "127.0.0.1:55432/b2c_finance_dev" })).ok).toBe(false);
  });

  it("localhost não basta: banco local fora da lista é recusado; listado é permitido", () => {
    const fora = checkDestructive({ script: "x", kind: "apaga" }, local(DESCARTAVEL));
    expect(fora.ok).toBe(false);
    expect(JSON.stringify(fora)).toMatch(/B2C_DISPOSABLE_DATABASES/);
    const ok = checkDestructive({ script: "x", kind: "apaga" }, local(DESCARTAVEL, { B2C_DISPOSABLE_DATABASES: "localhost:55432/b2c_rascunho_9b1" }));
    expect(ok).toMatchObject({ ok: true, env: "local" });
    expect(JSON.stringify(ok)).not.toContain("b2cdev:b2cdev");
  });

  it("homologação explicitamente reconhecida: escreve sim, apaga não", () => {
    const h = { ...HOMOLOG, ALLOW_DESTRUCTIVE: "true" };
    expect(checkDestructive({ script: "x" }, h)).toMatchObject({ ok: true, env: "staging" });
    expect(checkDestructive({ script: "x", kind: "apaga" }, h).ok).toBe(false);
    expect(checkNotProduction("x", HOMOLOG)).toMatchObject({ ok: true, env: "staging" });
    // Só pelo nome: recusado, com o motivo da autorização que faltou.
    const nome = checkDestructive({ script: "x" }, { APP_ENV: "staging", ALLOW_DESTRUCTIVE: "true", POSTGRES_PRISMA_URL: "postgres://u:p@db-homolog.exemplo.com/b2c_homolog" });
    expect(nome.ok).toBe(false);
    expect(JSON.stringify(nome)).toMatch(/não pelo nome do host/);
  });

  it("produção recusada (escrita, leitura sensível e mistura local+remoto)", () => {
    const prod = { APP_ENV: "production", ALLOW_DESTRUCTIVE: "true", POSTGRES_PRISMA_URL: pooler(PREF), POSTGRES_URL_NON_POOLING: direta(PREF) };
    expect(checkDestructive({ script: "x" }, prod).ok).toBe(false);
    expect(checkNotProduction("x", prod).ok).toBe(false);
    expect(checkDestructive({ script: "x" }, { ...prod, APP_ENV: "local" }).ok).toBe(false);
    expect(checkDestructive({ script: "x" }, { ...local(DESCARTAVEL), DATABASE_URL: direta(PREF) }).ok).toBe(false);
  });
});

describe("porta do db push / migrate dev (scripts/db-descartavel.ts)", () => {
  const LIMPO = { PATH: process.env.PATH!, HOME: process.env.HOME! };
  // As três URLs explícitas: o .env do repositório (banco de desenvolvimento) não completa nada.
  const gate = (args: string[], url: string, extra: Record<string, string> = {}) =>
    spawnSync("npx", ["--no-install", "tsx", "scripts/db-descartavel.ts", ...args], {
      cwd: process.cwd(),
      env: { ...LIMPO, POSTGRES_PRISMA_URL: url, POSTGRES_URL_NON_POOLING: url, DATABASE_URL: url, ...extra } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 60_000,
    });

  it("recusa dev, remoto e local não autorizado sem chamar o Prisma; permite o descartável listado", () => {
    for (const [url, motivo] of [[DEV, /PROTEGIDO/], [direta(HREF), /não é banco local/], [DESCARTAVEL, /B2C_DISPOSABLE_DATABASES/]] as const) {
      const r = gate(["db", "push"], url, { B2C_DISPOSABLE_DATABASES: "127.0.0.1:55432/b2c_finance_dev" });
      expect(r.status, url).toBe(1);
      expect(r.stderr).toMatch(motivo);
      expect(r.stdout).not.toMatch(/Datasource|prisma/i);
    }
    const ok = gate(["db", "push", "--verificar"], DESCARTAVEL, { B2C_DISPOSABLE_DATABASES: "127.0.0.1:55432/b2c_rascunho_9b1" });
    expect(ok.status).toBe(0);
    expect(ok.stdout).toMatch(/banco descartável autorizado: 127\.0\.0\.1:55432\/b2c_rascunho_9b1/);
    // Só os comandos que reescrevem schema passam pela porta.
    expect(gate(["migrate", "deploy", "--verificar"], DESCARTAVEL, { B2C_DISPOSABLE_DATABASES: "127.0.0.1:55432/b2c_rascunho_9b1" }).status).toBe(1);
  }, 120_000);
});

describe("pré-voo por fases", () => {
  it("fase base passa sem credenciais dos demais provedores; eles ficam DESABILITADOS; funcional nunca é marcado", () => {
    const linhas = preflightEstatico(HOMOLOG, ["base"]);
    expect(linhas.filter((l) => l.fase === "base" && l.resultado === "FALHA")).toEqual([]);
    for (const f of ["google", "worker", "ia", "clicksign"]) expect(linhas.find((l) => l.fase === f && l.nivel === "CONFIGURAÇÃO")?.resultado).toBe("DESABILITADO");
    expect(linhas.filter((l) => l.nivel === "FUNCIONAL").every((l) => l.resultado === "PENDENTE")).toBe(true);
    expect(linhas.find((l) => l.fase === "base" && l.nivel === "CONECTIVIDADE")?.resultado).toBe("PENDENTE");
    const { texto, falhas } = formatar(linhas, ["base"]);
    expect(falhas).toBe(0);
    for (const k of ["SESSION_SECRET", "CONTRACT_INTEGRATION_ENCRYPTION_KEY", "SUPABASE_SERVICE_ROLE_KEY", "CRON_SECRET"]) expect(texto).not.toContain(HOMOLOG[k]);
    expect(texto).not.toContain("senha-sintetica");
    expect(texto).toMatch(/NÃO é homologação funcional/);
  });

  it("presença de variável não é prova: fase pedida sem configuração falha; configurada vira só CONFIGURAÇÃO/ESTÁTICA", () => {
    expect(preflightEstatico(HOMOLOG, ["google"]).find((l) => l.fase === "google" && l.nivel === "CONFIGURAÇÃO")?.resultado).toBe("FALHA");
    const g = { ...HOMOLOG, GOOGLE_OAUTH_CLIENT_ID: "1.apps.googleusercontent.com", GOOGLE_OAUTH_CLIENT_SECRET: "x", GOOGLE_OAUTH_REDIRECT_URI: "https://b2c-x7k2.vercel.app/api/integrations/google/callback", GOOGLE_PICKER_API_KEY: "x", GOOGLE_CLOUD_PROJECT_NUMBER: "123" };
    const lg = preflightEstatico(g, ["google"]).filter((l) => l.fase === "google");
    expect(lg.filter((l) => l.resultado === "FALHA")).toEqual([]);
    expect(lg.find((l) => l.nivel === "CONECTIVIDADE")?.resultado).toBe("PENDENTE");
    expect(lg.find((l) => l.nivel === "FUNCIONAL")?.resultado).toBe("PENDENTE");
    const errado = preflightEstatico({ ...g, GOOGLE_OAUTH_REDIRECT_URI: "https://finance.b2cgestao.com.br/api/integrations/google/callback" }, ["google"]);
    expect(errado.some((l) => l.resultado === "FALHA")).toBe(true);
  });

  it("base: falhas de chaves, build, simulação, chave do Storage e varredura de produção", () => {
    const casos: Record<string, Record<string, string>> = {
      "chave de outro projeto": { SUPABASE_SERVICE_ROLE_KEY: jwt({ ref: OUTRO, role: "service_role" }) },
      "chave anon": { SUPABASE_SERVICE_ROLE_KEY: jwt({ ref: HREF, role: "anon" }) },
      "chave de criptografia curta": { CONTRACT_INTEGRATION_ENCRYPTION_KEY: randomBytes(16).toString("base64") },
      "chaves iguais": { CONTRACT_AUTOMATION_LEASE_SECRET: HOMOLOG.SESSION_SECRET },
      "build aplicaria migrações": { B2C_SKIP_DB_STEPS: "" },
      "IA simulada": { CONTRACT_AI_SIMULATED: "1" },
      "admin padrão": { ADMIN_EMAIL: "admin@b2cfinance.local" },
      "variável com host de produção": { CONTRACT_RENDER_URL: "https://finance.b2cgestao.com.br/render" },
    };
    for (const [nome, c] of Object.entries(casos)) {
      expect(preflightEstatico({ ...HOMOLOG, ...c }, ["base"]).some((l) => l.fase === "base" && l.resultado === "FALHA"), nome).toBe(true);
    }
    expect(contemMarcador("https://homolog-finance.b2cgestao.com.br", "finance.b2cgestao.com.br")).toBe(false);
    expect(contemMarcador("https://api.finance.b2cgestao.com.br/x", "finance.b2cgestao.com.br")).toBe(true);
    expect(contemMarcador("b2c-finance-files-copia", "b2c-finance-files")).toBe(false);
  });

  it("pool do Prisma: connection_limit abaixo de 3 é recusado (incidente do Dashboard, 17/10); padrão do Prisma passa", () => {
    const item = "Pool de conexões do Prisma (POSTGRES_PRISMA_URL)";
    const com = (q: string) => ({ ...HOMOLOG, POSTGRES_PRISMA_URL: HOMOLOG.POSTGRES_PRISMA_URL.replace("?pgbouncer=true", q) });
    expect(preflightEstatico(HOMOLOG, ["base"]).find((l) => l.item === item)?.resultado).toBe("OK");
    for (const q of ["?pgbouncer=true&connection_limit=1", "?connection_limit=2&pgbouncer=true"]) {
      const l = preflightEstatico(com(q), ["base"]).find((x) => x.item === item)!;
      expect(l.resultado, q).toBe("FALHA");
      expect(l.detalhe).not.toContain("senha-sintetica");
    }
    expect(preflightEstatico(com("?pgbouncer=true&connection_limit=5"), ["base"]).find((l) => l.item === item)?.resultado).toBe("OK");
    expect(poolLimit("não é url")).toBeNull();
  });

  it("CLI: fase base com configuração sintética termina sem falhas e sem imprimir segredo", () => {
    const r = spawnSync("npx", ["--no-install", "tsx", "scripts/homologacao-preflight.ts", "--fase=base"], {
      cwd: process.cwd(),
      env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...HOMOLOG } as unknown as NodeJS.ProcessEnv,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(r.stdout).toMatch(/Sem falhas nas fases base/);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain(HOMOLOG.CONTRACT_INTEGRATION_ENCRYPTION_KEY);
    expect(r.stdout).toMatch(/google: configuração DESABILITADO|== Fase BASE ==/);
  }, 60_000);
});

describe("implantação deliberada do banco (travas sem rede)", () => {
  it("exige o projeto digitado e conferido; recusa produção e configuração incoerente", () => {
    expect(travas(HOMOLOG, [`--projeto=${HREF}`])).toEqual([]);
    expect(travas(HOMOLOG, []).join(" ")).toMatch(/--projeto=/);
    expect(travas(HOMOLOG, [`--projeto=${PREF}`]).join(" ")).toMatch(/não confere/);
    expect(travas({ ...HOMOLOG, POSTGRES_URL_NON_POOLING: direta(PREF) }, [`--projeto=${HREF}`]).join(" ")).toMatch(/PRODUÇÃO|não é a homologação/);
    expect(travas({ ...HOMOLOG, B2C_SKIP_DB_STEPS: "" }, [`--projeto=${HREF}`]).join(" ")).toMatch(/B2C_SKIP_DB_STEPS/);
    expect(travas(HOMOLOG, [`--projeto=${HREF}`, "--backup=/nao/existe.dump"]).join(" ")).toMatch(/não encontrado/);
  });

  it("--sem-bootstrap: só migrações e diff; sem a opção, o bootstrap create-only continua por último", () => {
    expect(etapas([`--projeto=${HREF}`, "--executar"])).toEqual(["migrate-status", "migrate-deploy", "diff", "bootstrap"]);
    expect(etapas([`--projeto=${HREF}`, "--executar", "--sem-bootstrap", "--backup=x.dump"])).toEqual(["migrate-status", "migrate-deploy", "diff"]);
  });
});

describe("funcionalidade não configurada fica desabilitada", () => {
  it.each(["staging", "production"])("Storage em %s sem Supabase: indisponível com motivo, nunca o disco efêmero", async (ambiente) => {
    const antes = { APP_ENV: process.env.APP_ENV, URL: process.env.NEXT_PUBLIC_SUPABASE_URL, KEY: process.env.SUPABASE_SERVICE_ROLE_KEY };
    const { vi } = await import("vitest");
    vi.resetModules();
    process.env.APP_ENV = ambiente;
    delete process.env.NEXT_PUBLIC_SUPABASE_URL;
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    try {
      const storage = await import("@/lib/storage");
      expect(storage.storageDriverName()).toBe("indisponivel");
      await expect(storage.putFile("x/y.txt", Buffer.from("x"), "text/plain")).rejects.toThrow(/Storage privado não configurado/);
    } finally {
      process.env.APP_ENV = antes.APP_ENV;
      if (antes.URL !== undefined) process.env.NEXT_PUBLIC_SUPABASE_URL = antes.URL;
      if (antes.KEY !== undefined) process.env.SUPABASE_SERVICE_ROLE_KEY = antes.KEY;
      vi.resetModules();
    }
  });
});
