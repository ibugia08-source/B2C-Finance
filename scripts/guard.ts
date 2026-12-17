/**
 * GUARDA DE AMBIENTE DOS SCRIPTS (F0.1 — ref. 03 §4.6; revista na 9B.1).
 *
 * Regra da especificação: "script destrutivo exige ALLOW_DESTRUCTIVE=true +
 * ambiente explícito". Aqui isso vira uma única porta de entrada, usada por
 * todo script que escreve/apaga dados.
 *
 * Travas independentes (uma falha, o script morre):
 *   1. APP_ENV declarado explicitamente (local | staging | production);
 *   2. ALLOW_DESTRUCTIVE=true;
 *   3. o APP_ENV declarado BATE com o destino RECONHECIDO — local só com
 *      todas as URLs no mesmo banco local; homologação só com a configuração
 *      explícita dos recursos autorizados (src/lib/env/environment.ts,
 *      `homologAuthorization`). O NOME do host/banco não conta: "homolog" no
 *      nome não autoriza nada. Qualquer outro destino é produção;
 *   4. scripts que APAGAM (`kind: "apaga"`) só rodam em banco DESCARTÁVEL
 *      autorizado por B2C_DISPOSABLE_DATABASES — ser localhost não basta, e o
 *      banco de desenvolvimento (b2c_finance_dev) nunca é descartável.
 *
 * Produção exige, além disso, `allowProduction: true` no código do script.
 * Nenhum script do repositório passa essa opção: rodar contra produção é
 * uma decisão de código revisada, nunca de variável de ambiente.
 */
import {
  allLocalSameDatabase,
  databaseUrls,
  dbIdentity,
  disposableDatabase,
  homologAuthorization,
  inferEnvFromUrl as inferirPorHost,
  type AppEnv,
} from "../src/lib/env/environment";

export type { AppEnv };
type Env = Record<string, string | undefined>;

const VALID: AppEnv[] = ["local", "staging", "production"];

/**
 * URL que o Prisma Client USA DE VERDADE nas queries (schema.prisma:
 * `url = POSTGRES_PRISMA_URL`). Validar outra URL abriria a brecha de a
 * trava aprovar "local" enquanto as escritas vão para o banco da PRISMA_URL.
 */
export function resolveDatabaseUrl(env: Env = process.env): string {
  return env.POSTGRES_PRISMA_URL || env.POSTGRES_URL_NON_POOLING || env.DATABASE_URL || "";
}

/** Todas as URLs de banco presentes no ambiente — a trava exige acordo entre elas. */
export function urlsConfiguradas(env: Env = process.env): string[] {
  return databaseUrls(env).map((x) => x.url);
}

/** Compatibilidade: local × produção pelo host. Nunca "staging" (ver resolveTarget). */
export const inferEnvFromUrl = inferirPorHost;

/**
 * Destino RECONHECIDO das URLs de banco configuradas:
 *  · local      — todas locais, no mesmo banco;
 *  · staging    — homologação autorizada por configuração explícita;
 *  · unknown    — sem URL ou URL inválida;
 *  · production — qualquer outra coisa (inclusive local+remoto misturados).
 */
export function resolveTarget(env: Env = process.env): AppEnv | "unknown" {
  const urls = databaseUrls(env);
  if (!urls.length || urls.some((x) => !dbIdentity(x.url))) return "unknown";
  if (allLocalSameDatabase(env)) return "local";
  if (homologAuthorization(env).ok) return "staging";
  return "production";
}

export type GuardResult = { ok: true; env: AppEnv; target: string } | { ok: false; lines: string[] };

