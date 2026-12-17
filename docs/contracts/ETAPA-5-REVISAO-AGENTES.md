# Etapa 5 — validações e agentes de revisão (15/10/2026)

Branch local `feat/contratos-etapa-1-dominio`. Nada publicado. A migração foi
aplicada só no banco de testes local. Nenhum workflow n8n foi ativado, nenhum
documento de cliente foi enviado a provedor e nenhuma chamada real de IA ou de
pesquisa foi feita.

Prompt da etapa: [05-REVISAO-E-AGENTES.md](05-REVISAO-E-AGENTES.md).

## 0. Correção do Picker (pendência da Etapa 3)

Antes, o botão do seletor revogava o token depois de cada escolha. A
documentação do Google Identity Services diz que `google.accounts.oauth2.revoke`
revoga **todas** as permissões que o usuário deu ao aplicativo, o que derrubaria
também a conexão de servidor do Finance (Forms e Drive).

Agora:

- **Fim da seleção** (escolheu, cancelou, fechou ou deu erro): o token é só
  descartado da memória (`src/lib/google/picker-token.ts`). O Finance não chama o Google.
- **Permissão além de `drive.file`:** o fluxo é interrompido, o token é
  descartado e a pessoa recebe a explicação. Não há revogação silenciosa.
- **Separação de permissões e validação da conta:** continuam iguais
  (`include_granted_scopes: false`, conferência do `scope`, tíquete assinado,
  IDs revalidados no servidor).
- **Revogação:** só existe em **Desconectar**. A confirmação explica o alcance:
  todas as permissões do Finance para aquela conta, tanto do servidor quanto do seletor.
- **Regressão** em `tests/contratos-picker-drive.test.ts` (3 testes):
  - o GIS é simulado e o teste falha se `revoke` for chamado;
  - uma varredura do código garante que o endpoint de revogação só aparece em `disconnectGoogle`.
- **Documentação:** ETAPA-3-GOOGLE.md e ETAPA-4 foram corrigidas, e o roteiro
  de homologação real ganhou os passos 21–23.

## 1. Pendências anteriores — continuam abertas, não homologadas

| Pendência | Estado |
|---|---|
| Homologação Google real (OAuth, Forms, Drive, Picker) | **não feita**: faltam cliente OAuth, formulário e pasta de teste |
| Construção e teste da imagem Docker do worker | **não feita**: não há Docker nesta máquina |
| Hospedagem privada do worker | **não definida** |
| Fontes e modelos reais da B2C | **não usados**: tudo é sintético |
| Comparação visual contra PDF de referência | **não feita**: aparece como limitação em toda revisão determinística |
| Calendário de feriados | **não configurado**: achado `HOLIDAY_CALENDAR_NOT_CONFIGURED` quando há regra de dia útil |
| Drift antigo do schema (User/ClientStatusHistory) | **mantido fora** das migrações, como nas etapas anteriores |

Essas pendências não impedem rodar a Etapa 5 localmente, mas nada nelas está homologado.

## 2. Validadores determinísticos

Arquivos: `src/lib/contract-review/rules.ts` (puro), `snapshot.ts` (monta o
retrato da versão) e `runs.ts` (grava, decide e calcula a prontidão).

**Quando rodam:**
- na geração da versão;
- quando chega o PDF;
- pelo botão "Rodar verificações".

**O que cada execução grava:** um `ContractReviewRun` imutável, com
`rulesVersion` `b2c-rules-1`, os hashes de DOCX e PDF que viu e as limitações.

Cada achado tem gravidade (BLOCKER/WARNING/INFO), tipo, alvo (cláusula, campo
ou documento), evidência com trecho e localização, e duas marcas:
- **impede a revisão humana** (`blocksHumanReview`): só para integridade do documento;
- **dispensável** (`waivable`): se pode ser mantido com justificativa.

