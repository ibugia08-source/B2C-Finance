-- Modelos versionados e renderização DOCX→PDF — Etapa 4 (15/10/2026).
-- docs/contracts/ETAPA-4-MODELOS-DOCUMENTOS.md
-- ADITIVA: 2 enums, 2 tabelas novas e colunas opcionais em ContractDocumentVersion
-- e ContractArtifact (Etapas 1/3, ainda não publicadas). Backfill IDEMPOTENTE:
-- cada ContractTemplate com dono ganha a versão 1 com o MESMO arquivo e as
-- mesmas variáveis (nada é copiado nem regravado no storage).
-- Gerada com `prisma migrate diff` contra o banco de testes local; o drift
-- preexistente (User/ClientStatusHistory) foi REMOVIDO, como nas etapas anteriores.

-- CreateEnum
CREATE TYPE "ContractTemplateVersionStatus" AS ENUM ('DRAFT', 'PUBLISHED', 'ARCHIVED');

-- CreateEnum
CREATE TYPE "ContractRenderJobState" AS ENUM ('SUBMITTED', 'SUCCEEDED', 'FAILED', 'UNKNOWN', 'STALE');

-- AlterTable
ALTER TABLE "ContractArtifact" ADD COLUMN     "driveModifiedTime" TIMESTAMPTZ(3),
ADD COLUMN     "driveVersion" TEXT,
ADD COLUMN     "format" TEXT NOT NULL DEFAULT 'BINARY',
ADD COLUMN     "renderJobId" TEXT,
ADD COLUMN     "visualCheckState" TEXT,
ADD COLUMN     "visualCheckedAt" TIMESTAMPTZ(3),
ADD COLUMN     "visualCheckedById" TEXT;

-- AlterTable
ALTER TABLE "ContractDocumentVersion" ADD COLUMN     "clausePlan" JSONB,
ADD COLUMN     "generationFindings" JSONB,
ADD COLUMN     "origin" TEXT NOT NULL DEFAULT 'GENERATED',
ADD COLUMN     "templateVersionId" TEXT;

-- CreateTable
CREATE TABLE "ContractTemplateVersion" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "templateId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "status" "ContractTemplateVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "originalFileName" TEXT NOT NULL,
    "filePath" TEXT NOT NULL,
    "fileSize" INTEGER NOT NULL,
    "fileHash" TEXT NOT NULL,
    "variables" JSONB NOT NULL,
    "blocks" JSONB NOT NULL DEFAULT '[]',
    "analysis" JSONB NOT NULL DEFAULT '{}',
    "acknowledgedStatics" JSONB NOT NULL DEFAULT '[]',
    "origin" TEXT NOT NULL DEFAULT 'UPLOAD',
    "notes" TEXT,
    "createdById" TEXT,
    "publishedById" TEXT,
    "publishedAt" TIMESTAMPTZ(3),
    "archivedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractTemplateVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractRenderJob" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "attempt" INTEGER NOT NULL DEFAULT 1,
    "jobId" TEXT NOT NULL,
    "docxSha256" TEXT NOT NULL,
    "state" "ContractRenderJobState" NOT NULL DEFAULT 'SUBMITTED',
    "engine" TEXT,
    "engineVersion" TEXT,
    "fontsFingerprint" TEXT,
    "fontsMissing" JSONB NOT NULL DEFAULT '[]',
    "pageCount" INTEGER,
    "pdfSha256" TEXT,
    "pdfArtifactId" TEXT,
    "previewCount" INTEGER NOT NULL DEFAULT 0,
    "failureCode" TEXT,
    "submittedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "completedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractRenderJob_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractTemplateVersion_ownerId_idx" ON "ContractTemplateVersion"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractTemplateVersion_templateId_version_key" ON "ContractTemplateVersion"("templateId", "version");

-- CreateIndex
CREATE UNIQUE INDEX "ContractRenderJob_jobId_key" ON "ContractRenderJob"("jobId");

