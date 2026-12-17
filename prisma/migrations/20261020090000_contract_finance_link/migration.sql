-- Etapa 8: vínculo dossiê ↔ financeiro, obrigações permanentes, isolamento de teste, renovação expressa e legado.

-- AlterTable
ALTER TABLE "Billing" ADD COLUMN     "contractObligationKey" TEXT,
ADD COLUMN     "isTest" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "Contract" ADD COLUMN     "isTest" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "renewalOfContractId" TEXT;

-- AlterTable
ALTER TABLE "ContractCase" ADD COLUMN     "renewalOfCaseId" TEXT,
ADD COLUMN     "serviceEndDate" DATE,
ADD COLUMN     "serviceEndedById" TEXT;

-- CreateTable
CREATE TABLE "ContractFinancialReconciliation" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "versionId" TEXT NOT NULL,
    "termsId" TEXT NOT NULL,
    "envelopeId" TEXT,
    "source" TEXT NOT NULL,
    "environment" TEXT NOT NULL,
    "state" TEXT NOT NULL DEFAULT 'PROPOSED',
    "decision" TEXT,
    "financialContractId" TEXT,
    "proposal" JSONB NOT NULL,
    "proposalHash" TEXT NOT NULL,
    "result" JSONB NOT NULL DEFAULT '[]',
    "isTest" BOOLEAN NOT NULL DEFAULT false,
    "note" TEXT,
    "confirmedById" TEXT,
    "confirmedByLabel" TEXT,
    "confirmedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "ContractFinancialReconciliation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ContractLegacyLink" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "clientId" TEXT,
    "otherClientId" TEXT,
    "financialContractId" TEXT,
    "generatedContractId" TEXT,
    "caseId" TEXT,
    "decision" TEXT NOT NULL,
    "criteria" JSONB NOT NULL DEFAULT '[]',
    "signatureEvidence" TEXT NOT NULL DEFAULT 'NOT_ASSESSED',
    "note" TEXT,
    "decidedById" TEXT NOT NULL,
    "decidedByLabel" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractLegacyLink_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractFinancialReconciliation_caseId_idx" ON "ContractFinancialReconciliation"("caseId");

-- CreateIndex
CREATE INDEX "ContractFinancialReconciliation_ownerId_idx" ON "ContractFinancialReconciliation"("ownerId");

-- CreateIndex
CREATE INDEX "ContractLegacyLink_ownerId_idx" ON "ContractLegacyLink"("ownerId");

-- CreateIndex
CREATE INDEX "ContractLegacyLink_clientId_idx" ON "ContractLegacyLink"("clientId");

-- AddForeignKey
ALTER TABLE "Contract" ADD CONSTRAINT "Contract_renewalOfContractId_fkey" FOREIGN KEY ("renewalOfContractId") REFERENCES "Contract"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractCase" ADD CONSTRAINT "ContractCase_renewalOfCaseId_fkey" FOREIGN KEY ("renewalOfCaseId") REFERENCES "ContractCase"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_caseId_fkey" FOREIGN KEY ("caseId") REFERENCES "ContractCase"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_financialContractId_fkey" FOREIGN KEY ("financialContractId") REFERENCES "Contract"("id") ON DELETE NO ACTION ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractLegacyLink" ADD CONSTRAINT "ContractLegacyLink_financialContractId_fkey" FOREIGN KEY ("financialContractId") REFERENCES "Contract"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Obrigação contratual: UMA cobrança por parcela, para sempre (inclusive cancelada).
-- Retry, callback repetido, confirmação dupla e nova versão documental não criam outra.
CREATE UNIQUE INDEX "Billing_contractObligationKey_key" ON "Billing"("contractObligationKey") WHERE "contractObligationKey" IS NOT NULL;
ALTER TABLE "Billing" ADD CONSTRAINT "Billing_contractObligationKey_format"
  CHECK ("contractObligationKey" IS NULL OR "contractObligationKey" ~ '^case:[a-z0-9]+:seq:[0-9]+$');

-- Registro de TESTE nunca vira real (nem o contrário) por simples alteração.
CREATE OR REPLACE FUNCTION b2c_is_test_immutable() RETURNS trigger AS $$
BEGIN
  IF NEW."isTest" IS DISTINCT FROM OLD."isTest" THEN
    RAISE EXCEPTION 'Marca de teste é imutável: registro de teste não vira real' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE OR REPLACE FUNCTION b2c_billing_obligation_guard() RETURNS trigger AS $$
BEGIN
  IF NEW."isTest" IS DISTINCT FROM OLD."isTest" THEN
    RAISE EXCEPTION 'Marca de teste é imutável: registro de teste não vira real' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."contractObligationKey" IS NOT NULL AND NEW."contractObligationKey" IS DISTINCT FROM OLD."contractObligationKey" THEN
    RAISE EXCEPTION 'Obrigação contratual da cobrança é permanente' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "Contract_is_test_guard" BEFORE UPDATE ON "Contract" FOR EACH ROW EXECUTE FUNCTION b2c_is_test_immutable();
CREATE TRIGGER "Billing_is_test_guard" BEFORE UPDATE ON "Billing" FOR EACH ROW EXECUTE FUNCTION b2c_billing_obligation_guard();

-- Cobrança de teste só em acordo de teste (e real só em real).
CREATE OR REPLACE FUNCTION b2c_billing_test_matches_contract() RETURNS trigger AS $$
DECLARE c_test boolean;
BEGIN
  IF NEW."contractId" IS NOT NULL THEN
    SELECT "isTest" INTO c_test FROM "Contract" WHERE "id" = NEW."contractId";
    IF c_test IS DISTINCT FROM NEW."isTest" THEN
      RAISE EXCEPTION 'Cobrança e acordo devem ser ambos de teste ou ambos reais' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "Billing_test_matches_contract" BEFORE INSERT OR UPDATE OF "contractId", "isTest" ON "Billing" FOR EACH ROW EXECUTE FUNCTION b2c_billing_test_matches_contract();

