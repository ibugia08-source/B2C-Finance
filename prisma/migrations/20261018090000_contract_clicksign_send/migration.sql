-- Clicksign (API do Envelope v3) e correções da Etapa 6 — Etapa 7 (16/10/2026).
-- docs/contracts/ETAPA-7-CLICKSIGN.md
-- ADITIVA: 3 enums, 6 tabelas novas e colunas opcionais em
-- ContractIntegrationConnection, ContractIntegrationSecret e ContractReviewRun
-- (todas das Etapas 3–6, ainda não publicadas). Sem backfill.
-- Gerada com `prisma migrate diff` contra o banco de testes local; o drift
-- preexistente (User/ClientStatusHistory) foi REMOVIDO, como nas etapas anteriores.

-- CreateEnum
CREATE TYPE "ContractSendAuthorizationState" AS ENUM ('ACTIVE', 'CONSUMED', 'REVOKED');

-- CreateEnum
CREATE TYPE "ContractEnvelopeState" AS ENUM ('PREPARING', 'SENT', 'PARTIALLY_SIGNED', 'COMPLETED', 'REFUSED', 'EXPIRED', 'CANCELED', 'NEEDS_ATTENTION');

-- CreateEnum
CREATE TYPE "ContractSignerState" AS ENUM ('PENDING', 'SIGNED', 'REFUSED');

-- AlterTable
ALTER TABLE "ContractIntegrationConnection" ADD COLUMN     "accountKey" TEXT,
ADD COLUMN     "environment" TEXT,
ADD COLUMN     "publicId" TEXT;

-- AlterTable
ALTER TABLE "ContractIntegrationSecret" ADD COLUMN     "webhookSecretCipher" TEXT;

-- AlterTable
ALTER TABLE "ContractReviewRun" ADD COLUMN     "coverageGaps" JSONB NOT NULL DEFAULT '[]';

-- CreateTable
CREATE TABLE "ContractCoverageReview" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "firstOmittedLocation" TEXT NOT NULL,
    "note" TEXT NOT NULL,
    "reviewFingerprint" TEXT NOT NULL,
    "reviewedById" TEXT NOT NULL,
    "reviewedByLabel" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractCoverageReview_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractSignatureSettings" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "providerSignerName" TEXT,
    "providerSignerEmail" TEXT,
    "providerSignerRole" TEXT,
    "defaultSubject" TEXT,
    "defaultMessage" TEXT,
    "defaultDeadlineDays" INTEGER NOT NULL DEFAULT 15,
    "remindInterval" INTEGER DEFAULT 3,
    "updatedById" TEXT,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractSignatureSettings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractSendAuthorization" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "state" "ContractSendAuthorizationState" NOT NULL DEFAULT 'ACTIVE',
    "pdfSha256" TEXT NOT NULL,
    "planHash" TEXT NOT NULL,
    "plan" JSONB NOT NULL,
    "environment" TEXT NOT NULL,
    "authorizedById" TEXT NOT NULL,
    "authorizedByLabel" TEXT NOT NULL,
    "authorizedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,

    CONSTRAINT "ContractSendAuthorization_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractSignatureEnvelope" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "authorizationId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "state" "ContractEnvelopeState" NOT NULL DEFAULT 'PREPARING',
    "step" TEXT NOT NULL DEFAULT 'CREATE_ENVELOPE',
    "marker" TEXT NOT NULL,
    "externalEnvelopeId" TEXT,
    "externalDocumentId" TEXT,
    "sentPdfSha256" TEXT,
    "sentPdfBytes" INTEGER,
    "activatedAt" TIMESTAMPTZ(3),
    "notifiedAt" TIMESTAMPTZ(3),
    "closedEventAt" TIMESTAMPTZ(3),
    "canceledAt" TIMESTAMPTZ(3),
    "refusedAt" TIMESTAMPTZ(3),
    "deadlineEventAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "deadlineAt" TIMESTAMPTZ(3) NOT NULL,
    "partialPolicy" TEXT NOT NULL DEFAULT 'canceled',
    "archiveState" TEXT NOT NULL DEFAULT 'NOT_READY',
    "archiveError" TEXT,
    "signedArtifactId" TEXT,
    "evidenceArtifactId" TEXT,
    "attentionReason" TEXT,
    "cancelRequestedAt" TIMESTAMPTZ(3),
    "cancelRequestedByLabel" TEXT,
    "cancelReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractSignatureEnvelope_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractSignatureSigner" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "envelopeId" TEXT NOT NULL,
    "partyRole" TEXT NOT NULL,
    "qualification" TEXT NOT NULL,
    "auth" TEXT NOT NULL DEFAULT 'email',
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "groupOrder" INTEGER NOT NULL DEFAULT 1,
    "required" BOOLEAN NOT NULL DEFAULT true,
    "externalSignerId" TEXT,
    "qualificationRequirementId" TEXT,
    "authRequirementId" TEXT,
    "state" "ContractSignerState" NOT NULL DEFAULT 'PENDING',
    "signedAt" TIMESTAMPTZ(3),
    "refusedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractSignatureSigner_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractCoverageReview_versionId_idx" ON "ContractCoverageReview"("versionId");

