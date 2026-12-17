-- Dossiê contratual — Etapa 1 do módulo de contratos (15/10/2026).
-- ADITIVA: só enums e tabelas novas. Nenhuma coluna/tabela existente muda;
-- GeneratedContract, Contract e Billing ganham apenas relações VIRTUAIS do
-- Prisma (as FKs ficam nas tabelas novas). Nenhum dado existente é lido,
-- reescrito ou backfilled por esta migração.
--
-- Gerada com `prisma migrate diff` contra o banco de testes local e REVISADA
-- à mão: o diff trazia drift preexistente (DROP INDEX em User e DROP DEFAULT
-- em ClientStatusHistory) que NÃO pertence a esta mudança e foi removido.

-- CreateEnum
CREATE TYPE "ContractCaseOrigin" AS ENUM ('INTERNAL', 'FORM', 'LEGACY');

-- CreateEnum
CREATE TYPE "ContractDocumentState" AS ENUM ('INTAKE', 'NEEDS_INFO', 'DRAFT', 'IN_REVIEW', 'CHANGES_REQUIRED', 'READY_FOR_APPROVAL', 'APPROVED', 'SUPERSEDED', 'CANCELED');

-- CreateEnum
CREATE TYPE "ContractSignatureState" AS ENUM ('NOT_SENT', 'QUEUED', 'CREATING', 'SENT', 'PARTIALLY_SIGNED', 'FULLY_SIGNED', 'DECLINED', 'EXPIRED', 'CANCELED', 'FAILED', 'NEEDS_RECONCILIATION');

-- CreateEnum
CREATE TYPE "ContractServiceState" AS ENUM ('PLANNED', 'ACTIVE', 'ENDED', 'TERMINATED');

-- CreateEnum
CREATE TYPE "ContractPartyRole" AS ENUM ('CLIENT', 'PROVIDER');

-- CreateEnum
CREATE TYPE "ContractDurationUnit" AS ENUM ('MONTH', 'DAY');

-- CreateEnum
CREATE TYPE "ContractRenewalPolicy" AS ENUM ('NONE', 'EXPRESS', 'AUTOMATIC');

-- CreateEnum
CREATE TYPE "ContractBusinessDayRule" AS ENUM ('NONE', 'NEXT_BUSINESS_DAY', 'PREVIOUS_BUSINESS_DAY');

-- CreateEnum
CREATE TYPE "ContractSourceType" AS ENUM ('FORM', 'PROPOSAL', 'MEETING', 'USER_DECISION', 'LEGACY');

-- CreateEnum
CREATE TYPE "ContractEvidenceDecision" AS ENUM ('PENDING', 'ACCEPTED', 'OVERRIDDEN', 'REJECTED');

-- CreateEnum
CREATE TYPE "ContractDocumentVersionStatus" AS ENUM ('DRAFT', 'APPROVED', 'SUPERSEDED', 'SIGNED');


