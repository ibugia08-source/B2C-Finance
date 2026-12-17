<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/03-CONTRATO-DE-INTEGRACAO.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Contrato de integração Finance ↔ n8n v1

Esta é uma API NOVA a implementar. Nenhuma rota descrita abaixo deve ser considerada existente no código analisado. Prefixo `/api/v1/contract-automation`; endpoints UI específicos ficam sob `/api/v1/contract-cases` e `/api/v1/contract-integrations`.

## Autenticação e envelope

Reutilizar conta de serviço e `defineEndpoint` existentes; `Authorization: Bearer <token>`. Owner vem da conta; limitar conexões e tarefas ao mesmo owner. n8n não envia identity humana para se fazer passar por aprovador.

Resposta normal: `{ "success": true, "data": {...}, "meta": { "requestId": "..." } }`.
Erros seguem o padrão da API atual com código estável. Não retornar chave de provedor, credencial OAuth, stack ou texto contratual em erro.

Headers: `X-B2C-Source: n8n-contracts`, `X-Request-Id`, `Idempotency-Key` para POST. Chaves de claim usam workflow+execution+canal. Operações de negócio possuem unicidade durável adicional, independente do TTL da idempotência HTTP atual.

Scopes novos: `contract_automation.tick`, `contract_automation.claim_ai`, `contract_automation.ai_context`, `contract_automation.ai_result`, `contract_automation.claim_operation`, `contract_automation.execute_operation`. Idealmente três credenciais, uma por workflow. Não reutilizar o token do Telegram por conveniência. `contracts.approve` e permissão humana de envio não são concedidas aos workers.

## 1. POST /tick

Body: `{ "protocolVersion": "1", "executionId": "<n8n execution id>" }`.

Resposta: `{ "success": true, "data": { "enqueued": 0, "recovered": 0, "pausedConnections": 0 }, "meta": { "requestId": "..." } }`.

Operação curta. Enfileira sincronizações Forms vencidas, próximas etapas elegíveis, processamento de eventos já recebidos e artefatos pendentes. Recupera lease expirado respeitando o estado do efeito externo. Não chama IA, não envia mensagens e não consulta Clicksign por polling. Cada janela de sincronização/conexão tem chave única.

## 2. POST /tasks/claim

Body: `{ "protocolVersion": "1", "channel": "AI" | "OPERATION", "executionId": "...", "leaseSeconds": 600 }`.

Resposta sem trabalho: `{ "success": true, "data": { "task": null } }`.

Resposta com trabalho:

```json
{
  "success": true,
  "data": {
    "task": {
      "id": "task_uuid",
      "channel": "AI",
      "kind": "commercial_reviewer",
      "caseId": "case_uuid",
      "versionId": "version_uuid",
      "leaseToken": "opaque_random_per_claim",
      "leaseExpiresAt": "2026-10-15T15:10:00Z",
      "attempt": 1
    }
  }
}
```

Uma tarefa por execução evita ambiguidade do item linking do n8n. Reserva transacional com lock e fencing token; impedir duas execuções da mesma etapa/versão. `caseId/versionId` podem ser null para operações de sincronização global daquela conexão. Não aceitar leaseSeconds fora de faixa. Verificar vencimento e token em todas as chamadas seguintes. Máximo de tentativas e orçamento por contrato ficam no backend.

AI kinds: `extractor`, `drafter`, `commercial_reviewer`, `risk_reviewer`, `editor`, `final_reviewer`.

OPERATION kinds: `forms_sync_page`, `drive_ensure_folder`, `document_render_submit`, `document_render_collect`, `drive_archive_artifact`, `clicksign_create_envelope`, `clicksign_add_document`, `clicksign_add_signer`, `clicksign_add_requirement`, `clicksign_activate`, `clicksign_notify`, `clicksign_process_event`, `clicksign_collect_artifacts`, `finance_link_schedule`, `legal_research`.

`finance_link_schedule` pertence à integração financeira **adiada** (21/10/2026): com `CONTRACT_FINANCE_INTEGRATION_ENABLED` desligada (padrão) ela não é enfileirada na assinatura nem entregue pelo `claim`; se executada por id, encerra `CANCELED` (`FINANCE_INTEGRATION_DISABLED`) sem efeito.

## 3. POST /tasks/{id}/ai-context

Body: `{ "leaseToken": "...", "protocolVersion": "1" }`.

Resposta contém `data.request`, corpo pronto para Responses API, e `data.contextHash`, `data.promptVersion`, `data.versionId`. Exemplo:

```json
{
  "success": true,
  "data": {
    "contextHash": "sha256",
    "promptVersion": "b2c-contracts-1",
    "versionId": "version_uuid",
    "request": {
      "model": "gpt-6.1-sol",
      "store": false,
      "reasoning": { "effort": "medium" },
      "max_output_tokens": 10000,
      "instructions": "PROMPT_VERSIONADO_DO_PERFIL",
      "input": [{ "role": "user", "content": "JSON_DE_CONTEXTO_COM_FONTES_DELIMITADAS" }],
      "text": {
        "format": {
          "type": "json_schema",
          "name": "b2c_contract_agent_result",
          "strict": true,
          "schema": "OBJETO_JSON_REAL_DE_agentes/output.schema.json"
        }
      }
    }
  }
}
```

