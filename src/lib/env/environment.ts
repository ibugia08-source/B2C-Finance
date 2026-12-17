/**
 * AMBIENTE DE EXECUÇÃO (Etapas 9A/9B.1) — produção × homologação × local.
 *
 * O ambiente NÃO é deduzido do nome do host ou do banco. Um projeto Supabase
 * se identifica por um código opaco (`db.<ref>.supabase.co`, usuário
 * `postgres.<ref>` no pooler, banco `postgres`), então "homolog"/"staging" no
 * nome não prova nada — e a ausência deles também não.
 *
 *  · local     → APP_ENV=local (ou vazio fora de produção) e TODAS as URLs de
 *                banco em 127.0.0.1/localhost/::1, no mesmo banco;
 *  · staging   → APP_ENV=staging E a configuração EXPLÍCITA dos recursos
 *                autorizados da homologação confere por inteiro
 *                (`homologAuthorization`): projeto Supabase esperado, conexões
 *                de aplicação e de migração no mesmo projeto e banco, Storage
 *                do mesmo projeto, bucket e host do app esperados, nada que
 *                coincida com os recursos conhecidos de produção;
 *  · production → todo o resto. Conservador: recurso desconhecido, incoerente
 *                ou de produção é tratado como produção — onde registros
 *                sintéticos, envios de teste e scripts de escrita são bloqueados.
 *
 * APP_ENV sozinho nunca autoriza homologação.
 *
 * Usos: registros SINTÉTICOS (isTest) só em local ou homologação autorizada;
 * métricas de produção excluem registros de teste; a fila do n8n responde
 * `environment` e os workflows de homologação param se não for "staging".
 */

export type AppEnv = "local" | "staging" | "production";

type Env = Record<string, string | undefined>;

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
/** Bucket padrão do código (storage/index.ts): é o de produção. */
export const DEFAULT_STORAGE_BUCKET = "b2c-finance-files";
/** Formato do identificador de projeto Supabase (Project ref). */
const SUPABASE_REF = /^[a-z0-9]{20}$/;

export function databaseUrl(env: Env = process.env): string {
  return env.POSTGRES_PRISMA_URL || env.POSTGRES_URL_NON_POOLING || env.DATABASE_URL || "";
}