-- CreateIndex
CREATE INDEX "ContractCoverageReview_ownerId_idx" ON "ContractCoverageReview"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractCoverageReview_runId_sourceId_key" ON "ContractCoverageReview"("runId", "sourceId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractSignatureSettings_ownerId_key" ON "ContractSignatureSettings"("ownerId");

-- CreateIndex
CREATE INDEX "ContractSendAuthorization_caseId_state_idx" ON "ContractSendAuthorization"("caseId", "state");

-- CreateIndex
CREATE INDEX "ContractSendAuthorization_ownerId_idx" ON "ContractSendAuthorization"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractSignatureEnvelope_authorizationId_key" ON "ContractSignatureEnvelope"("authorizationId");

-- CreateIndex
CREATE INDEX "ContractSignatureEnvelope_caseId_idx" ON "ContractSignatureEnvelope"("caseId");

-- CreateIndex
CREATE INDEX "ContractSignatureEnvelope_ownerId_externalDocumentId_idx" ON "ContractSignatureEnvelope"("ownerId", "externalDocumentId");

-- CreateIndex
CREATE INDEX "ContractSignatureEnvelope_ownerId_externalEnvelopeId_idx" ON "ContractSignatureEnvelope"("ownerId", "externalEnvelopeId");

-- CreateIndex
CREATE INDEX "ContractSignatureSigner_ownerId_idx" ON "ContractSignatureSigner"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractSignatureSigner_envelopeId_email_key" ON "ContractSignatureSigner"("envelopeId", "email");

-- CreateIndex
CREATE UNIQUE INDEX "ContractIntegrationConnection_publicId_key" ON "ContractIntegrationConnection"("publicId");

-- AddForeignKey
ALTER TABLE "ContractCoverageReview" ADD CONSTRAINT "ContractCoverageReview_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSendAuthorization" ADD CONSTRAINT "ContractSendAuthorization_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSignatureEnvelope" ADD CONSTRAINT "ContractSignatureEnvelope_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSignatureEnvelope" ADD CONSTRAINT "ContractSignatureEnvelope_authorizationId_fkey" FOREIGN KEY ("authorizationId") REFERENCES "ContractSendAuthorization"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSignatureSigner" ADD CONSTRAINT "ContractSignatureSigner_envelopeId_fkey" FOREIGN KEY ("envelopeId") REFERENCES "ContractSignatureEnvelope"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Invariantes ---------------------------------------------------------------

-- Origem nova de versão: atualização explícita para o modelo publicado (correção da Etapa 6).
ALTER TABLE "ContractDocumentVersion" DROP CONSTRAINT "ContractDocumentVersion_origin_check";
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_origin_check"
  CHECK ("origin" IN ('GENERATED', 'EXTERNAL_EDIT', 'CHAT_EDIT', 'PROPOSAL', 'RESTORE', 'TEMPLATE_UPGRADE'));

-- Revisão complementar de análise parcial é um registro real, não um "ciente".
ALTER TABLE "ContractCoverageReview" ADD CONSTRAINT "ContractCoverageReview_note_check" CHECK (char_length(btrim("note")) >= 30);

ALTER TABLE "ContractIntegrationConnection" ADD CONSTRAINT "ContractIntegrationConnection_environment_check"
  CHECK ("environment" IS NULL OR "environment" IN ('sandbox', 'production'));

-- Uma autorização de envio vigente e um envelope em andamento por dossiê.
CREATE UNIQUE INDEX "ContractSendAuthorization_one_active_per_case" ON "ContractSendAuthorization"("caseId") WHERE "state" = 'ACTIVE';
CREATE UNIQUE INDEX "ContractSignatureEnvelope_one_open_per_case" ON "ContractSignatureEnvelope"("caseId") WHERE "state" IN ('PREPARING', 'SENT', 'PARTIALLY_SIGNED', 'NEEDS_ATTENTION');

