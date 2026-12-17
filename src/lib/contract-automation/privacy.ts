/**
 * MINIMIZAÇÃO DE DADOS PESSOAIS no contexto enviado aos agentes (Etapa 2).
 *
 * Revisão de redação e risco não precisa do número do CPF/CNPJ nem do e-mail:
 * troca por marcadores. A validação cadastral continua local (Etapa 1). O
 * mesmo texto mascarado é usado para conferir as citações devolvidas.
 */

const CNPJ = /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b/g;
const CPF = /\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

export function maskPersonalData(text: string): string {
  return text.replace(CNPJ, "[CNPJ]").replace(CPF, "[CPF]").replace(EMAIL, "[EMAIL]");
}
