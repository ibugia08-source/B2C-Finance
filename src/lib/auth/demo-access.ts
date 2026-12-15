/**
 * MODO DE ACESSO DEMO — entra como o primeiro ADMIN, sem senha, para um
 * preview com banco FICTÍCIO.
 *
 * Fonte ÚNICA da decisão, lida só no servidor (rota /demo, página de login,
 * layout). Nunca confiar em flag vinda do cliente.
 *
 * Liga SOMENTE se TODAS forem verdadeiras:
 *  - B2C_DEMO_ACESSO === "sim" (exatamente);
 *  - POSTGRES_PRISMA_URL aponta para 127.0.0.1 ou localhost;
 *  - APP_ENV !== "production";
 *  - VERCEL_ENV !== "production";
 *  - VERCEL_GIT_COMMIT_REF !== "main";
 *  - e não é (NODE_ENV=production + VERCEL definido + VERCEL_ENV ≠ "preview").
 *
 * NODE_ENV=production sozinho NÃO bloqueia: o preview local roda com
 * `next start`. B2C_DEMO_ACESSO nunca pode existir em produção (checklist
 * de deploy em docs/CHANGELOG-REESTRUTURACAO.md).
 */

export type EnvDemo = Record<string, string | undefined>;

const HOSTS_LOCAIS = new Set(["127.0.0.1", "localhost"]);

/** Host do banco é local? URL inválida ou ausente = não (fail-closed). */
export function bancoEhLocal(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return HOSTS_LOCAIS.has(new URL(url).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Banco FICTÍCIO hospedado, aceito só no preview da Vercel do projeto de
 * demonstração (b2c-finance-preview): exige B2C_BANCO_FICTICIO=sim,
 * VERCEL_ENV=preview e host Neon (*.neon.tech). A produção usa Supabase e
 * nunca define essas variáveis.
 */
export function bancoFicticioDePreview(env: EnvDemo = process.env): boolean {
  if (env.B2C_BANCO_FICTICIO !== "sim") return false;
  if (env.VERCEL_ENV !== "preview") return false;
  try {
    return new URL(env.POSTGRES_PRISMA_URL ?? "").hostname.toLowerCase().endsWith(".neon.tech");
  } catch {
    return false;
  }
}

export function demoAcessoHabilitado(env: EnvDemo = process.env): boolean {
  if (env.B2C_DEMO_ACESSO !== "sim") return false;
  if (!bancoEhLocal(env.POSTGRES_PRISMA_URL) && !bancoFicticioDePreview(env)) return false;
  if (env.APP_ENV === "production") return false;
  if (env.VERCEL_ENV === "production") return false;
  if (env.VERCEL_GIT_COMMIT_REF === "main") return false;
  if (env.NODE_ENV === "production" && env.VERCEL && env.VERCEL_ENV !== "preview") return false;
  return true;
}
