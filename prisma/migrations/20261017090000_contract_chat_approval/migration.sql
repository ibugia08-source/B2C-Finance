-- Chat, versões e aprovação humana — Etapa 6 (15/10/2026).
-- docs/contracts/ETAPA-6-CHAT-APROVACAO.md
-- ADITIVA: 3 enums, 3 tabelas novas e colunas opcionais em ContractSource,
-- ContractReviewRun, ContractDocumentVersion e ContractAutomationTask (todas
-- das Etapas 1–5, ainda não publicadas). Sem backfill.
-- Gerada com `prisma migrate diff` contra o banco de testes local; o drift
-- preexistente (User/ClientStatusHistory) foi REMOVIDO, como nas etapas anteriores.

-- CreateEnum
CREATE TYPE "ContractMessageRole" AS ENUM ('USER', 'ASSISTANT');

-- CreateEnum
CREATE TYPE "ContractMessageState" AS ENUM ('PENDING', 'STREAMING', 'COMPLETED', 'INTERRUPTED', 'QUEUED', 'PROCESSING', 'NEEDS_INPUT', 'PROPOSED', 'APPLIED', 'CONFLICT', 'FAILED', 'STALE');

-- CreateEnum
CREATE TYPE "ContractApprovalState" AS ENUM ('ACTIVE', 'REVOKED');

-- AlterTable
ALTER TABLE "ContractAutomationTask" ADD COLUMN     "estimatedCostMicros" INTEGER;

-- AlterTable
ALTER TABLE "ContractDocumentVersion" ADD COLUMN     "textOverrides" JSONB;

-- AlterTable
ALTER TABLE "ContractReviewRun" ADD COLUMN     "reviewFingerprint" TEXT;

-- AlterTable
ALTER TABLE "ContractSource" ADD COLUMN     "replacedById" TEXT,
ADD COLUMN     "supersededAt" TIMESTAMPTZ(3),
ADD COLUMN     "supersededReason" TEXT;

-- CreateTable
CREATE TABLE "ContractConversation" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractConversation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractMessage" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "conversationId" TEXT NOT NULL,
    "clientMessageId" TEXT,
    "role" "ContractMessageRole" NOT NULL,
    "authorId" TEXT,
    "authorLabel" TEXT,
    "content" TEXT NOT NULL DEFAULT '',
    "intent" TEXT,
    "baseVersionId" TEXT,
    "state" "ContractMessageState" NOT NULL,
    "replyToId" TEXT,
    "taskId" TEXT,
    "changeSetIds" JSONB NOT NULL DEFAULT '[]',
    "resultVersionId" TEXT,
    "questions" JSONB NOT NULL DEFAULT '[]',
    "details" JSONB,
    "provider" TEXT,
    "model" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "costMicros" INTEGER,
    "estimatedCostMicros" INTEGER,
    "latencyMs" INTEGER,
    "failureCode" TEXT,
    "streamStartedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractApproval" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "state" "ContractApprovalState" NOT NULL DEFAULT 'ACTIVE',
    "pdfSha256" TEXT NOT NULL,
    "docxSha256" TEXT NOT NULL,
    "termsSnapshotHash" TEXT NOT NULL,
    "partiesSnapshotHash" TEXT NOT NULL,
    "sourcesHash" TEXT NOT NULL,
    "reviewFingerprint" TEXT NOT NULL,
    "reviewRunIds" JSONB NOT NULL,
    "acceptedFindings" JSONB NOT NULL DEFAULT '[]',
    "partialCoverageAck" JSONB NOT NULL DEFAULT '[]',
    "note" TEXT,
    "approvedById" TEXT NOT NULL,
    "approvedByLabel" TEXT NOT NULL,
    "approvedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,
    "revokedByLabel" TEXT,

    CONSTRAINT "ContractApproval_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractConversation_ownerId_idx" ON "ContractConversation"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractConversation_caseId_key" ON "ContractConversation"("caseId");

