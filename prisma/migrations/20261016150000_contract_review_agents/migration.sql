-- Revisão determinística e agentes — Etapa 5 (15/10/2026).
-- docs/contracts/ETAPA-5-REVISAO-AGENTES.md
-- ADITIVA: 7 enums, 5 tabelas novas e 2 colunas opcionais em
-- ContractAutomationTask (Etapa 2, ainda não publicada). Sem backfill: nenhuma
-- revisão é fabricada para versões antigas.
-- Gerada com `prisma migrate diff` contra o banco de testes local; o drift
-- preexistente (User/ClientStatusHistory) foi REMOVIDO, como nas etapas anteriores.

-- CreateEnum
CREATE TYPE "ContractReviewRunKind" AS ENUM ('DETERMINISTIC', 'AGENT');

-- CreateEnum
CREATE TYPE "ContractReviewRunState" AS ENUM ('COMPLETED', 'REJECTED', 'FAILED', 'STALE');

-- CreateEnum
CREATE TYPE "ContractFindingSeverity" AS ENUM ('BLOCKER', 'WARNING', 'INFO');

-- CreateEnum
CREATE TYPE "ContractFindingType" AS ENUM ('VERIFIABLE_ERROR', 'SOURCE_DIVERGENCE', 'MISSING_INFORMATION', 'WORDING_SUGGESTION', 'LEGAL_RISK');

-- CreateEnum
CREATE TYPE "ContractFindingStatus" AS ENUM ('OPEN', 'CONFIRMED', 'WAIVED', 'DISMISSED', 'RESOLVED');

-- CreateEnum
CREATE TYPE "ContractChangeSetState" AS ENUM ('PROPOSED', 'APPLIED', 'REJECTED', 'STALE');

-- CreateEnum
CREATE TYPE "ContractLegalResearchState" AS ENUM ('PENDING', 'NOT_VERIFIED', 'PARTIALLY_VERIFIED', 'QUOTES_VERIFIED');

-- AlterTable
ALTER TABLE "ContractAutomationTask" ADD COLUMN     "contextIssuedAt" TIMESTAMPTZ(3),
ADD COLUMN     "input" JSONB;

-- CreateTable
CREATE TABLE "ContractReviewRun" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "kind" "ContractReviewRunKind" NOT NULL,
    "profile" TEXT NOT NULL,
    "taskId" TEXT,
    "state" "ContractReviewRunState" NOT NULL,
    "rulesVersion" TEXT,
    "promptVersion" TEXT,
    "schemaVersion" TEXT,
    "model" TEXT,
    "reasoningEffort" TEXT,
    "contextHash" TEXT,
    "inputHash" TEXT NOT NULL,
    "docxHash" TEXT,
    "pdfHash" TEXT,
    "coverage" TEXT NOT NULL DEFAULT 'FULL',
    "summary" TEXT,
    "limitations" JSONB NOT NULL DEFAULT '[]',
    "questions" JSONB NOT NULL DEFAULT '[]',
    "readyForHumanReview" BOOLEAN NOT NULL DEFAULT false,
    "failureCodes" JSONB NOT NULL DEFAULT '[]',
    "responseId" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "reasoningTokens" INTEGER,
    "cachedTokens" INTEGER,
    "costMicros" INTEGER,
    "latencyMs" INTEGER,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractReviewRun_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractReviewFinding" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "agent" TEXT,
    "code" TEXT NOT NULL,
    "severity" "ContractFindingSeverity" NOT NULL,
    "findingType" "ContractFindingType" NOT NULL,
    "category" TEXT NOT NULL,
    "target" TEXT NOT NULL,
    "clauseId" TEXT,
    "description" TEXT NOT NULL,
    "rationale" TEXT,
    "evidence" JSONB NOT NULL DEFAULT '[]',
    "impactB2C" TEXT,
    "impactClient" TEXT,
    "currentText" TEXT,
    "suggestedText" TEXT,
    "requiresHumanDecision" BOOLEAN NOT NULL DEFAULT true,
    "blocksHumanReview" BOOLEAN NOT NULL DEFAULT false,
    "waivable" BOOLEAN NOT NULL DEFAULT true,
    "fingerprint" TEXT NOT NULL,
    "status" "ContractFindingStatus" NOT NULL DEFAULT 'OPEN',
    "decisionNote" TEXT,
    "decidedById" TEXT,
    "decidedByLabel" TEXT,
    "decidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractReviewFinding_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractChangeSet" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "baseVersionId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "agent" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT NOT NULL,
    "operation" TEXT NOT NULL,
    "beforeValue" TEXT,
    "afterValue" TEXT,
    "reason" TEXT NOT NULL,
    "sourceIds" JSONB NOT NULL DEFAULT '[]',
    "materialImpact" TEXT NOT NULL,
    "applicable" BOOLEAN NOT NULL DEFAULT true,
    "notApplicableReason" TEXT,
    "state" "ContractChangeSetState" NOT NULL DEFAULT 'PROPOSED',
    "decisionNote" TEXT,
    "decidedById" TEXT,
    "decidedByLabel" TEXT,
    "decidedAt" TIMESTAMPTZ(3),
    "appliedVersionId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractChangeSet_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractLegalResearch" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "findingId" TEXT,
    "taskId" TEXT,
    "question" TEXT NOT NULL,
    "state" "ContractLegalResearchState" NOT NULL DEFAULT 'PENDING',
    "provider" TEXT,
    "model" TEXT,
    "limitation" TEXT,
    "inputTokens" INTEGER,
    "outputTokens" INTEGER,
    "costMicros" INTEGER,
    "requestedById" TEXT,
    "requestedByLabel" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),

    CONSTRAINT "ContractLegalResearch_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractLegalEvidence" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "researchId" TEXT NOT NULL,
    "url" TEXT NOT NULL,
    "host" TEXT NOT NULL,
    "authority" TEXT NOT NULL,
    "retrievedAt" TIMESTAMPTZ(3) NOT NULL,
    "statement" TEXT NOT NULL,
    "quote" TEXT NOT NULL,
    "quoteFound" BOOLEAN NOT NULL DEFAULT false,
    "fetchStatus" TEXT NOT NULL,
    "contentSha256" TEXT,
    "supportDecision" TEXT,
    "supportDecidedById" TEXT,
    "supportDecidedByLabel" TEXT,
    "supportDecidedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractLegalEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractReviewRun_taskId_idx" ON "ContractReviewRun"("taskId");

