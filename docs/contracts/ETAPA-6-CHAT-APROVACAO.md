# Etapa 6 — chat, comparação de versões e aprovação humana (15–16/10/2026)

Branch local `feat/contratos-etapa-1-dominio`. Nada publicado. A migração foi
aplicada só no banco de testes local. Nenhum workflow n8n foi ativado, nenhum
contrato foi enviado e nenhum documento foi mandado a provedor de IA.

Prompt da etapa: [06-CHAT-E-TELA-DE-REVISAO.md](06-CHAT-E-TELA-DE-REVISAO.md).

## 1. Pendências da Etapa 5 corrigidas

| Pendência | Correção |
|---|---|
| Fonte nova não rodava as regras sozinha | Incluir, substituir ou trocar a proposta aceita roda de novo as regras da versão atual (`contract-review/sources.ts`) |
| Revisão antiga podia contar depois de mudança | Cada execução grava a **impressão digital** do que viu (`reviewFingerprint`: DOCX, PDF, fontes vigentes e proposta aceita). A execução cuja impressão difere da atual aparece como **"revisão desatualizada"**, fica no histórico e não conta para prontidão, elegibilidade nem aprovação |
| Análise parcial parecia integral | Cobertura PARCIAL aparece na tela ("não é revisão integral"); a aprovação exige ciência explícita de cada execução parcial, gravada na aprovação |
| Permissão "revisar" e aprovação | Permissões novas `contratos.revisar` (decidir achados e propostas) e `contratos.aprovar` (sensível; só o administrador nasce com ela) |
| Custo "zero" com preço ausente | Modelo sem preço = custo **desconhecido** e chamada bloqueada (`AI_PRICE_UNKNOWN`); a tabela tem fonte e data e é atualizável por configuração |
| Escopo e exceções perdidos ao gerar nova versão | A ficha nova herda escopo, exclusões, dependências, verba e exceções da anterior |

**Quatro estados separados**, mostrados lado a lado no dossiê:
1. **Acesso:** o que a pessoa pode fazer (ver, editar, revisar, aprovar).
2. **Prontidão para revisão humana:** regras vigentes, sem problema de integridade.
3. **Elegibilidade para aprovar:** cada pendência aparece com o detalhe. Não existe alerta genérico.
4. **Aprovação registrada:** quem, quando e qual versão.

## 2. Dossiê integrado — `/contratos/dossies/[caseId]`

Abas: **Resumo** (partes e ficha), **Fontes**, **Documento** (PDF integral,
downloads DOCX/PDF, hashes), **Revisão** (achados e propostas), **Versões**
(lista, antes/depois, restaurar), **Chat**, **Aprovação** e **Arquivos** (Drive).

- O topo mostra a **versão aberta** e a **versão atual**. Versão anterior tem
  aviso fixo: não pode ser alterada nem aprovada, e o DOCX e o PDF dela ficam
  preservados.
- Componentes e design do Finance são reaproveitados (cabeçalho, cartões,
  selos, painel de revisão da Etapa 5, ações de Drive da Etapa 4).
- A lista de contratos e o assistente de geração levam ao dossiê.

## 3. Chat em português

Arquivos: `src/lib/contract-chat/` (`intent`, `provider`, `service`), rotas
`/api/contratos/dossies/[caseId]/chat` (listar/enviar), `/chat/[id]/stream` (SSE)
e `/chat/[id]/retry`.

- **Persistência:** conversa por dossiê. O dono vem da sessão (outro dono = 404).
- **Cada mensagem registra:**
  - `clientMessageId` (único por conversa);
  - autor e data;
  - versão-base;
  - intenção e estado;
  - tarefa, propostas e versão resultante;
  - modelo, uso, custo e teto estimado.
- **Idempotência:** o mesmo `clientMessageId` devolve a mesma mensagem, inclusive com duas abas ao mesmo tempo. O navegador guarda o envio sem confirmação e, na recarga, reenvia **o mesmo id**.
- **Versão-base diferente da atual:** 409 com a versão atual, e nada é registrado.

