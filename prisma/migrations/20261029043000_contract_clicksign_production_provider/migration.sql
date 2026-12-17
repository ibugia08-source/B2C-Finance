-- Habilita o identificador da conexão real, sem ativar envios nem alterar registros.
-- As barreiras de ambiente, aprovação e consentimento continuam no servidor.
BEGIN;
ALTER TABLE "ContractIntegrationConnection"
  DROP CONSTRAINT "ContractIntegrationConnection_provider_check";
ALTER TABLE "ContractIntegrationConnection"
  ADD CONSTRAINT "ContractIntegrationConnection_provider_check"
  CHECK ("provider" IN ('GOOGLE', 'CLICKSIGN_SANDBOX', 'CLICKSIGN_PRODUCTION'));
COMMIT;
