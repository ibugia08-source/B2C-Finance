/**
 * PORTA PARA COMANDOS PRISMA QUE REESCREVEM O SCHEMA (Etapas 9A/9B.1).
 *
 *   npm run db:push        → tsx scripts/db-descartavel.ts db push
 *   npm run prisma:migrate → tsx scripts/db-descartavel.ts migrate dev
 *
 * `prisma db push`, `migrate dev` e `migrate reset` aplicam diferenças sem
 * histórico ou propõem RESET do banco. Só rodam em banco DESCARTÁVEL
 * explicitamente autorizado (src/lib/env/environment.ts, disposableDatabase):
 *  · todas as URLs locais e no mesmo banco — ser localhost NÃO basta;
 *  · o banco listado em B2C_DISPOSABLE_DATABASES="127.0.0.1:<porta>/<banco>";
 *  · nunca o de desenvolvimento (b2c_finance_dev) nem B2C_PROTECTED_DATABASES.
 *
 * O banco de desenvolvimento recebe migrações só por `prisma migrate deploy`.
 * Para CRIAR uma migração nova: rode `migrate dev --create-only` contra um banco
 * descartável e aplique no dev com `npm run db:migrate:deploy`.
 * Homologação e produção: só pelo procedimento de implantação (RUNBOOK §1).
 *
 * Incidente que motivou a regra: docs/contracts/INCIDENTE-2026-10-16-DB-PUSH-DEV.md.
 */
import { spawnSync } from "child_process";
import { existsSync, readFileSync } from "fs";
import { disposableDatabase } from "../src/lib/env/environment";

const PERMITIDOS = ["db push", "migrate dev", "migrate reset"];

/** O Prisma carrega o .env por conta própria: a guarda precisa ver as MESMAS variáveis. */
export function envDoPrisma(env: NodeJS.ProcessEnv, arquivo = ".env"): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = { ...env };
  if (existsSync(arquivo)) {
    for (const linha of readFileSync(arquivo, "utf8").split(/\r?\n/)) {
      const m = /^\s*(POSTGRES_PRISMA_URL|POSTGRES_URL_NON_POOLING|DATABASE_URL|B2C_DISPOSABLE_DATABASES|B2C_PROTECTED_DATABASES)\s*=\s*"?([^"\n]*)"?\s*$/.exec(linha);
      if (m && !out[m[1]]) out[m[1]] = m[2];
    }
  }
  return out;
}

// --verificar: só confere o destino e sai (não chama o Prisma). Usado nos testes.
const verificar = process.argv.includes("--verificar");
const args = process.argv.slice(2).filter((a) => a !== "--verificar");
const comando = args.slice(0, 2).join(" ");
if (!PERMITIDOS.includes(comando)) {
  console.error(`\n✖ Recusado: "prisma ${args.join(" ")}" não passa por esta porta (permitidos: ${PERMITIDOS.join(", ")}).\n`);
  process.exit(1);
}
const env = envDoPrisma(process.env);
const d = disposableDatabase(env);
if (!d.ok) {
  console.error(`\n✖ Recusado: "prisma ${args.join(" ")}" só roda em banco DESCARTÁVEL explicitamente autorizado.`);
  console.error(`  Motivo: ${d.reason}.`);
  console.error("  Ser localhost não basta. Autorize um banco local descartável com");
  console.error("  B2C_DISPOSABLE_DATABASES=127.0.0.1:<porta>/<banco> (nunca o de desenvolvimento).");
  console.error("  Desenvolvimento: npm run db:migrate:deploy. Homologação/produção: RUNBOOK-CONTRATOS.md §1.\n");
  process.exit(1);
}
console.log(`· banco descartável autorizado: ${d.target}`);
if (verificar) process.exit(0);
const r = spawnSync("npx", ["--no-install", "prisma", ...args], { stdio: "inherit", env: env as NodeJS.ProcessEnv });
process.exit(r.status ?? 1);
