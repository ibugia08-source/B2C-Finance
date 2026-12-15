import { hojeCivil } from "@/lib/civil-date";

/**
 * BACKFILL B1 — histórico de salário inicial (plano §8.2).
 *
 * Para cada colaborador SEM NENHUMA linha em EmployeeSalaryHistory: insere
 * uma linha com o `baseSalary` atual, `validFrom = startedAt ?? createdAt`
 * (dia civil) e `reason = "Valor no momento da migração"`. Não inventa
 * histórico passado e nunca altera linha existente — rodar duas vezes dá o
 * mesmo resultado (quem já tem linha é pulado).
 *
 * `db` deve ser um cliente SEM escopo de dono (PrismaClient puro do script,
 * ou o prisma da app dentro de runWithoutScope): a linha recebe o ownerId do
 * próprio colaborador.
 */

export const MOTIVO_B1 = "Valor no momento da migração";

type Db = {
  employee: { findMany: (a: any) => Promise<any[]> };
  employeeSalaryHistory: {
    findMany: (a: any) => Promise<{ employeeId: string }[]>;
    createMany: (a: any) => Promise<{ count: number }>;
  };
};

export type PlanoB1 = {
  colaboradores: number;
  jaTemHistorico: number;
  aInserir: { employeeId: string; nome: string; baseSalary: number; validFrom: Date; ownerId: string | null }[];
  inseridas: number;
};

/** Dia civil da vigência inicial: startedAt (data civil, partes UTC) ou o dia da Bahia de createdAt. */
function vigenciaInicial(e: { startedAt: Date | null; createdAt: Date }): Date {
  if (e.startedAt) {
    return new Date(Date.UTC(e.startedAt.getUTCFullYear(), e.startedAt.getUTCMonth(), e.startedAt.getUTCDate()));
  }
  return hojeCivil(e.createdAt);
}

export async function backfillSalarioInicial(
  db: Db,
  opcoes: { aplicar?: boolean; ownerId?: string } = {}
): Promise<PlanoB1> {
  const whereDono = opcoes.ownerId ? { ownerId: opcoes.ownerId } : {};
  const colaboradores = await db.employee.findMany({
    where: whereDono,
    select: { id: true, name: true, baseSalary: true, startedAt: true, createdAt: true, ownerId: true },
    orderBy: { createdAt: "asc" },
  });
  const comLinha = new Set(
    (
      await db.employeeSalaryHistory.findMany({
        where: { employeeId: { in: colaboradores.map((c) => c.id) } },
        select: { employeeId: true },
        distinct: ["employeeId"],
      })
    ).map((h) => h.employeeId)
  );
  const aInserir = colaboradores
    .filter((c) => !comLinha.has(c.id))
    .map((c) => ({
      employeeId: c.id as string,
      nome: c.name as string,
      baseSalary: Number(c.baseSalary),
      validFrom: vigenciaInicial(c),
      ownerId: (c.ownerId ?? null) as string | null,
    }));

  let inseridas = 0;
  if (opcoes.aplicar) {
    // Uma linha por colaborador, conferindo de novo que ele continua sem
    // histórico (outra execução/um reajuste pode ter gravado no meio).
    for (const l of aInserir) {
      const ja = await db.employeeSalaryHistory.findMany({
        where: { employeeId: l.employeeId },
        select: { employeeId: true },
        take: 1,
      });
      if (ja.length > 0) continue;
      const r = await db.employeeSalaryHistory.createMany({
        data: [{
          employeeId: l.employeeId,
          baseSalary: l.baseSalary,
          validFrom: l.validFrom,
          reason: MOTIVO_B1,
          createdBy: "backfill B1",
          ownerId: l.ownerId,
        }],
      });
      inseridas += r.count;
    }
  }
  return { colaboradores: colaboradores.length, jaTemHistorico: comLinha.size, aInserir, inseridas };
}