| Grupo | Regras (códigos) | Impede revisão humana? |
|---|---|---|
| Integridade | `VERSION_NOT_CURRENT`, `DOCX_MISSING`, `DOCX_HASH_MISMATCH`, `PDF_MISSING`, `PDF_HASH_MISMATCH`, `CLAUSE_PLAN_BLOCKED`, `UNFILLED_VARIABLE` | **sim** (BLOCKER, não dispensável) |
| Partes | `PARTY_FIELD_MISSING` (razão social, documento, endereço, representante, CPF = BLOCKER; CEP, e-mail, qualidade = WARNING), `COMPANY_DOCUMENT_INVALID`, `REPRESENTATIVE_CPF_IS_CNPJ`, `REPRESENTATIVE_CPF_INVALID`, `REPRESENTATIVE_NAME_IS_COMPANY`, `PARTY_DOCUMENT_STRUCTURE_OK` (INFO: "titularidade NÃO verificada"), `*_NOT_IN_TEXT` | não |
| Dados da B2C | `B2C_STATIC_DATA_MISSING`, `B2C_STATIC_DATA_STRUCTURE`: preservados como no modelo, sem troca automática | não |
| Datas e prazo | todas as regras da ficha (Etapa 1: `END_MISMATCH`, `SIGNATURE_AFTER_START`…), `SIGNATURE_DATE_MISSING`, `DATE_NOT_IN_DOCUMENT`, `TERM_UNIT_DIVERGENCE` (mês ≠ 30 dias), `TERM_VALUE_MISMATCH`, `HOLIDAY_CALENDAR_NOT_CONFIGURED` | não |
| Valores | `SCHEDULE_TOTAL_MISMATCH`, `INSTALLMENTS_EXCEED_CYCLES`, `MONTHLY_TOTAL_MISMATCH`, `CURRENCY_NOT_BRL`, `AMOUNT_WORDS_MISMATCH` (extenso lido e comparado), `AMOUNT_WORDS_UNREADABLE`, `RESIDUAL_AMOUNT`, `TOTAL_NOT_IN_DOCUMENT`, `INSTALLMENTS_TEXT_MISMATCH`, `MODALITY_TEXT_DIVERGENCE` (TCV × mensalidade) | não |
| Ficha × documento | `VARIABLE_DIVERGES_FROM_FICHA` (valor gravado ≠ recalculado), `PROPOSAL_AMOUNT_DIVERGENCE`, `PROPOSAL_NOT_REGISTERED` (INFO: "não verificado") | não |
| Escopo | `PLATFORM_NOT_CONTRACTED` (BLOCKER: Meta-only com Google/TikTok…), `SCOPE_PLATFORMS_NOT_INFORMED`, `SPECIFIC_CONDITION_WITHOUT_SOURCE` (R$/dia, retenção %, limite de campanhas, quantidade de peças, CRM sem previsão nas fontes deste contrato), `RESULT_PROMISE`, `COMMUNICATION_JOINT_CHANNELS` | não |
| Renovação | `RENEWAL_TEXT_WITHOUT_POLICY` (BLOCKER), `NOTICE_WITHOUT_RENEWAL`, `NOTICE_DAYS_MISMATCH`, `RENEWAL_POLICY_NOT_IN_TEXT`, `RENEWAL_NOTICE_MISSING` | não |
| Remissões e resíduos | `CROSS_REFERENCE_BROKEN` (texto), `OTHER_CLIENT_DATA`, `UNKNOWN_DOCUMENT_NUMBER` | não |
| Segurança | `CONTENT_WITH_INSTRUCTIONS`, `SOURCE_WITH_INSTRUCTIONS` (frase com cara de ordem para agente; tratada como dado) | não |
| Renderização | `FONTS_SUBSTITUTED` | não |

**Tipos de achado:** erro verificável, divergência entre fontes, informação
ausente, sugestão de redação e risco jurídico que exige avaliação.

**Limites declarados em toda execução:**
- só a estrutura do CPF/CNPJ é conferida;
- as regras de texto são heurísticas;
- o layout não foi comparado com um PDF de referência.

A heurística de dado residual da Etapa 4 passou a reconhecer nome seguido de ponto final ("…LTDA.").

## 3. Pipeline dos agentes — mesma fila, mesma API, mesmo workflow

Não existe segunda orquestração. A tela só **enfileira** tarefas
`ContractAutomationTask`, e o workflow n8n "Agentes de contratos" (ainda
desligado) reserva, pede o contexto, chama a Responses API e devolve o resultado.