-- CreateTable
CREATE TABLE "ContractCase" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "clientId" TEXT,
    "responsibleUserId" TEXT,
    "origin" "ContractCaseOrigin" NOT NULL DEFAULT 'INTERNAL',
    "modality" "ContractCommercialType",
    "documentState" "ContractDocumentState" NOT NULL DEFAULT 'INTAKE',
    "signatureState" "ContractSignatureState" NOT NULL DEFAULT 'NOT_SENT',
    "serviceState" "ContractServiceState" NOT NULL DEFAULT 'PLANNED',
    "currentVersionNumber" INTEGER NOT NULL DEFAULT 0,
    "termsRevision" INTEGER NOT NULL DEFAULT 0,
    "partiesRevision" INTEGER NOT NULL DEFAULT 0,
    "acceptedProposalSourceId" TEXT,
    "templateId" TEXT,
    "formLinkId" TEXT,
    "financialContractId" TEXT,
    "closedAt" TIMESTAMPTZ(3),
    "closeReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractCase_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractPartySnapshot" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "role" "ContractPartyRole" NOT NULL,
    "revision" INTEGER NOT NULL,
    "tradeName" TEXT,
    "legalName" TEXT,
    "documentType" TEXT,
    "documentNumber" TEXT,
    "email" TEXT,
    "phone" TEXT,
    "address" TEXT,
    "postalCode" TEXT,
    "city" TEXT,
    "state" TEXT,
    "segment" TEXT,
    "representativeName" TEXT,
    "representativeCpf" TEXT,
    "representativeEmail" TEXT,
    "representativePhone" TEXT,
    "representativeRole" TEXT,
    "representationBasis" TEXT,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractPartySnapshot_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractCommercialTerms" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "revision" INTEGER NOT NULL,
    "modality" "ContractCommercialType" NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'BRL',
    "totalCents" INTEGER NOT NULL,
    "monthlyCents" INTEGER,
    "installmentCount" INTEGER NOT NULL,
    "upfrontPayment" BOOLEAN NOT NULL DEFAULT false,
    "signatureDate" DATE,
    "startDate" DATE NOT NULL,
    "durationValue" INTEGER NOT NULL,
    "durationUnit" "ContractDurationUnit" NOT NULL,
    "endDate" DATE NOT NULL,
    "dueDay" INTEGER,
    "businessDayRule" "ContractBusinessDayRule" NOT NULL DEFAULT 'NONE',
    "holidayCalendar" JSONB,
    "renewalPolicy" "ContractRenewalPolicy" NOT NULL DEFAULT 'NONE',
    "renewalNoticeDays" INTEGER,
    "paymentMethods" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "scope" JSONB NOT NULL DEFAULT '[]',
    "exclusions" JSONB NOT NULL DEFAULT '[]',
    "dependencies" JSONB NOT NULL DEFAULT '[]',
    "mediaBudgetNote" TEXT,
    "negotiatedExceptions" JSONB NOT NULL DEFAULT '[]',
    "notes" TEXT,
    "validationIssues" JSONB,
    "createdById" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractCommercialTerms_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractPaymentScheduleItem" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "termsId" TEXT NOT NULL,
    "sequence" INTEGER NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "originalDueDate" DATE NOT NULL,
    "adjustedDueDate" DATE NOT NULL,
    "servicePeriodStart" DATE,
    "servicePeriodEnd" DATE,
    "billingId" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractPaymentScheduleItem_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractSource" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "type" "ContractSourceType" NOT NULL,
    "label" TEXT NOT NULL,
    "externalRef" TEXT,
    "versionLabel" TEXT,
    "contentHash" TEXT,
    "storagePath" TEXT,
    "payload" JSONB,
    "extractedText" TEXT,
    "receivedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractSource_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractFieldEvidence" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "sourceId" TEXT,
    "fieldPath" TEXT NOT NULL,
    "value" TEXT,
    "previousValue" TEXT,
    "location" TEXT,
    "confidence" DOUBLE PRECISION,
    "conflict" BOOLEAN NOT NULL DEFAULT false,
    "decision" "ContractEvidenceDecision" NOT NULL DEFAULT 'PENDING',
    "decidedById" TEXT,
    "decidedAt" TIMESTAMPTZ(3),
    "note" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractFieldEvidence_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractDocumentVersion" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionNumber" INTEGER NOT NULL,
    "status" "ContractDocumentVersionStatus" NOT NULL DEFAULT 'DRAFT',
    "termsId" TEXT NOT NULL,
    "clientPartyId" TEXT NOT NULL,
    "templateId" TEXT,
    "templateFileHash" TEXT,
    "filledVariables" JSONB NOT NULL,
    "docxPath" TEXT,
    "docxHash" TEXT,
    "pdfPath" TEXT,
    "pdfHash" TEXT,
    "renderer" TEXT,
    "generatedContractId" TEXT,
    "previousVersionId" TEXT,
    "authorId" TEXT,
    "reason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "supersededAt" TIMESTAMPTZ(3),

    CONSTRAINT "ContractDocumentVersion_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractCase_ownerId_documentState_idx" ON "ContractCase"("ownerId", "documentState");