-- Conciliação financeira.
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_state_check" CHECK ("state" IN ('PROPOSED', 'CONFIRMED', 'SUPERSEDED'));
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_source_check" CHECK ("source" IN ('CLICKSIGN', 'LEGACY_DECLARATION'));
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_environment_check" CHECK ("environment" IN ('production', 'sandbox', 'legacy'));
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_decision_check" CHECK ("decision" IS NULL OR "decision" IN ('LINK_EXISTING', 'CREATE_NEW'));
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_confirmed_check"
  CHECK ("state" <> 'CONFIRMED' OR ("decision" IS NOT NULL AND "financialContractId" IS NOT NULL AND "confirmedById" IS NOT NULL AND "confirmedAt" IS NOT NULL));
-- Sandbox jamais confirma efeito real: só registros sintéticos de teste.
ALTER TABLE "ContractFinancialReconciliation" ADD CONSTRAINT "ContractFinancialReconciliation_sandbox_check"
  CHECK (("environment" = 'sandbox') = "isTest" OR "state" <> 'CONFIRMED');
CREATE UNIQUE INDEX "ContractFinancialReconciliation_one_open_per_version" ON "ContractFinancialReconciliation"("versionId") WHERE "state" = 'PROPOSED';
CREATE UNIQUE INDEX "ContractFinancialReconciliation_one_confirmed_per_version" ON "ContractFinancialReconciliation"("versionId") WHERE "state" = 'CONFIRMED';

CREATE OR REPLACE FUNCTION b2c_fin_reconciliation_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."state" = 'CONFIRMED' THEN
    IF NEW."state" NOT IN ('CONFIRMED', 'SUPERSEDED')
       OR (NEW."decision", NEW."financialContractId", NEW."proposal", NEW."proposalHash", NEW."result", NEW."isTest", NEW."confirmedById", NEW."confirmedAt", NEW."versionId", NEW."caseId", NEW."environment")
          IS DISTINCT FROM
          (OLD."decision", OLD."financialContractId", OLD."proposal", OLD."proposalHash", OLD."result", OLD."isTest", OLD."confirmedById", OLD."confirmedAt", OLD."versionId", OLD."caseId", OLD."environment") THEN
      RAISE EXCEPTION 'Conciliação confirmada é imutável (só pode ser substituída)' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF OLD."state" = 'SUPERSEDED' AND NEW."state" <> 'SUPERSEDED' THEN
    RAISE EXCEPTION 'Conciliação substituída não volta a valer' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractFinancialReconciliation_guard" BEFORE UPDATE ON "ContractFinancialReconciliation" FOR EACH ROW EXECUTE FUNCTION b2c_fin_reconciliation_guard();

-- Legado: decisões explícitas, uma por acordo / par de clientes; evidência nunca inventada.
ALTER TABLE "ContractLegacyLink" ADD CONSTRAINT "ContractLegacyLink_kind_check" CHECK ("kind" IN ('FINANCIAL_CONTRACT', 'DUPLICATE_CLIENTS'));
ALTER TABLE "ContractLegacyLink" ADD CONSTRAINT "ContractLegacyLink_decision_check" CHECK ("decision" IN ('LINKED', 'NO_DOCUMENT', 'KEEP_SEPARATE'));
ALTER TABLE "ContractLegacyLink" ADD CONSTRAINT "ContractLegacyLink_evidence_check" CHECK ("signatureEvidence" IN ('LEGACY_DECLARATION', 'NONE', 'NOT_ASSESSED'));
ALTER TABLE "ContractLegacyLink" ADD CONSTRAINT "ContractLegacyLink_shape_check" CHECK (
  ("kind" = 'FINANCIAL_CONTRACT' AND "financialContractId" IS NOT NULL AND "decision" IN ('LINKED', 'NO_DOCUMENT') AND ("decision" <> 'LINKED' OR "generatedContractId" IS NOT NULL OR "caseId" IS NOT NULL))
  OR ("kind" = 'DUPLICATE_CLIENTS' AND "clientId" IS NOT NULL AND "otherClientId" IS NOT NULL AND "clientId" < "otherClientId" AND "decision" = 'KEEP_SEPARATE'));
CREATE UNIQUE INDEX "ContractLegacyLink_one_per_contract" ON "ContractLegacyLink"("financialContractId") WHERE "kind" = 'FINANCIAL_CONTRACT';
CREATE UNIQUE INDEX "ContractLegacyLink_one_per_document" ON "ContractLegacyLink"("generatedContractId") WHERE "generatedContractId" IS NOT NULL;
CREATE UNIQUE INDEX "ContractLegacyLink_one_per_client_pair" ON "ContractLegacyLink"("clientId", "otherClientId") WHERE "kind" = 'DUPLICATE_CLIENTS';
CREATE OR REPLACE FUNCTION b2c_legacy_link_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Decisão de legado é imutável: registre uma nova decisão' USING ERRCODE = 'check_violation';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractLegacyLink_immutable" BEFORE UPDATE ON "ContractLegacyLink" FOR EACH ROW EXECUTE FUNCTION b2c_legacy_link_immutable();

ALTER TABLE "ContractFinancialReconciliation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "ContractLegacyLink" ENABLE ROW LEVEL SECURITY;