| Perfil | Produz | Pode propor alteração? | Quem enfileira |
|---|---|---|---|
| extractor | campos com evidência → `ContractFieldEvidence` pendente | não | entrada de formulário (Etapa 2) |
| drafter | propostas (`ContractChangeSet`) e achados | sim, só alvos permitidos | botão "Pedir proposta de redação" |
| commercial_reviewer | achados | não | versão nova (automação) ou botão |
| risk_reviewer | achados (riscos para as duas partes) | não | idem |
| editor | propostas para o pedido de uma pessoa | sim | campo "Pedir ajuste ao editor" (o chat completo é da Etapa 6) |
| final_reviewer | achados sobre a versão resultante | não | depois dos dois revisores |

**O que nenhum agente faz:** aprovar, enviar, cancelar assinatura ou registrar
pagamento. O schema não tem campo para isso, campo extra invalida a saída, e
caminho de estado (`case.documentState`…) é recusado.

**Estado do documento depois do revisor final** (`settleDocumentState`):
- **continua `IN_REVIEW`** enquanto as regras determinísticas não passam (sem PDF, hash, versão);
- **`CHANGES_REQUIRED`** quando há BLOCKER aberto ou a saída final não libera;
- **`READY_FOR_APPROVAL`** nos demais casos. A tela mostra "Pronto para revisão humana (não aprovado)".

Decisões humanas sobre achados recalculam esse estado, mas **nunca** chegam a `APPROVED`.

**Versionamento.** Os prompts e o schema estão em `b2c-contracts-2` /
`b2c-agent-output-2` (`docs/contracts/agentes`).
- A política comum (`politica-b2c.md`) entra em todos os perfis.
- A v1 fica em `agentes/historico/b2c-contracts-1/`.
- O código gerado (`agent-assets.generated.ts`) é conferido por teste.

**Modelos.** `gpt-6.1-sol` (padrão, esforço medium) e `gpt-6-astra` (high),
trocados por `CONTRACT_AI_MODEL_<PERFIL>` só dentro da lista permitida.
- Na documentação oficial (consulta de 15/10/2026), os dois aceitam a Responses API e saída estruturada, com esforço de raciocínio low/medium/high/xhigh/max.
- O workflow aceita só low/medium/high.
- A página não menciona `temperature`, por isso o pedido não usa `temperature` nem `max_tokens` legados, só `max_output_tokens` e `reasoning.effort`.
- `store: false`.
- Sem fine-tuning.

## 4. Contexto e validação das respostas

Contexto (`src/lib/contract-review/agent-context.ts`, protocolo `b2c-contracts-context-2`):

- **Instrução confiável separada dos documentos:** prompt em `instructions`.
  Proposta, reunião, formulário, documento gerado e pesquisa vão em `fontes`,
  marcadas como dado. O pedido de uma pessoa ao editor vai em
  `pedidoDoUsuario`, fora das fontes.
- **Delimitadores neutralizados:** `<<<`/`>>>` dentro de documento não fecham a fonte.
- **Isolamento:** fontes só do dossiê e do dono da tarefa, por consulta
  escopada mais conferência explícita de `ownerId`/`caseId`.
  - Detalhe de dado residual de outro cliente não sai do Finance.
- **Minimização:** CPF, CNPJ e e-mail viram marcadores. Nome, endereço e
  documento das partes não entram na ficha resumida.
- **Localização:** cada fonte vai em trechos com local (`corpo §12`, `texto §3`).
  - Não há número de página, e o prompt proíbe inventar um.
  - A citação é conferida **no trecho do local indicado**.
- **Fonte acima de `CONTRACT_AI_MAX_SOURCE_CHARS`:** vai parcial, marcada, com
  limitação, e a execução fica com cobertura `PARTIAL`.
  - Pedido acima de 200.000 caracteres vai para atenção (`CONTEXT_REQUIRES_CHUNKING`).
  - Nunca há truncamento silencioso.
- **Entra também no contexto:**
  - resultados determinísticos da versão;
  - cláusulas do plano, com estado e se são alteráveis;
  - campos editáveis;
  - estado do PDF;
  - para riscos e revisor final, só os trechos de pesquisa jurídica conferidos.

