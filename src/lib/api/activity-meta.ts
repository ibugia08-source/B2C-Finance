/**
 * CATÁLOGO DE AÇÕES DA API (28/09/2026) — sem dependência de servidor (a
 * tela de Atividades importa daqui). Cada rota declara a ação em
 * `defineEndpoint({ action })`; as de ESCRITA declaram também a operação de
 * idempotência. docs/API_AUDIT_IDEMPOTENCY.md.
 */

export type WriteOperation = {
  /** Scope que a rota de escrita vai exigir. */
  scope: string;
  label: string;
  entityType: string;
};

/**
 * Escritas previstas (casos prioritários). A infraestrutura — Idempotency-Key
 * obrigatória, replay, trilha — já vale para elas; as rotas públicas entram
 * na fase de escrita, cada uma apontando para uma operação daqui.
 */
export const API_WRITE_OPERATIONS = {
  "payments.register": { scope: "receivables.register_payment", label: "Pagamento registrado", entityType: "Billing" },
  "receivables.remove_from_month": { scope: "receivables.remove_from_month", label: "Cobrança removida do mês", entityType: "Billing" },
  "clients.create": { scope: "clients.create", label: "Cliente cadastrado", entityType: "Client" },
  "expenses.create": { scope: "expenses.create", label: "Despesa lançada", entityType: "Transaction" },
  "expenses.pay": { scope: "expenses.pay", label: "Despesa marcada como paga", entityType: "Transaction" },
  "upsells.create": { scope: "upsells.create", label: "Upsell cadastrado", entityType: "Upsell" },
  "client_status.change": { scope: "client_status.write", label: "Status do cliente alterado", entityType: "Client" },
  "clients.update": { scope: "clients.update", label: "Cliente atualizado", entityType: "Client" },
  "expenses.update": { scope: "expenses.update", label: "Despesa atualizada", entityType: "Transaction" },
  "upsells.update": { scope: "upsells.update", label: "Upsell atualizado", entityType: "Upsell" },
  "routine.complete": { scope: "routine.write", label: "Ação da rotina concluída", entityType: "RoutineAction" },
} as const satisfies Record<string, WriteOperation>;

/**
 * Escritas SÓ DE MÁQUINA (workflows n8n de contratos, Etapa 2). Ficam fora de
 * API_WRITE_OPERATIONS de propósito: aquela lista é também o catálogo de
 * ferramentas do agente de conversa (lib/api/agent/catalog), e o agente não
 * pode reservar tarefas nem devolver resultados de contrato.
 */
export const API_SYSTEM_WRITE_OPERATIONS = {
  "contract_automation.tick": { scope: "contract_automation.tick", label: "Agenda de contratos executada", entityType: "ContractAutomation" },
  "contract_automation.claim": { scope: "contract_automation.claim_ai", label: "Tarefa de contrato reservada", entityType: "ContractAutomationTask" },
  "contract_automation.ai_context": { scope: "contract_automation.ai_context", label: "Contexto de IA entregue", entityType: "ContractAutomationTask" },
  "contract_automation.ai_result": { scope: "contract_automation.ai_result", label: "Resultado de IA recebido", entityType: "ContractAutomationTask" },
  "contract_automation.execute": { scope: "contract_automation.execute_operation", label: "Operação de contrato executada", entityType: "ContractAutomationTask" },
  "contract_automation.alert": { scope: "contract_automation.alert", label: "Alerta interno de falha do workflow (só códigos)", entityType: "ContractAutomationAlert" },
} as const satisfies Record<string, WriteOperation>;

/** Escritas que o agente de conversa pode propor. */
export type AgentWriteOperationKey = keyof typeof API_WRITE_OPERATIONS;
export type WriteOperationKey = AgentWriteOperationKey | keyof typeof API_SYSTEM_WRITE_OPERATIONS;

export const API_READ_ACTIONS: Record<string, string> = {
  me: "Conferiu a credencial",
  "identities.resolve": "Identificou quem fala (Telegram/WhatsApp)",
  "identities.recipients": "Consultou quem recebe relatório/aviso",
  "knowledge.documents": "Baixou a base de conhecimento (indexação)",
  "agent_actions.propose": "Agente propôs uma ação (aguarda confirmação)",
  "agent_actions.list": "Consultou ações pendentes do agente",
  "agent_actions.get": "Consultou uma ação do agente",
  "agent_actions.confirm": "Usuário confirmou ação do agente",
  "agent_actions.cancel": "Usuário cancelou ação do agente",
  health: "Verificou a API",
  search: "Buscou clientes",
  "dashboard.summary": "Consultou indicadores",
  "clients.list": "Consultou clientes",
  "clients.get": "Consultou cliente",
  "clients.status_history": "Consultou histórico de status",
  "receivables.list": "Consultou recebimentos",
  "receivables.get": "Consultou recebimento",
  "receivables.delinquency": "Consultou a inadimplência",
  "expenses.list": "Consultou despesas",
  "expenses.get": "Consultou despesa",
  "expenses.overdue": "Consultou despesas vencidas",
  "cash.summary": "Consultou o caixa",
  "upsells.list": "Consultou upsells",
  "upsells.get": "Consultou upsell",
  "routine.daily": "Consultou a rotina do dia",
  "reports.daily": "Gerou relatório do dia",
  "reports.monthly": "Gerou relatório do mês",
  "reports.recebimentos_mes": "Consultou os recebimentos do mês (lista)",
  "reports.clientes_ativos": "Consultou os clientes ativos do mês (lista)",
  "reports.pagou_falta": "Consultou quem pagou e quem falta no mês",
};

export function actionLabel(action: string): string {
  return (
    (API_WRITE_OPERATIONS as Record<string, WriteOperation>)[action]?.label ??
    (API_SYSTEM_WRITE_OPERATIONS as Record<string, WriteOperation>)[action]?.label ??
    API_READ_ACTIONS[action] ??
    action
  );
}

export const SOURCE_LABEL: Record<string, string> = {
  WEB: "Web",
  API: "API",
  N8N: "n8n",
  WHATSAPP: "WhatsApp",
  TELEGRAM: "Telegram",
  SYSTEM: "Sistema",
};

export const RESULT_LABEL: Record<string, string> = {
  SUCCESS: "Sucesso",
  ERROR: "Erro",
  DENIED: "Negado",
  REPLAYED: "Repetição (idempotente)",
};

/** Retenção (dias). Leitura é volumosa e vale pouco depois; escrita é fato. */
export const RETENCAO_DIAS = { READ: 30, WRITE: 400 } as const;
export const IDEMPOTENCY_TTL_DIAS = 30;
