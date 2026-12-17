/**
 * POLÍTICA DE REVISÃO POR VERSÃO (26/10/2026) — "MODELO APROVADO".
 *
 * O usuário cadastra modelos que JÁ revisou. Para documentos gerados desses modelos o Finance preenche as
 * variáveis {{ }}, mostra o PDF, aplica pedidos expressos pelo chat e, depois da aprovação humana, envia à
 * assinatura. Não reavalia cláusulas fixas (renovação, serviços, garantias, foro, dados da B2C):
 *  · nenhum revisor de IA é obrigatório nem enfileirado sozinho (comercial, riscos, final); a pesquisa
 *    jurídica nunca é exigida e só existe a pedido de uma pessoa (não há enfileiramento automático);
 *  · a aprovação exige só o técnico: versão atual, PDF íntegro e congelado, verificações determinísticas
 *    vigentes sem problema de integridade (variável sem valor, DOCX/PDF/hash), variável coerente com a
 *    ficha, documento fiscal das partes válido e — dado SUBSTITUÍDO que seja de outro cliente — decisão
 *    explícita; o texto fixo do modelo nunca é confundido com dado de outro cliente;
 *  · achados antigos de agentes/regras de conteúdo continuam no histórico, sem bloquear e sem serem
 *    marcados como resolvidos.
 *
 * Só contratos ainda NÃO ENVIADOS: tarefas/histórico de dossiês enviados ou assinados não são tocados.
 *
 * QUAIS VERSÕES: geradas de uma VERSÃO da biblioteca de modelos (`templateVersionId`), inclusive rascunhos
 * já existentes e versões do chat/propostas/restauração. Ficam no fluxo anterior (LEGADO): acervo/legado sem
 * versão de modelo e DOCX importado de edição externa (o texto não sai do modelo aprovado).
 */

export type ReviewPolicy = "MODELO_APROVADO" | "LEGADO";

export function reviewPolicyOf(v: { templateVersionId: string | null; origin: string | null }): ReviewPolicy {
  return v.templateVersionId && v.origin !== "EXTERNAL_EDIT" ? "MODELO_APROVADO" : "LEGADO";
}

/** Revisores de IA que a política "modelo aprovado" não exige nem enfileira automaticamente. */
export const REVIEW_AGENT_KINDS = ["commercial_reviewer", "risk_reviewer", "final_reviewer"] as const;

/**
 * Achados que, no fluxo "modelo aprovado", ainda impedem aprovar (só técnicos e de dado substituído).
 * Integridade (`blocksHumanReview`: variável sem valor, DOCX/PDF ausente ou divergente) entra pela
 * prontidão; aqui, os demais técnicos.
 */
export const TECHNICAL_FIX_CODES = new Set([
  "VARIABLE_DIVERGES_FROM_FICHA",
  "COMPANY_DOCUMENT_INVALID",
  "REPRESENTATIVE_CPF_IS_CNPJ",
  "REPRESENTATIVE_CPF_INVALID",
]);

/** Dado de outro cliente / documento desconhecido em conteúdo SUBSTITUÍDO: decisão explícita. */
export const ISOLATION_CODES = new Set(["OTHER_CLIENT_DATA", "UNKNOWN_DOCUMENT_NUMBER"]);