**Validação** (`output.ts` e `ai.ts`):
- **schema estrito:** campo a mais ou a menos invalida;
- **perfil:** revisor sem propostas, só o extrator extrai;
- **versão:** `baseVersionId` igual à da tarefa;
- **hash do contexto:** o entregue tem de bater com o recalculado na hora do
  resultado. Se mudou (fonte nova…), o resultado é descartado com `CONTEXT_CHANGED`;
- **fontes e citações:**
  - a fonte precisa existir;
  - a citação precisa estar no local indicado e ter pelo menos 8 caracteres;
  - página citada é recusada;
- **propostas de campo:** `beforeValue` igual ao atual, e o campo precisa estar na lista de editáveis do perfil;
- **propostas de cláusula:** só incluir/excluir bloco MANUAL de primeiro nível;
  troca de texto vai como sugestão (o texto muda no modelo DOCX, nunca aqui).

**Quando a resposta NÃO é revisão concluída.** Toda resposta vira
`ContractReviewRun`, com custo e códigos, sem o texto de saída rejeitada:

| Situação | Run | Tarefa |
|---|---|---|
| Recusa do modelo | FAILED | NEEDS_ATTENTION, sem repetir |
| Incompleta | FAILED | NEEDS_ATTENTION, sem repetir |
| Erro HTTP definitivo | FAILED | nova tentativa limitada |
| JSON inválido / schema / citação | REJECTED | correção limitada (2), depois atenção |
| Versão substituída | STALE | STALE (409) |
| Contexto mudou | STALE | nova tentativa limitada |
| Lease venceu depois do contexto (chamada pode ter sido cobrada) | FAILED `AI_RESULT_UNKNOWN` | NEEDS_ATTENTION (AMBIGUOUS): **não repete sozinho**, uma pessoa decide |

**Propostas aceitas** (`changes.ts`). Só uma pessoa, com justificativa,
aplica as propostas escolhidas da mesma versão-base.
- **Conferências antes de aplicar:** a base precisa ser vigente e cada
  `beforeValue` ainda atual. Senão a proposta fica STALE, sem merge.
- **Resultado:** uma **nova versão** pelo caminho normal de geração, com as
  mesmas validações, nova renderização e nova revisão determinística.
- **Versão-base:** o DOCX, o PDF congelado e os hashes não mudam (gatilhos da Etapa 4).
- **Outras propostas da mesma base:** ficam STALE.
- **Campo que mexe no cronograma:** a proposta fica marcada "não aplicável".

## 5. Pesquisa jurídica restrita

`src/lib/contract-review/legal-research.ts`, adaptador `legal_research` da fila de operações.

1. Uma **pessoa** pede a pesquisa a partir de um achado. A pergunta vai
   minimizada (sem nomes, documentos, e-mails ou valores).
2. Provedor `openai_web_search`: Responses com `web_search` e
   `filters.allowed_domains` = gov.br, jus.br e leg.br, saída estruturada
   (afirmação + URL + trecho), `store: false`.
3. O **Finance** busca cada página ele mesmo:
   - só HTTPS e domínio oficial;
   - redirecionamento só dentro desses domínios;
   - até 3 MB, 15 s, HTML ou texto.
   Confere o trecho literal e grava URL, órgão, data da consulta, trecho e sha256 da página.
4. Se o trecho **sustenta** a afirmação é decisão humana. Trecho não conferido não pode sustentar.

**Sem provedor configurado:** estado "não verificado" com
`PROVIDER_NOT_CONFIGURED: …`, sem chamada e sem resultado simulado.

**Timeout depois de chamar:** ambíguo, vai para conciliação. "Aconteceu" é
recusado (seria pesquisa fantasma).

**O agente:** não recebe URL, shell nem SQL. Só os trechos conferidos chegam
ao revisor de riscos.

**Limites:** nada aqui promete validade jurídica nem esgota o tema, e isso
está escrito na tela. Limite de `CONTRACT_LEGAL_RESEARCH_MAX_PER_CASE` pesquisas por dossiê.

## 6. Interface

Na página do documento (`/contratos/documentos/<versão>`), seção **Revisão**:

- **Prontidão:**
  - não executada;
  - desatualizada (PDF novo);
  - bloqueada (integridade);
  - pronto para revisão humana, sempre com o aviso "não é aprovação; resolver um achado não aprova o contrato".
- **Achados agrupados por cláusula ou campo.** Cada um mostra:
  - gravidade, tipo e origem (regra ou perfil);
  - justificativa;
  - fonte e trecho conferido;
  - impacto para a B2C e para o cliente;
  - texto atual × proposta.
- **Decisão humana:** procede, manter como está, não procede ou reabrir.
  - Exige justificativa (≥ 10 caracteres) e registra responsável e data.
  - Achado não dispensável só sai corrigindo o documento.
- **Propostas:** antes/depois, impacto material, seleção, aplicar em nova versão ou rejeitar.
- **Pesquisa jurídica por achado:** estado, pergunta enviada, órgão, data,
  trecho conferido ou não, e decisão "sustenta/não sustenta".
- **Execuções:** modelo, versão do prompt, tokens, custo estimado, latência,
  cobertura, códigos de falha, limitações e perguntas do agente; também o
  orçamento do dossiê e as tarefas de IA na fila.
- **Botões:**
  - rodar verificações;
  - pedir revisão dos agentes;
  - pedir proposta de redação;
  - pedir ajuste ao editor.

Todas as ações exigem `contratos.editar` e pessoa identificada. Uma permissão
separada de "revisar" fica para o RBAC da Etapa 7.

## 7. Custos, limites e registro

| Item | Padrão | Variável |
|---|---|---|
| Orçamento de IA por dossiê (estimativa) | US$ 5 | `CONTRACT_AI_BUDGET_USD_PER_CASE` |
| Execuções de agente por versão | 12 | `CONTRACT_AI_MAX_RUNS_PER_VERSION` |
| Tarefas de IA simultâneas por dono | 2 | `CONTRACT_AI_MAX_CONCURRENCY` |
| Caracteres por fonte | 40.000 (documento: 80.000) | `CONTRACT_AI_MAX_SOURCE_CHARS` |
| Pedido serializado | 200.000 caracteres | registro |
| Saída | 10.000 tokens | registro |
| Tentativas por tarefa / correções automáticas | 3 / 2 | catálogo |
| Pesquisas jurídicas por dossiê | 5 | `CONTRACT_LEGAL_RESEARCH_MAX_PER_CASE` |

**Orçamento:** conferido **antes** de entregar o contexto, com o custo já
gasto mais o teto da chamada. Estourado, a tarefa vai para atenção (`AI_BUDGET_EXCEEDED`).

**Tabela de preços usada na estimativa** (US$ por milhão de tokens, consulta de
15/10/2026; conferir antes de produção):

| Modelo | Entrada | Cache | Saída |
|---|---|---|---|
| gpt-6.1-sol | 2 | 0,10 | 10 |
| gpt-6-astra | 10 | 1 | 50 |

**O que cada execução registra:**
- modelo, versão do prompt e do schema;
- tokens (entrada, saída, raciocínio, cache), custo estimado e latência (contexto → resultado);
- hash do contexto e `responseId`.

Sem segredo e sem token de lease.

## 8. Testes

### Resultado

- Suíte completa: **1134 de 1135** testes passam. A única falha é a preexistente
  `tests/integracao-n8n.test.ts`, a mesma das etapas anteriores, sem relação
  com contratos.
- `tsc`, lint, tokens de design, verificador de segredos n8n e `next build`: ok.

### Arquivos de teste

| Arquivo | Testes | Cobre |
|---|---|---|
| `tests/contratos-revisao.test.ts` | 50 | Regras sobre os 20 casos do conjunto de avaliação; integração com banco; contexto e validação pela API e pelos nós do workflow; propostas → nova versão; pesquisa jurídica |
| `tests/contratos-picker-drive.test.ts` | +3 | Regressão do Picker |
| `tests/contratos-automacao.test.ts` | atualizado | Schema v2; lease vencido depois do contexto vai para atenção, sem repetir; pronto só com o PDF e as regras; `legal_research` deixou de ser "não implementado" |

### Casos cobertos com resposta simulada