-- CreateIndex
CREATE INDEX "ContractMessage_caseId_createdAt_idx" ON "ContractMessage"("caseId", "createdAt");

-- CreateIndex
CREATE INDEX "ContractMessage_taskId_idx" ON "ContractMessage"("taskId");

-- CreateIndex
CREATE INDEX "ContractMessage_ownerId_idx" ON "ContractMessage"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractMessage_conversationId_clientMessageId_key" ON "ContractMessage"("conversationId", "clientMessageId");

-- CreateIndex
CREATE INDEX "ContractApproval_caseId_state_idx" ON "ContractApproval"("caseId", "state");

-- CreateIndex
CREATE INDEX "ContractApproval_versionId_idx" ON "ContractApproval"("versionId");

-- CreateIndex
CREATE INDEX "ContractApproval_ownerId_idx" ON "ContractApproval"("ownerId");

-- AddForeignKey
ALTER TABLE "ContractConversation" ADD CONSTRAINT "ContractConversation_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractMessage" ADD CONSTRAINT "ContractMessage_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractMessage" ADD CONSTRAINT "ContractMessage_conversationId_fkey" FOREIGN KEY ("conversationId") REFERENCES "ContractConversation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractApproval" ADD CONSTRAINT "ContractApproval_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractApproval" ADD CONSTRAINT "ContractApproval_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- Invariantes ---------------------------------------------------------------

-- Origens novas de versão (Etapa 6): edição pedida no chat, proposta aplicada, restauração.
ALTER TABLE "ContractDocumentVersion" DROP CONSTRAINT "ContractDocumentVersion_origin_check";
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_origin_check"
  CHECK ("origin" IN ('GENERATED', 'EXTERNAL_EDIT', 'CHAT_EDIT', 'PROPOSAL', 'RESTORE'));

-- Uma aprovação vigente por dossiê.
CREATE UNIQUE INDEX "ContractApproval_one_active_per_case" ON "ContractApproval"("caseId") WHERE "state" = 'ACTIVE';

ALTER TABLE "ContractMessage" ADD CONSTRAINT "ContractMessage_user_idempotency_check"
  CHECK ("role" <> 'USER' OR "clientMessageId" IS NOT NULL);

-- Aprovação: só da versão vigente, com o PDF e o DOCX exatos registrados nela;
-- depois de gravada só pode ser revogada (com motivo).
CREATE OR REPLACE FUNCTION b2c_contract_approval_guard() RETURNS trigger AS $$
DECLARE v RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    SELECT "status", "pdfHash", "docxHash", "caseId" INTO v FROM "ContractDocumentVersion" WHERE "id" = NEW."versionId";
    IF v IS NULL OR v."caseId" <> NEW."caseId" THEN
      RAISE EXCEPTION 'Aprovação de versão de outro dossiê' USING ERRCODE = 'check_violation';
    END IF;
    IF v."status" = 'SUPERSEDED' THEN
      RAISE EXCEPTION 'Versão substituída não pode ser aprovada' USING ERRCODE = 'check_violation';
    END IF;
    IF v."pdfHash" IS NULL OR v."pdfHash" <> NEW."pdfSha256" OR v."docxHash" <> NEW."docxSha256" THEN
      RAISE EXCEPTION 'Aprovação não confere com o PDF/DOCX registrados na versão' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."state" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'Aprovação nasce vigente' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD."state" = 'REVOKED' THEN
    RAISE EXCEPTION 'Aprovação revogada não volta a valer' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" <> 'REVOKED' OR NEW."revokedAt" IS NULL OR NEW."revokedReason" IS NULL THEN
    RAISE EXCEPTION 'Aprovação só pode ser revogada, com data e motivo' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."ownerId", NEW."caseId", NEW."versionId", NEW."pdfSha256", NEW."docxSha256", NEW."termsSnapshotHash",
      NEW."partiesSnapshotHash", NEW."sourcesHash", NEW."reviewFingerprint", NEW."reviewRunIds", NEW."acceptedFindings",
      NEW."partialCoverageAck", NEW."note", NEW."approvedById", NEW."approvedByLabel", NEW."approvedAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."versionId", OLD."pdfSha256", OLD."docxSha256", OLD."termsSnapshotHash",
      OLD."partiesSnapshotHash", OLD."sourcesHash", OLD."reviewFingerprint", OLD."reviewRunIds", OLD."acceptedFindings",
      OLD."partialCoverageAck", OLD."note", OLD."approvedById", OLD."approvedByLabel", OLD."approvedAt") THEN
    RAISE EXCEPTION 'Conteúdo da aprovação é imutável' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractApproval_guard" BEFORE INSERT OR UPDATE ON "ContractApproval"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_approval_guard();

