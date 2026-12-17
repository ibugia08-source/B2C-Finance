// Entrada exclusiva do projeto Vercel de homologação; não executa migrações.
import { readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
const latest = readdirSync(new URL('../prisma/migrations/', import.meta.url))
  .filter(name => /^\d{14}_/.test(name)).sort().at(-1);
const expectedProject = 'prj_zl2SU4OrsNrAlxbw81f06PGZmWl6';
if (process.env.APP_ENV !== 'staging' || !latest || process.env.B2C_SKIP_DB_STEPS !== latest ||
    (process.env.VERCEL_PROJECT_ID && process.env.VERCEL_PROJECT_ID !== expectedProject) ||
    (process.env.VERCEL_GIT_COMMIT_REF && process.env.VERCEL_GIT_COMMIT_REF !== 'feat/contratos-etapa-1-dominio')) {
  console.error('Build bloqueado: confira ambiente, projeto, branch e migração já aplicada. Nenhum passo de banco executado.');
  process.exit(1);
}
for (const args of [['run', 'lint:tokens'], ['run', 'n8n:check'], ['run', 'build:ci']]) {
  const result = spawnSync('npm', args, { stdio: 'inherit', env: process.env });
  if (result.status !== 0) process.exit(result.status || 1);
}
