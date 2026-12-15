/**
 * BACKFILL B1 — histórico de salário inicial (plano de reestruturação §8.2).
 *
 * Para cada colaborador SEM NENHUMA linha em EmployeeSalaryHistory, insere
 * uma linha com o salário atual do cadastro, vigência = início do
 * colaborador (ou data do cadastro) e motivo "Valor no momento da migração".
 * Idempotente: quem já tem linha é pulado; nada existente é alterado.
 *
 * Uso:
 *   npx tsx scripts/backfill-salario-inicial.ts            (simulação — padrão; só mostra contagens)
 *   APP_ENV=local ALLOW_DESTRUCTIVE=true npx tsx scripts/backfill-salario-inicial.ts --aplicar
 *
 * --aplicar passa pela guarda de ambiente (scripts/guard.ts): só local/
 * staging. Rodar em PRODUÇÃO é decisão do Israel e exige mudança de código
 * revisada (allowProduction) — não é variável de ambiente.
 */
import { loadEnv } from "./env";
import { assertDestructiveAllowed } from "./guard";
loadEnv();

async function main() {
  const aplicar = process.argv.includes("--aplicar");
  if (aplicar) {
    assertDestructiveAllowed({
      script: "scripts/backfill-salario-inicial.ts",
      allowEnvs: ["local", "staging"],
    });
  }
  console.log(aplicar ? "MODO: APLICAR\n" : "MODO: SIMULAÇÃO (use --aplicar para gravar)\n");

  const { prisma } = await import("@/lib/prisma");
  const { runWithoutScope } = await import("@/lib/auth/owner-scope");
  const { backfillSalarioInicial } = await import("@/lib/services/salary-history-backfill");

  const plano = await runWithoutScope(async () => backfillSalarioInicial(prisma as any, { aplicar }));

  console.log(`Colaboradores:            ${plano.colaboradores}`);
  console.log(`Já têm histórico (pular): ${plano.jaTemHistorico}`);
  console.log(`Sem histórico (inserir):  ${plano.aInserir.length}`);
  for (const l of plano.aInserir) {
    console.log(
      `   ${l.nome.padEnd(30)} R$ ${l.baseSalary.toFixed(2).padStart(10)}  a partir de ${l.validFrom.toISOString().slice(0, 10)}`
    );
  }
  if (aplicar) console.log(`\nLinhas inseridas: ${plano.inseridas}`);
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
