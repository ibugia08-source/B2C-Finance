/**
 * Configuração SINTÉTICA de homologação autorizada (9B.1) para os testes.
 * Identificadores opacos — nenhum contém "homolog"/"staging" — porque o
 * ambiente é reconhecido pela configuração explícita, não pelo nome.
 */
export const HOMOLOG_REF = "qwertyuiopasdfghjklz";
export const PRODUCAO_REF = "zxcvbnmlkjhgfdsapoiu";

export const HOMOLOG_ENV: Record<string, string> = {
  APP_ENV: "staging",
  NODE_ENV: "production",
  POSTGRES_PRISMA_URL: `postgres://postgres.${HOMOLOG_REF}:senha-sintetica@aws-0-sa-east-1.pooler.supabase.com:6543/postgres?pgbouncer=true`,
  POSTGRES_URL_NON_POOLING: `postgres://postgres:senha-sintetica@db.${HOMOLOG_REF}.supabase.co:5432/postgres`,
  NEXT_PUBLIC_SUPABASE_URL: `https://${HOMOLOG_REF}.supabase.co`,
  B2C_STORAGE_BUCKET: "contratos-privados",
  B2C_HOMOLOG_STORAGE_BUCKET: "contratos-privados",
  NEXT_PUBLIC_APP_URL: "https://b2c-x7k2.vercel.app",
  B2C_HOMOLOG_APP_HOST: "b2c-x7k2.vercel.app",
  B2C_HOMOLOG_SUPABASE_PROJECT_REF: HOMOLOG_REF,
  B2C_PRODUCTION_SUPABASE_PROJECT_REFS: PRODUCAO_REF,
  B2C_KNOWN_PRODUCTION_MARKERS: "finance.b2cgestao.com.br,b2c-finance-files",
};