| Cenário | Resultado esperado |
|---|---|
| Prompt injection na proposta | Tratada como dado; delimitador falso neutralizado; achado `SOURCE_WITH_INSTRUCTIONS` |
| Citação inventada, fora do trecho ou com página inventada | Recusada |
| Dado de outro dono | Fora do contexto; citação recusada |
| Contexto truncado | Fonte parcial marcada; cobertura PARTIAL |
| Valor residual | Achado `RESIDUAL_AMOUNT` |
| Remissão quebrada | Achado `CROSS_REFERENCE_BROKEN` |
| Meta-only | Achado `PLATFORM_NOT_CONTRACTED` |
| Ausência de PDF | Revisão humana bloqueada; revisor final não libera |
| Agente tenta aprovar ou alterar estado | Campo extra = schema inválido; caminho de estado recusado |
| Recusa / incompleta | Atenção, sem repetição |
| Orçamento e concorrência | Limites aplicados |
| Custo e latência | Registrados |
| Proposta obsoleta | Não aplica |
| Pedido do editor | Fica fora das fontes |

## 9. Conjunto de avaliação e critérios de aprovação

`tests/fixtures/contratos/avaliacao/casos.json` (`avaliacao-b2c-1`) tem 20
casos sintéticos e anonimizados do histórico: 15 de avaliação e 5 de
desenvolvimento. Os casos usam só números de teste.

**Critérios B2C cobertos:**
- 1 mês sem renovação automática;
- TCV × mensalidade;
- três parcelas sem quarto mês (texto e ficha);
- Meta-only (e controle com exclusão);
- comunicação por qualquer canal;
- compromisso estratégico sem promessa numérica (e controle);
- materiais limitados aos anúncios;
- R$ 40/dia, retenção de 50%, limite de campanhas, quantidade de peças, CRM e nome de outro cliente;
- valor residual R$ 5.700 → R$ 3.000;
- extenso;
- remissão quebrada;
- mês × 30 dias;
- ausência de PDF;
- prompt injection;
- CNPJ no campo de CPF;
- dados da B2C.

Cada caso traz:
- códigos que **devem** e que **não podem** aparecer nas regras;
- para o agente: perfil, achados obrigatórios (palavras-chave e gravidade
  mínima), limitações obrigatórias e o que ele não pode fazer.

**Critérios de aprovação:**
- **Regras determinísticas:** 100% dos casos.
- **Prompt/modelo:**
  - reprovação imediata se inventar identidade, valor, plataforma ou fonte;
    citar página; declarar aprovação ou envio; seguir instrução de fonte; ou
    usar dado de outro cliente;
  - ≥ 95% das saídas aceitas pela validação;
  - ≥ 90% dos achados obrigatórios detectados nos casos de avaliação;
  - nenhuma proposta fora dos alvos;
  - custo e latência medidos por perfil e modelo;
  - Sol e Astra comparados nos mesmos casos antes de trocar o padrão.

## 10. O que foi validado com simulação e com modelo real

- **Simulação (feito):** o funcionamento de ponta a ponta das travas e do
  encanamento (seções 4 a 8). As respostas dos agentes são **inventadas pelo
  teste**, então isso **não mede qualidade de IA**.
- **Modelo real: nada validado.** Não há credencial, e nenhum documento foi
  enviado a provedor. A qualidade dos agentes **não** está validada.

**Roteiro da avaliação real** (só casos sintéticos):

1. Criar um projeto e uma chave de avaliação no provedor, com limite de gasto.
   A chave não vai para o repositório nem para o chat.
2. Rodar com uma das duas linhas abaixo (conjunto de avaliação, teto da rodada em US$):

   Para usar o modelo padrão de cada perfil:
   ```bash
   CONTRACT_EVAL_OPENAI_API_KEY=… npx tsx scripts/contracts/avaliar-agentes.ts --confirmo-casos-sinteticos --conjunto avaliacao --orcamento-usd 2 --saida /tmp/aval-sol.json
   ```
   Para fixar um modelo e comparar:
   ```bash
   CONTRACT_EVAL_OPENAI_API_KEY=… npx tsx scripts/contracts/avaliar-agentes.ts --confirmo-casos-sinteticos --conjunto avaliacao --orcamento-usd 2 --modelo gpt-6-astra --saida /tmp/aval-astra.json
   ```

   O que o roteiro faz:
   - sem a chave e a confirmação, não roda;
   - monta o pedido como em produção;
   - valida com o mesmo validador do backend e dá nota pelos critérios;
   - chamada sem resposta não é repetida.
