/**
 * PRÉ-VOO DA HOMOLOGAÇÃO POR FASES (Etapas 9A/9B.1) — não grava nada, não imprime segredo.
 *
 *   npx tsx --env-file=<arquivo local da homologação> scripts/homologacao-preflight.ts [--fase=<fase>] [--conectividade]
 *
 * Fases: base (padrão) · google · worker · ia · clicksign · n8n · jornada · todas.
 * Toda fase além da base roda a base antes (é pré-requisito).
 *
 * Cada verificação declara o NÍVEL de prova que ela dá — e só esse:
 *   CONFIGURAÇÃO   a variável existe (não prova que funciona);
 *   ESTÁTICA       formato, coerência e separação de produção conferidos sem rede;
 *   CONECTIVIDADE  conexão/permissão verificada de verdade (só com --conectividade,
 *                  só leitura; hoje implementada para a fase base);
 *   FUNCIONAL      homologação executada — o pré-voo NUNCA marca isto: é a
 *                  matriz C01–C48 da 9B (ETAPA-9B-ROTEIRO.md) que registra.
 *
 * Resultado por linha: OK · FALHA · AVISO · PENDENTE · DESABILITADO.
 * Fase não configurada fica DESABILITADA (sem falha) quando não foi pedida;
 * pedida com --fase, ausência é FALHA. Código de saída 1 se houver FALHA.
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import { renderConfig } from "../src/lib/contract-render/config";
import {
  DEFAULT_STORAGE_BUCKET,
  appUrl,
  databaseUrls,
  homologAuthorization,
  hostOf,
} from "../src/lib/env/environment";

export type Fase = "base" | "google" | "worker" | "ia" | "clicksign" | "n8n" | "jornada";
export const FASES: Fase[] = ["base", "google", "worker", "ia", "clicksign", "n8n", "jornada"];
export type Nivel = "CONFIGURAÇÃO" | "ESTÁTICA" | "CONECTIVIDADE" | "FUNCIONAL";
export type Resultado = "OK" | "FALHA" | "AVISO" | "PENDENTE" | "DESABILITADO";
export type Linha = { fase: Fase; nivel: Nivel; resultado: Resultado; item: string; detalhe: string };

type Env = Record<string, string | undefined>;
const RAIZ = join(__dirname, "..");
const MODELOS = ["gpt-6.1-sol", "gpt-6-astra"];

const tem = (env: Env, k: string) => !!(env[k] ?? "").trim();
const lista = (v: string | undefined) => (v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

type Provedor = "google" | "worker" | "ia" | "clicksign";
/** Variáveis que pertencem a cada provedor (para "configurado?"). */
const VARS: Record<Provedor, string[]> = {
  google: ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET", "GOOGLE_OAUTH_REDIRECT_URI", "GOOGLE_PICKER_API_KEY", "GOOGLE_CLOUD_PROJECT_NUMBER"],
  worker: ["CONTRACT_RENDER_URL", "CONTRACT_RENDER_TOKEN", "CONTRACT_RENDER_CALLBACK_SECRET", "CONTRACT_RENDER_CALLBACK_ID"],
  ia: ["CONTRACT_CHAT_OPENAI_API_KEY"],
  clicksign: ["CLICKSIGN_SANDBOX_TEST_RECIPIENTS"],
};

/**
 * O valor contém o marcador como NOME inteiro (host, subdomínio, bucket, ref)?
 * "homolog-finance.x" não casa com "finance.x"; "api.finance.x" casa.
 */
