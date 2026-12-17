-- Fila, API e auditoria da automação de contratos — Etapa 2 (15/10/2026).
-- ADITIVA: 6 enums e 5 tabelas novas. Nenhuma tabela existente muda.
-- Gerada com `prisma migrate diff` contra o banco de testes local e revisada:
-- o mesmo drift preexistente da Etapa 1 (DROP INDEX em User e DROP DEFAULT
-- em ClientStatusHistory) foi REMOVIDO — não pertence a esta mudança.

-- CreateEnum
CREATE TYPE "ContractAutomationChannel" AS ENUM ('AI', 'OPERATION');

-- CreateEnum
CREATE TYPE "ContractAutomationTaskState" AS ENUM ('PENDING', 'LEASED', 'WAITING_EXTERNAL', 'RETRY_SCHEDULED', 'COMPLETED', 'NEEDS_RECONCILIATION', 'NEEDS_ATTENTION', 'STALE', 'CANCELED');

-- CreateEnum
CREATE TYPE "ContractAutomationFailureClass" AS ENUM ('TRANSIENT', 'PERMANENT', 'AUTH', 'DATA', 'SCHEMA', 'AMBIGUOUS', 'NOT_IMPLEMENTED', 'APPROVAL_REQUIRED');

-- CreateEnum
CREATE TYPE "ContractProviderOperationState" AS ENUM ('NEW', 'IN_FLIGHT', 'SUCCEEDED', 'UNKNOWN', 'FAILED');

-- CreateEnum
CREATE TYPE "ContractIntegrationEventState" AS ENUM ('RECEIVED', 'PROCESSED', 'IGNORED', 'FAILED');

-- CreateEnum
CREATE TYPE "ContractOutboxState" AS ENUM ('PENDING', 'DISPATCHED', 'FAILED');

-- CreateEnum
-- CreateTable
CREATE TABLE "ContractAutomationTask" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "channel" "ContractAutomationChannel" NOT NULL,
    "kind" TEXT NOT NULL,
    "caseId" TEXT,
    "versionId" TEXT,
    "businessKey" TEXT NOT NULL,
    "state" "ContractAutomationTaskState" NOT NULL DEFAULT 'PENDING',
    "attempt" INTEGER NOT NULL DEFAULT 0,
    "maxAttempts" INTEGER NOT NULL DEFAULT 3,
    "availableAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "leaseTokenHash" TEXT,
    "leaseExpiresAt" TIMESTAMPTZ(3),
    "leaseVersion" INTEGER NOT NULL DEFAULT 0,
    "claimId" TEXT,
    "contextHash" TEXT,
    "promptVersion" TEXT,
    "model" TEXT,
    "responseId" TEXT,
    "usage" JSONB,
    "result" JSONB,
    "externalRef" TEXT,
    "failureClass" "ContractAutomationFailureClass",
    "failureCode" TEXT,
    "lastErrorAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractAutomationTask_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractAutomationClaim" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "claimKey" TEXT NOT NULL,
    "channel" "ContractAutomationChannel" NOT NULL,
    "executionId" TEXT NOT NULL,
    "taskId" TEXT,
    "leaseVersion" INTEGER,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractAutomationClaim_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractProviderOperation" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "taskId" TEXT NOT NULL,
    "operationType" TEXT NOT NULL,
    "businessKey" TEXT NOT NULL,
    "requestHash" TEXT NOT NULL,
    "state" "ContractProviderOperationState" NOT NULL DEFAULT 'NEW',
    "externalId" TEXT,
    "checkpoint" JSONB,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractProviderOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractIntegrationInbox" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "externalEventId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "taskId" TEXT,
    "payloadHash" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "state" "ContractIntegrationEventState" NOT NULL DEFAULT 'RECEIVED',
    "errorCode" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "processedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ContractIntegrationInbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractIntegrationOutbox" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "eventType" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT,
    "dedupeKey" TEXT NOT NULL,
    "payload" JSONB NOT NULL,
    "state" "ContractOutboxState" NOT NULL DEFAULT 'PENDING',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "dispatchedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ContractIntegrationOutbox_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractAutomationTask_ownerId_channel_state_availableAt_idx" ON "ContractAutomationTask"("ownerId", "channel", "state", "availableAt");

