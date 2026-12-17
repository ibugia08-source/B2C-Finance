-- 04/11/2026 — Rascunho da preparação de contrato ("Dados e modelo").
-- Aditiva: só cria a tabela nova. Nenhuma tabela, coluna, gatilho ou dado existente muda.
-- Não é versão nem snapshot: salvar não gera versão, cliente, cobrança ou convite.
-- Escopo POR USUÁRIO (scopeKey inclui o usuário): ninguém assume o rascunho de outra pessoa.

-- CreateTable
CREATE TABLE "ContractPreparationDraft" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "scopeKey" TEXT NOT NULL,
    "caseId" TEXT,
    "templateId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "data" JSONB,
    "templateVersionId" TEXT,
    "templateVersion" INTEGER,
    "caseVersionNumber" INTEGER,
    "clientId" TEXT,
    "consumedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractPreparationDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContractPreparationDraft_ownerId_scopeKey_key" ON "ContractPreparationDraft"("ownerId", "scopeKey");

-- CreateIndex
CREATE INDEX "ContractPreparationDraft_caseId_idx" ON "ContractPreparationDraft"("caseId");

-- AddForeignKey (composta, como os snapshots do dossiê: o banco recusa rascunho com dono diferente do dossiê)
ALTER TABLE "ContractPreparationDraft" ADD CONSTRAINT "ContractPreparationDraft_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- F1.12 (como todas as tabelas de contratos): RLS ligado e ZERO policies. O app conecta como dono da tabela e não
-- é afetado; as roles públicas da API (anon/authenticated) não leem nem gravam rascunhos (dados da ficha = PII).
-- Nenhum GRANT é dado aqui.
ALTER TABLE "ContractPreparationDraft" ENABLE ROW LEVEL SECURITY;