export function contemMarcador(valor: string, marcador: string): boolean {
  const esc = marcador.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^a-z0-9-])${esc}($|[^a-z0-9-])`, "i").test(valor);
}

/** `connection_limit` da URL do Prisma, ou null se ausente/inválido. Nunca devolve a URL. */
export function poolLimit(url: string | undefined): number | null {
  if (!url) return null;
  try {
    const v = new URL(url).searchParams.get("connection_limit");
    return v === null || !/^\d+$/.test(v) ? null : Number(v);
  } catch {
    return null;
  }
}

/** Payload de um JWT (chave legada do Supabase) sem verificar assinatura — só para conferir role/ref. */
function jwtPayload(token: string): Record<string, unknown> | null {
  const partes = token.split(".");
  if (partes.length !== 3) return null;
  try {
    return JSON.parse(Buffer.from(partes[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

export function migracoesDoRepositorio(raiz = RAIZ): string[] {
  const dir = join(raiz, "prisma", "migrations");
  return readdirSync(dir).filter((n) => statSync(join(dir, n)).isDirectory()).sort();
}

/** Verificações sem rede. `pedidas`: fases solicitadas explicitamente. */
export function preflightEstatico(env: Env, pedidas: Fase[]): Linha[] {
  const out: Linha[] = [];
  const add = (fase: Fase, nivel: Nivel, resultado: Resultado, item: string, detalhe: string) => out.push({ fase, nivel, resultado, item, detalhe });
  const appHost = hostOf(appUrl(env));
  const marcadores = lista(env.B2C_KNOWN_PRODUCTION_MARKERS);
  const refsProd = lista(env.B2C_PRODUCTION_SUPABASE_PROJECT_REFS);

  // ------------------------------------------------------------- BASE
  for (const c of homologAuthorization(env).checks) add("base", "ESTÁTICA", c.ok ? "OK" : "FALHA", c.item, c.detail);

  // Nenhuma variável (de nenhuma fase) contém marcador ou projeto de produção.
  const proibidos = [...marcadores, ...refsProd];
  if (proibidos.length) {
    const ignorar = /^(B2C_KNOWN_PRODUCTION_MARKERS|B2C_PRODUCTION_SUPABASE_PROJECT_REFS)$/;
    const vistos = Object.entries(env)
      .filter(([k, v]) => v && !ignorar.test(k) && proibidos.some((m) => contemMarcador(v, m)))
      .map(([k]) => k);
    add(
      "base", "ESTÁTICA", vistos.length ? "FALHA" : "OK", "Varredura de produção",
      vistos.length ? `variáveis com marcador/projeto de PRODUÇÃO: ${vistos.join(", ")}` : `nenhuma variável contém os ${proibidos.length} marcador(es) de produção`
    );
  }

  // Storage: chave de serviço do MESMO projeto (sem imprimir).
  const chave = (env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim();
  if (!chave) add("base", "CONFIGURAÇÃO", "FALHA", "SUPABASE_SERVICE_ROLE_KEY", "ausente: arquivos ficariam indisponíveis");
  else {
    const p = jwtPayload(chave);
    const ref = (env.B2C_HOMOLOG_SUPABASE_PROJECT_REF ?? "").trim().toLowerCase();
    if (p) {
      const okRole = p.role === "service_role";
      const okRef = p.ref === ref;
      add("base", "ESTÁTICA", okRole && okRef ? "OK" : "FALHA", "Chave de serviço do Storage", okRole ? (okRef ? "papel service_role do projeto esperado" : "chave de OUTRO projeto") : `papel "${String(p.role)}" (esperado service_role)`);
    } else if (/^sb_secret_/.test(chave)) {
      add("base", "ESTÁTICA", "AVISO", "Chave de serviço do Storage", "formato sb_secret_: projeto e compatibilidade com o driver de Storage (Bearer) NÃO verificados; prefira a chave legada service_role ou confirme com --conectividade");
    } else if (/^sb_publishable_/.test(chave)) {
      add("base", "ESTÁTICA", "FALHA", "Chave de serviço do Storage", "é chave PUBLICÁVEL (sb_publishable_), não de serviço");
    } else add("base", "ESTÁTICA", "FALHA", "Chave de serviço do Storage", "formato não reconhecido");
  }

  // Chaves internas novas.
  const segredos: [string, (v: string) => string][] = [
    ["SESSION_SECRET", (v) => (v.length >= 32 ? "" : "mínimo 32 caracteres")],
    ["CONTRACT_INTEGRATION_ENCRYPTION_KEY", (v) => (Buffer.from(v, "base64").length === 32 ? "" : "precisa ter 32 bytes em base64")],
    ["CONTRACT_AUTOMATION_LEASE_SECRET", (v) => (v.length >= 32 ? "" : "mínimo 32 caracteres")],
  ];
  const valores: string[] = [];
  for (const [k, valida] of segredos) {
    const v = (env[k] ?? "").trim();
    if (!v) {
      add("base", "CONFIGURAÇÃO", "FALHA", k, "ausente");
      continue;
    }
    const problema = valida(v) || (/segredo|change|exemplo|example|troque/i.test(v) ? "parece valor de exemplo" : "");
    add("base", "ESTÁTICA", problema ? "FALHA" : "OK", k, problema || "presente e no formato (valor não exibido)");
    valores.push(v);
  }
  if (new Set(valores).size !== valores.length) add("base", "ESTÁTICA", "FALHA", "Chaves internas", "duas chaves internas têm o MESMO valor");
  for (const k of ["CONTRACT_INTEGRATION_ENCRYPTION_KEY_PREVIOUS", "CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS"]) {
    if (tem(env, k)) add("base", "ESTÁTICA", "AVISO", k, "presente na primeira implantação: chave anterior só existe em rotação");
  }

  if (!tem(env, "CRON_SECRET")) add("base", "CONFIGURAÇÃO", "AVISO", "CRON_SECRET", "ausente: o cron da Vercel é aceito só pelo user-agent; prefira um segredo novo");
  else add("base", "ESTÁTICA", (env.CRON_SECRET ?? "").length >= 32 ? "OK" : "FALHA", "CRON_SECRET", (env.CRON_SECRET ?? "").length >= 32 ? "presente (valor não exibido)" : "mínimo 32 caracteres");

  // Administrador inicial: criado pela sessão de implantação do banco, nunca pelo build.
  const email = (env.ADMIN_EMAIL ?? "").trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email === "admin@b2cfinance.local") {
    add("base", "CONFIGURAÇÃO", "FALHA", "ADMIN_EMAIL", email ? "e-mail inválido ou o padrão do código" : "ausente (administrador inicial da homologação)");
  } else add("base", "CONFIGURAÇÃO", "OK", "ADMIN_EMAIL", "presente");
  if (tem(env, "ADMIN_PASSWORD")) {
    const longa = (env.ADMIN_PASSWORD ?? "").length >= 12;
    add("base", "ESTÁTICA", longa ? "AVISO" : "FALHA", "ADMIN_PASSWORD", longa ? "está no arquivo: prefira digitar na sessão de implantação (read -s) e não guardar" : "menos de 12 caracteres");
  }

  // Pool do Prisma (9B.1, incidente do Dashboard em 17/10): telas como o
  // Dashboard disparam dezenas de consultas em paralelo. Com connection_limit=1
  // elas entram numa fila de uma conexão só e estouram o pool_timeout (10 s),
  // ainda mais com o banco em outra região. Produção usa o padrão do Prisma.
  const limite = poolLimit(env.POSTGRES_PRISMA_URL);
  add(
    "base", "ESTÁTICA", limite !== null && limite < 3 ? "FALHA" : "OK", "Pool de conexões do Prisma (POSTGRES_PRISMA_URL)",
    limite === null ? "padrão do Prisma (igual a produção)" : limite < 3 ? `connection_limit=${limite}: as consultas paralelas das telas esgotam o pool; remova o parâmetro` : `connection_limit=${limite}`
  );

  // Build sem reaplicar migrações.
  const ultima = migracoesDoRepositorio().filter((n) => /^\d{14}_/.test(n)).at(-1) ?? "";
  const pulo = (env.B2C_SKIP_DB_STEPS ?? "").trim();
  add(
    "base", "ESTÁTICA", pulo === ultima ? "OK" : "FALHA", "B2C_SKIP_DB_STEPS (build da Vercel)",
    pulo === ultima ? `= ${ultima}: o build não toca o banco` : `precisa ser ${ultima} (sem ele, o build aplicaria migrações e bootstrap no banco configurado)`
  );

  // Simulação não existe em homologação.
  for (const k of ["CONTRACT_AI_SIMULATED", "CONTRACT_CHAT_SIMULATED"]) {
    if (tem(env, k)) add("base", "ESTÁTICA", "FALHA", k, "simulação não pode estar ligada na homologação: remova a variável");
  }
  add("base", "CONECTIVIDADE", "PENDENTE", "Banco, Storage e app", "rode com --conectividade (leitura apenas)");

  // ------------------------------------------------------------- PROVEDORES
  const configurado = (fase: Provedor) => {
    const presentes = VARS[fase].filter((k) => tem(env, k));
    if (!presentes.length) {
      add(fase, "CONFIGURAÇÃO", pedidas.includes(fase) ? "FALHA" : "DESABILITADO", "Configuração", "não configurado: a funcionalidade fica indisponível no app");
      return false;
    }
    const faltam = VARS[fase].filter((k) => !tem(env, k));
    add(fase, "CONFIGURAÇÃO", faltam.length ? "FALHA" : "OK", "Configuração", faltam.length ? `faltam: ${faltam.join(", ")}` : "variáveis presentes (não prova funcionamento)");
    return true;
  };

  if (configurado("google")) {
    const redirect = env.GOOGLE_OAUTH_REDIRECT_URI ?? "";
    const esperado = `https://${appHost}/api/integrations/google/callback`;
    add("google", "ESTÁTICA", redirect === esperado ? "OK" : "FALHA", "Redirect do OAuth", redirect === esperado ? "no host autorizado da homologação" : `precisa ser ${esperado}`);
    add("google", "ESTÁTICA", /^\d+$/.test(env.GOOGLE_CLOUD_PROJECT_NUMBER ?? "") ? "OK" : "FALHA", "GOOGLE_CLOUD_PROJECT_NUMBER", "número do projeto (só dígitos)");
    add("google", "ESTÁTICA", /\.apps\.googleusercontent\.com$/.test(env.GOOGLE_OAUTH_CLIENT_ID ?? "") ? "OK" : "FALHA", "GOOGLE_OAUTH_CLIENT_ID", "cliente OAuth Web");
    add("google", "CONECTIVIDADE", "PENDENTE", "Conta, escopos, Forms e pasta de teste", "Integrações → Google na homologação (GUIA §6)");
  }

  if (configurado("worker")) {
    const r = renderConfig(env);
    add("worker", "ESTÁTICA", r.ok ? "OK" : "FALHA", "Configuração do worker", r.ok ? "URL HTTPS e segredos no formato" : `inválido: ${r.missing.join(", ")}`);
    const wh = hostOf(env.CONTRACT_RENDER_URL);
    if (wh && wh === appHost) add("worker", "ESTÁTICA", "FALHA", "CONTRACT_RENDER_URL", "aponta para o próprio app");
    if (tem(env, "CONTRACT_RENDER_TOKEN") && env.CONTRACT_RENDER_TOKEN === env.CONTRACT_RENDER_CALLBACK_SECRET) add("worker", "ESTÁTICA", "FALHA", "Segredos do worker", "token e segredo de callback iguais");
    add("worker", "CONECTIVIDADE", "PENDENTE", "Imagem, saúde e callback", "roteiro 9B §6 (build da imagem e PDF sintético)");
  }

  if (configurado("ia")) {
    const modelo = (env.CONTRACT_CHAT_MODEL ?? "gpt-6.1-sol").trim();
    add("ia", "ESTÁTICA", MODELOS.includes(modelo) ? "OK" : "FALHA", "CONTRACT_CHAT_MODEL", MODELOS.includes(modelo) ? modelo : `fora dos autorizados (${MODELOS.join(", ")})`);
    add("ia", "ESTÁTICA", /^sk-/.test(env.CONTRACT_CHAT_OPENAI_API_KEY ?? "") ? "OK" : "FALHA", "CONTRACT_CHAT_OPENAI_API_KEY", "formato de chave OpenAI (valor não exibido)");
    const orc = Number(env.CONTRACT_AI_BUDGET_USD_PER_CASE ?? 5);
    add("ia", "ESTÁTICA", orc > 0 && orc <= 10 ? "OK" : "FALHA", "Orçamento por dossiê", orc > 0 && orc <= 10 ? `US$ ${orc}` : `US$ ${orc}: use até 10 na homologação`);
    if (tem(env, "CONTRACT_AI_PRICES_JSON")) {
      let ok = true;
      try {
        JSON.parse(env.CONTRACT_AI_PRICES_JSON!);
      } catch {
        ok = false;
      }
      add("ia", "ESTÁTICA", ok ? "OK" : "FALHA", "CONTRACT_AI_PRICES_JSON", ok ? "JSON válido" : "JSON inválido");
    } else add("ia", "ESTÁTICA", "AVISO", "CONTRACT_AI_PRICES_JSON", "vazio: vale a tabela padrão do código (confira fonte/data)");
    add("ia", "CONECTIVIDADE", "PENDENTE", "Limite de gasto do projeto OpenAI e chamada real", "painel da OpenAI + chat de dossiê sintético (GUIA §6)");
  }

  if (configurado("clicksign")) {
    const dest = lista(env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS);
    const ruins = dest.filter((d) => !/^@[a-z0-9.-]+\.[a-z]{2,}$/.test(d) && !/^[^\s@]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(d));
    add("clicksign", "ESTÁTICA", ruins.length ? "FALHA" : "OK", "Destinatários de teste", ruins.length ? `formato inválido: ${ruins.length} item(ns)` : `${dest.length} endereço(s)/domínio(s) de teste`);
    const convite = (env.CLICKSIGN_INITIAL_INVITE ?? "").trim();
    add("clicksign", "ESTÁTICA", convite ? "OK" : "AVISO", "CLICKSIGN_INITIAL_INVITE", convite || "vazio (NÃO VERIFICADO): esperado até o teste de convite único da 9B");
    add("clicksign", "CONECTIVIDADE", "PENDENTE", "Token e webhook do sandbox", "colados na tela; testar com scripts/clicksign-sandbox-check.mjs no terminal");
  }

  // n8n: os JSONs do repositório (credenciais ficam na instância, não aqui).
  {
    const dir = join(RAIZ, "integrations/n8n/contracts/homologacao");
    const problemas: string[] = [];
    for (const a of ["00-alertas.json", "01-agenda.json", "02-agentes.json", "03-operacoes.json"]) {
      let txt = "";
      try {
        txt = readFileSync(join(dir, a), "utf8");
      } catch {
        problemas.push(`${a} ausente`);
        continue;
      }
      const w = JSON.parse(txt);
      if (w.active) problemas.push(`${a} ativo`);
      if (/Bearer\s+[A-Za-z0-9._-]{12,}|sk-[A-Za-z0-9]{12,}/.test(txt)) problemas.push(`${a} contém token`);
      if (a !== "00-alertas.json" && !txt.includes("const enabled = false;")) problemas.push(`${a} sem enabled=false`);
    }
    add("n8n", "ESTÁTICA", problemas.length ? "FALHA" : "OK", "Workflows de homologação no repositório", problemas.length ? problemas.join("; ") : "4 workflows inativos, desligados e sem segredos");
    add("n8n", "CONFIGURAÇÃO", pedidas.includes("n8n") ? "PENDENTE" : "DESABILITADO", "Instância, contas de serviço e credenciais", "configuradas na instância n8n (GUIA §5), fora deste arquivo");
    add("n8n", "CONECTIVIDADE", "PENDENTE", "Execução manual da Agenda", "resposta com environment=staging (GUIA §5 passo 7)");
  }

  // ------------------------------------------------------------- JORNADA
  {
    const provedores: Provedor[] = ["google", "worker", "ia", "clicksign"];
    const faltam = provedores.filter((f) => !VARS[f].every((k) => tem(env, k)));
    add(
      "jornada", "CONFIGURAÇÃO", faltam.length ? (pedidas.includes("jornada") ? "FALHA" : "DESABILITADO") : "OK", "Provedores da jornada",
      faltam.length ? `faltam: ${faltam.join(", ")}` : "todos com configuração presente"
    );
    const sintetico = env.CONTRACT_FINANCE_SANDBOX_MODE === "synthetic";
    add("jornada", "ESTÁTICA", sintetico ? "OK" : "AVISO", "CONTRACT_FINANCE_SANDBOX_MODE", sintetico ? "conciliação sintética (registros isTest)" : "sem synthetic: a conciliação da 9B fica só em prévia");
    const mostra = env.B2C_SHOW_TEST_RECORDS === "1";
    add("jornada", "ESTÁTICA", mostra ? "OK" : "AVISO", "B2C_SHOW_TEST_RECORDS", mostra ? "homologação mostra registros [TESTE]" : "registros de teste ficarão ocultos nas telas");
  }
  for (const f of FASES) add(f, "FUNCIONAL", "PENDENTE", "Homologação funcional", "não executada pelo pré-voo: registrar na matriz C01–C48 (ETAPA-9B-ROTEIRO.md)");
  return out;
}