-- CreateIndex
CREATE INDEX "ContractRenderJob_ownerId_state_idx" ON "ContractRenderJob"("ownerId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "ContractRenderJob_versionId_attempt_key" ON "ContractRenderJob"("versionId", "attempt");

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_templateVersionId_fkey" FOREIGN KEY ("templateVersionId") REFERENCES "ContractTemplateVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractTemplateVersion" ADD CONSTRAINT "ContractTemplateVersion_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "ContractTemplate"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractRenderJob" ADD CONSTRAINT "ContractRenderJob_versionId_fkey" FOREIGN KEY ("versionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- ---------------------------------------------------------------------------
-- Invariantes
-- ---------------------------------------------------------------------------
ALTER TABLE "ContractTemplateVersion" ADD CONSTRAINT "ContractTemplateVersion_version_check" CHECK ("version" >= 1);
ALTER TABLE "ContractTemplateVersion" ADD CONSTRAINT "ContractTemplateVersion_published_check"
  CHECK ("status" <> 'PUBLISHED' OR "publishedAt" IS NOT NULL);
-- No máximo UMA versão publicada por modelo.
CREATE UNIQUE INDEX "ContractTemplateVersion_uma_publicada"
  ON "ContractTemplateVersion" ("templateId") WHERE "status" = 'PUBLISHED';
ALTER TABLE "ContractRenderJob" ADD CONSTRAINT "ContractRenderJob_attempt_check" CHECK ("attempt" >= 1);
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_format_check"
  CHECK ("format" IN ('BINARY', 'DOCX', 'PDF', 'PNG', 'GOOGLE_DOC'));
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_visual_check"
  CHECK ("visualCheckState" IS NULL OR "visualCheckState" IN ('PENDING', 'CONFIRMED', 'REJECTED'));
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_origin_check"
  CHECK ("origin" IN ('GENERATED', 'EXTERNAL_EDIT'));

-- Versão de modelo fora do rascunho: arquivo, variáveis e blocos não mudam;
-- arquivada não volta. (Rascunho pode ajustar tipos/blocos antes de publicar.)
CREATE OR REPLACE FUNCTION b2c_template_version_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."status" = 'ARCHIVED' AND NEW."status" <> 'ARCHIVED' THEN
    RAISE EXCEPTION 'Versão de modelo arquivada não volta' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."templateId", NEW."ownerId", NEW."version", NEW."filePath", NEW."fileHash") IS DISTINCT FROM
     (OLD."templateId", OLD."ownerId", OLD."version", OLD."filePath", OLD."fileHash") THEN
    RAISE EXCEPTION 'Arquivo da versão do modelo é imutável: envie uma nova versão' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."status" <> 'DRAFT' AND (NEW."variables", NEW."blocks", NEW."acknowledgedStatics") IS DISTINCT FROM
     (OLD."variables", OLD."blocks", OLD."acknowledgedStatics") THEN
    RAISE EXCEPTION 'Versão de modelo publicada é imutável: crie uma nova versão' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractTemplateVersion_imutavel"
  BEFORE UPDATE ON "ContractTemplateVersion"
  FOR EACH ROW EXECUTE FUNCTION b2c_template_version_guard();

-- ---------------------------------------------------------------------------
-- Backfill (idempotente): versão 1 = arquivo atual de cada modelo com dono.
-- ---------------------------------------------------------------------------
INSERT INTO "ContractTemplateVersion"
  ("id", "ownerId", "templateId", "version", "status", "originalFileName", "filePath", "fileSize", "fileHash",
   "variables", "origin", "publishedAt", "archivedAt", "createdAt", "updatedAt")
SELECT 'ctv_' || md5(t."id" || ':1'), t."ownerId", t."id", 1,
       (CASE t."status" WHEN 'ACTIVE' THEN 'PUBLISHED' WHEN 'ARCHIVED' THEN 'ARCHIVED' ELSE 'DRAFT' END)::"ContractTemplateVersionStatus",
       t."originalFileName", t."filePath", t."fileSize", coalesce(t."fileHash", 'sem-hash:' || t."id"),
       t."variables", 'LEGACY_BACKFILL',
       CASE WHEN t."status" IN ('ACTIVE', 'ARCHIVED') THEN t."updatedAt" END,
       CASE WHEN t."status" = 'ARCHIVED' THEN t."updatedAt" END,
       t."createdAt", now()
  FROM "ContractTemplate" t
 WHERE t."ownerId" IS NOT NULL
ON CONFLICT ("templateId", "version") DO NOTHING;

-- Versões de documento já geradas apontam para a versão 1 quando o hash do
-- arquivo do modelo bate (antes de a coluna entrar na trava de imutabilidade).
UPDATE "ContractDocumentVersion" d
   SET "templateVersionId" = v."id"
  FROM "ContractTemplateVersion" v
 WHERE d."templateVersionId" IS NULL
   AND d."status" <> 'SIGNED'
   AND v."templateId" = d."templateId"
   AND v."fileHash" = d."templateFileHash";

-- Trava da versão de documento: inclui a versão do modelo, o plano de
-- cláusulas, os achados e a origem; PDF/renderizador gravados uma vez só.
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
      NEW."templateVersionId", NEW."clausePlan", NEW."generationFindings", NEW."origin")
     IS DISTINCT FROM
     (OLD."caseId", OLD."ownerId", OLD."versionNumber", OLD."termsId", OLD."clientPartyId",
      OLD."templateFileHash", OLD."filledVariables", OLD."docxPath", OLD."docxHash",
      OLD."previousVersionId", OLD."authorId", OLD."reason", OLD."createdAt",
      OLD."templateVersionId", OLD."clausePlan", OLD."generationFindings", OLD."origin") THEN
    RAISE EXCEPTION 'Conteúdo de versão é imutável: crie a próxima versão'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."pdfHash" IS NOT NULL AND (NEW."pdfHash", NEW."pdfPath", NEW."renderer") IS DISTINCT FROM (OLD."pdfHash", OLD."pdfPath", OLD."renderer") THEN
    RAISE EXCEPTION 'PDF de versão já registrado não pode ser trocado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

ALTER TABLE "ContractTemplateVersion" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractRenderJob" ENABLE ROW LEVEL SECURITY;
