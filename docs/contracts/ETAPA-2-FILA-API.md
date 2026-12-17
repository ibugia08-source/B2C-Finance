# Etapa 2 — fila, API e auditoria da automação (15/10/2026)

Branch local `feat/contratos-etapa-1-dominio` (a mesma da Etapa 1). Nada
publicado. As migrações foram aplicadas só no banco de testes local. Nenhum
workflow n8n foi ativado ou executado.

## O que existe agora

- **Fila no Finance** (`ContractAutomationTask`): o n8n só reserva uma tarefa
  por execução e devolve o resultado. A tarefa é única por (dono, tipo, chave
  de negócio), ou seja, a mesma etapa da mesma versão existe uma vez só.
- **Reserva (lease)** com prazo de 60 a 900 s e token opaco
  `HMAC(segredo, claimId:taskId)`. Só o hash fica no banco. O claim é atômico
  (`FOR UPDATE SKIP LOCKED`). Toda conclusão é cercada: só vale com o token
  vigente e antes do prazo, então um worker antigo recebe 409 e não altera nada.
- **Claim durável** (`ContractAutomationClaim`): a mesma chave
  (workflow+execução+canal) devolve a mesma reserva mesmo depois do TTL da
  `Idempotency-Key` HTTP. Uma chave nunca reserva uma segunda tarefa.
- **Operações de provedor** (`ContractProviderOperation`): têm checkpoint antes
  da chamada externa e são únicas por (dono, operação, chave de negócio). Um
  resultado ambíguo vira `UNKNOWN`/`NEEDS_RECONCILIATION`, nunca repetição cega.
  Nenhum lock SQL fica aberto durante a chamada.
- **Inbox** (`ContractIntegrationInbox`): deduplica callbacks por provedor,
  ambiente e id do evento, e valida a versão.
- **Outbox** (`ContractIntegrationOutbox`): versão criada e entrada do
  formulário geram fatos na mesma transação. A agenda os transforma em tarefas
  **só com o feature flag `contract_automation` ligado** no workspace. O padrão
  é desligado.
- **Pipeline**: versão nova dispara `commercial_reviewer` e `risk_reviewer`; os
  dois concluídos disparam `final_reviewer`; ao final o dossiê vai para
  `READY_FOR_APPROVAL` ou `CHANGES_REQUIRED`, **nunca** `APPROVED`. A entrada do
  formulário dispara `extractor`, cuja extração vira evidência pendente de
  decisão humana sem alterar a ficha.
- **Fila de atenção** em `/contratos`. Uma pessoa com `contratos.editar` pode
  repetir a tarefa ou conciliar ("aconteceu" / "não aconteceu"). Não existe
  rota de API para isso.

## API — `/api/v1/contract-automation`

| Rota | Scope | Observação |
|---|---|---|
| `POST /tick` | `contract_automation.tick` | recupera leases vencidos, encerra versões substituídas, despacha a outbox |
| `POST /tasks/claim` | `claim_ai` ou `claim_operation` (pelo canal) | `data.task` ou `null` |
| `POST /tasks/{id}/ai-context` | `contract_automation.ai_context` | pedido Responses montado pelo backend |
| `POST /tasks/{id}/ai-result` | `contract_automation.ai_result` | valida tudo antes de aceitar |
| `POST /tasks/{id}/execute` | `contract_automation.execute_operation` | um passo do `kind` gravado |

As rotas usam `defineEndpoint` (conta de serviço, dono derivado da credencial,
`Idempotency-Key`, trilha `ApiActivity`). Os corpos são `.strict()`: URL,
ferramenta, SQL ou `ownerId` no corpo dá 400. Com `X-B2C-Identity`, os scopes
de automação são removidos e a chamada dá 403. `contracts.approve`,
`contracts.send` e `contract_automation.approve` estão em `FORBIDDEN_SCOPES`.
Essas escritas ficam em `API_SYSTEM_WRITE_OPERATIONS`, fora do catálogo de
ferramentas do agente de conversa. A documentação está na OpenAPI
(`docs/api/openapi.json`).

Códigos novos: `lease_conflict`, `lease_expired`, `stale_version`,
`channel_mismatch`, `context_mismatch`, `context_too_large`,
`protocol_unsupported`.

## Provedores

Não há chamada real de Google, Clicksign, OpenAI ou renderizador. Todo
adaptador de produção responde `NOT_IMPLEMENTED`: a tarefa vai para atenção com
`OPERATION_NOT_IMPLEMENTED:<kind>`. Operações `clicksign_*` param antes, com
`HUMAN_SEND_AUTHORIZATION_REQUIRED`. A aprovação humana só existe a partir da
Etapa 7. Os testes usam adaptadores simulados
(`setOperationAdapterForTests`, que só funciona sob Vitest).

## IA

Os prompts e o schema vêm de `docs/contracts/agentes`. O arquivo
`src/lib/contract-automation/agent-assets.generated.ts` é gerado por
`node scripts/contracts/gerar-agentes.mjs`, e um teste confere a sincronia.

- **Modelos permitidos:** `gpt-6.1-sol` (padrão) e `gpt-6-astra`.
  `CONTRACT_AI_MODEL_<PERFIL>` troca o modelo de um perfil, mas só dentro dessa
  lista.
- **Contexto enviado:** CPF, CNPJ e e-mail são trocados por marcadores. As
  fontes vão delimitadas e marcadas como dados. Acima de 200.000 caracteres a
  resposta é 422 e a tarefa vai para atenção, sem truncar.
- **Validação do resultado:** schema completo, perfil, `baseVersionId`, fontes
  existentes, citação literal, caminhos permitidos e `beforeValue`. Revisores
  não podem propor alterações. Alteração de cláusula é recusada até existirem
  blocos versionados (Etapa 4).

## Compatibilidade com os workflows

`integrations/n8n/contracts/` guarda cópias dos três JSONs do pacote. A única
mudança são os ids-placeholder de credencial, normalizados para
`CONFIGURAR_[A-Z0-9_]+` por causa do verificador de segredos. Os testes
conferem:

- rotas, método, cabeçalhos e corpos (as expressões dos nós são avaliadas);
- catálogos de tipos, modelos e estados iguais entre workflow, API e banco;
- os nós Code rodando contra as respostas reais da API.

O verificador original do pacote (`validate-package.mjs`) continua `PASS`.

## Pendências

1. ~~Segredo do lease~~ — fechado na Etapa 3: `CONTRACT_AUTOMATION_LEASE_SECRET` obrigatório em produção (503 sem ele), rotação com `_PREVIOUS`. Ver ETAPA-3-GOOGLE.md.
2. **Credenciais:** criar as três contas de serviço (Agenda, IA, Operações) com
   os scopes mínimos no ambiente de homologação, e só então trocar `apiBase` e
   `enabled` nos workflows.
3. ~~`pausedConnections`~~ — desde a Etapa 3 conta as conexões Google em `NEEDS_RECONNECT`/`INSUFFICIENT_SCOPE`.
4. **Callbacks:** as rotas de webhook (renderizador, Clicksign) chegam nas
   Etapas 4 e 7 e vão usar `receiveProviderEvent`.
5. **Drift preexistente do schema:** o mesmo da Etapa 1, excluído das três
   migrações.
6. ~~Conciliação sem evidência~~ — desde a Etapa 3 exige referência, justificativa e pessoa identificada.