/** Conectividade da fase base — só leitura. */
export async function conectividadeBase(env: Env): Promise<Linha[]> {
  const out: Linha[] = [];
  const add = (resultado: Resultado, item: string, detalhe: string) => out.push({ fase: "base", nivel: "CONECTIVIDADE", resultado, item, detalhe });
  const { PrismaClient } = await import("@prisma/client");
  const repo = migracoesDoRepositorio();
  for (const { key, url } of databaseUrls(env).filter((x) => x.key !== "DATABASE_URL")) {
    const c = new PrismaClient({ datasources: { db: { url } } });
    try {
      // Transação somente leitura: nenhuma escrita é possível nesta conexão.
      const r = await c.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const [info] = await tx.$queryRawUnsafe<{ db: string }[]>("SELECT current_database() AS db");
        const [t] = await tx.$queryRawUnsafe<{ existe: boolean }[]>("SELECT to_regclass('public._prisma_migrations') IS NOT NULL AS existe");
        const aplicadas = t.existe
          ? (await tx.$queryRawUnsafe<{ migration_name: string }[]>("SELECT migration_name FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL")).map((x) => x.migration_name)
          : [];
        const [u] = await tx.$queryRawUnsafe<{ existe: boolean }[]>(`SELECT to_regclass('public."User"') IS NOT NULL AS existe`);
        const usuarios = u.existe ? Number((await tx.$queryRawUnsafe<{ n: bigint }[]>(`SELECT count(*) AS n FROM "User"`))[0].n) : null;
        return { db: info.db, aplicadas, usuarios };
      });
      const pendentes = repo.filter((m) => !r.aplicadas.includes(m));
      const estranhas = r.aplicadas.filter((m) => !repo.includes(m));
      add("OK", key, `conectou (banco ${r.db}, transação somente leitura)`);
      add(
        estranhas.length ? "FALHA" : "OK", `Migrações (${key})`,
        estranhas.length
          ? `${estranhas.length} migração(ões) aplicada(s) que NÃO existem no repositório: banco de outro sistema?`
          : pendentes.length === repo.length
            ? `banco vazio: ${repo.length} migrações a aplicar na implantação`
            : `${pendentes.length} pendente(s) de ${repo.length}`
      );
      add("OK", `Usuários (${key})`, r.usuarios === null ? "sem tabela User (banco novo)" : `${r.usuarios} usuário(s)`);
    } catch (e) {
      const msg = (e as Error).message.split("\n").find((l) => l.trim()) ?? "erro";
      add("FALHA", key, `não conectou: ${msg.replace(/\/\/[^@\s]*@/g, "//***@").slice(0, 200)}`);
    } finally {
      await c.$disconnect();
    }
  }

  const base = (env.NEXT_PUBLIC_SUPABASE_URL ?? "").replace(/\/$/, "");
  const chave = env.SUPABASE_SERVICE_ROLE_KEY ?? "";
  const bucket = env.B2C_STORAGE_BUCKET ?? DEFAULT_STORAGE_BUCKET;
  if (base && chave) {
    try {
      const res = await fetch(`${base}/storage/v1/bucket/${encodeURIComponent(bucket)}`, { headers: { authorization: `Bearer ${chave}`, apikey: chave } });
      if (res.status === 200) {
        const b = (await res.json()) as { public?: boolean };
        add(b.public === false ? "OK" : "FALHA", "Bucket", b.public === false ? `${bucket} existe e é PRIVADO` : `${bucket} é PÚBLICO: torne-o privado`);
      } else add("FALHA", "Bucket", `HTTP ${res.status}: bucket ausente ou chave sem permissão`);
    } catch (e) {
      add("FALHA", "Storage", `sem conexão: ${(e as Error).message.slice(0, 120)}`);
    }
  }

  const app = appUrl(env);
  if (/^https:\/\//.test(app)) {
    try {
      const res = await fetch(`${app.replace(/\/$/, "")}/login`, { redirect: "manual" });
      add(res.status === 200 ? "OK" : "AVISO", "App", res.status === 200 ? "login responde 200 por HTTPS" : `HTTP ${res.status} (esperado antes da primeira implantação)`);
    } catch {
      add("AVISO", "App", "sem resposta (esperado antes da primeira implantação)");
    }
  }
  return out;
}

