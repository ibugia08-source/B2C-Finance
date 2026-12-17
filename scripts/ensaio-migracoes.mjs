/**
 * ENSAIO DE MIGRAÇÕES (Etapa 9A) — só em bancos DESCARTÁVEIS da instância local.
 *
 *   node scripts/ensaio-migracoes.mjs
 *
 * 1. ZERO: cria b2c_ensaio_zero vazio, aplica TODAS as migrações e confere que
 *    o schema.prisma descreve exatamente o banco (diff vazio).
 * 2. LEGADO: cria b2c_ensaio_legado, aplica só as migrações ANTERIORES ao
 *    módulo de contratos (< 20261015120000), semeia dados legados sintéticos
 *    representativos (clientes, acordos MRR/TCV, cobranças paga/aberta/
 *    cancelada, pagamento, modelos com e sem dono, documento marcado
 *    "assinado"), aplica as migrações das Etapas 1–9A por cima e confere:
 *    backfill dos modelos, isTest=false nos legados, edição normal de
 *    cobrança legada continua funcionando, diff vazio.
 *
 * Recusa qualquer host que não seja 127.0.0.1:55432 e qualquer banco cujo
 * nome não comece com "b2c_ensaio_". Nunca toca dev/test/staging/produção.
 */
import { execFileSync } from "child_process";
import { createRequire } from "module";
import { cpSync, mkdtempSync, mkdirSync, readdirSync, copyFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

const HOST = "127.0.0.1", PORT = 55432, USER = "b2cdev", PASS = "b2cdev";
const url = (db) => `postgres://${USER}:${PASS}@${HOST}:${PORT}/${db}`;
const require = createRequire(new URL("../../.devdb/", import.meta.url).href + "x.js");
const { Client } = require("pg");
const ROOT = new URL("..", import.meta.url).pathname;
const CORTE = "20261015120000";

function guarda(db) {
  if (!/^b2c_ensaio_[a-z_]+$/.test(db)) throw new Error(`Recusado: ${db} não é banco de ensaio.`);
}
async function recriar(db) {
  guarda(db);
  const a = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: "postgres" });
  await a.connect();
  await a.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await a.query(`CREATE DATABASE ${db}`);
  await a.end();
  const c = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: db });
  await c.connect();
  for (const r of ["anon", "authenticated"]) {
    const x = await c.query("SELECT 1 FROM pg_roles WHERE rolname=$1", [r]);
    if (!x.rowCount) await c.query(`CREATE ROLE ${r} NOLOGIN`);
  }
  return c;
}
function prisma(args, db, schema = join(ROOT, "prisma/schema.prisma")) {
  guarda(db);
  return execFileSync("npx", ["--no-install", "prisma", ...args, "--schema", schema], {
    cwd: ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, POSTGRES_PRISMA_URL: url(db), POSTGRES_URL_NON_POOLING: url(db), DATABASE_URL: url(db) },
  });
}
function diffVazio(db) {
  const out = execFileSync("npx", ["--no-install", "prisma", "migrate", "diff", "--from-url", url(db), "--to-schema-datamodel", join(ROOT, "prisma/schema.prisma"), "--script"], { cwd: ROOT, encoding: "utf8" });
  return /empty migration/i.test(out) ? null : out;
}
const ok = (m) => console.log(`✔ ${m}`);
const erro = (m) => { console.error(`✖ ${m}`); process.exitCode = 1; };

// ---------------------------------------------------------------- 1. ZERO
{
  const c = await recriar("b2c_ensaio_zero");
  await c.end();
  const t0 = Date.now();
  prisma(["migrate", "deploy"], "b2c_ensaio_zero");
  ok(`zero: todas as migrações aplicadas (${Math.round((Date.now() - t0) / 1000)} s)`);
  const d = diffVazio("b2c_ensaio_zero");
  d ? erro(`zero: schema ≠ banco:\n${d}`) : ok("zero: schema.prisma descreve o banco (diff vazio)");
}

