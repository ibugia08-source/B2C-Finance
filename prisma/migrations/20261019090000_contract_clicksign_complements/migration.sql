-- Etapa 7 (complementos): convites/lembretes/avisos registrados separadamente, log de eventos e arquivo JSON.

-- AlterTable
ALTER TABLE "ContractSignatureEnvelope" ADD COLUMN     "eventsLogArtifactId" TEXT;

-- CreateTable
CREATE TABLE "ContractSignatureNotice" (
    "id" TEXT NOT NULL,
    "ownerId" TEXT NOT NULL,
    "envelopeId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "origin" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "recipient" TEXT,
    "providerRef" TEXT,
    "note" TEXT,
    "requestedByLabel" TEXT,
    "observedAt" TIMESTAMPTZ(3),
    "observedByLabel" TEXT,
    "observedNote" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ContractSignatureNotice_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ContractSignatureNotice_envelopeId_kind_idx" ON "ContractSignatureNotice"("envelopeId", "kind");

-- CreateIndex
CREATE INDEX "ContractSignatureNotice_ownerId_idx" ON "ContractSignatureNotice"("ownerId");

-- AddForeignKey
ALTER TABLE "ContractSignatureNotice" ADD CONSTRAINT "ContractSignatureNotice_envelopeId_fkey" FOREIGN KEY ("envelopeId") REFERENCES "ContractSignatureEnvelope"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Avisos: valores fechados; um único convite inicial por envelope; nunca "entregue".
ALTER TABLE "ContractSignatureNotice" ADD CONSTRAINT "ContractSignatureNotice_kind_check" CHECK ("kind" IN ('INITIAL_INVITE', 'REMINDER', 'COMPLETION'));
ALTER TABLE "ContractSignatureNotice" ADD CONSTRAINT "ContractSignatureNotice_origin_check" CHECK ("origin" IN ('ACTIVATION', 'NOTIFY_ENDPOINT', 'PROVIDER_AUTOMATIC'));
ALTER TABLE "ContractSignatureNotice" ADD CONSTRAINT "ContractSignatureNotice_status_check" CHECK ("status" IN ('PROVIDER_ACCEPTED', 'UNVERIFIED', 'UNCERTAIN', 'FAILED', 'NOT_SENT'));
ALTER TABLE "ContractSignatureNotice" ADD CONSTRAINT "ContractSignatureNotice_observation_check"
  CHECK ("observedAt" IS NULL OR length(btrim(coalesce("observedNote", ''))) >= 10);
CREATE UNIQUE INDEX "ContractSignatureNotice_one_initial_invite"
  ON "ContractSignatureNotice"("envelopeId") WHERE "kind" = 'INITIAL_INVITE';
ALTER TABLE "ContractSignatureNotice" ENABLE ROW LEVEL SECURITY;

-- Artefato JSON (log de eventos do provedor).
ALTER TABLE "ContractArtifact" DROP CONSTRAINT "ContractArtifact_format_check";
ALTER TABLE "ContractArtifact" ADD CONSTRAINT "ContractArtifact_format_check"
  CHECK ("format" IN ('BINARY', 'DOCX', 'PDF', 'PNG', 'GOOGLE_DOC', 'JSON'));

-- Log de eventos é write-once como os demais IDs do envelope.
CREATE OR REPLACE FUNCTION b2c_envelope_events_log_guard() RETURNS trigger AS $$
BEGIN
  IF OLD."eventsLogArtifactId" IS NOT NULL AND NEW."eventsLogArtifactId" IS DISTINCT FROM OLD."eventsLogArtifactId" THEN
    RAISE EXCEPTION 'Log de eventos do envelope não muda depois de gravado' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "ContractSignatureEnvelope_events_log_guard" BEFORE UPDATE ON "ContractSignatureEnvelope"
  FOR EACH ROW EXECUTE FUNCTION b2c_envelope_events_log_guard();
