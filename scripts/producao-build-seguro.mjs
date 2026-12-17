// Entrada preparada para o projeto de produção. Não é selecionada pelo vercel.json da homologação.
import { spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { ultimaMigration } from "./vercel-build.mjs";

export function productionBuildPlan(env, latest) {
  if (env.APP_ENV !== "production" || env.VERCEL_ENV !== "production" || env.VERCEL_GIT_COMMIT_REF !== "main") throw Error("Build recusado: ambiente de produção e branch main precisam estar explícitos.");
  if (!/^prj_[A-Za-z0-9]+$/.test(env.B2C_PRODUCTION_VERCEL_PROJECT_ID ?? "") || env.B2C_PRODUCTION_VERCEL_PROJECT_ID === "prj_zl2SU4OrsNrAlxbw81f06PGZmWl6" || env.VERCEL_PROJECT_ID !== env.B2C_PRODUCTION_VERCEL_PROJECT_ID) throw Error("Build recusado: projeto de produção não conferido ou corresponde à homologação.");
  const urls = [env.NEXT_PUBLIC_APP_URL, env.APP_URL].filter(Boolean);
  if (!urls.length || urls.some((s) => !/^https:\/\/finance\.b2cgestao\.com\.br\/?$/.test(s))) throw Error("Build recusado: domínio de produção não confere.");
  if (!latest || env.B2C_SKIP_DB_STEPS !== latest) throw Error("Build recusado: conferir as migrações aplicadas antes de publicar somente código. Nenhuma migração ou bootstrap será executado.");
  return [["run", "lint:tokens"], ["run", "n8n:check"], ["run", "build:ci"]];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    for (const args of productionBuildPlan(process.env, ultimaMigration())) {
      const r = spawnSync("npm", args, { stdio: "inherit", env: process.env });
      if (r.status !== 0) process.exit(r.status || 1);
    }
  } catch (e) { console.error(e.message); process.exit(1); }
}