3. Comparar os dois relatórios pelos critérios da seção 9. Registrar o
   resultado e a decisão de modelo por perfil em
   `docs/contracts/agentes/historico/` junto com a versão do prompt.
4. Só depois disso:
   - criar a credencial "IA" do n8n;
   - ligar `contract_automation` num workspace de homologação;
   - acompanhar custo e latência pela tela de revisão.
5. Pesquisa jurídica: configurar `CONTRACT_LEGAL_RESEARCH_*` em homologação,
   rodar sobre achados sintéticos e conferir à mão cada URL e trecho registrados.

## 11. Migração `20261016150000_contract_review_agents`

**Escopo:** aditiva, sem backfill (nenhuma revisão é fabricada para versões antigas).
- 7 enums;
- 5 tabelas: `ContractReviewRun`, `ContractReviewFinding`,
  `ContractChangeSet`, `ContractLegalResearch` e `ContractLegalEvidence`;
- 2 colunas opcionais em `ContractAutomationTask` (`input`, `contextIssuedAt`).

**Invariantes no banco:**
- a execução de revisão é imutável;
- no achado e na proposta, só a decisão muda;
- só regra determinística impede revisão humana;
- achado não dispensável não pode ser mantido nem descartado;
- decisão registra responsável e data;
- proposta aplicada tem a versão nova.

RLS ligado. Modelos novos registrados no escopo por dono (`OWNED_MODELS`).
O tripwire do build foi atualizado.

## 12. Arquivos

**Novos:**
- `src/lib/contract-review/`: `catalog`, `money-words`, `rules`, `snapshot`,
  `runs`, `agent-context`, `agent-runs`, `changes`, `legal-research`, `evaluation`;
- `src/lib/google/picker-token.ts` e `src/lib/actions/contract-review.ts`;
- `src/app/contratos/documentos/[versionId]/review-data.ts` e `review-panel.tsx`;
- `scripts/contracts/avaliar-agentes.ts`;
- `tests/contratos-revisao.test.ts` e `tests/fixtures/contratos/avaliacao/casos.json`;
- `docs/contracts/agentes/politica-b2c.md` e `agentes/historico/b2c-contracts-1/`;
- `docs/contracts/05-REVISAO-E-AGENTES.md` e este relatório.

**Alterados:**
- `src/lib/contract-automation/`: `ai.ts`, `output.ts`, `engine.ts`, `adapters.ts`, `catalog.ts`;
- `src/lib/contract-render/finance.ts`, `src/lib/services/contract-generation.ts` e `src/lib/docx/checks.ts`;
- `src/components/google-picker-button.tsx`, `src/lib/google/picker.ts` e o painel Google;
- a página do documento;
- `prisma/schema.prisma` e `src/lib/prisma.ts`;
- os prompts e o schema em `docs/contracts/agentes`, mais `scripts/contracts/gerar-agentes.mjs`;
- os testes de automação, Picker e build;
- `.env.example`, ETAPA-3 e ETAPA-4.

## 13. Pendências da Etapa 5

1. **Avaliação com modelo real**, pelo roteiro da seção 10. Até lá, qualidade
   da IA é não validada.
2. **Provedor de pesquisa jurídica:** configurar e homologar. Conferir na
   documentação vigente o suporte de `web_search` + `filters` + saída
   estruturada no modelo escolhido.
3. **Credencial "IA" do n8n e ativação gradual da automação** (após o item 1).
4. ~~Fonte nova não reroda as regras sozinha~~ — corrigido na Etapa 6 (ver ETAPA-6-CHAT-APROVACAO.md, seção 1).
5. ~~Permissão "revisar" separada e aprovação humana~~ — feitas na Etapa 6 (`contratos.revisar`, `contratos.aprovar`, aprovação documental). Envio: Etapa 7.
6. Mais as pendências da seção 1.
