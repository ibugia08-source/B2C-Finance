<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/02-FILA-API-E-AUDITORIA.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 2 — tarefas duráveis e API da automação

Implemente literalmente o protocolo em `03-CONTRATO-DE-INTEGRACAO.md`, respeitando padrões de `src/lib/api`. Crie tarefas, inbox/outbox, ProviderOperation, leases/fencing tokens, idempotência por operação de negócio e auditoria sanitizada.

Endpoints tick, claim, ai-context, ai-result e execute precisam de schemas, scopes específicos, owner derivado da credencial, OpenAPI e testes. Nenhum endpoint aceita URL/ferramenta/SQL arbitrário. Claim retorna uma tarefa ou null; é atômico sob concorrência. Retry de claim com mesma chave devolve a mesma reserva, sem pegar uma segunda tarefa.

O tick é rápido: agenda trabalhos e recupera pendências; não faz chamadas caras nem polling Clicksign. execute processa um passo curto, podendo retornar WAITING_EXTERNAL com referência persistida. UNKNOWN externo não é repetido automaticamente. Renovar lease só se houver progresso/worker autorizado; não manter locks SQL enquanto aguarda provedor.

Implemente máquina de estados do pipeline e liberação das próximas tarefas. Validação de versão obsoleta/owner é obrigatória também no callback. Em erro, classificar transitório, permanente, autenticação, dados, schema e resultado ambíguo. Limitar tentativas e expor fila de atenção.

Aceite: dois workers não processam a mesma tarefa; lease vencido não pode concluir tarefa reassumida; callback duplicado não duplica versão; falha depois de efeito externo não causa replay cego; caller não cria aprovação humana; logs não expõem dados pessoais. Compatibilidade com workflows deve ser testada por fixtures.