export function formatar(linhas: Linha[], fases: Fase[]): { texto: string; falhas: number } {
  const txt: string[] = [];
  for (const f of fases) {
    const daFase = linhas.filter((l) => l.fase === f);
    txt.push(`\n== Fase ${f.toUpperCase()} ==`);
    for (const l of daFase) txt.push(`${l.resultado.padEnd(12)} ${l.nivel.padEnd(13)} ${l.item}: ${l.detalhe}`);
    const nivel = (n: Nivel) => {
      const x = daFase.filter((l) => l.nivel === n);
      if (!x.length) return "—";
      if (x.some((l) => l.resultado === "FALHA")) return "FALHA";
      if (x.every((l) => l.resultado === "DESABILITADO")) return "DESABILITADO";
      if (x.some((l) => l.resultado === "PENDENTE")) return "PENDENTE";
      return "OK";
    };
    txt.push(`→ ${f}: configuração ${nivel("CONFIGURAÇÃO")} · estática ${nivel("ESTÁTICA")} · conectividade ${nivel("CONECTIVIDADE")} · funcional ${nivel("FUNCIONAL")}`);
  }
  const fora = FASES.filter((f) => !fases.includes(f));
  if (fora.length) {
    const cfg = (f: Fase) => linhas.find((l) => l.fase === f && l.nivel === "CONFIGURAÇÃO")?.resultado ?? "—";
    txt.push(`\nDemais fases (não pedidas): ${fora.map((f) => `${f} ${cfg(f) === "OK" ? "configuração presente (não verificada)" : cfg(f) === "FALHA" ? "configuração INCOMPLETA" : "desabilitada"}`).join(" · ")}`);
  }
  const falhas = linhas.filter((l) => fases.includes(l.fase) && l.resultado === "FALHA").length;
  txt.push(
    `\n${falhas ? `✖ ${falhas} falha(s) nas fases ${fases.join(", ")}: corrija antes de seguir.` : `✔ Sem falhas nas fases ${fases.join(", ")}. Isto NÃO é homologação funcional: confira os pendentes.`}`
  );
  return { texto: txt.join("\n"), falhas };
}

async function main() {
  const arg = process.argv.find((a) => a.startsWith("--fase="))?.slice(7) ?? "base";
  const pedidas: Fase[] = arg === "todas" ? [...FASES] : (arg.split(",") as Fase[]);
  const invalidas = pedidas.filter((f) => !FASES.includes(f));
  if (invalidas.length) {
    console.error(`Fase inválida: ${invalidas.join(", ")}. Use: ${FASES.join(", ")}, todas.`);
    process.exit(2);
  }
  const fases: Fase[] = pedidas.includes("base") ? pedidas : ["base", ...pedidas];
  const env = process.env as Env;
  const linhas = preflightEstatico(env, pedidas);
  if (process.argv.includes("--conectividade")) {
    const i = linhas.findIndex((l) => l.fase === "base" && l.nivel === "CONECTIVIDADE");
    linhas.splice(i, 1, ...(await conectividadeBase(env)));
  }
  const { texto, falhas } = formatar(linhas, fases);
  console.log(texto);
  process.exit(falhas ? 1 : 0);
}

if ((process.argv[1] ?? "").endsWith("homologacao-preflight.ts")) void main();