/** Todas as URLs de banco presentes (aplicação, migração, genérica). */
export function databaseUrls(env: Env = process.env): { key: string; url: string }[] {
  return (["POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "DATABASE_URL"] as const)
    .filter((k) => (env[k] ?? "").trim())
    .map((k) => ({ key: k, url: env[k]!.trim() }));
}

export type DbIdentity =
  | { kind: "local"; host: string; port: string; database: string }
  | {
      kind: "supabase";
      ref: string;
      host: string;
      port: string;
      database: string;
      /** direct = db.<ref>.supabase.co:5432; session/transaction = pooler (Supavisor ou dedicado). */
      mode: "direct" | "session-pooler" | "transaction-pooler";
      pgbouncer: boolean;
    }
  | { kind: "other"; host: string; port: string; database: string };

/** Identidade de uma URL de banco, sem senha. `null` se a URL é inválida. */
export function dbIdentity(url: string): DbIdentity | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (!/^postgres(ql)?:$/.test(u.protocol)) return null;
  const host = u.hostname.toLowerCase();
  const port = u.port || "5432";
  const database = decodeURIComponent(u.pathname.replace(/^\//, "")) || "postgres";
  if (LOCAL_HOSTS.has(host)) return { kind: "local", host: host === "localhost" ? "127.0.0.1" : host, port, database };
  const pgbouncer = u.searchParams.get("pgbouncer") === "true";
  const direto = /^db\.([a-z0-9]+)\.supabase\.co$/.exec(host);
  if (direto) {
    return { kind: "supabase", ref: direto[1], host, port, database, mode: port === "6543" ? "transaction-pooler" : "direct", pgbouncer };
  }
  if (/\.pooler\.supabase\.com$/.test(host)) {
    // Supavisor compartilhado: o projeto vem no usuário "postgres.<ref>".
    const ref = /^[^.]+\.([a-z0-9]+)$/.exec(decodeURIComponent(u.username))?.[1];
    if (ref) return { kind: "supabase", ref, host, port, database, mode: port === "6543" ? "transaction-pooler" : "session-pooler", pgbouncer };
  }
  return { kind: "other", host, port, database };
}

/** Project ref de uma URL HTTP do Supabase (`https://<ref>.supabase.co`). */
export function supabaseRefFromHttpUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return /^([a-z0-9]+)\.supabase\.co$/.exec(u.hostname.toLowerCase())?.[1] ?? null;
  } catch {
    return null;
  }
}

export function hostOf(url: string | undefined): string {
  if (!url) return "";
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/**
 * Marcador de preenchimento incompleto copiado do painel (ex.: Supabase
 * "[YOUR-PASSWORD]", "<password>", "[YOUR-PROJECT-REF]"), também na forma
 * codificada para URL (%5B…%5D). Detectado sem conectar ao banco.
 */
const PLACEHOLDER =
  /(?:\[|%5B|<|%3C)\s*(?:YOUR|SUA|SEU)?[-_ ]*(?:DB[-_ ]*)?(?:PASSWORD|SENHA|PROJECT[-_ ]*REF|REF)\s*(?:\]|%5D|>|%3E)|YOUR[-_]PASSWORD/i;

export function hasPlaceholder(value: string | undefined): boolean {
  return !!value && PLACEHOLDER.test(value);
}

const lista = (v: string | undefined) =>
  (v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

/** URL pública do app (base de callbacks). */
export function appUrl(env: Env = process.env): string {
  return (env.NEXT_PUBLIC_APP_URL || env.APP_URL || "").trim();
}

/**
 * Inferência só pelo host, mantida para os chamadores antigos: local ou
 * "production". NUNCA devolve "staging" — homologação só por
 * `homologAuthorization`.
 */
export function inferEnvFromUrl(url: string): AppEnv | "unknown" {
  const id = dbIdentity(url);
  if (!id) return "unknown";
  return id.kind === "local" ? "local" : "production";
}

/** Todas as URLs de banco são locais e apontam para o MESMO banco? */
export function allLocalSameDatabase(env: Env = process.env): DbIdentity | null {
  const ids = databaseUrls(env).map((x) => dbIdentity(x.url));
  if (!ids.length || ids.some((i) => !i || i.kind !== "local")) return null;
  const chave = (i: DbIdentity) => `${i.host}:${i.port}/${i.database}`;
  return new Set(ids.map((i) => chave(i!))).size === 1 ? ids[0] : null;
}

export type HomologCheck = { ok: boolean; item: string; detail: string };

/**
 * Configuração explícita dos recursos AUTORIZADOS da homologação.
 * Nenhum valor secreto entra nos detalhes — só host, ref, porta e nomes.
 *
 *  B2C_HOMOLOG_SUPABASE_PROJECT_REF     ref do projeto Supabase de homologação
 *  B2C_HOMOLOG_APP_HOST                 host público do app de homologação
 *  B2C_HOMOLOG_STORAGE_BUCKET           bucket privado da homologação
 *  B2C_PRODUCTION_SUPABASE_PROJECT_REFS refs dos projetos de PRODUÇÃO (lista)
 *  B2C_KNOWN_PRODUCTION_MARKERS         hosts/nomes de produção (lista)
 */
export function homologAuthorization(env: Env = process.env): { ok: boolean; checks: HomologCheck[] } {
  const checks: HomologCheck[] = [];
  const add = (ok: boolean, item: string, detail: string) => checks.push({ ok, item, detail });

  const declarado = (env.APP_ENV ?? "").trim();
  add(declarado === "staging", "APP_ENV", declarado === "staging" ? "staging" : `"${declarado}" (esperado "staging")`);

  const ref = (env.B2C_HOMOLOG_SUPABASE_PROJECT_REF ?? "").trim().toLowerCase();
  const refsProd = lista(env.B2C_PRODUCTION_SUPABASE_PROJECT_REFS);
  const marcadores = lista(env.B2C_KNOWN_PRODUCTION_MARKERS);
  const refOk = SUPABASE_REF.test(ref);
  add(refOk, "Projeto Supabase esperado", refOk ? ref : "B2C_HOMOLOG_SUPABASE_PROJECT_REF ausente ou fora do formato (20 caracteres a-z0-9)");
  add(
    refsProd.length > 0 && refsProd.every((r) => SUPABASE_REF.test(r)),
    "Projetos de produção conhecidos",
    refsProd.length ? `${refsProd.length} informado(s)` : "B2C_PRODUCTION_SUPABASE_PROJECT_REFS ausente: sem ele não há como provar a separação"
  );
  if (refOk && refsProd.includes(ref)) add(false, "Separação de produção", "o projeto esperado da homologação está na lista de PRODUÇÃO");

  // Conexões de aplicação (Prisma Client) e de migração (Prisma Migrate).
  const appDb = (env.POSTGRES_PRISMA_URL ?? "").trim();
  const migDb = (env.POSTGRES_URL_NON_POOLING ?? "").trim();
  const app = appDb ? dbIdentity(appDb) : null;
  const mig = migDb ? dbIdentity(migDb) : null;
  const descreve = (i: DbIdentity | null) =>
    !i ? "URL inválida" : i.kind === "supabase" ? `projeto ${i.ref} · ${i.mode} · ${i.host}:${i.port}/${i.database}` : `${i.kind} ${i.host}:${i.port}/${i.database}`;
  const conexoes = [
    ["Conexão da aplicação (POSTGRES_PRISMA_URL)", app, !!appDb],
    ["Conexão de migração (POSTGRES_URL_NON_POOLING)", mig, !!migDb],
  ] as const;
  for (const [nome, i, presente] of conexoes) {
    if (!presente) add(false, nome, "ausente");
    else add(!!i && i.kind === "supabase" && i.ref === ref, nome, i?.kind === "supabase" && i.ref !== ref ? `${descreve(i)} — projeto diferente do esperado` : descreve(i));
  }
  // Preenchimento incompleto: nunca imprime a URL, só o nome da variável.
  const incompletas = (["POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "DATABASE_URL", "NEXT_PUBLIC_SUPABASE_URL"] as const).filter((k) => hasPlaceholder(env[k]));
  add(
    !incompletas.length,
    "Conexões sem marcador de preenchimento",
    incompletas.length ? `marcador como [YOUR-PASSWORD] ainda presente em: ${incompletas.join(", ")} (substitua pela senha codificada para URL)` : "nenhum marcador nas conexões"
  );
  if (app?.kind === "supabase" && mig?.kind === "supabase") {
    const mesmo = app.ref === mig.ref && app.database === mig.database;
    add(mesmo, "Pooler × conexão direta", mesmo ? `mesmo projeto e banco (${app.database})` : "aplicação e migração apontam para projetos ou bancos diferentes");
    add(
      mig.mode !== "transaction-pooler",
      "Migração fora do pooler de transação",
      mig.mode === "transaction-pooler" ? "POSTGRES_URL_NON_POOLING usa a porta 6543: migrações exigem conexão direta ou pooler de sessão (5432)" : mig.mode
    );
    if (app.mode === "transaction-pooler") {
      add(app.pgbouncer, "Aplicação no pooler de transação", app.pgbouncer ? "pgbouncer=true" : "porta 6543 sem pgbouncer=true (o Prisma Client precisa desse parâmetro)");
    }
  }
  const generica = (env.DATABASE_URL ?? "").trim();
  if (generica) {
    const g = dbIdentity(generica);
    const igual = g?.kind === "supabase" && g.ref === ref;
    add(igual, "DATABASE_URL", igual ? "mesmo projeto" : `${descreve(g)} — divergente`);
  }
  for (const i of [app, mig]) {
    if (i?.kind === "supabase" && refsProd.includes(i.ref)) add(false, "Separação de produção", `conexão de banco no projeto de PRODUÇÃO ${i.ref}`);
  }

  // Storage: mesmo projeto e bucket esperado.
  const storageUrl = (env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim();
  const storageRef = supabaseRefFromHttpUrl(storageUrl);
  if (!storageUrl) add(false, "Storage (NEXT_PUBLIC_SUPABASE_URL)", "ausente");
  else {
    add(
      storageRef === ref,
      "Storage (NEXT_PUBLIC_SUPABASE_URL)",
      storageRef ? (storageRef === ref ? `projeto ${storageRef}` : `projeto ${storageRef} — diferente do esperado`) : `${hostOf(storageUrl) || "URL inválida"} não é URL de projeto Supabase`
    );
  }
  if (storageRef && refsProd.includes(storageRef)) add(false, "Separação de produção", `Storage no projeto de PRODUÇÃO ${storageRef}`);
  const bucketEsperado = (env.B2C_HOMOLOG_STORAGE_BUCKET ?? "").trim();
  const bucket = (env.B2C_STORAGE_BUCKET ?? DEFAULT_STORAGE_BUCKET).trim();
  const bucketProblema = !bucketEsperado
    ? "B2C_HOMOLOG_STORAGE_BUCKET ausente"
    : bucket !== bucketEsperado
      ? `B2C_STORAGE_BUCKET="${bucket}" ≠ esperado "${bucketEsperado}"`
      : bucket === DEFAULT_STORAGE_BUCKET
        ? `"${bucket}" é o bucket padrão (de produção)`
        : marcadores.includes(bucket.toLowerCase())
          ? `"${bucket}" está entre os marcadores de produção`
          : "";
  add(!bucketProblema, "Bucket", bucketProblema || bucket);

  // Host público do app.
  const hostEsperado = (env.B2C_HOMOLOG_APP_HOST ?? "").trim().toLowerCase();
  const url = appUrl(env);
  const host = hostOf(url);
  const hostProblema = !hostEsperado
    ? "B2C_HOMOLOG_APP_HOST ausente"
    : !url
      ? "NEXT_PUBLIC_APP_URL ausente"
      : !/^https:\/\//.test(url)
        ? "NEXT_PUBLIC_APP_URL precisa ser HTTPS"
        : host !== hostEsperado
          ? `${host} ≠ esperado ${hostEsperado}`
          : "";
  add(!hostProblema, "Host da aplicação", hostProblema || host);
  add(
    marcadores.length > 0,
    "Marcadores de produção",
    marcadores.length ? `${marcadores.length} informado(s)` : "B2C_KNOWN_PRODUCTION_MARKERS ausente (host do app de produção, bucket de produção…)"
  );
  const tocados = [host, app?.host, mig?.host, hostOf(storageUrl)].filter(Boolean) as string[];
  const colisao = marcadores.filter((m) => tocados.some((h) => h === m || h.endsWith("." + m)));
  if (colisao.length) add(false, "Separação de produção", `host coincide com marcador de produção: ${colisao.join(", ")}`);

  return { ok: checks.every((c) => c.ok), checks };
}

/**
 * Ambiente efetivo. Homologação só com autorização explícita completa;
 * local só com todas as URLs locais no mesmo banco; o resto é produção.
 */
export function effectiveEnv(env: Env = process.env): AppEnv {
  // A extensão do Prisma pergunta isto a cada consulta: memoriza pelo
  // conteúdo das variáveis que decidem (mudou qualquer uma, recalcula).
  const chave = ENV_KEYS.map((k) => env[k] ?? "").join("\u0000");
  if (cache && cache.chave === chave) return cache.valor;
  const valor = calcularAmbiente(env);
  cache = { chave, valor };
  return valor;
}

const ENV_KEYS = [
  "APP_ENV", "NODE_ENV", "POSTGRES_PRISMA_URL", "POSTGRES_URL_NON_POOLING", "DATABASE_URL",
  "NEXT_PUBLIC_SUPABASE_URL", "B2C_STORAGE_BUCKET", "NEXT_PUBLIC_APP_URL", "APP_URL",
  "B2C_HOMOLOG_SUPABASE_PROJECT_REF", "B2C_HOMOLOG_APP_HOST", "B2C_HOMOLOG_STORAGE_BUCKET",
  "B2C_PRODUCTION_SUPABASE_PROJECT_REFS", "B2C_KNOWN_PRODUCTION_MARKERS",
];
let cache: { chave: string; valor: AppEnv } | null = null;

function calcularAmbiente(env: Env): AppEnv {
  const declarado = (env.APP_ENV ?? "").trim();
  if (declarado === "staging") return homologAuthorization(env).ok ? "staging" : "production";
  if (allLocalSameDatabase(env) && (declarado === "local" || (!declarado && env.NODE_ENV !== "production"))) return "local";
  return "production";
}

/** Pode criar registros sintéticos de teste? (nunca em produção) */
export function syntheticRecordsAllowed(env: Env = process.env): boolean {
  return effectiveEnv(env) !== "production";
}

/** Consultas/métricas incluem registros de teste? Produção: nunca. Homologação/local: só se pedido. */
export function showTestRecords(env: Env = process.env): boolean {
  return effectiveEnv(env) !== "production" && env.B2C_SHOW_TEST_RECORDS === "1";
}

/** Filtro padrão para Contract/Billing nas consultas de produção. */
export function realOnly(env: Env = process.env): { isTest?: false } {
  return showTestRecords(env) ? {} : { isTest: false };
}

// ---------------------------------------------------------------------------
// BANCOS DESCARTÁVEIS (Etapa 9B.1)
// ---------------------------------------------------------------------------

/** Bancos que NUNCA são descartáveis, mesmo listados (o de desenvolvimento). */
export const ALWAYS_PROTECTED_DATABASES = ["b2c_finance_dev"];

/**
 * Comandos que reescrevem schema ou apagam dados (db push, migrate dev/reset,
 * início limpo) só rodam em banco DESCARTÁVEL EXPLICITAMENTE autorizado.
 * Ser localhost não basta:
 *  · todas as URLs locais e no mesmo banco;
 *  · o banco listado em B2C_DISPOSABLE_DATABASES ("host:porta/banco", lista);
 *  · nunca um banco protegido (b2c_finance_dev + B2C_PROTECTED_DATABASES).
 */
export function disposableDatabase(env: Env = process.env): { ok: true; target: string } | { ok: false; reason: string } {
  const urls = databaseUrls(env);
  if (!urls.length) return { ok: false, reason: "nenhuma URL de banco configurada" };
  const ids = urls.map((x) => ({ ...x, id: dbIdentity(x.url) }));
  const remoto = ids.find((x) => !x.id || x.id.kind !== "local");
  if (remoto) return { ok: false, reason: `${remoto.key} não é banco local (${remoto.id ? remoto.id.host : "URL inválida"})` };
  const alvos = new Set(ids.map((x) => `${x.id!.host}:${x.id!.port}/${x.id!.database}`));
  if (alvos.size > 1) return { ok: false, reason: `as URLs apontam para bancos diferentes (${[...alvos].join(", ")})` };
  const alvo = [...alvos][0];
  const nome = alvo.split("/").pop()!.toLowerCase();
  const protegidos = [...ALWAYS_PROTECTED_DATABASES, ...lista(env.B2C_PROTECTED_DATABASES)];
  if (protegidos.includes(nome)) return { ok: false, reason: `${nome} é banco PROTEGIDO (desenvolvimento): nunca é descartável` };
  const autorizados = lista(env.B2C_DISPOSABLE_DATABASES).map((a) => a.replace(/^localhost:/, "127.0.0.1:"));
  if (!autorizados.includes(alvo.toLowerCase())) {
    return { ok: false, reason: `${alvo} não está em B2C_DISPOSABLE_DATABASES (autorização explícita por host:porta/banco)` };
  }
  return { ok: true, target: alvo };
}
