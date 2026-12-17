import { readdirSync, readFileSync, statSync } from "fs";
import path from "path";
import { describe, expect, it } from "vitest";

/**
 * Guarda de migrations aditivas (Reestruturação 2026-12 · F11 · regra zero
 * perda de dados).
 *
 * Toda migration POSTERIOR a 20260929100000 (a última em produção quando a
 * reestruturação começou) só pode ACRESCENTAR: tabela nova, coluna nova NULL
 * ou com default, índice. Este teste falha se a SQL contiver qualquer
 * operação que apague, renomeie ou endureça dado existente.
 *
 * Se um dia for preciso uma exceção, ela tem de ser discutida e aprovada —
 * não se resolve afrouxando este teste.
 */

const CORTE = "20260929100000";
const DIR = path.resolve(__dirname, "..", "prisma", "migrations");

/** Remove comentários (`-- ...` e `/* ... *\/`) para não acusar texto explicativo. */
function semComentarios(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

/**
 * Devolve a lista de violações encontradas na SQL. Função pura, exportável
 * para ser testada com exemplos sintéticos logo abaixo.
 */
export function violacoesDestrutivas(sqlBruta: string): string[] {
  const sql = semComentarios(sqlBruta).replace(/\s+/g, " ");
  const v: string[] = [];
  const regras: Array<[RegExp, string]> = [
    [/\bDROP\b/i, "DROP"],
    [/\bTRUNCATE\b/i, "TRUNCATE"],
    [/\bDELETE\s+FROM\b/i, "DELETE FROM"],
    [/\bRENAME\b/i, "RENAME"],
    [/\bALTER\s+COLUMN\s+"?[\w]+"?\s+(SET\s+DATA\s+)?TYPE\b/i, "ALTER COLUMN ... TYPE"],
  ];
  for (const [re, nome] of regras) if (re.test(sql)) v.push(nome);

  // SET NOT NULL só é aceito se a MESMA migration dá default à coluna.
  const setNotNull = /ALTER\s+COLUMN\s+"?(\w+)"?\s+SET\s+NOT\s+NULL/gi;
  for (const m of sql.matchAll(setNotNull)) {
    const col = m[1];
    const temDefault = new RegExp(
      `ALTER\\s+COLUMN\\s+"?${col}"?\\s+SET\\s+DEFAULT\\b`,
      "i"
    ).test(sql);
    if (!temDefault) v.push(`SET NOT NULL sem default (${col})`);
  }

  // Coluna nova NOT NULL sem DEFAULT falha em tabela com linhas (ou exigiria
  // preencher dado inventado). Tabela nova (CREATE TABLE) pode ter NOT NULL.
  const addColumn = /ADD\s+COLUMN\s+(IF\s+NOT\s+EXISTS\s+)?"?(\w+)"?([^,;]*)/gi;
  for (const m of sql.matchAll(addColumn)) {
    const def = m[3];
    if (/\bNOT\s+NULL\b/i.test(def) && !/\bDEFAULT\b/i.test(def)) {
      v.push(`ADD COLUMN NOT NULL sem default (${m[2]})`);
    }
  }
  return v;
}

function migrationsPosteriores(): string[] {
  return readdirSync(DIR)
    .filter((d) => statSync(path.join(DIR, d)).isDirectory())
    .filter((d) => d.slice(0, 14) > CORTE)
    .sort();
}

/**
 * EXCEÇÃO DISCUTIDA (merge com a produção, 17/12/2026): estas migrations do
 * módulo de contratos JÁ ESTÃO APLICADAS em produção e não podem ser
 * alteradas. Cada uma faz `DROP CONSTRAINT "X_check"` seguido, na mesma
 * migration, de `ADD CONSTRAINT "X_check" CHECK (...)` com a lista AMPLIADA —
 * troca de CHECK, sem perda de dado. Só esse padrão exato é ignorado, e só
 * nelas; qualquer outro DROP (inclusive nelas) continua reprovando.
 */
const RECRIA_CHECK_JA_EM_PRODUCAO = new Set([
  "20261017090000_contract_chat_approval",
  "20261018090000_contract_clicksign_send",
  "20261019090000_contract_clicksign_complements",
  "20261029043000_contract_clicksign_production_provider",
]);

function semTrocaDeCheck(sqlBruta: string): string {
  const sql = semComentarios(sqlBruta).replace(/\s+/g, " ");
  return sql.replace(
    /ALTER TABLE ("\w+") DROP CONSTRAINT ("\w+_check");\s*ALTER TABLE \1 ADD CONSTRAINT \2 CHECK\b/gi,
    "ALTER TABLE $1 ADD CONSTRAINT $2 CHECK"
  );
}

describe("guarda de migrations aditivas", () => {
  it("detecta operações destrutivas em SQL sintética", () => {
    expect(violacoesDestrutivas('DROP TABLE "X";')).toContain("DROP");
    expect(violacoesDestrutivas('ALTER TABLE "X" DROP COLUMN "y";')).toContain("DROP");
    expect(violacoesDestrutivas('TRUNCATE "X";')).toContain("TRUNCATE");
    expect(violacoesDestrutivas('DELETE FROM "X" WHERE 1=1;')).toContain("DELETE FROM");
    expect(violacoesDestrutivas('ALTER TABLE "X" RENAME COLUMN "a" TO "b";')).toContain("RENAME");
    expect(violacoesDestrutivas('ALTER TABLE "X" ALTER COLUMN "a" TYPE TEXT;')).toContain(
      "ALTER COLUMN ... TYPE"
    );
    expect(
      violacoesDestrutivas('ALTER TABLE "X" ALTER COLUMN "a" SET DATA TYPE INTEGER;')
    ).toContain("ALTER COLUMN ... TYPE");
    expect(violacoesDestrutivas('ALTER TABLE "X" ALTER COLUMN "a" SET NOT NULL;')).toEqual([
      "SET NOT NULL sem default (a)",
    ]);
    expect(violacoesDestrutivas('ALTER TABLE "X" ADD COLUMN "a" TEXT NOT NULL;')).toEqual([
      "ADD COLUMN NOT NULL sem default (a)",
    ]);
  });

  it("aceita SQL aditiva (coluna NULL, default, tabela nova, índice, comentário)", () => {
    const ok = `
      -- comentário que fala de DROP e DELETE FROM não conta
      ALTER TABLE "X" ADD COLUMN IF NOT EXISTS "a" TIMESTAMPTZ(3);
      ALTER TABLE "X" ADD COLUMN "b" BOOLEAN NOT NULL DEFAULT false;
      CREATE TABLE IF NOT EXISTS "Y" ("id" TEXT NOT NULL, CONSTRAINT "Y_pkey" PRIMARY KEY ("id"));
      CREATE INDEX IF NOT EXISTS "X_a_idx" ON "X"("a");
      ALTER TABLE "X" ALTER COLUMN "c" SET DEFAULT 0;
      ALTER TABLE "X" ALTER COLUMN "c" SET NOT NULL;
    `;
    expect(violacoesDestrutivas(ok)).toEqual([]);
  });

  it("exceção de troca de CHECK: só o par DROP+ADD do MESMO constraint é ignorado", () => {
    expect(violacoesDestrutivas(semTrocaDeCheck('ALTER TABLE "X" DROP CONSTRAINT "X_a_check"; ALTER TABLE "X" ADD CONSTRAINT "X_a_check" CHECK ("a" IN (1,2));'))).toEqual([]);
    expect(violacoesDestrutivas(semTrocaDeCheck('ALTER TABLE "X" DROP CONSTRAINT "X_a_check";'))).toContain("DROP");
    expect(violacoesDestrutivas(semTrocaDeCheck('ALTER TABLE "X" DROP CONSTRAINT "X_a_check"; ALTER TABLE "X" ADD CONSTRAINT "X_b_check" CHECK (true);'))).toContain("DROP");
    expect(violacoesDestrutivas(semTrocaDeCheck('ALTER TABLE "X" DROP COLUMN "a";'))).toContain("DROP");
  });

  it("nenhuma migration posterior a 20260929100000 é destrutiva", () => {
    const pastas = migrationsPosteriores();
    const problemas: string[] = [];
    for (const pasta of pastas) {
      const arquivo = path.join(DIR, pasta, "migration.sql");
      let sql = readFileSync(arquivo, "utf8");
      if (RECRIA_CHECK_JA_EM_PRODUCAO.has(pasta)) sql = semTrocaDeCheck(sql);
      const v = violacoesDestrutivas(sql);
      if (v.length) problemas.push(`${pasta}: ${v.join(", ")}`);
    }
    expect(problemas).toEqual([]);
  });

  it("as migrations da reestruturação existem e entram na varredura", () => {
    const pastas = migrationsPosteriores();
    expect(pastas).toContain("20261215100000_despesa_pagamento_fornecedor");
    expect(pastas).toContain("20261215110000_folha_reajuste_vinculo");
  });
});
