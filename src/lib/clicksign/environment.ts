import { databaseUrls, dbIdentity, effectiveEnv } from "@/lib/env/environment";

type Env = Record<string, string | undefined>;
export type ClicksignEnvironment = "sandbox" | "production";

/** Escolha do servidor; um plano vindo do navegador não escolhe a conta. */
export function signatureEnvironment(env: Env = process.env): ClicksignEnvironment {
  return env.APP_ENV === "production" ? "production" : "sandbox";
}

/** Identidade da instalação, também exigida ao acompanhar ou cancelar envios existentes. */
export function signatureInstallationBlockers(env: Env = process.env): string[] {
  const out: string[] = [];
  if (env.APP_ENV !== "production" || env.VERCEL_ENV !== "production") out.push("Envio real disponível apenas no ambiente de produção; homologação continua no sandbox.");
  const urls = [env.NEXT_PUBLIC_APP_URL, env.APP_URL].filter(Boolean);
  if (!urls.length || urls.some((s) => {
    try { const u = new URL(s!); return u.origin !== "https://finance.b2cgestao.com.br" || !["", "/"].includes(u.pathname) || !!(u.search || u.hash || u.username || u.password); }
    catch { return true; }
  })) out.push("O endereço público deve ser https://finance.b2cgestao.com.br.");
  const ref = env.B2C_PRODUCTION_SUPABASE_PROJECT_REF;
  const known = (env.B2C_PRODUCTION_SUPABASE_PROJECT_REFS ?? "").split(/[,;\s]+/).filter(Boolean);
  const dbs = databaseUrls(env);
  let destinationsMatch = false;
  try {
    const storage = new URL(env.NEXT_PUBLIC_SUPABASE_URL ?? "");
    destinationsMatch = !!ref && /^[a-z0-9]{20}$/.test(ref) && known.includes(ref) &&
      ref !== "njhgeytzbobirubzpaaa" && ref !== env.B2C_HOMOLOG_SUPABASE_PROJECT_REF &&
      dbs.some((d) => d.key === "POSTGRES_PRISMA_URL") && dbs.every((d) => {
        const id = dbIdentity(d.url); return id?.kind === "supabase" && id.ref === ref && id.database === "postgres";
      }) && storage.origin === `https://${ref}.supabase.co` && storage.pathname === "/" &&
      !storage.username && !storage.password && !storage.search && !storage.hash;
  } catch { /* Configuração ilegível bloqueia antes de transmitir a credencial. */ }
  if (!destinationsMatch) out.push("Banco e Storage precisam pertencer ao projeto de produção conferido, separado da homologação e incluído no inventário de produção.");
  return out;
}

/** Suspender novos envios não impede acompanhar e cancelar contratos já enviados. */
export function signatureProductionBlockers(env: Env = process.env): string[] {
  const out = signatureInstallationBlockers(env);
  if (env.CLICKSIGN_PRODUCTION_ENABLED !== "1") out.push("Envio real ainda não liberado pelo responsável (CLICKSIGN_PRODUCTION_ENABLED).");
  // O ensaio validou notificação separada. Não aceitar inferência de convite pela ativação em produção.
  if (env.CLICKSIGN_INITIAL_INVITE !== "notify") out.push("Convite inicial não verificado para produção: configure a notificação separada validada no sandbox.");
  return out;
}

export function signatureEnvironmentAllowed(value: string, env: Env = process.env): value is ClicksignEnvironment {
  if (value === "sandbox") return effectiveEnv(env) !== "production";
  return value === "production" && signatureProductionBlockers(env).length === 0;
}

export function signatureLifecycleAllowed(value: string, env: Env = process.env): value is ClicksignEnvironment {
  if (value === "sandbox") return effectiveEnv(env) !== "production";
  return value === "production" && signatureInstallationBlockers(env).length === 0;
}

/**
 * Preparar a URL do webhook e conectar a conta (token conferido por leitura) dependem só da
 * identidade da instalação. Liberar o envio real é outra decisão: novos envios e qualquer POST
 * continuam presos a `signatureEnvironmentAllowed`.
 */
export function signatureConnectionAllowed(value: string, env: Env = process.env): value is ClicksignEnvironment {
  return signatureLifecycleAllowed(value, env);
}
