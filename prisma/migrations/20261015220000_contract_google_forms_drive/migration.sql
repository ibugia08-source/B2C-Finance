-- Google Forms e Drive — Etapa 3 (15/10/2026). docs/contracts/ETAPA-3-GOOGLE.md
-- ADITIVA: 12 enums e 12 tabelas novas; 6 colunas opcionais em
-- ContractProviderOperation (conciliação humana, tabela criada na Etapa 2,
-- ainda não publicada). Nenhum dado existente muda.
-- Gerada com `prisma migrate diff` contra o banco de testes local e revisada:
-- o drift preexistente (DROP INDEX em User e DROP DEFAULT em
-- ClientStatusHistory) foi REMOVIDO, como nas Etapas 1 e 2.

-- CreateEnum
CREATE TYPE "ContractConnectionState" AS ENUM ('ACTIVE', 'NEEDS_RECONNECT', 'INSUFFICIENT_SCOPE', 'DISCONNECTED');

-- CreateEnum
CREATE TYPE "ContractFormConnectionState" AS ENUM ('DRAFT', 'VALIDATED', 'NEEDS_MAPPING', 'ACTIVE', 'PAUSED');

-- CreateEnum
CREATE TYPE "ContractFormSyncMode" AS ENUM ('HISTORY', 'INCREMENTAL');

