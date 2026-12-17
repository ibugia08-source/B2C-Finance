-- 22/10/2026 — Correção AUTORIZADA do cadastro de um signatário ainda NÃO criado na Clicksign.
-- Aditiva: nenhuma tabela, coluna ou gatilho existente muda. O plano autorizado, a autorização, o
-- envelope e a linha do signatário continuam imutáveis (b2c_send_authorization_guard,
-- b2c_envelope_ids_guard, b2c_signer_ids_guard); esta tabela registra o NOVO consentimento humano,
-- específico, que o passo "cadastrar signatário" usa no MESMO envelope.

-- CreateTable
CREATE TABLE "ContractSignerCorrection" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "envelopeId" TEXT NOT NULL,
    "signerId" TEXT NOT NULL,
    "authorizationId" TEXT NOT NULL,
    "approvalId" TEXT NOT NULL,
    "planHash" TEXT NOT NULL,
    "field" TEXT NOT NULL,
    "beforeValue" TEXT NOT NULL,
    "afterValue" TEXT NOT NULL,
    "externalEnvelopeId" TEXT,
    "externalDocumentId" TEXT,
    "providerCheck" JSONB NOT NULL,
    "correctionHash" TEXT NOT NULL,
    "note" TEXT,
    "state" TEXT NOT NULL DEFAULT 'ACTIVE',
    "consentedById" TEXT NOT NULL,
    "consentedByLabel" TEXT NOT NULL,
    "consentedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "appliedAt" TIMESTAMPTZ(3),
    "appliedExternalSignerId" TEXT,
    "revokedAt" TIMESTAMPTZ(3),
    "revokedReason" TEXT,

    CONSTRAINT "ContractSignerCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractSignerCorrection_envelopeId_idx" ON "ContractSignerCorrection"("envelopeId");

-- CreateIndex
CREATE INDEX "ContractSignerCorrection_ownerId_idx" ON "ContractSignerCorrection"("ownerId");

-- AddForeignKey
ALTER TABLE "ContractSignerCorrection" ADD CONSTRAINT "ContractSignerCorrection_caseId_ownerId_fkey" FOREIGN KEY ("caseId", "ownerId") REFERENCES "ContractCase"("id", "ownerId") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSignerCorrection" ADD CONSTRAINT "ContractSignerCorrection_envelopeId_fkey" FOREIGN KEY ("envelopeId") REFERENCES "ContractSignatureEnvelope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ContractSignerCorrection" ADD CONSTRAINT "ContractSignerCorrection_signerId_fkey" FOREIGN KEY ("signerId") REFERENCES "ContractSignatureSigner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Estados e campo: só o nome nesta etapa.
ALTER TABLE "ContractSignerCorrection" ADD CONSTRAINT "ContractSignerCorrection_state_check" CHECK ("state" IN ('ACTIVE', 'REVOKED'));
ALTER TABLE "ContractSignerCorrection" ADD CONSTRAINT "ContractSignerCorrection_field_check" CHECK ("field" = 'name');

-- Uma correção vigente por signatário (dois cliques / duas abas não criam duas).
CREATE UNIQUE INDEX "ContractSignerCorrection_one_active_per_signer" ON "ContractSignerCorrection"("signerId") WHERE "state" = 'ACTIVE';

