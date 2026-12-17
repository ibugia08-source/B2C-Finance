/**
 * PREPARO DO BANCO FICTÍCIO DO PREVIEW (antes do prisma migrate deploy).
 *
 * Só roda com cargaDemoPermitida(env) (B2C_DEMO_CARGA + B2C_BANCO_FICTICIO,
 * VERCEL_ENV=preview, banco Neon, ref ≠ main). Nunca em produção.
 * 1. Cria as roles do Supabase que a migration 20260724000000 espera
 *    (anon, authenticated, service_role — NOLOGIN), se faltarem.
 * 2. Migrations em estado FALHO neste banco fictício são marcadas como
 *    rolled-back para o migrate deploy reaplicar. Nenhum arquivo de
 *    migration é alterado.
 */
import { spawnSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { cargaDemoPermitida } from "./vercel-build.mjs";

const SQL_ROLES = ["anon", "authenticated", "service_role"]
  .map((r) => `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${r}') THEN CREATE ROLE ${r} NOLOGIN; END IF; END $$;`)
  .join("\n");

function prisma(args: string[], input?: string) {
  const r = spawnSync("npx", ["--no-install", "prisma", ...args], { stdio: [input ? "pipe" : "inherit", "inherit", "inherit"], input, env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
}

async function main() {
  if (!cargaDemoPermitida(process.env)) {
    console.log("· preparo demo: travas não satisfeitas, nada a fazer");
    return;
  }
  prisma(["db", "execute", "--stdin", "--schema", "prisma/schema.prisma"], SQL_ROLES);
  console.log("✓ preparo demo: roles anon/authenticated/service_role garantidas");

  const db = new PrismaClient();
  let falhas: { migration_name: string }[] = [];
  try {
    falhas = await db.$queryRawUnsafe(
      'SELECT migration_name FROM "_prisma_migrations" WHERE finished_at IS NULL AND rolled_back_at IS NULL'
    );
  } catch {
    falhas = []; // banco novo: a tabela ainda não existe
  } finally {
    await db.$disconnect();
  }
  for (const { migration_name } of falhas) {
    console.log("· preparo demo: marcando como rolled-back a migration falha " + migration_name);
    prisma(["migrate", "resolve", "--rolled-back", migration_name, "--schema", "prisma/schema.prisma"]);
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