**Pedidos**, classificados de forma determinística. Na dúvida, o pedido é tratado como pergunta.

| Tipo | O que acontece |
|---|---|
| Pergunta/opinião ("Essa cláusula está rigorosa?") | Resposta progressiva (Responses API com `stream: true`, só no servidor, `store: false`), prompt `chat.md`. **Nada é alterado.** |
| Pedido claro de edição ("Reduza a cláusula 3.4") | Tarefa `editor` na **mesma fila** dos agentes (Etapa 2). O resultado completo e validado gera nova versão, sem confirmação redundante. |
| Ambiguidade ou decisão ausente | Pergunta objetiva; nada é aplicado. A resposta da pessoa continua o pedido. |

**Não depende do navegador:**
- **Pergunta:** a resposta vai sendo gravada. Se a conexão cai, o servidor continua; outra aba ou a recarga acompanham pelo banco.
- **Streaming parado:** vira `INTERRUPTED`, com o texto marcado como provisório.
- **Nova tentativa:** só por clique.
- **Edição:** é tarefa persistida.

**Recusa, interrupção ou resposta inválida** nunca contam como edição concluída.

## 4. Alterações e versões

**Alvos de alteração:**
- **FIELD** (ficha, partes, variáveis livres);
- **CLAUSE** (incluir/excluir bloco manual);
- **PARAGRAPH** (novo na v3 dos agentes): texto de um parágrafo do corpo.
  - Guarda o texto anterior **exato** e é reaplicado a cada geração; se o parágrafo mudou, bloqueia e pede para refazer.
  - Preserva estilo do parágrafo e formatação do primeiro trecho; o DOCX nunca é reconstruído a partir de texto.
  - **Travas:** o texto novo não traz número, valor, data ou percentual que não existia (preço e prazo mudam pela ficha); não altera título de cláusula; não cria marcação de variável nem dado pessoal novo.

**Decisões ausentes** (`missingDecisions`): o Finance pergunta em vez de deduzir.
- prazo novo sem término → pergunta, mostrando a data calculada só como sugestão;
- prazo novo sem preço → pergunta;
- parcelas novas sem valores e vencimentos → pergunta;
- total que não se divide igualmente → pergunta.

**Aplicação** (`changes.ts`):
- confere a versão-base e cada valor/texto anterior; diferente = STALE/CONFLICT, sem merge;
- gera **nova versão** pelo caminho normal: validações, nova renderização e revisão determinística;
- é **atômica** com trava do dossiê (`SELECT … FOR UPDATE`) e versão esperada: duas edições sobre a mesma base resultam em **uma nova versão e um conflito (409)**.

**Antes/depois** (`diff.ts`):
- por campo, com selo de impacto em preço, prazo, escopo e partes;
- por cláusula incluída/excluída;
- por parágrafo, com destaque de palavras.

**Restaurar** cria nova versão com o conteúdo da escolhida. As anteriores e os
PDFs ficam intactos.

**Aceitar/rejeitar propostas:**
- a decisão exige `contratos.revisar` e justificativa;
- uma proposta que pede decisão ausente mostra as perguntas e não aplica nada.

## 5. Aprovação humana

Arquivo: `src/lib/contract-review/approval.ts`.

**A aprovação é presa a:**
- dossiê e versão;
- hash do PDF **e** do DOCX;
- hash da ficha e das partes;
- hash das fontes vigentes;
- impressão digital da revisão;
- execuções consideradas;
- achados aceitos com justificativa;
- ciência de análise parcial;
- responsável e data.

**Conferência no momento da gravação:**
- trava do dossiê;
- a elegibilidade é recalculada dentro da transação;
- os bytes do PDF são conferidos pelo hash;
- o que a pessoa viu (PDF e impressão digital) precisa ser o atual, senão 409.

**Gatilho no banco:**
- só versão não substituída, com o PDF/DOCX exatos dela;
- uma aprovação vigente por dossiê;
- depois de gravada, só revogação com motivo.

