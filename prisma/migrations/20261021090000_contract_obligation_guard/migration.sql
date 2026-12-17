-- Etapa 9A: parcela de contrato ASSINADO (Billing com contractObligationKey) não muda condição por edição.
-- Valor, vencimento e competência só mudam com a marca de transação b2c.obligation_change='on',
-- ligada apenas pelos ajustes explícitos (prorrogação com motivo, ajuste registrado, realinhar ao
-- cronograma assinado). Cliente e acordo de uma obrigação nunca mudam. Status (pagamento,
-- cancelamento com motivo, renegociação) segue pelos fluxos existentes.
CREATE OR REPLACE FUNCTION b2c_billing_obligation_lock() RETURNS trigger AS $$
BEGIN
  IF OLD."contractObligationKey" IS NULL THEN
    RETURN NEW;
  END IF;
  IF (NEW."clientId", NEW."contractId") IS DISTINCT FROM (OLD."clientId", OLD."contractId") THEN
    RAISE EXCEPTION 'Parcela de contrato assinado: cliente e acordo não mudam (renegociação ou aditivo)' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW."amount", NEW."dueDate", NEW."competenceMonth", NEW."competenceYear")
       IS DISTINCT FROM (OLD."amount", OLD."dueDate", OLD."competenceMonth", OLD."competenceYear")
     AND coalesce(current_setting('b2c.obligation_change', true), '') <> 'on' THEN
    RAISE EXCEPTION 'Parcela de contrato assinado: valor, vencimento e competência só mudam por ajuste explícito, renegociação ou aditivo' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER "Billing_obligation_lock" BEFORE UPDATE ON "Billing" FOR EACH ROW EXECUTE FUNCTION b2c_billing_obligation_lock();
