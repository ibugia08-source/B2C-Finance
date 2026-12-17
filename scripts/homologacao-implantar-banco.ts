/**
 * IMPLANTAÇÃO DELIBERADA DO BANCO DA HOMOLOGAÇÃO (Etapa 9B.1).
 *
 * Separa "mudar o banco" de "publicar código": o build da Vercel da
 * homologação roda com B2C_SKIP_DB_STEPS e NÃO toca o banco. Migrações e o
 * administrador inicial entram por aqui, numa sessão humana, contra o destino
 * conferido.
 *
 *   # 1) conferência (só leitura): identidade do destino, migrações, usuários
 *   npx tsx --env-file=<arquivo local da homologação> scripts/homologacao-implantar-banco.ts --projeto=<ref>
 *
 *   # 2) execução: migrate deploy → diff vazio → bootstrap create-only
 *   read -s ADMIN_PASSWORD && export ADMIN_PASSWORD     # só se ainda não houver administrador
 *   npx tsx --env-file=<arquivo> scripts/homologacao-implantar-banco.ts --projeto=<ref> --executar [--backup=<arquivo.dump>]
 *
 *   # 2b) só atualização de schema (banco que JÁ tem administrador): migrate deploy → diff vazio, SEM bootstrap
 *   npx tsx --env-file=<arquivo> scripts/homologacao-implantar-banco.ts --projeto=<ref> --executar --sem-bootstrap --backup=<arquivo.dump>
 *
 * Travas:
 *  · o pré-voo da fase base (estático) precisa passar — inclui a autorização
 *    explícita da homologação e a separação dos recursos de produção;
 *  · --projeto=<ref> digitado precisa ser o B2C_HOMOLOG_SUPABASE_PROJECT_REF;
 *  · banco que já tem migrações exige --backup=<arquivo> existente (pg_dump
 *    conferido, RUNBOOK §2). Banco vazio (primeira implantação) não exige;
 *  · nada de db push/reset: só `prisma migrate deploy` (aplica as pendentes);
 *  · o bootstrap é CREATE-ONLY: cria o administrador só se não houver nenhum
 *    ADMIN; não altera nem redefine usuário existente; recusa se o e-mail já
 *    pertence a outro usuário.
 */
import { spawnSync } from "child_process";
import { existsSync } from "fs";
import { conectividadeBase, formatar, preflightEstatico } from "./homologacao-preflight";
import { dbIdentity, homologAuthorization } from "../src/lib/env/environment";

type Env = Record<string, string | undefined>;

function sair(linhas: string[]): never {
  console.error("\n✖ Implantação do banco recusada\n");
  for (const l of linhas) console.error("  " + l);
  console.error("");
  process.exit(1);
}

/** Travas sem rede (testáveis). Devolve a lista de motivos de recusa. */
export function travas(env: Env, argv: string[]): string[] {
  const motivos: string[] = [];
  const ref = (env.B2C_HOMOLOG_SUPABASE_PROJECT_REF ?? "").trim().toLowerCase();
  const digitado = argv.find((a) => a.startsWith("--projeto="))?.slice(10).trim().toLowerCase() ?? "";
  if (!digitado) motivos.push("Informe --projeto=<ref do projeto Supabase de homologação> (digitado, para conferência).");
  else if (digitado !== ref) motivos.push(`--projeto=${digitado} não confere com B2C_HOMOLOG_SUPABASE_PROJECT_REF.`);
  const auth = homologAuthorization(env);
  if (!auth.ok) motivos.push("Destino não é a homologação autorizada:", ...auth.checks.filter((c) => !c.ok).map((c) => `  · ${c.item}: ${c.detail}`));
  const falhas = preflightEstatico(env, ["base"]).filter((l) => l.fase === "base" && l.resultado === "FALHA");
  const outras = falhas.filter((l) => !auth.checks.some((c) => c.item === l.item));
  if (outras.length) motivos.push("Pré-voo da fase base com falhas:", ...outras.map((l) => `  · ${l.item}: ${l.detalhe}`));
  const backup = argv.find((a) => a.startsWith("--backup="))?.slice(9);
  if (backup && !existsSync(backup)) motivos.push(`--backup=${backup}: arquivo não encontrado.`);
  return motivos;
}

/** Etapas de `--executar`, na ordem. `--sem-bootstrap` deixa só as migrações e a conferência do diff. */
export function etapas(argv: string[]): ("migrate-status" | "migrate-deploy" | "diff" | "bootstrap")[] {
  const base = ["migrate-status", "migrate-deploy", "diff"] as const;
  return argv.includes("--sem-bootstrap") ? [...base] : [...base, "bootstrap"];
}