-- Gatilho: no INSERT confere o vínculo com o envelope, a autorização e a aprovação VIGENTES e que o
-- signatário ainda NÃO foi criado no provedor; depois, conteúdo imutável, aplicação gravada uma vez e
-- revogação só antes de aplicar.
CREATE OR REPLACE FUNCTION b2c_signer_correction_guard() RETURNS trigger AS $$
DECLARE s RECORD; e RECORD; a RECORD; ap RECORD;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW."state" <> 'ACTIVE' OR NEW."appliedAt" IS NOT NULL OR NEW."appliedExternalSignerId" IS NOT NULL OR NEW."revokedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Correção de signatário nasce vigente e não aplicada' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."afterValue" = NEW."beforeValue" OR NEW."afterValue" <> btrim(NEW."afterValue") OR length(NEW."afterValue") NOT BETWEEN 1 AND 120 OR NEW."afterValue" ~ '[[:digit:]]' THEN
      RAISE EXCEPTION 'Correção de signatário: novo nome inválido' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "envelopeId", "ownerId", "name", "externalSignerId" INTO s FROM "ContractSignatureSigner" WHERE "id" = NEW."signerId";
    IF s IS NULL OR s."envelopeId" <> NEW."envelopeId" OR s."ownerId" <> NEW."ownerId" THEN
      RAISE EXCEPTION 'Correção de signatário de outro envelope' USING ERRCODE = 'check_violation';
    END IF;
    IF s."externalSignerId" IS NOT NULL THEN
      RAISE EXCEPTION 'Signatário já criado no provedor: o cadastro não pode ser corrigido' USING ERRCODE = 'check_violation';
    END IF;
    IF s."name" <> NEW."beforeValue" THEN
      RAISE EXCEPTION 'Correção de signatário: valor anterior não confere' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "caseId", "ownerId", "authorizationId", "activatedAt", "canceledAt", "closedEventAt", "externalEnvelopeId", "externalDocumentId" INTO e
      FROM "ContractSignatureEnvelope" WHERE "id" = NEW."envelopeId";
    IF e IS NULL OR e."caseId" <> NEW."caseId" OR e."ownerId" <> NEW."ownerId" OR e."authorizationId" <> NEW."authorizationId" THEN
      RAISE EXCEPTION 'Correção de signatário não confere com o envelope' USING ERRCODE = 'check_violation';
    END IF;
    IF e."activatedAt" IS NOT NULL OR e."canceledAt" IS NOT NULL OR e."closedEventAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Envelope já ativado, cancelado ou encerrado: o cadastro não pode ser corrigido' USING ERRCODE = 'check_violation';
    END IF;
    IF e."externalEnvelopeId" IS DISTINCT FROM NEW."externalEnvelopeId" OR e."externalDocumentId" IS DISTINCT FROM NEW."externalDocumentId" THEN
      RAISE EXCEPTION 'Correção de signatário: envelope/documento no provedor não conferem' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "state", "approvalId", "planHash" INTO a FROM "ContractSendAuthorization" WHERE "id" = NEW."authorizationId";
    IF a IS NULL OR a."state" <> 'ACTIVE' OR a."approvalId" <> NEW."approvalId" OR a."planHash" <> NEW."planHash" THEN
      RAISE EXCEPTION 'Correção de signatário exige a autorização de envio original vigente' USING ERRCODE = 'check_violation';
    END IF;
    SELECT "state" INTO ap FROM "ContractApproval" WHERE "id" = NEW."approvalId";
    IF ap IS NULL OR ap."state" <> 'ACTIVE' THEN
      RAISE EXCEPTION 'Correção de signatário exige a aprovação documental vigente' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW."ownerId", NEW."caseId", NEW."envelopeId", NEW."signerId", NEW."authorizationId", NEW."approvalId", NEW."planHash", NEW."field",
      NEW."beforeValue", NEW."afterValue", NEW."externalEnvelopeId", NEW."externalDocumentId", NEW."providerCheck", NEW."correctionHash",
      NEW."note", NEW."consentedById", NEW."consentedByLabel", NEW."consentedAt")
     IS DISTINCT FROM
     (OLD."ownerId", OLD."caseId", OLD."envelopeId", OLD."signerId", OLD."authorizationId", OLD."approvalId", OLD."planHash", OLD."field",
      OLD."beforeValue", OLD."afterValue", OLD."externalEnvelopeId", OLD."externalDocumentId", OLD."providerCheck", OLD."correctionHash",
      OLD."note", OLD."consentedById", OLD."consentedByLabel", OLD."consentedAt") THEN
    RAISE EXCEPTION 'Correção de signatário é imutável: revogue e registre outra' USING ERRCODE = 'check_violation';
  END IF;
  IF (OLD."appliedAt" IS NOT NULL AND NEW."appliedAt" IS DISTINCT FROM OLD."appliedAt")
     OR (OLD."appliedExternalSignerId" IS NOT NULL AND NEW."appliedExternalSignerId" IS DISTINCT FROM OLD."appliedExternalSignerId") THEN
    RAISE EXCEPTION 'Aplicação da correção é gravada uma única vez' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD."state" = 'REVOKED' AND (NEW."state", NEW."revokedAt", NEW."revokedReason", NEW."appliedAt") IS DISTINCT FROM (OLD."state", OLD."revokedAt", OLD."revokedReason", OLD."appliedAt") THEN
    RAISE EXCEPTION 'Correção de signatário revogada não muda mais' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW."state" = 'REVOKED' AND OLD."state" = 'ACTIVE' THEN
    IF OLD."appliedAt" IS NOT NULL OR NEW."appliedAt" IS NOT NULL THEN
      RAISE EXCEPTION 'Correção já aplicada no provedor não pode ser revogada' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW."revokedAt" IS NULL OR NEW."revokedReason" IS NULL THEN
      RAISE EXCEPTION 'Revogação exige data e motivo' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW."appliedAt" IS NOT NULL AND NEW."state" <> 'ACTIVE' THEN
    RAISE EXCEPTION 'Só correção vigente é aplicada' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSignerCorrection_guard" BEFORE INSERT OR UPDATE ON "ContractSignerCorrection"
  FOR EACH ROW EXECUTE FUNCTION b2c_signer_correction_guard();

ALTER TABLE "ContractSignerCorrection" ENABLE ROW LEVEL SECURITY;
