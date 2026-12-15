/**
 * CARGA DO BANCO FICTÍCIO DO PREVIEW (reestruturação dez/2026).
 *
 * Só roda no build do projeto Vercel de demonstração (b2c-finance-preview),
 * chamado por scripts/vercel-build.mjs quando cargaDemoPermitida(env) é true:
 * B2C_DEMO_CARGA=sim + B2C_BANCO_FICTICIO=sim + VERCEL_ENV=preview + banco Neon.
 * Importa demo-carga/carga.sql (dados FICTÍCIOS do banco local de dev; o
 * arquivo não vai para o git) SOMENTE se o banco estiver sem clientes.
 * Nunca apaga nada; se já houver dados, não faz nada.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
import { cargaDemoPermitida } from "./vercel-build.mjs";

async function main() {
  if (!cargaDemoPermitida(process.env)) {
    console.log("· carga demo: travas não satisfeitas, nada a fazer");
    return;
  }
  const arquivo = "demo-carga/carga.sql";
  if (!existsSync(arquivo)) {
    console.log("· carga demo: " + arquivo + " ausente, nada a fazer");
    return;
  }
  const prisma = new PrismaClient();
  const clientes = await prisma.client.count();
  await prisma.$disconnect();
  if (clientes > 0) {
    console.log("· carga demo: banco já tem " + clientes + " clientes, nada a fazer");
    return;
  }
  const r = spawnSync("npx", ["--no-install", "prisma", "db", "execute", "--file", arquivo, "--schema", "prisma/schema.prisma"], { stdio: "inherit", env: process.env });
  if (r.status !== 0) process.exit(r.status ?? 1);
  console.log("✓ carga demo aplicada");
}
main().catch((e) => { console.error(e); process.exit(1); });
