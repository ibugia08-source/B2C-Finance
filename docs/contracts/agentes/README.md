# Agentes configurados

Prompts versionados **b2c-contracts-4**, com schema estrito comum `b2c-agent-output-4` e a política comum `politica-b2c.md`, acrescentada ao fim de todo perfil pelo gerador (`scripts/contracts/gerar-agentes.mjs`). As versões anteriores estão preservadas em `historico/b2c-contracts-1/`, `historico/b2c-contracts-2/` e `historico/b2c-contracts-3/`. O prompt das respostas do chat é `chat.md` (mais a política comum). Não houve fine-tuning. Implementação e limites: `../ETAPA-5-REVISAO-AGENTES.md`.

Mudanças da v4 (homologação, 21/10/2026): a regra de citação que o backend confere (mínimo de 8 caracteres, literal, no trecho do local; valor curto com as palavras vizinhas; trecho inteiro menor que o mínimo é citado por inteiro) passou a constar da política comum e da descrição de `quote` no schema. Antes os prompts pediam "citação curta" sem informar o mínimo, e revisões comerciais reais foram recusadas por QUOTE_TOO_SHORT. A tentativa de correção automática recebe os códigos e os CAMINHOS (nunca o texto) do que foi recusado.

Mudanças da v3 (Etapa 6): alvo `PARAGRAPH` (texto de um parágrafo, conferido pelo texto anterior, sem números novos), regra de decisões ausentes (perguntar em vez de inventar término, preço ou parcelas), `conversaAnterior` para o editor e prompt do chat.

Mudanças da v2:
- `findingType` (erro verificável, divergência, informação ausente, sugestão, risco jurídico) e `currentText` nos achados;
- fontes fatiadas por localização, sem número de página;
- alvos de cláusula (`clause:<id>`, só incluir/excluir bloco manual);
- `pedidoDoUsuario` como única instrução fora do prompt;
- critérios B2C na política comum.

O backend carrega o perfil permitido para a tarefa e prepara instructions + fontes delimitadas + schema real. O workflow n8n chama Responses no endpoint fixo. O resultado volta ao Finance, que valida evidências, versão e patches.

Pipeline inicial: extractor → confirmação dos dados comerciais → drafter → renderização/regras → commercial_reviewer → risk_reviewer → final_reviewer → revisão humana. Achados relevantes podem enfileirar legal_research antes do revisor de risco. O editor atende pedidos do chat e cria nova rodada. Não executar loop indefinido; limite de duas correções automáticas e orçamento por dossiê.

Fonte dinâmica sempre pelo backend. Política e cláusulas aprovadas formam contexto versionado; não colocar contratos de todos os clientes em uma memória comum. Pesquisa jurídica é um adaptador restrito a fontes oficiais com evidências, nunca uma ferramenta livre de navegador/shell.

Modelo inicial gpt-6.1-sol (medium), revisão complexa gpt-6-astra (high), configuráveis após avaliação. Não copiar temperatura/max_tokens do adaptador legado; utilizar parâmetros suportados pela Responses API/modelo escolhido.

O schema não prova veracidade: backend valida sourceId, citações, paths, tipo de valor e identidade da versão. readyForHumanReview não equivale a APPROVED. Reviewers não aplicam patches. Cada execução registra promptVersion/model/usage/contextHash sem conservar segredos.