/** Versão pura (testável) de assertDestructiveAllowed. */
export function checkDestructive(
  opts: { script: string; allowEnvs?: AppEnv[]; allowProduction?: boolean; kind?: "escreve" | "apaga" },
  env: Env = process.env
): GuardResult {
  const { script } = opts;
  const allowEnvs = opts.kind === "apaga" ? ["local" as AppEnv] : opts.allowEnvs ?? (["local", "staging"] as AppEnv[]);
  const declared = (env.APP_ENV ?? "").trim() as AppEnv;
  const url = resolveDatabaseUrl(env);
  const target = resolveTarget(env);

  if (!declared) {
    return { ok: false, lines: [`${script} altera dados e exige o ambiente declarado.`, `Rode com:  APP_ENV=local ALLOW_DESTRUCTIVE=true npx tsx ${script}`] };
  }
  if (!VALID.includes(declared)) return { ok: false, lines: [`APP_ENV="${declared}" é inválido. Use: ${VALID.join(" | ")}.`] };
  if (env.ALLOW_DESTRUCTIVE !== "true") {
    return { ok: false, lines: [`${script} altera dados e exige ALLOW_DESTRUCTIVE=true.`, `Rode com:  APP_ENV=${declared} ALLOW_DESTRUCTIVE=true npx tsx ${script}`] };
  }
  if (target === "unknown") {
    return { ok: false, lines: ["Não consegui identificar o banco de destino (URL ausente ou inválida).", "Confira POSTGRES_URL_NON_POOLING / POSTGRES_PRISMA_URL no .env."] };
  }
  // Queries e migrations podem usar URLs diferentes (pool vs direta). Se uma
  // for local e outra remota, ou duas locais forem bancos diferentes, alguma
  // está errada — e a errada pode ser produção.
  const ids = databaseUrls(env).map((x) => ({ ...x, id: dbIdentity(x.url)! }));
  const locais = ids.filter((x) => x.id.kind === "local");
  if (locais.length && locais.length !== ids.length) {
    return { ok: false, lines: ["As URLs de banco misturam banco LOCAL e REMOTO:", ...ids.map((x) => `  ${x.key}: ${redact(x.url)}`), "Corrija o .env antes de rodar qualquer script que escreve."] };
  }
  if (locais.length && !allLocalSameDatabase(env)) {
    return { ok: false, lines: ["As URLs de banco locais apontam para bancos DIFERENTES:", ...ids.map((x) => `  ${x.key}: ${redact(x.url)}`)] };
  }
  if (declared === "staging" && target !== "staging") {
    const falhas = homologAuthorization(env).checks.filter((c) => !c.ok);
    return {
      ok: false,
      lines: [
        "APP_ENV=staging, mas o destino NÃO é a homologação autorizada (tratado como produção):",
        ...falhas.map((c) => `  · ${c.item}: ${c.detail}`),
        "Homologação é reconhecida pela configuração explícita (B2C_HOMOLOG_*), não pelo nome do host.",
      ],
    };
  }
  if (declared !== target) {
    return { ok: false, lines: [`APP_ENV declarado é "${declared}", mas o destino reconhecido é "${target}".`, `Banco: ${redact(url)}`, "Corrija o .env ou o APP_ENV — nunca os dois ao mesmo tempo, sem conferir."] };
  }
  if (target === "production" && !opts.allowProduction) {
    return { ok: false, lines: [`${script} NÃO pode rodar contra produção.`, "Autorizar produção é mudança de código revisada (allowProduction), não variável de ambiente."] };
  }
  if (!allowEnvs.includes(target)) {
    return { ok: false, lines: [`${script} só roda em: ${allowEnvs.join(", ")}. Ambiente atual: ${target}.`] };
  }
  if (opts.kind === "apaga") {
    const d = disposableDatabase(env);
    if (!d.ok) {
      return {
        ok: false,
        lines: [
          `${script} APAGA dados e só roda em banco DESCARTÁVEL explicitamente autorizado.`,
          `Recusado: ${d.reason}.`,
          "Autorize um banco local descartável com B2C_DISPOSABLE_DATABASES=127.0.0.1:<porta>/<banco>. O de desenvolvimento nunca entra.",
        ],
      };
    }
  }
  return { ok: true, env: target, target: redact(url) };
}

function fail(lines: string[]): never {
  console.error("\n✖ Bloqueado pela guarda de ambiente (03 §4.6)\n");
  for (const l of lines) console.error("  " + l);
  console.error("");
  process.exit(1);
}

/**
 * Autoriza (ou mata) um script que altera dados.
 *
 * @param script    nome legível, só para a mensagem de erro
 * @param allowEnvs ambientes onde este script pode rodar (padrão: local, staging)
 * @param allowProduction  precisa ser true no CÓDIGO para tocar produção
 * @param kind      "apaga" = destrutivo de verdade: só banco descartável autorizado
 */
export function assertDestructiveAllowed(opts: {
  script: string;
  allowEnvs?: AppEnv[];
  allowProduction?: boolean;
  kind?: "escreve" | "apaga";
}): AppEnv {
  const r = checkDestructive(opts);
  if (!r.ok) fail(r.lines);
  console.log(`· ambiente: ${r.env} · ${r.target}`);
  return r.env;
}

/** Esconde a senha da URL antes de imprimir/logar (03 §4.6: PII fora do log). */
export function redact(url: string): string {
  return url.replace(/\/\/([^:@/]+):([^@/]+)@/, "//$1:***@");
}

/** Versão pura (testável) de assertNotProduction. */
export function checkNotProduction(script: string, env: Env = process.env): GuardResult {
  const target = resolveTarget(env);
  if (target === "unknown") {
    return { ok: false, lines: ["Não consegui identificar o banco de destino (URL ausente ou inválida).", "Confira POSTGRES_URL_NON_POOLING / POSTGRES_PRISMA_URL no .env."] };
  }
  if (target === "production") {
    return { ok: false, lines: [`${script} não roda contra produção (ou destino não reconhecido, tratado como produção).`, ...urlsConfiguradas(env).map((u) => `Banco: ${redact(u)}`)] };
  }
  return { ok: true, env: target, target: redact(resolveDatabaseUrl(env)) };
}

/**
 * Guarda leve para scripts SENSÍVEIS que não apagam nada (ex.: emitir token
 * de sessão administrativa). Não exige ALLOW_DESTRUCTIVE — apenas recusa
 * produção e destino não reconhecido.
 */
export function assertNotProduction(script: string): AppEnv {
  const r = checkNotProduction(script);
  if (!r.ok) fail(r.lines);
  return r.env;
}