**Revogação automática** em: nova versão (`NEW_VERSION`), mudança de fonte
(`SOURCE_CHANGED`) e decisão de achado alterada (`DECISION_CHANGED`).
Revogação manual exige motivo.

**Política dos achados para aprovar:**

| Política | Quais | Como sai |
|---|---|---|
| **Exige correção** | Integridade (sem PDF, hash, variável sobrando, remissão quebrada no plano, versão substituída); dado essencial ausente ou inválido (razão social, documento, endereço, representante, CPF); erro comercial verificável (ficha × documento, extenso, parcelas, prazo, renovação, aviso) | Só com nova versão corrigida; não há dispensa |
| **Aceitável com justificativa** | Divergências heurísticas (valor residual, plataforma, condição sem fonte), possível dado de outro cliente, riscos e achados de agente | Decisão individual com justificativa e responsável; não existe "aceitar todos" |
| **Informativo** | Gravidade INFO (ex.: "CNPJ com estrutura válida — titularidade não verificada") | Não pede decisão |

**Revisões obrigatórias:** `CONTRACT_APPROVAL_REQUIRED_REVIEWS`, padrão
`commercial_reviewer,risk_reviewer,final_reviewer`. Precisam estar vigentes e
concluídas, sem tarefa na fila.

**Quem não aprova:**
- agente, chat ou conta do n8n: não há rota de API, a função exige pessoa na
  tela com `contratos.aprovar`, e o schema dos agentes não tem campo de aprovação;
- outro dono: recebe 404.

**Envio:** "Aprovar e enviar para assinatura" aparece **desabilitado**, com o
aviso de que o envio Clicksign é da Etapa 7.

## 6. Limites e auditoria efetivamente configurados

| Limite | Padrão | Variável |
|---|---|---|
| Tokens de saída por chamada de agente | 10.000 (1.000–16.000) | `CONTRACT_AI_MAX_OUTPUT_TOKENS` |
| Tokens de saída por resposta do chat | 1.500 | `CONTRACT_CHAT_MAX_OUTPUT_TOKENS` |
| Tamanho do pedido | 200.000 caracteres | `CONTRACT_AI_MAX_REQUEST_CHARS` |
| Caracteres por fonte (acima: parcial e marcada) | 40.000 | `CONTRACT_AI_MAX_SOURCE_CHARS` |
| Chamadas por dossiê (agentes + chat + pesquisa) | 40 | `CONTRACT_AI_MAX_CALLS_PER_CASE` |
| Orçamento por dossiê | US$ 5 | `CONTRACT_AI_BUDGET_USD_PER_CASE` |
| Execuções de agente por versão | 12 | `CONTRACT_AI_MAX_RUNS_PER_VERSION` |
| Tarefas de IA simultâneas por dono | 2 | `CONTRACT_AI_MAX_CONCURRENCY` |
| Respostas do chat simultâneas por dossiê | 1 | `CONTRACT_CHAT_MAX_CONCURRENCY` |
| Tentativas por tarefa / correções automáticas | 3 / 2 | catálogo |

**Custo:**
- o orçamento soma o custo conhecido e o reservado (teto das chamadas em andamento);
- a tela mostra **conhecido × reservado/estimado** e quantas chamadas têm custo **desconhecido**;
- tabela de preços padrão: preço de tabela de 15/10/2026, com fonte no código (`priceTable`), atualizável por `CONTRACT_AI_PRICES_JSON`.

**Resultado ambíguo:**
- timeout depois do contexto ou lease vencido vai para atenção, nunca para nova tentativa automática;
- a resposta do chat interrompida não é repetida sozinha.

**Auditoria:**
- mensagens, aprovações, revogações, fontes e propostas aplicadas ficam registradas com ator e motivo;
- não registra credencial nem texto de modelo de saída rejeitada.

**Não alterado:** a falha preexistente do agente Telegram (`tests/integracao-n8n.test.ts`) ficou como estava, por estar fora do escopo.