-- CreateIndex
CREATE INDEX "ContractCase_clientId_idx" ON "ContractCase"("clientId");

-- CreateIndex
CREATE INDEX "ContractCase_templateId_idx" ON "ContractCase"("templateId");

-- CreateIndex
CREATE INDEX "ContractCase_financialContractId_idx" ON "ContractCase"("financialContractId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractCase_id_ownerId_key" ON "ContractCase"("id", "ownerId");

-- CreateIndex
CREATE INDEX "ContractPartySnapshot_ownerId_idx" ON "ContractPartySnapshot"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractPartySnapshot_id_ownerId_key" ON "ContractPartySnapshot"("id", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractPartySnapshot_caseId_role_revision_key" ON "ContractPartySnapshot"("caseId", "role", "revision");

-- CreateIndex
CREATE INDEX "ContractCommercialTerms_ownerId_idx" ON "ContractCommercialTerms"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractCommercialTerms_id_ownerId_key" ON "ContractCommercialTerms"("id", "ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractCommercialTerms_caseId_revision_key" ON "ContractCommercialTerms"("caseId", "revision");

-- CreateIndex
CREATE UNIQUE INDEX "ContractPaymentScheduleItem_billingId_key" ON "ContractPaymentScheduleItem"("billingId");

-- CreateIndex
CREATE INDEX "ContractPaymentScheduleItem_ownerId_idx" ON "ContractPaymentScheduleItem"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractPaymentScheduleItem_termsId_sequence_key" ON "ContractPaymentScheduleItem"("termsId", "sequence");

-- CreateIndex
CREATE INDEX "ContractSource_ownerId_type_externalRef_idx" ON "ContractSource"("ownerId", "type", "externalRef");

-- CreateIndex
CREATE INDEX "ContractSource_caseId_idx" ON "ContractSource"("caseId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractSource_id_ownerId_key" ON "ContractSource"("id", "ownerId");

-- CreateIndex
CREATE INDEX "ContractFieldEvidence_caseId_fieldPath_idx" ON "ContractFieldEvidence"("caseId", "fieldPath");

-- CreateIndex
CREATE INDEX "ContractFieldEvidence_ownerId_idx" ON "ContractFieldEvidence"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractDocumentVersion_generatedContractId_key" ON "ContractDocumentVersion"("generatedContractId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractDocumentVersion_previousVersionId_key" ON "ContractDocumentVersion"("previousVersionId");

-- CreateIndex
CREATE INDEX "ContractDocumentVersion_ownerId_idx" ON "ContractDocumentVersion"("ownerId");

-- CreateIndex
CREATE UNIQUE INDEX "ContractDocumentVersion_caseId_versionNumber_key" ON "ContractDocumentVersion"("caseId", "versionNumber");

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_ownerId_fkey" FOREIGN KEY ("ownerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "Client"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "ContractTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_formLinkId_fkey" FOREIGN KEY ("formLinkId") REFERENCES "ContractFormLink"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_financialContractId_fkey" FOREIGN KEY ("financialContractId") REFERENCES "Contract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractPartySnapshot" ADD CONSTRAINT "ContractPartySnapshot_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractPaymentScheduleItem" ADD CONSTRAINT "ContractPaymentScheduleItem_termsId_ownerId_fkey" FOREIGN KEY ("termsId", "ownerId") REFERENCES "ContractCommercialTerms"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractPaymentScheduleItem" ADD CONSTRAINT "ContractPaymentScheduleItem_billingId_fkey" FOREIGN KEY ("billingId") REFERENCES "Billing"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSource" ADD CONSTRAINT "ContractSource_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFieldEvidence" ADD CONSTRAINT "ContractFieldEvidence_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFieldEvidence" ADD CONSTRAINT "ContractFieldEvidence_sourceId_fkey" FOREIGN KEY ("sourceId") REFERENCES "ContractSource"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_termsId_ownerId_fkey" FOREIGN KEY ("termsId", "ownerId") REFERENCES "ContractCommercialTerms"("id", "ownerId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_clientPartyId_ownerId_fkey" FOREIGN KEY ("clientPartyId", "ownerId") REFERENCES "ContractPartySnapshot"("id", "ownerId") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_templateId_fkey" FOREIGN KEY ("templateId") REFERENCES "ContractTemplate"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_generatedContractId_fkey" FOREIGN KEY ("generatedContractId") REFERENCES "GeneratedContract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_previousVersionId_fkey" FOREIGN KEY ("previousVersionId") REFERENCES "ContractDocumentVersion"("id") ON DELETE NO ACTION ON UPDATE CASCADE;


-- ===================================================================
-- Invariantes no banco (o app valida antes; o banco é a última barreira)
-- ===================================================================

-- Partes: documentos só com dígitos e no tamanho certo; tipo coerente.
ALTER TABLE "ContractPartySnapshot" ADD CONSTRAINT "ContractPartySnapshot_documento_formato"
  CHECK ("documentNumber" IS NULL OR "documentNumber" ~ '^([0-9]{11}|[0-9]{14})$');
ALTER TABLE "ContractPartySnapshot" ADD CONSTRAINT "ContractPartySnapshot_documento_tipo"
  CHECK ("documentType" IS NULL OR ("documentType" = 'CPF' AND "documentNumber" ~ '^[0-9]{11}$')
         OR ("documentType" = 'CNPJ' AND "documentNumber" ~ '^[0-9]{14}$'));
ALTER TABLE "ContractPartySnapshot" ADD CONSTRAINT "ContractPartySnapshot_cpf_representante_formato"
  CHECK ("representativeCpf" IS NULL OR "representativeCpf" ~ '^[0-9]{11}$');
ALTER TABLE "ContractPartySnapshot" ADD CONSTRAINT "ContractPartySnapshot_revisao_positiva"
  CHECK ("revision" >= 1);

-- Termos: dinheiro em centavos não negativos, prazo positivo, datas em ordem.
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_valores"
  CHECK ("totalCents" >= 0 AND ("monthlyCents" IS NULL OR "monthlyCents" >= 0));
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_parcelas"
  CHECK ("installmentCount" >= 1);
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_prazo"
  CHECK ("durationValue" >= 1 AND "endDate" >= "startDate");
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_dia_vencimento"
  CHECK ("dueDay" IS NULL OR "dueDay" BETWEEN 1 AND 31);
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_moeda"
  CHECK ("currency" = 'BRL');
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_aviso"
  CHECK ("renewalNoticeDays" IS NULL OR "renewalNoticeDays" >= 0);
ALTER TABLE "ContractCommercialTerms" ADD CONSTRAINT "ContractCommercialTerms_revisao_positiva"
  CHECK ("revision" >= 1);

-- Cronograma: parcela positiva, período coerente.
ALTER TABLE "ContractPaymentScheduleItem" ADD CONSTRAINT "ContractPaymentScheduleItem_valor"
  CHECK ("amountCents" > 0 AND "sequence" >= 1);
ALTER TABLE "ContractPaymentScheduleItem" ADD CONSTRAINT "ContractPaymentScheduleItem_periodo"
  CHECK ("servicePeriodStart" IS NULL OR "servicePeriodEnd" IS NULL OR "servicePeriodEnd" >= "servicePeriodStart");

-- Evidência: confiança entre 0 e 1.
ALTER TABLE "ContractFieldEvidence" ADD CONSTRAINT "ContractFieldEvidence_confianca"
  CHECK ("confidence" IS NULL OR ("confidence" >= 0 AND "confidence" <= 1));

-- Versões: número positivo; no máximo UMA versão vigente (não substituída)
-- por dossiê — editar cria a próxima e substitui a anterior.
ALTER TABLE "ContractDocumentVersion" ADD CONSTRAINT "ContractDocumentVersion_numero_positivo"
  CHECK ("versionNumber" >= 1);
CREATE UNIQUE INDEX "ContractDocumentVersion_uma_vigente"
  ON "ContractDocumentVersion"("caseId") WHERE "status" <> 'SUPERSEDED';

-- Contadores do dossiê não negativos.
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_contadores"
  CHECK ("currentVersionNumber" >= 0 AND "termsRevision" >= 0 AND "partiesRevision" >= 0);

-- ===================================================================
-- Imutabilidade das revisões: corrigir = gravar a próxima revisão.
-- ===================================================================

CREATE OR REPLACE FUNCTION b2c_contract_revision_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION '% é imutável: grave uma nova revisão em vez de alterar a existente', TG_TABLE_NAME
    USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ContractPartySnapshot_imutavel"
  BEFORE UPDATE ON "ContractPartySnapshot"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_revision_immutable();
CREATE TRIGGER "ContractCommercialTerms_imutavel"
  BEFORE UPDATE ON "ContractCommercialTerms"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_revision_immutable();

-- Parcela: só o vínculo com a cobrança pode mudar depois de gravada.
CREATE OR REPLACE FUNCTION b2c_contract_schedule_item_guard() RETURNS trigger AS $$
BEGIN
  IF (NEW."termsId", NEW."sequence", NEW."amountCents", NEW."originalDueDate", NEW."adjustedDueDate",
      NEW."servicePeriodStart", NEW."servicePeriodEnd", NEW."ownerId")
     IS DISTINCT FROM
     (OLD."termsId", OLD."sequence", OLD."amountCents", OLD."originalDueDate", OLD."adjustedDueDate",
      OLD."servicePeriodStart", OLD."servicePeriodEnd", OLD."ownerId") THEN
    RAISE EXCEPTION 'Parcela do cronograma é imutável: grave uma nova revisão dos termos'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ContractPaymentScheduleItem_imutavel"
  BEFORE UPDATE ON "ContractPaymentScheduleItem"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_schedule_item_guard();

-- Versão: o conteúdo congelado nunca muda; versão ASSINADA não muda nada.
-- (templateId/generatedContractId podem virar NULL pelo ON DELETE SET NULL;
-- a identidade do modelo fica congelada em templateFileHash.)
-- Podem mudar: status (DRAFT→APPROVED→SUPERSEDED|SIGNED), supersededAt,
-- arquivos derivados ainda não preenchidos (pdf/renderizador).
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
      NEW."previousVersionId", NEW."authorId", NEW."reason", NEW."createdAt")
     IS DISTINCT FROM
     (OLD."caseId", OLD."ownerId", OLD."versionNumber", OLD."termsId", OLD."clientPartyId",
      OLD."templateFileHash", OLD."filledVariables", OLD."docxPath", OLD."docxHash",
      OLD."previousVersionId", OLD."authorId", OLD."reason", OLD."createdAt") THEN
    RAISE EXCEPTION 'Conteúdo de versão é imutável: crie a próxima versão'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."pdfHash" IS NOT NULL AND NEW."pdfHash" IS DISTINCT FROM OLD."pdfHash" THEN
    RAISE EXCEPTION 'PDF de versão já registrado não pode ser trocado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "ContractDocumentVersion_imutavel"
  BEFORE UPDATE ON "ContractDocumentVersion"
  FOR EACH ROW EXECUTE FUNCTION b2c_contract_version_guard();

-- F1.12: toda tabela nasce com RLS ligado (zero policies).
ALTER TABLE "ContractCase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractPartySnapshot" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractCommercialTerms" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractPaymentScheduleItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractSource" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractFieldEvidence" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractDocumentVersion" ENABLE ROW LEVEL SECURITY;
