-- Reestruturação 2026-12 · Fase 1 · M2 (Folha).
-- ADITIVA: tabela nova de histórico de salário, vínculo opcional da despesa
-- com a folha (sem FK, para nunca cascatear) e PayrollItem.updatedAt NULL.
-- Nenhum dado existente muda; o histórico inicial é um backfill à parte,
-- que só roda com autorização.
CREATE TABLE IF NOT EXISTS "EmployeeSalaryHistory" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "baseSalary" DECIMAL(14,2) NOT NULL,
    "validFrom" DATE NOT NULL,
    "reason" TEXT,
    "createdBy" TEXT,
    "ownerId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "EmployeeSalaryHistory_pkey" PRIMARY KEY ("id")
);

-- Toda tabela nasce com RLS ligado e ZERO policies (F1.12): bloqueia a API
-- pública do Supabase; o app conecta como dono e não é afetado.
ALTER TABLE "EmployeeSalaryHistory" ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS "EmployeeSalaryHistory_employeeId_validFrom_idx" ON "EmployeeSalaryHistory"("employeeId", "validFrom");
CREATE INDEX IF NOT EXISTS "EmployeeSalaryHistory_ownerId_idx" ON "EmployeeSalaryHistory"("ownerId");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'EmployeeSalaryHistory_employeeId_fkey'
  ) THEN
    ALTER TABLE "EmployeeSalaryHistory"
      ADD CONSTRAINT "EmployeeSalaryHistory_employeeId_fkey"
      FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
  END IF;
END $$;

ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "payrollId" TEXT;
CREATE INDEX IF NOT EXISTS "Transaction_payrollId_idx" ON "Transaction"("payrollId");

ALTER TABLE "PayrollItem" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMPTZ(3);