-- CreateEnum
CREATE TYPE "ContractFormSyncWindowState" AS ENUM ('OPEN', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ContractFormSubmissionState" AS ENUM ('PENDING_REVIEW', 'CASE_OPENED', 'UPDATE_PENDING', 'SUPERSEDED', 'IGNORED');

-- CreateEnum
CREATE TYPE "ClientDriveFolderState" AS ENUM ('PENDING_CREATE', 'ACTIVE', 'NEEDS_CHOICE', 'ERROR');

-- CreateEnum
CREATE TYPE "ClientDriveFolderOrigin" AS ENUM ('LINKED', 'CREATED');

-- CreateEnum
CREATE TYPE "ContractArtifactRole" AS ENUM ('SOURCE', 'DRAFT', 'APPROVED', 'SIGNED', 'EVIDENCE', 'INTERNAL_ANALYSIS', 'TEST');

-- CreateEnum
CREATE TYPE "ContractArtifactArchiveState" AS ENUM ('NOT_REQUESTED', 'PENDING', 'SYNCED', 'ERROR', 'BLOCKED');

-- CreateEnum
CREATE TYPE "ContractLegacyImportState" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "ContractLegacyFileKind" AS ENUM ('GOOGLE_DOC', 'DOCX', 'PDF', 'OTHER');

-- CreateEnum
CREATE TYPE "ContractLegacyFileStatus" AS ENUM ('DISCOVERED', 'LINKED', 'IGNORED', 'ERROR');

-- AlterTable
ALTER TABLE "ContractProviderOperation" ADD COLUMN     "reconciledAt" TIMESTAMPTZ(3),
ADD COLUMN     "reconciledById" TEXT,
ADD COLUMN     "reconciledByLabel" TEXT,
ADD COLUMN     "reconciliationNote" TEXT,
ADD COLUMN     "reconciliationOutcome" TEXT,
ADD COLUMN     "reconciliationReference" TEXT;

-- CreateTable
CREATE TABLE "ContractIntegrationConnection" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "state" "ContractConnectionState" NOT NULL DEFAULT 'ACTIVE',
    "accountEmail" TEXT,
    "accountSubject" TEXT,
    "grantedScopes" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "accessTokenExpiresAt" TIMESTAMPTZ(3),
    "connectedById" TEXT,
    "connectedAt" TIMESTAMPTZ(3),
    "lastRefreshedAt" TIMESTAMPTZ(3),
    "lastErrorCode" TEXT,
    "lastErrorAt" TIMESTAMPTZ(3),
    "disconnectedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractIntegrationConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractIntegrationSecret" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "refreshTokenCipher" TEXT,
    "accessTokenCipher" TEXT,
    "keyId" TEXT NOT NULL,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractIntegrationSecret_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractOAuthState" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "browserBindingHash" TEXT NOT NULL,
    "codeVerifierCipher" TEXT NOT NULL,
    "requestedScopes" TEXT[],
    "features" TEXT[],
    "expiresAt" TIMESTAMPTZ(3) NOT NULL,
    "consumedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractOAuthState_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractFormConnection" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "formId" TEXT NOT NULL,
    "title" TEXT,
    "responderUri" TEXT,
    "formRevisionId" TEXT,
    "questions" JSONB NOT NULL DEFAULT '[]',
    "state" "ContractFormConnectionState" NOT NULL DEFAULT 'DRAFT',
    "cutoffAt" TIMESTAMPTZ(3),
    "cutoffSetById" TEXT,
    "cursorAt" TIMESTAMPTZ(3),
    "overlapSeconds" INTEGER NOT NULL DEFAULT 600,
    "currentMappingVersion" INTEGER NOT NULL DEFAULT 0,
    "historyImportedAt" TIMESTAMPTZ(3),
    "validatedAt" TIMESTAMPTZ(3),
    "lastSyncCompletedAt" TIMESTAMPTZ(3),
    "lastErrorCode" TEXT,
    "lastErrorAt" TIMESTAMPTZ(3),
    "configuredById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractFormConnection_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractFormMapping" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "formConnectionId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "formRevisionId" TEXT,
    "entries" JSONB NOT NULL,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractFormMapping_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractFormSyncWindow" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "formConnectionId" TEXT NOT NULL,
    "windowKey" TEXT NOT NULL,
    "mode" "ContractFormSyncMode" NOT NULL,
    "filterFrom" TIMESTAMPTZ(3),
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "nextPageToken" TEXT,
    "pagesDone" INTEGER NOT NULL DEFAULT 0,
    "responsesSeen" INTEGER NOT NULL DEFAULT 0,
    "revisionsCreated" INTEGER NOT NULL DEFAULT 0,
    "state" "ContractFormSyncWindowState" NOT NULL DEFAULT 'OPEN',
    "failureCode" TEXT,
    "requestedById" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractFormSyncWindow_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractFormSubmission" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "formConnectionId" TEXT NOT NULL,
    "responseId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "contentHash" TEXT NOT NULL,
    "createTime" TIMESTAMPTZ(3) NOT NULL,
    "lastSubmittedTime" TIMESTAMPTZ(3) NOT NULL,
    "answers" JSONB NOT NULL,
    "respondentEmail" TEXT,
    "mappingVersion" INTEGER NOT NULL,
    "mode" "ContractFormSyncMode" NOT NULL,
    "state" "ContractFormSubmissionState" NOT NULL DEFAULT 'PENDING_REVIEW',
    "windowId" TEXT,
    "caseId" TEXT,
    "sourceId" TEXT,
    "linkedClientId" TEXT,
    "reviewedById" TEXT,
    "reviewedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractFormSubmission_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractDriveRoot" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "connectionId" TEXT NOT NULL,
    "folderId" TEXT NOT NULL,
    "name" TEXT,
    "driveId" TEXT,
    "environment" TEXT NOT NULL DEFAULT 'PRODUCTION',
    "canAddChildren" BOOLEAN NOT NULL DEFAULT false,
    "permissionsSummary" JSONB NOT NULL DEFAULT '[]',
    "permissionsCheckedAt" TIMESTAMPTZ(3),
    "validatedAt" TIMESTAMPTZ(3),
    "configuredById" TEXT,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractDriveRoot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ClientDriveFolder" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "rootFolderId" TEXT NOT NULL,
    "folderId" TEXT,
    "folderName" TEXT NOT NULL,
    "origin" "ClientDriveFolderOrigin" NOT NULL,
    "state" "ClientDriveFolderState" NOT NULL,
    "preallocatedId" TEXT,
    "candidates" JSONB NOT NULL DEFAULT '[]',
    "canAddChildren" BOOLEAN NOT NULL DEFAULT false,
    "permissionsSummary" JSONB NOT NULL DEFAULT '[]',
    "permissionsCheckedAt" TIMESTAMPTZ(3),
    "validatedAt" TIMESTAMPTZ(3),
    "linkedById" TEXT,
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ClientDriveFolder_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractArtifact" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT,
    "versionId" TEXT,
    "clientId" TEXT,
    "role" "ContractArtifactRole" NOT NULL,
    "fileName" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "sizeBytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "storagePath" TEXT NOT NULL,
    "visibility" TEXT NOT NULL DEFAULT 'CLIENT_FOLDER',
    "archiveState" "ContractArtifactArchiveState" NOT NULL DEFAULT 'NOT_REQUESTED',
    "driveFolderId" TEXT,
    "drivePreallocatedId" TEXT,
    "driveFileId" TEXT,
    "driveMd5" TEXT,
    "permissionsAckHash" TEXT,
    "archiveRequestedById" TEXT,
    "archivedAt" TIMESTAMPTZ(3),
    "provenance" JSONB NOT NULL DEFAULT '{}',
    "lastErrorCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractArtifact_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractLegacyImport" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "rootFolderId" TEXT NOT NULL,
    "state" "ContractLegacyImportState" NOT NULL DEFAULT 'RUNNING',
    "pendingFolders" JSONB NOT NULL DEFAULT '[]',
    "pageToken" TEXT,
    "foldersScanned" INTEGER NOT NULL DEFAULT 0,
    "filesFound" INTEGER NOT NULL DEFAULT 0,
    "accessMode" TEXT NOT NULL,
    "startedById" TEXT,
    "lastErrorCode" TEXT,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractLegacyImport_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractLegacyFile" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "importId" TEXT NOT NULL,
    "driveFileId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "mimeType" TEXT NOT NULL,
    "kind" "ContractLegacyFileKind" NOT NULL,
    "parentFolderId" TEXT,
    "parentFolderName" TEXT,
    "sizeBytes" INTEGER,
    "md5Checksum" TEXT,
    "sha256Checksum" TEXT,
    "exportMimeType" TEXT,
    "exportSha256" TEXT,
    "modifiedTime" TIMESTAMPTZ(3),
    "driveVersion" TEXT,
    "candidates" JSONB NOT NULL DEFAULT '[]',
    "status" "ContractLegacyFileStatus" NOT NULL DEFAULT 'DISCOVERED',
    "confirmedClientId" TEXT,
    "confirmedFolderId" TEXT,
    "confirmedById" TEXT,
    "confirmedAt" TIMESTAMPTZ(3),
    "signatureEvidence" TEXT NOT NULL DEFAULT 'NOT_ASSESSED',
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractLegacyFile_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ContractIntegrationConnection_ownerId_provider_key" ON "ContractIntegrationConnection"("ownerId", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "ContractIntegrationSecret_connectionId_key" ON "ContractIntegrationSecret"("connectionId");

-- CreateIndex
CREATE INDEX "ContractIntegrationSecret_ownerId_idx" ON "ContractIntegrationSecret"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractOAuthState_stateHash_key" ON "ContractOAuthState"("stateHash");

-- CreateIndex
CREATE INDEX "ContractOAuthState_ownerId_createdAt_idx" ON "ContractOAuthState"("ownerId", "createdAt");

-- CreateIndex
CREATE UNIQUE INDEX "ContractFormConnection_ownerId_formId_key" ON "ContractFormConnection"("ownerId", "formId");

-- CreateIndex
CREATE INDEX "ContractFormMapping_ownerId_idx" ON "ContractFormMapping"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractFormMapping_formConnectionId_version_key" ON "ContractFormMapping"("formConnectionId", "version");

-- CreateIndex
CREATE INDEX "ContractFormSyncWindow_formConnectionId_state_idx" ON "ContractFormSyncWindow"("formConnectionId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ContractFormSyncWindow_ownerId_windowKey_key" ON "ContractFormSyncWindow"("ownerId", "windowKey");

-- CreateIndex
CREATE INDEX "ContractFormSubmission_ownerId_state_idx" ON "ContractFormSubmission"("ownerId", "state");

-- CreateIndex
CREATE INDEX "ContractFormSubmission_caseId_idx" ON "ContractFormSubmission"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractFormSubmission_formConnectionId_responseId_revision_key" ON "ContractFormSubmission"("formConnectionId", "responseId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "ContractFormSubmission_formConnectionId_responseId_contentH_key" ON "ContractFormSubmission"("formConnectionId", "responseId", "contentHash");

-- CreateIndex
CREATE UNIQUE INDEX "ContractDriveRoot_ownerId_key" ON "ContractDriveRoot"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientDriveFolder_ownerId_clientId_key" ON "ClientDriveFolder"("ownerId", "clientId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientDriveFolder_ownerId_folderId_key" ON "ClientDriveFolder"("ownerId", "folderId");

-- CreateIndex
CREATE UNIQUE INDEX "ClientDriveFolder_clientId_key" ON "ClientDriveFolder"("clientId");

-- CreateIndex
CREATE INDEX "ContractArtifact_caseId_idx" ON "ContractArtifact"("caseId");

-- CreateIndex
CREATE INDEX "ContractArtifact_versionId_idx" ON "ContractArtifact"("versionId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractArtifact_ownerId_storagePath_key" ON "ContractArtifact"("ownerId", "storagePath");

-- CreateIndex
CREATE INDEX "ContractLegacyImport_ownerId_createdAt_idx" ON "ContractLegacyImport"("ownerId", "createdAt");

-- CreateIndex
CREATE INDEX "ContractLegacyFile_importId_idx" ON "ContractLegacyFile"("importId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractLegacyFile_ownerId_driveFileId_key" ON "ContractLegacyFile"("ownerId", "driveFileId");

-- AddForeignKey
ALTER TABLE "ContractIntegrationSecret" ADD CONSTRAINT "ContractIntegrationSecret_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ContractIntegrationConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormConnection" ADD CONSTRAINT "ContractFormConnection_connectionId_fkey" FOREIGN KEY ("connectionId") REFERENCES "ContractIntegrationConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormMapping" ADD CONSTRAINT "ContractFormMapping_formConnectionId_fkey" FOREIGN KEY ("formConnectionId") REFERENCES "ContractFormConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormSyncWindow" ADD CONSTRAINT "ContractFormSyncWindow_formConnectionId_fkey" FOREIGN KEY ("formConnectionId") REFERENCES "ContractFormConnection"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormSubmission" ADD CONSTRAINT "ContractFormSubmission_formConnectionId_fkey" FOREIGN KEY ("formConnectionId") REFERENCES "ContractFormConnection"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormSubmission" ADD CONSTRAINT "ContractFormSubmission_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ContractCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFormSubmission" ADD CONSTRAINT "ContractFormSubmission_linkedClientId_fkey" FOREIGN KEY ("linkedClientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ClientDriveFolder" ADD CONSTRAINT "ClientDriveFolder_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ContractCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractLegacyFile" ADD CONSTRAINT "ContractLegacyFile_importId_fkey" FOREIGN KEY ("importId") REFERENCES "ContractLegacyImport"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Invariantes no banco (além das chaves únicas acima)
-- ---------------------------------------------------------------------------

-- Só um provedor nesta etapa.
ALTER TABLE "ContractIntegrationConnection" ADD CONSTRAINT "ContractIntegrationConnection_provider_check"
  CHECK ("provider" IN ('GOOGLE'));

-- Uma janela ABERTA por formulário: dois ticks não abrem janelas paralelas.
CREATE UNIQUE INDEX "ContractFormSyncWindow_uma_aberta"
  ON "ContractFormSyncWindow" ("formConnectionId") WHERE "state" = 'OPEN';

ALTER TABLE "ContractFormSubmission" ADD CONSTRAINT "ContractFormSubmission_revision_check" CHECK ("revision" >= 1);
ALTER TABLE "ContractFormMapping" ADD CONSTRAINT "ContractFormMapping_version_check" CHECK ("version" >= 1);
ALTER TABLE "ContractFormConnection" ADD CONSTRAINT "ContractFormConnection_overlap_check" CHECK ("overlapSeconds" BETWEEN 60 AND 86400);
-- Incremental só com data de corte explícita.
ALTER TABLE "ContractFormConnection" ADD CONSTRAINT "ContractFormConnection_cutoff_check"
  CHECK ("state" <> 'ACTIVE' OR "cutoffAt" IS NOT NULL);

-- Análise interna nunca vai para a pasta do cliente.
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_visibility_check"
  CHECK ("visibility" IN ('CLIENT_FOLDER', 'PRIVATE_ONLY') AND ("role" <> 'INTERNAL_ANALYSIS' OR "visibility" = 'PRIVATE_ONLY'));
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_private_not_archived_check"
  CHECK ("visibility" = 'CLIENT_FOLDER' OR "driveFileId" IS NULL);
ALTER TABLE "ContractDriveRoot" ADD CONSTRAINT "ContractDriveRoot_environment_check"
  CHECK ("environment" IN ('PRODUCTION', 'HOMOLOGATION'));
ALTER TABLE "ClientDriveFolder" ADD CONSTRAINT "ClientDriveFolder_active_check"
  CHECK ("state" <> 'ACTIVE' OR "folderId" IS NOT NULL);

-- Acervo: assinatura nunca inferida — só muda com evidência própria (etapa futura).
ALTER TABLE "ContractLegacyFile" ADD CONSTRAINT "ContractLegacyFile_signature_check"
  CHECK ("signatureEvidence" IN ('NOT_ASSESSED'));

-- Conciliação humana exige referência e justificativa e registra quem decidiu.
ALTER TABLE "ContractProviderOperation" ADD CONSTRAINT "ContractProviderOperation_reconciliation_check"
  CHECK ("reconciliationOutcome" IS NULL OR (
    "reconciliationOutcome" IN ('HAPPENED', 'DID_NOT_HAPPEN')
    AND length(btrim(coalesce("reconciliationReference", ''))) >= 3
    AND length(btrim(coalesce("reconciliationNote", ''))) >= 10
    AND "reconciledByLabel" IS NOT NULL AND "reconciledAt" IS NOT NULL));

-- Mapeamento e revisões de resposta são imutáveis no conteúdo.
CREATE OR REPLACE FUNCTION b2c_form_mapping_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ContractFormMapping é imutável: crie uma nova versão';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractFormMapping_imutavel"
  BEFORE UPDATE ON "ContractFormMapping"
  FOR EACH ROW EXECUTE FUNCTION b2c_form_mapping_immutable();

CREATE OR REPLACE FUNCTION b2c_form_submission_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."responseId" IS DISTINCT FROM OLD."responseId"
     OR NEW."revision" IS DISTINCT FROM OLD."revision"
     OR NEW."contentHash" IS DISTINCT FROM OLD."contentHash"
     OR NEW."answers" IS DISTINCT FROM OLD."answers"
     OR NEW."lastSubmittedTime" IS DISTINCT FROM OLD."lastSubmittedTime"
     OR NEW."mappingVersion" IS DISTINCT FROM OLD."mappingVersion" THEN
    RAISE EXCEPTION 'Revisão de resposta é imutável: edição no Forms vira nova revisão';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractFormSubmission_imutavel"
  BEFORE UPDATE ON "ContractFormSubmission"
  FOR EACH ROW EXECUTE FUNCTION b2c_form_submission_guard();

-- RLS ligado (o app usa a role do Prisma; o PostgREST do Supabase não lê estas tabelas).
ALTER TABLE "ContractIntegrationConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractIntegrationSecret" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractOAuthState" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractFormConnection" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractFormMapping" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractFormSyncWindow" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractFormSubmission" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractDriveRoot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ClientDriveFolder" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractArtifact" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractLegacyImport" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractLegacyFile" ENABLE ROW LEVEL SECURITY;