-- CreateIndex
CREATE INDEX "ContractReviewRun_versionId_kind_createdAt_idx" ON "ContractReviewRun"("versionId", "kind", "createdAt");

-- CreateIndex
CREATE INDEX "ContractReviewRun_caseId_idx" ON "ContractReviewRun"("caseId");

-- CreateIndex
CREATE INDEX "ContractReviewRun_ownerId_idx" ON "ContractReviewRun"("ownerId");

-- CreateIndex
CREATE INDEX "ContractReviewFinding_versionId_status_idx" ON "ContractReviewFinding"("versionId", "status");

-- CreateIndex
CREATE INDEX "ContractReviewFinding_runId_idx" ON "ContractReviewFinding"("runId");

-- CreateIndex
CREATE INDEX "ContractReviewFinding_ownerId_idx" ON "ContractReviewFinding"("ownerId");

-- CreateIndex
CREATE INDEX "ContractChangeSet_baseVersionId_state_idx" ON "ContractChangeSet"("baseVersionId", "state");

-- CreateIndex
CREATE INDEX "ContractChangeSet_ownerId_idx" ON "ContractChangeSet"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractLegalResearch_taskId_key" ON "ContractLegalResearch"("taskId");

-- CreateIndex
CREATE INDEX "ContractLegalResearch_caseId_idx" ON "ContractLegalResearch"("caseId");

-- CreateIndex
CREATE INDEX "ContractLegalResearch_ownerId_idx" ON "ContractLegalResearch"("ownerId");

-- CreateIndex
CREATE INDEX "ContractLegalEvidence_researchId_idx" ON "ContractLegalEvidence"("researchId");

-- CreateIndex
CREATE INDEX "ContractLegalEvidence_ownerId_idx" ON "ContractLegalEvidence"("ownerId");