O exemplo acima é documental: `schema` deve ser objeto real, não string, na implementação. Nenhuma URL arbitrária, cabeçalho ou ferramenta fornecidos pelo modelo. Lista permitida de modelos administrada pelo backend, compatível com a conta. n8n usa endpoint fixo OpenAI e valida o pacote antes de chamar. Tamanho máximo de contexto serializado no pacote inicial: 200.000 caracteres; exceder exige seleção/chunking rastreável no backend, nunca truncamento silencioso. Arquivos binários/imagens não são enviados por esse workflow inicial; análise visual pode ser tarefa especializada via backend e preview humano obrigatório.

## 4. POST /tasks/{id}/ai-result

Body: `{ "leaseToken": "...", "contextHash": "...", "responseId": "..." | null, "providerStatus": "completed" | "failed" | "incomplete" | "refused", "output": {...} | null, "usage": {...} | null, "failureCode": "..." | null }`.

Backend valida schema inteiro, perfil, versão/hash, evidências, caminhos de campo permitidos, beforeTextHash/baseVersion, referências e regras determinísticas. Não aceitar decisão “approved” do modelo como autorização. Invalidar resultado obsoleto com 409, registrar custo e finalizar tentativa. Saída inválida vira tarefa de correção limitada ou pendência; nunca avançar como sucesso.

Resposta: `{ "success": true, "data": { "taskState": "COMPLETED" | "RETRY_SCHEDULED" | "NEEDS_ATTENTION" | "STALE", "caseId": "...", "nextStep": "..." | null } }`.

Timeout de rede na chamada OpenAI: parar execução; lease expirado será reconciliado pelo tick. Não repetir a chamada HTTP automaticamente; uma nova tentativa pode ter custo duplicado, mas não produz envio de contrato. Registrar a ambiguidade e limitar tentativas/orçamento.

## 5. POST /tasks/{id}/execute

Body: `{ "leaseToken": "...", "protocolVersion": "1" }`.

Executa apenas o `kind` previamente gravado, nunca operação/URL arbitrária fornecida pelo caller. Um passo externo por tarefa, com `ProviderOperation` e checkpoint. Retorna `data.taskState = COMPLETED | WAITING_EXTERNAL | NEEDS_RECONCILIATION | RETRY_SCHEDULED | NEEDS_ATTENTION`.

`WAITING_EXTERNAL` indica que referência de job externo foi persistida e o lease concluído; callback ou próxima tarefa específica avança a execução. Não lançar trabalho em background sem registro durável. Respostas após timeout desconhecido não são classificadas como FAILED definitivo automaticamente.

Em qualquer operação Clicksign, verificar ambiente, aprovação humana ainda válida, versão/hash e plano congelado. Após início de envelope, impedir mudança concorrente; se revogada a aprovação durante envio, interromper próximos passos e sinalizar reconciliação/cancelamento. Notificação tem chave única própria e mensagem congelada.

## 6. Endpoints da interface

| Rota sugerida | Responsabilidade |
|---|---|
| GET/POST `/contract-cases` | lista paginada e novo dossiê |
| GET/PATCH `/contract-cases/{id}` | leitura/edição de dados com version precondition |
| POST `/contract-cases/{id}/sources` | anexos/proposta/reunião, extração assíncrona |
| POST `/contract-cases/{id}/generate` | criar versão e tarefa de montagem/renderização |
| POST `/contract-cases/{id}/review` | revisão da versão/hash exatos |
| POST `/contract-cases/{id}/messages` | chat, resposta streaming ou jobId para edição longa |
| POST `/contract-cases/{id}/changes/{changeId}/apply` | validar patch e gerar nova versão |
| POST `/contract-cases/{id}/approve` | aprovação humana, achados e hash do PDF |
| POST `/contract-cases/{id}/send` | autorização humana de envio e outbox atômica |
| POST `/contract-cases/{id}/signature/cancel` | cancelar envelope autorizado, registrar razão |
| POST `/contract-cases/{id}/finance-link` | prévia/conciliação com acordo e parcelas existentes |
| GET `/contract-cases/{id}/artifacts/{artifactId}` | acesso autorizado ao arquivo exato |
| POST `/contract-integrations/google/connect` | OAuth com state/PKCE quando aplicável |
| GET `/contract-integrations/google/callback` | validar state, trocar código e criptografar tokens |
| POST `/contract-integrations/forms/{id}/sync` | enfileirar sync manual idempotente |
| POST `/contract-integrations/drive/folder-link` | vincular pasta existente validada |
| POST `/contract-integrations/drive/folder-create` | criar pasta sob raiz autorizada |
| POST `/webhooks/clicksign/{connectionPublicId}` | HMAC bruto, inbox e ACK; fora da API Bearer |
| POST `/webhooks/document-render/{connectionPublicId}` | callback autenticado e artefato vinculado |

Preconditions para alterações: versionId/revision no corpo ou If-Match conforme padrão escolhido. Retornar 409 com versão atual, sem merge silencioso. Mensagens do chat têm clientMessageId único para retry. Enviar e aprovar podem ser um botão na UI, mas são comandos auditados distintos e transacionais.

## Critérios de contrato entre equipes

- JSON importado no n8n deve passar no verificador e ter mesma versão de protocolo da API.
- Endpoint desconhecido/404 não causa fallback para banco ou outra API.
- 401/403/409/422 são diferenciados na operação; não usar continueOnFail que esconda falha.
- O Finance registra falhas por taskId/correlationId e permite retomada sem duplicar efeitos.
- Produção só após testes de sandbox e credenciais com scopes mínimos; não copiar segredos para arquivo de prompt ou Git.