function rodar(bin: string, args: string[], env: Env): { status: number; saida: string } {
  console.log(`\n$ ${bin} ${args.map((a) => (/^postgres/.test(a) ? "<url de migração>" : a)).join(" ")}`);
  const r = spawnSync("npx", ["--no-install", bin, ...args], { env: env as NodeJS.ProcessEnv, encoding: "utf8" });
  const saida = `${r.stdout ?? ""}${r.stderr ?? ""}`.replace(/\/\/[^@\s]*@/g, "//***@");
  console.log(saida.trim());
  return { status: r.status ?? 1, saida };
}

async function main() {
  const env = process.env as Env;
  const argv = process.argv.slice(2);
  const executar = argv.includes("--executar");
  const motivos = travas(env, argv);
  if (motivos.length) sair(motivos);

  const mig = dbIdentity(env.POSTGRES_URL_NON_POOLING!)!;
  const app = dbIdentity(env.POSTGRES_PRISMA_URL!)!;
  console.log("\nDestino conferido (sem senhas):");
  for (const [nome, i] of [["aplicação", app], ["migração", mig]] as const) {
    if (i.kind === "supabase") console.log(`  ${nome}: projeto ${i.ref} · ${i.mode} · ${i.host}:${i.port}/${i.database}`);
  }
  if (existsSync(".env")) console.log("\n⚠ Há um .env nesta pasta (o Prisma lê variáveis que faltarem). Prefira o worktree limpo da homologação.");

  // Conferência só leitura.
  const con = await conectividadeBase(env);
  console.log(formatar(con, ["base"]).texto.replace(/\n✔.*|\n✖.*/s, ""));
  if (con.some((l) => l.resultado === "FALHA" && !/^App$/.test(l.item))) sair(["Conectividade da fase base falhou (acima)."]);
  const temMigracoes = con.some((l) => /^Migrações/.test(l.item) && !/banco vazio/.test(l.detalhe));
  const backup = argv.find((a) => a.startsWith("--backup="))?.slice(9);
  if (temMigracoes && !backup) sair(["O banco já tem migrações aplicadas: faça e confira o backup (RUNBOOK §2) e passe --backup=<arquivo>."]);

  if (!executar) {
    console.log("\nConferência concluída. Nada foi alterado. Para aplicar, repita com --executar.");
    return;
  }

  // Todas as URLs explícitas: nem o Prisma nem o bootstrap completam nada a partir de um .env local.
  const filho: Env = {
    PATH: env.PATH,
    HOME: env.HOME,
    APP_ENV: "staging",
    B2C_NO_DOTENV: "1",
    POSTGRES_PRISMA_URL: env.POSTGRES_PRISMA_URL,
    POSTGRES_URL_NON_POOLING: env.POSTGRES_URL_NON_POOLING,
    DATABASE_URL: env.POSTGRES_URL_NON_POOLING,
  };
  for (const k of Object.keys(env)) if (/^(B2C_|NEXT_PUBLIC_|ADMIN_)/.test(k)) filho[k] = env[k];

  if (rodar("prisma", ["migrate", "status"], filho).status > 1) sair(["prisma migrate status falhou."]);
  if (rodar("prisma", ["migrate", "deploy"], filho).status !== 0) sair(["prisma migrate deploy falhou: NÃO repita às cegas; confira _prisma_migrations e o RUNBOOK §5."]);
  const diff = rodar("prisma", ["migrate", "diff", "--from-url", env.POSTGRES_URL_NON_POOLING!, "--to-schema-datamodel", "prisma/schema.prisma", "--script"], filho);
  if (!/empty migration/i.test(diff.saida)) sair(["O banco não ficou igual ao schema.prisma (diff acima). Não publique o código; investigue."]);
  if (!etapas(argv).includes("bootstrap")) {
    console.log("\n✔ Migrações aplicadas e diff vazio. Bootstrap NÃO executado (--sem-bootstrap). Próximo: publicar o código com B2C_SKIP_DB_STEPS (GUIA §4).");
    return;
  }
  if (rodar("tsx", ["prisma/bootstrap.ts"], filho).status !== 0) sair(["Bootstrap falhou (acima). Migrações já aplicadas continuam; corrija e rode só o bootstrap de novo (é create-only)."]);
  console.log("\n✔ Banco da homologação pronto. Próximo: publicar o código com B2C_SKIP_DB_STEPS (GUIA §4).");
}

if ((process.argv[1] ?? "").endsWith("homologacao-implantar-banco.ts")) void main();