-- CreateIndex
CREATE INDEX "ContractAutomationTask_state_leaseExpiresAt_idx" ON "ContractAutomationTask"("state", "leaseExpiresAt");

-- CreateIndex
CREATE INDEX "ContractAutomationTask_caseId_idx" ON "ContractAutomationTask"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractAutomationTask_ownerId_kind_businessKey_key" ON "ContractAutomationTask"("ownerId", "kind", "businessKey");

-- CreateIndex
CREATE INDEX "ContractAutomationClaim_taskId_idx" ON "ContractAutomationClaim"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractAutomationClaim_ownerId_claimKey_key" ON "ContractAutomationClaim"("ownerId", "claimKey");

-- CreateIndex
CREATE INDEX "ContractProviderOperation_taskId_idx" ON "ContractProviderOperation"("taskId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractProviderOperation_ownerId_operationType_businessKey_key" ON "ContractProviderOperation"("ownerId", "operationType", "businessKey");

-- CreateIndex
CREATE INDEX "ContractIntegrationInbox_ownerId_state_idx" ON "ContractIntegrationInbox"("ownerId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ContractIntegrationInbox_provider_environment_externalEvent_key" ON "ContractIntegrationInbox"("provider", "environment", "externalEventId");

-- CreateIndex
CREATE INDEX "ContractIntegrationOutbox_ownerId_state_createdAt_idx" ON "ContractIntegrationOutbox"("ownerId", "state", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ContractIntegrationOutbox_ownerId_dedupeKey_key" ON "ContractIntegrationOutbox"("ownerId", "dedupeKey");

-- AddForeignKey
ALTER TABLE "ContractAutomationTask" ADD CONSTRAINT "ContractAutomationTask_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractAutomationTask" ADD CONSTRAINT "ContractAutomationTask_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractProviderOperation" ADD CONSTRAINT "ContractProviderOperation_taskId_fkey" FOREIGN KEY ("taskId") REFERENCES "ContractAutomationTask"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ===================================================================
-- Invariantes no banco
-- ===================================================================

ALTER TABLE "ContractAutomationTask" ADD CONSTRAINT "ContractAutomationTask_tentativas"
  CHECK ("attempt" >= 0 AND "maxAttempts" BETWEEN 1 AND 10 AND "leaseVersion" >= 0);
-- Lease coerente: LEASED tem prazo e hash; fora de LEASED não há hash.
ALTER TABLE "ContractAutomationTask" ADD CONSTRAINT "ContractAutomationTask_lease_coerente"
  CHECK (("state" = 'LEASED') = ("leaseTokenHash" IS NOT NULL AND "leaseExpiresAt" IS NOT NULL));
-- Catálogo fechado de canais × tipos (mesmo catálogo do código e dos workflows).
ALTER TABLE "ContractAutomationTask" ADD CONSTRAINT "ContractAutomationTask_kind_catalogo"
  CHECK (
    ("channel" = 'AI' AND "kind" IN ('extractor','drafter','commercial_reviewer','risk_reviewer','editor','final_reviewer'))
    OR ("channel" = 'OPERATION' AND "kind" IN ('forms_sync_page','drive_ensure_folder','document_render_submit',
      'document_render_collect','drive_archive_artifact','clicksign_create_envelope','clicksign_add_document',
      'clicksign_add_signer','clicksign_add_requirement','clicksign_activate','clicksign_notify',
      'clicksign_process_event','clicksign_collect_artifacts','finance_link_schedule','legal_research'))
  );
-- Uma tarefa ligada a uma versão pertence ao mesmo dossiê dessa versão (o app confere; o
-- dono é garantido pela FK composta com o dossiê).

ALTER TABLE "ContractProviderOperation" ADD CONSTRAINT "ContractProviderOperation_tentativas"
  CHECK ("attempts" >= 0);

-- RLS ligado (F1.12), zero policies.
ALTER TABLE "ContractAutomationTask" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractAutomationClaim" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractProviderOperation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractIntegrationInbox" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractIntegrationOutbox" ENABLE ROW LEVEL SECURITY;