// -------------------------------------------------------------- 2. LEGADO
{
  const db = "b2c_ensaio_legado";
  let c = await recriar(db);
  await c.end();
  // Migrações anteriores ao módulo de contratos, num diretório temporário.
  const tmp = mkdtempSync(join(tmpdir(), "b2c-ensaio-"));
  mkdirSync(join(tmp, "migrations"));
  copyFileSync(join(ROOT, "prisma/schema.prisma"), join(tmp, "schema.prisma"));
  copyFileSync(join(ROOT, "prisma/migrations/migration_lock.toml"), join(tmp, "migrations/migration_lock.toml"));
  const antes = readdirSync(join(ROOT, "prisma/migrations")).filter((n) => n === "0_init" || (/^\d{14}_/.test(n) && n < CORTE));
  for (const n of antes) cpSync(join(ROOT, "prisma/migrations", n), join(tmp, "migrations", n), { recursive: true });
  prisma(["migrate", "deploy"], db, join(tmp, "schema.prisma"));
  rmSync(tmp, { recursive: true, force: true });
  ok(`legado: ${antes.length} migrações anteriores ao módulo aplicadas`);

  c = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: db });
  await c.connect();
  const q = (s, p = []) => c.query(s, p);
  await q(`INSERT INTO "User"(id,name,email,"passwordHash","updatedAt",role) VALUES ('u_legado','Dono','dono@ensaio.local','x',now(),'ADMIN')`);
  await q(`INSERT INTO "Client"(id,name,"updatedAt","ownerId",document) VALUES ('c1','Ótica Legado','now()','u_legado','11222333000181'),('c2','ÓTICA LEGADO LTDA',now(),'u_legado','11.222.333/0001-81')`.replace("'now()'", "now()"));
  await q(`INSERT INTO "Contract"(id,"clientId",title,type,"startDate","endDate","monthlyValue","totalValue","updatedAt","ownerId","autoRenew") VALUES
    ('k_mrr','c1','Acordo MRR antigo','MRR','2026-08-01','2026-10-31',1300,3900,now(),'u_legado',true),
    ('k_tcv','c2','Acordo TCV antigo','TCV','2026-09-01','2026-11-30',0,3000,now(),'u_legado',false)`);
  await q(`INSERT INTO "Billing"(id,"clientId","contractId",description,"competenceMonth","competenceYear",amount,"dueDate",status,"paidTotal","revenueType","updatedAt","ownerId") VALUES
    ('b_pago','c1','k_mrr','Mensalidade 08/2026',8,2026,1300,'2026-08-10','PAID',1300,'MRR',now(),'u_legado'),
    ('b_aberta','c1','k_mrr','Mensalidade 09/2026',9,2026,1300,'2026-09-10','PENDING',0,'MRR',now(),'u_legado'),
    ('b_cancel','c1','k_mrr','Mensalidade 10/2026',10,2026,1300,'2026-10-10','CANCELED',0,'MRR',now(),'u_legado'),
    ('b_tcv','c2','k_tcv','TCV',9,2026,3000,'2026-09-05','PENDING',0,'TCV',now(),'u_legado')`);
  await q(`INSERT INTO "Payment"(id,"billingId",amount,"paidAt") VALUES ('p1','b_pago',1300,'2026-08-09')`);
  await q(`INSERT INTO "ContractTemplate"(id,name,"originalFileName","filePath","mimeType","fileSize",variables,status,"fileHash","updatedAt","ownerId") VALUES
    ('t_ativo','Modelo ativo','a.docx','x/a.docx','docx',10,'[]','ACTIVE','h1',now(),'u_legado'),
    ('t_arq','Modelo arquivado','b.docx','x/b.docx','docx',10,'[]','ARCHIVED',NULL,now(),'u_legado'),
    ('t_semdono','Modelo sem dono','c.docx','x/c.docx','docx',10,'[]','ACTIVE','h3',now(),NULL)`);
  await q(`INSERT INTO "GeneratedContract"(id,name,"filledVariables","generatedFileName","generatedFilePath",status,"clientId","templateId","updatedAt","ownerId") VALUES
    ('g_ass','CONTRATO ÓTICA LEGADO assinado','{}','a.docx','x/a.docx','SIGNED','c1','t_ativo',now(),'u_legado'),
    ('g_ger','Minuta','{}','b.docx','x/b.docx','GENERATED','c2','t_ativo',now(),'u_legado')`);
  await c.end();
  ok("legado: dados sintéticos representativos semeados");

  const t0 = Date.now();
  const saida = prisma(["migrate", "deploy"], db);
  const aplicadas = (saida.match(/\d{14}_[a-z0-9_]+/g) ?? []).filter((n) => n >= CORTE);
  ok(`legado: ${new Set(aplicadas).size} migrações do módulo aplicadas sobre os dados (${Math.round((Date.now() - t0) / 1000)} s)`);

  c = new Client({ host: HOST, port: PORT, user: USER, password: PASS, database: db });
  await c.connect();
  const v = (await c.query(`SELECT "templateId", status FROM "ContractTemplateVersion" ORDER BY "templateId"`)).rows;
  JSON.stringify(v) === JSON.stringify([{ templateId: "t_arq", status: "ARCHIVED" }, { templateId: "t_ativo", status: "PUBLISHED" }])
    ? ok("legado: backfill dos modelos (ativo→PUBLISHED, arquivado→ARCHIVED; sem dono não recebe versão — registrado)")
    : erro(`legado: backfill inesperado ${JSON.stringify(v)}`);
  const testes = (await c.query(`SELECT (SELECT count(*) FROM "Billing" WHERE "isTest") + (SELECT count(*) FROM "Contract" WHERE "isTest") AS n`)).rows[0].n;
  Number(testes) === 0 ? ok("legado: nenhum registro legado marcado como teste") : erro("legado: registros legados marcados como teste");
  await c.query(`UPDATE "Billing" SET amount = 1350, "dueDate" = '2026-09-15' WHERE id = 'b_aberta'`);
  await c.query(`UPDATE "Billing" SET status = 'PAID', "paidTotal" = 3000 WHERE id = 'b_tcv'`);
  ok("legado: cobranças legadas (sem obrigação contratual) seguem editáveis pelos fluxos atuais");
  let bloqueou = false;
  try { await c.query(`UPDATE "Contract" SET "isTest" = true WHERE id = 'k_mrr'`); } catch { bloqueou = true; }
  bloqueou ? ok("legado: marca de teste imutável também nos legados") : erro("legado: isTest mudou");
  const st = (await c.query(`SELECT status FROM "GeneratedContract" WHERE id='g_ass'`)).rows[0].status;
  st === "SIGNED" ? ok("legado: status manual antigo preservado (declaração legada), sem envelope criado") : erro("legado: status alterado");
  await c.end();
  const d = diffVazio(db);
  d ? erro(`legado: schema ≠ banco:\n${d}`) : ok("legado: schema.prisma descreve o banco (diff vazio)");
}
console.log(process.exitCode ? "\n✖ Ensaio com falhas." : "\n✔ Ensaio concluído.");