ALTER TABLE "ContractSignatureSigner" ADD CONSTRAINT "ContractSignatureSigner_qualification_check" CHECK ("qualification" IN ('sign', 'party', 'contractor'));
ALTER TABLE "ContractSignatureSigner" ADD CONSTRAINT "ContractSignatureSigner_auth_check" CHECK ("auth" IN ('email'));
ALTER TABLE "ContractSignatureEnvelope" ADD CONSTRAINT "ContractSignatureEnvelope_partial_policy_check" CHECK ("partialPolicy" IN ('canceled'));

-- Autorização: conteúdo imutável; só ACTIVE → CONSUMED | REVOKED (com motivo).
CREATE OR REPLACE FUNCTION b2c_send_authorization_guard() RETURNS trigger AS $$
BEGIN
  IF (NEW."ownerId", NEW."caseId", NEW."versionId", NEW."approvalId", NEW."pdfSha256", NEW."planHash", NEW."plan", NEW."environment",
      NEW."authorizedById", NEW."authorizedByLabel", NEW."authorizedAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."versionId", OLD."approvalId", OLD."pdfSha256", OLD."planHash", OLD."plan", OLD."environment",
      OLD."authorizedById", OLD."authorizedByLabel", OLD."authorizedAt") THEN
    RAISE EXCEPTION 'Autorização de envio é imutável: crie outra' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."state" <> 'ACTIVE' AND NEW."state" IS DISTINCT FROM OLD."state" THEN
    RAISE EXCEPTION 'Autorização de envio já encerrada' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" = 'REVOKED' AND (NEW."revokedAt" IS NULL OR NEW."revokedReason" IS NULL) THEN
    RAISE EXCEPTION 'Revogação exige data e motivo' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSendAuthorization_guard" BEFORE UPDATE ON "ContractSendAuthorization"
  FOR EACH ROW EXECUTE FUNCTION b2c_send_authorization_guard();

-- IDs do provedor e hash dos bytes enviados: gravados UMA vez (nada de trocar envelope/documento em silêncio).
CREATE OR REPLACE FUNCTION b2c_envelope_ids_guard() RETURNS trigger AS $$
BEGIN
  IF (OLD."externalEnvelopeId" IS NOT NULL AND NEW."externalEnvelopeId" IS DISTINCT FROM OLD."externalEnvelopeId")
     OR (OLD."externalDocumentId" IS NOT NULL AND NEW."externalDocumentId" IS DISTINCT FROM OLD."externalDocumentId")
     OR (OLD."sentPdfSha256" IS NOT NULL AND NEW."sentPdfSha256" IS DISTINCT FROM OLD."sentPdfSha256")
     OR NEW."authorizationId" IS DISTINCT FROM OLD."authorizationId"
     OR NEW."versionId" IS DISTINCT FROM OLD."versionId"
     OR NEW."marker" IS DISTINCT FROM OLD."marker" THEN
    RAISE EXCEPTION 'Identificadores do envelope são gravados uma única vez' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSignatureEnvelope_ids_guard" BEFORE UPDATE ON "ContractSignatureEnvelope"
  FOR EACH ROW EXECUTE FUNCTION b2c_envelope_ids_guard();

CREATE OR REPLACE FUNCTION b2c_signer_ids_guard() RETURNS trigger AS $$
BEGIN
  IF (OLD."externalSignerId" IS NOT NULL AND NEW."externalSignerId" IS DISTINCT FROM OLD."externalSignerId")
     OR (OLD."qualificationRequirementId" IS NOT NULL AND NEW."qualificationRequirementId" IS DISTINCT FROM OLD."qualificationRequirementId")
     OR (OLD."authRequirementId" IS NOT NULL AND NEW."authRequirementId" IS DISTINCT FROM OLD."authRequirementId")
     OR (NEW."email", NEW."name", NEW."qualification", NEW."auth", NEW."partyRole") IS DISTINCT FROM (OLD."email", OLD."name", OLD."qualification", OLD."auth", OLD."partyRole") THEN
    RAISE EXCEPTION 'Signatário do envelope é imutável depois de criado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSignatureSigner_ids_guard" BEFORE UPDATE ON "ContractSignatureSigner"
  FOR EACH ROW EXECUTE FUNCTION b2c_signer_ids_guard();

ALTER TABLE "ContractCoverageReview" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractSignatureSettings" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractSendAuthorization" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractSignatureEnvelope" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractSignatureSigner" ENABLE ROW LEVEL SECURITY;

-- Conexões: Google e Clicksign SANDBOX. Produção do Clicksign fica fora até etapa própria.
ALTER TABLE "ContractIntegrationConnection" DROP CONSTRAINT "ContractIntegrationConnection_provider_check";
ALTER TABLE "ContractIntegrationConnection" ADD CONSTRAINT "ContractIntegrationConnection_provider_check"
  CHECK ("provider" IN ('GOOGLE', 'CLICKSIGN_SANDBOX'));