## 7. Testes

- Suíte completa: **1172 de 1173** passam. A única falha é a preexistente
  `tests/integracao-n8n.test.ts` (agente Telegram, fora do escopo).
- `tsc`, lint, tokens de design, verificador de segredos e `next build`: ok.

**`tests/contratos-chat-aprovacao.test.ts`** — 38 testes. Dados sintéticos, provedor do chat e editor **simulados**.

- **Os sete comandos de aceite:**

  | Comando | Resultado verificado |
  |---|---|
  | "O total dos três meses é R$ 3.000." | Total, mensalidade, 3 × R$ 1.000 e texto do 4.1 coerentes |
  | "Contrato de um mês sem renovação automática." | Pergunta término e preço; com a resposta, aplica 1 parcela |
  | "Comunicação por qualquer um dos canais." | Só o 5.1 muda; o achado de canais conjuntos some |
  | "Reduza a cláusula 3.4." | Texto menor; a tentativa com número novo é recusada |
  | "Somente Meta Ads." | Escopo e texto ajustados; o achado de plataforma some |
  | "Retire a integração CRM." | Parágrafo retirado; o achado de condição CRM some |
  | "Os materiais serão apenas para anúncios." | Só o 1.3 muda |

  Em cada um, o antes/depois confere que **nada além** do pedido mudou.
- **Concorrência e idempotência:**
  - duas edições simultâneas: uma aplicada, outra STALE/409;
  - aplicação concorrente das mesmas propostas;
  - mensagem duplicada e recarga;
  - stream interrompido, com uma segunda conexão acompanhando sem chamar de novo.
- **Respostas e fontes:**
  - resposta obsoleta ou inválida;
  - fonte nova depois de revisão e aprovação (revoga, desatualiza, regras de novo);
  - substituição de fonte com histórico.
- **Versões e aprovação:**
  - contexto parcial com ciência obrigatória;
  - restauração;
  - aprovação concorrente com edição (nunca sobra aprovação vigente em versão substituída);
  - aprovação por API, sem permissão ou de outro dono: recusada;
  - nenhuma rota `api/v1` aprova;
  - decisão mudada revoga a aprovação.
- **Limites:** preço desconhecido, limite de chamadas e orçamento do chat.

**Testes anteriores ajustados ao comportamento novo:**
- versão `b2c-contracts-3`;
- `CHECK` de origem da versão;
- `terms.scope` permitido;
- reconciliação de `legal_research`.

## 8. Conferência visual local

Feita em [conferencia-etapa-6/](conferencia-etapa-6/), no banco de testes, com
dados fictícios e Chrome local (headless).

**Rotulagem da IA simulada:**
- os agentes e a primeira resposta do chat foram **simulados** e aparecem rotulados como tais;
- no servidor de produção local a simulação fica desligada, e o chat mostra "indisponível — nenhuma resposta inventada" (captura 03).

| Captura | O que mostra |
|---|---|
| 01 | Resumo: partes e ficha da versão aberta; quatro estados |
| 02 | Chat: edição "Somente Meta Ads" aplicada (v2, impacto escopo, antes/depois) e "um mês" pedindo decisão |
| 03 | Pergunta no servidor de produção sem provedor: indisponível, nada inventado |
| 04 | Versões: antes/depois v1 → v2 por campo e por palavra; restaurar |
| 05 | Revisão: achados vigentes, informativos sem decisão, proposta pendente |
| 06 | Aprovação elegível: PDF a aprovar, achados aceitos, envio indisponível |
| 07 | Aprovação registrada pela tela (clique em "Aprovar esta versão") |
| 08 | Versão anterior aberta: aviso fixo, PDF integral preservado |
| 09 | Fontes: proposta aceita, incluir/substituir |
| 10 e 11 | Resposta progressiva (servidor de desenvolvimento, simulação rotulada): texto provisório → concluída |

**Bug encontrado e corrigido na conferência:** um efeito do chat devolvia o
retorno de `scrollIntoView`, que no Chrome atual é uma Promise. Isso derrubava
a tela ao enviar.

