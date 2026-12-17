// A mesma fonte suporta os dois projetos conhecidos, sem fallback para build com migrações.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { cargaDemoPermitida } from "./vercel-build.mjs";

export const DEPLOY_PROJECTS = Object.freeze({
  staging: "prj_zl2SU4OrsNrAlxbw81f06PGZmWl6",
  production: "prj_fFxUnTYhBGE3fvpsd87c2ChVmbRP",
});

export function deploymentBuildScript(env) {
  if (env.CONTRACT_FINANCE_INTEGRATION_ENABLED === "true" || env.CONTRACT_DRIVE_ARCHIVE_ENABLED === "true") {
    throw Error("Build recusado: integração financeira contratual e novo arquivamento no Drive estão fora desta entrega.");
  }
  // Preview de DEMONSTRAÇÃO (dez/2026): só com banco fictício Neon, VERCEL_ENV=preview,
  // ref diferente de main e liberação explícita da reestruturação. Nunca casa com
  // os projetos de homologação/produção acima nem com Supabase.
  if (
    env.B2C_PERMITIR_BUILD_REESTRUTURACAO === "sim" &&
    env.VERCEL_PROJECT_ID !== DEPLOY_PROJECTS.production &&
    env.VERCEL_PROJECT_ID !== DEPLOY_PROJECTS.staging &&
    cargaDemoPermitida(env)
  ) return "scripts/vercel-build.mjs";
  if (env.APP_ENV === "staging" && env.VERCEL_PROJECT_ID === DEPLOY_PROJECTS.staging) return "scripts/homologacao-build-seguro.mjs";
  if (env.APP_ENV === "production" && env.VERCEL_PROJECT_ID === DEPLOY_PROJECTS.production) return "scripts/producao-build-seguro.mjs";
  throw Error("Build recusado: ambiente e projeto não correspondem aos destinos autorizados. Nenhum passo de banco executado.");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = spawnSync(process.execPath, [deploymentBuildScript(process.env)], { stdio: "inherit", env: process.env });
    process.exit(result.status ?? 1);
  } catch (error) { console.error(error.message); process.exit(1); }
}
