-- Reestruturação 2026-12 · Fase 1 · M1 (Contas a Pagar).
-- ADITIVA: três colunas novas NULL (sem default) e um índice. Nenhum dado
-- existente muda: despesas já pagas ficam com paidAt NULL e são apenas
-- SINALIZADAS como "data de pagamento não informada" na tela.
ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "paidAt" TIMESTAMPTZ(3);
ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "paidAmount" DECIMAL(14,2);
ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "supplier" TEXT;

CREATE INDEX IF NOT EXISTS "Transaction_type_status_dueDate_idx" ON "Transaction"("type", "status", "dueDate");