## 9. Validação simulada × real

- **Simulado (feito):** todo o encanamento e as travas (seções 3 a 7). As
  respostas do editor e do chat são **escritas pelo teste ou pela prévia**.
- **Real: nada validado.**
  - Sem credencial, nenhum modelo foi chamado.
  - A qualidade das respostas do chat, a interpretação dos pedidos pelo editor e
    a proporção de pedidos resolvidos sem pergunta **não estão validadas**.
  - O roteiro da Etapa 5 (`scripts/contracts/avaliar-agentes.ts`) vale para o
    editor. Para o chat, avaliar os mesmos casos sintéticos com
    `CONTRACT_CHAT_OPENAI_API_KEY` num ambiente de homologação.

## 10. Migração `20261017090000_contract_chat_approval`

**Escopo:** aditiva, sem backfill.
- 3 enums;
- 3 tabelas: `ContractConversation`, `ContractMessage` e `ContractApproval`;
- colunas opcionais:
  - `ContractSource`: `supersededAt`, `replacedById`, `supersededReason`;
  - `ContractReviewRun`: `reviewFingerprint`;
  - `ContractDocumentVersion`: `textOverrides`;
  - `ContractAutomationTask`: `estimatedCostMicros`.

**Invariantes no banco:**
- uma aprovação vigente por dossiê;
- gatilho da aprovação (versão, PDF/DOCX, só revogação);
- fonte com conteúdo imutável e substituição única;
- `textOverrides` imutável na versão;
- mensagem do usuário com `clientMessageId`;
- origens novas de versão (`CHAT_EDIT`, `PROPOSAL`, `RESTORE`).

RLS ligado. Tripwire do build atualizado.

## 11. Arquivos

**Novos:**
- `src/lib/contract-chat/{intent,provider,service}.ts`;
- `src/lib/contract-review/{approval,freshness,sources,spend,diff}.ts`;
- `src/lib/docx/paragraph-edit.ts`;
- `src/app/contratos/dossies/[caseId]/{page,dossier-chat,dossier-panels}.tsx`;
- rotas `src/app/api/contratos/dossies/[caseId]/chat/**`;
- `tests/contratos-chat-aprovacao.test.ts`;
- `docs/contracts/agentes/chat.md` e `agentes/historico/b2c-contracts-2/`;
- `docs/contracts/conferencia-etapa-6/`;
- este relatório e a cópia do prompt 06.

**Alterados:**
- `contract-review/{changes,runs,catalog,agent-context,agent-runs,snapshot,legal-research}.ts`;
- `contract-automation/{ai,engine,output,catalog}.ts`;
- `services/contract-generation.ts`, `contracts/document-builder.ts`, `lib/permissions.ts`;
- ações de revisão;
- telas: lista, assistente, documento e painel de revisão;
- prompts e schema `b2c-contracts-3`;
- `.env.example`, `prisma/schema.prisma`, `src/lib/prisma.ts`.

## 12. Pendências para homologação

1. Chat e editor com **modelo real**: chave do chat no servidor de
   homologação, credencial "IA" do n8n, avaliação com os casos sintéticos e
   decisão de modelo por perfil.
2. Confirmar em homologação o formato real dos eventos de streaming e do
   `usage` na conclusão.
3. Conferir na tela, com modelos e fontes reais da B2C, a edição por parágrafo
   em documentos com numeração automática do Word, tabelas e caixas de texto.
   Esses parágrafos são recusados para edição de texto e precisam do modelo.
4. Restauração usa a versão **publicada** do modelo. Se o modelo mudou desde a
   versão restaurada, o antes/depois mostra a diferença; decidir se isso basta.
5. Etapa 7: envio Clicksign consumindo a aprovação, mais as pendências
   anteriores (Google real, imagem Docker e hospedagem do worker, fontes e
   modelos reais, comparação visual com PDF de referência, calendário de
   feriados, drift antigo do schema).