-- Fonte: conteúdo imutável; substituir = nova fonte + marca na antiga (uma vez).
CREATE OR REPLACE FUNCTION b2c_contract_source_guard() RETURNS trigger AS $$
BEGIN
  IF (NEW."ownerId", NEW."caseId", NEW."type", NEW."label", NEW."externalRef", NEW."versionLabel", NEW."contentHash",
      NEW."storagePath", NEW."payload", NEW."extractedText", NEW."receivedAt", NEW."createdById", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."type", OLD."label", OLD."externalRef", OLD."versionLabel", OLD."contentHash",
      OLD."storagePath", OLD."payload", OLD."extractedText", OLD."receivedAt", OLD."createdById", OLD."createdAt") THEN
    RAISE EXCEPTION 'Conteúdo de fonte é imutável: registre uma nova fonte' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."supersededAt" IS NOT NULL AND (NEW."supersededAt", NEW."replacedById", NEW."supersededReason") IS DISTINCT FROM (OLD."supersededAt", OLD."replacedById", OLD."supersededReason") THEN
    RAISE EXCEPTION 'Fonte já substituída' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSource_guard" BEFORE UPDATE ON "ContractSource"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_source_guard();

-- Versão de documento: as edições de texto (textOverrides) também são conteúdo imutável.
CREATE OR REPLACE FUNCTION b2c_contract_version_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'SIGNED' THEN
    RAISE EXCEPTION 'Versão assinada é imutável' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" = 'SUPERSEDED' AND NEW."status" <> 'SUPERSEDED' THEN
    RAISE EXCEPTION 'Versão substituída não volta a valer' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."caseId", NEW."ownerId", NEW."versionNumber", NEW."termsId", NEW."clientPartyId",
      NEW."templateFileHash", NEW."filledVariables", NEW."docxPath", NEW."docxHash",
      NEW."previousVersionId", NEW."authorId", NEW."reason", NEW."createdAt",
      NEW."templateVersionId", NEW."clausePlan", NEW."generationFindings", NEW."origin", NEW."textOverrides")
     IS DISTINCT FROM
     (OLD."caseId", OLD."ownerId", OLD."versionNumber", OLD."termsId", OLD."clientPartyId",
      OLD."templateFileHash", OLD."filledVariables", OLD."docxPath", OLD."docxHash",
      OLD."previousVersionId", OLD."authorId", OLD."reason", OLD."createdAt",
      OLD."templateVersionId", OLD."clausePlan", OLD."generationFindings", OLD."origin", OLD."textOverrides") THEN
    RAISE EXCEPTION 'Conteúdo de versão é imutável: crie a próxima versão'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."pdfHash" IS NOT NULL AND (NEW."pdfHash", NEW."pdfPath", NEW."renderer") IS DISTINCT FROM (OLD."pdfHash", OLD."pdfPath", OLD."renderer") THEN
    RAISE EXCEPTION 'PDF de versão já registrado não pode ser trocado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE "ContractConversation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractMessage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractApproval" ENABLE ROW LEVEL SECURITY;