-- AddForeignKey
ALTER TABLE "ContractReviewRun" ADD CONSTRAINT "ContractReviewRun_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractReviewRun" ADD CONSTRAINT "ContractReviewRun_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ContractReviewRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractChangeSet" ADD CONSTRAINT "ContractChangeSet_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractChangeSet" ADD CONSTRAINT "ContractChangeSet_baseVersionId_fkey" FOREIGN KEY ("baseVersionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractChangeSet" ADD CONSTRAINT "ContractChangeSet_runId_fkey" FOREIGN KEY ("runId") REFERENCES "ContractReviewRun"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractLegalResearch" ADD CONSTRAINT "ContractLegalResearch_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractLegalResearch" ADD CONSTRAINT "ContractLegalResearch_findingId_fkey" FOREIGN KEY ("findingId") REFERENCES "ContractReviewFinding"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractLegalEvidence" ADD CONSTRAINT "ContractLegalEvidence_researchId_fkey" FOREIGN KEY ("researchId") REFERENCES "ContractLegalResearch"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Invariantes ---------------------------------------------------------------

-- Só a regra determinística pode impedir a revisão humana; agente nunca.
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_block_origin_check"
  CHECK (NOT "blocksHumanReview" OR "origin" = 'DETERMINISTIC');
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_origin_check"
  CHECK ("origin" IN ('DETERMINISTIC', 'AGENT'));
-- Achado não dispensável não pode ser mantido/descartado por decisão.
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_waive_check"
  CHECK ("waivable" OR "status" NOT IN ('WAIVED', 'DISMISSED'));
-- Decisão humana registra quem e quando.
ALTER TABLE "ContractReviewFinding" ADD CONSTRAINT "ContractReviewFinding_decision_check"
  CHECK ("status" IN ('OPEN', 'RESOLVED') OR ("decidedByLabel" IS NOT NULL AND "decidedAt" IS NOT NULL));
ALTER TABLE "ContractChangeSet" ADD CONSTRAINT "ContractChangeSet_decision_check"
  CHECK ("state" IN ('PROPOSED', 'STALE') OR ("decidedByLabel" IS NOT NULL AND "decidedAt" IS NOT NULL));
ALTER TABLE "ContractChangeSet" ADD CONSTRAINT "ContractChangeSet_applied_check"
  CHECK (("state" = 'APPLIED') = ("appliedVersionId" IS NOT NULL));
ALTER TABLE "ContractLegalEvidence" ADD CONSTRAINT "ContractLegalEvidence_support_check"
  CHECK ("supportDecision" IS NULL OR ("supportDecision" IN ('SUPPORTS', 'DOES_NOT_SUPPORT') AND "supportDecidedByLabel" IS NOT NULL));

-- Execução de revisão é registro histórico: não muda depois de gravada.
CREATE OR REPLACE FUNCTION "contract_review_run_immutable"() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Execução de revisão é imutável: rode uma nova' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractReviewRun_immutable" BEFORE UPDATE ON "ContractReviewRun"
  FOR EACH ROW EXECUTE FUNCTION "contract_review_run_immutable"();

-- Conteúdo do achado e da proposta é do agente/regra; a pessoa só decide.
CREATE OR REPLACE FUNCTION "contract_finding_content_guard"() RETURNS trigger AS $$
BEGIN
  IF (NEW."ownerId", NEW."caseId", NEW."versionId", NEW."runId", NEW."origin", NEW."agent", NEW."code",
      NEW."severity", NEW."findingType", NEW."category", NEW."target", NEW."clauseId", NEW."description",
      NEW."rationale", NEW."evidence", NEW."impactB2C", NEW."impactClient", NEW."currentText",
      NEW."suggestedText", NEW."blocksHumanReview", NEW."waivable", NEW."fingerprint", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."versionId", OLD."runId", OLD."origin", OLD."agent", OLD."code",
      OLD."severity", OLD."findingType", OLD."category", OLD."target", OLD."clauseId", OLD."description",
      OLD."rationale", OLD."evidence", OLD."impactB2C", OLD."impactClient", OLD."currentText",
      OLD."suggestedText", OLD."blocksHumanReview", OLD."waivable", OLD."fingerprint", OLD."createdAt") THEN
    RAISE EXCEPTION 'Conteúdo do achado é imutável: só a decisão pode mudar' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractReviewFinding_content_guard" BEFORE UPDATE ON "ContractReviewFinding"
  FOR EACH ROW EXECUTE FUNCTION "contract_finding_content_guard"();

CREATE OR REPLACE FUNCTION "contract_change_set_content_guard"() RETURNS trigger AS $$
BEGIN
  IF (NEW."ownerId", NEW."caseId", NEW."baseVersionId", NEW."runId", NEW."agent", NEW."targetType",
      NEW."targetId", NEW."operation", NEW."beforeValue", NEW."afterValue", NEW."reason", NEW."sourceIds",
      NEW."materialImpact", NEW."applicable", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."baseVersionId", OLD."runId", OLD."agent", OLD."targetType",
      OLD."targetId", OLD."operation", OLD."beforeValue", OLD."afterValue", OLD."reason", OLD."sourceIds",
      OLD."materialImpact", OLD."applicable", OLD."createdAt") THEN
    RAISE EXCEPTION 'Conteúdo da proposta é imutável: só a decisão pode mudar' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."state" IN ('APPLIED', 'REJECTED') AND NEW."state" IS DISTINCT FROM OLD."state" THEN
    RAISE EXCEPTION 'Proposta já decidida' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractChangeSet_content_guard" BEFORE UPDATE ON "ContractChangeSet"
  FOR EACH ROW EXECUTE FUNCTION "contract_change_set_content_guard"();

ALTER TABLE "ContractReviewRun" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractReviewFinding" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractChangeSet" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractLegalResearch" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractLegalEvidence" ENABLE ROW LEVEL SECURITY;
