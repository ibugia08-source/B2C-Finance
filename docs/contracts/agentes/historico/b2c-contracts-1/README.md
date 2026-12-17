# Agentes configurados

Prompts versionados b2c-contracts-1, com schema estrito comum. Não houve fine-tuning.

O backend carrega o perfil permitido para a tarefa e prepara instructions + fontes delimitadas + schema real. O workflow n8n chama Responses no endpoint fixo. O resultado volta ao Finance, que valida evidências, versão e patches.

Pipeline inicial: extractor → confirmação dos dados comerciais → drafter → renderização/regras → commercial_reviewer → risk_reviewer → final_reviewer → revisão humana. Achados relevantes podem enfileirar legal_research antes do revisor de risco. O editor atende pedidos do chat e cria nova rodada. Não executar loop indefinido; limite de duas correções automáticas e orçamento por dossiê.

Fonte dinâmica sempre pelo backend. Política e cláusulas aprovadas formam contexto versionado; não colocar contratos de todos os clientes em uma memória comum. Pesquisa jurídica é um adaptador restrito a fontes oficiais com evidências, nunca uma ferramenta livre de navegador/shell.

Modelo inicial gpt-6.1-sol (medium), revisão complexa gpt-6-astra (high), configuráveis após avaliação. Não copiar temperatura/max_tokens do adaptador legado; utilizar parâmetros suportados pela Responses API/modelo escolhido.

O schema não prova veracidade: backend valida sourceId, citações, paths, tipo de valor e identidade da versão. readyForHumanReview não equivale a APPROVED. Reviewers não aplicam patches. Cada execução registra promptVersion/model/usage/contextHash sem conservar segredos.
