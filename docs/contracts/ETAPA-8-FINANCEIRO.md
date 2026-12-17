# Etapa 8 — Financeiro, renovação e contratos existentes (com complementos da Etapa 7)

> **ADIADA em 21/10/2026.** A integração contratos ↔ financeiro saiu do escopo desta entrega e fica **desligada por padrão** (`CONTRACT_FINANCE_INTEGRATION_ENABLED`, só `"true"` liga; `src/lib/contract-finance/config.ts`). Desligada: a aba "Financeiro" e a tela de legado não aparecem nem carregam; as ações de conciliação, vínculo, ajuste/cancelamento de cobrança e legado são recusadas no servidor sem gravar; a assinatura não enfileira `finance_link_schedule`; tarefas antigas não executam nem repetem. Os complementos da Etapa 7 (seção 1: convite, avisos, coleta, Drive) continuam valendo. O texto abaixo descreve o comportamento **quando a integração for ligada**. Pendências da retomada: [BACKLOG.md](BACKLOG.md).

Estado em 16/10/2026. Implementado e testado no banco **local de testes**, com dados sintéticos.

- **Clicksign:** simulado nos testes. A homologação no sandbox real continua **pendente**: não há token nem endpoint HTTPS público nesta máquina.
- **Fora do escopo desta entrega:** push, deploy, migração em banco compartilhado, workflow real do n8n, envio a cliente e movimentação financeira real. Nada disso foi feito.

---

## 1. Complementos da Etapa 7

### 1.1 Convite inicial, lembretes e avisos

A documentação v3 não diz se **ativar** o envelope já envia o convite. O comportamento agora depende de `CLICKSIGN_INITIAL_INVITE`:

| Valor | Comportamento |
|---|---|
| `activation` | A ativação envia o convite. Nenhuma notificação separada. |
| `notify` | Depois de ativar, **uma** chamada a `/notifications` envia o convite. Repetir não reenvia. |
| vazio (padrão) | **Não verificado.** Não há notificação separada (no máximo um convite). Só sandbox. A pendência aparece na tela e na configuração, e a produção fica bloqueada (`productionBlockers`). |

Cada aviso fica num registro próprio (`ContractSignatureNotice`), com tipo, origem e estado:

- **Tipos:** convite inicial, lembrete, aviso de conclusão.
- **Origens:** ativação, pedido de notificação, automático do provedor.
- **Estados possíveis:** aceito pelo provedor, não verificado, incerto, recusado.
- **Nunca "entregue":** a API não dá prova de entrega. Há opcionalmente a **observação humana** da caixa de teste, rotulada como tal.
- **Unicidade:** um único convite inicial por envelope, garantido por índice parcial.

**Lembrete manual:**
- Exige permissão e autorização ainda vigente.
- Respeita o limite de 1 por minuto do provedor.
- Resposta ambígua vira "incerto" e não é repetida.

**Conclusão:** os avisos que o Clicksign envia (`document_signed`) ficam registrados como automáticos e **não verificados**.

**Notificação sem resposta:**
- "Aconteceu" à mão é **recusado**, porque seria registrar entrega sem evidência.
- As opções são "não ocorreu" (nova tentativa) ou "Encerrar sem reenviar" (o convite fica incerto).

**Teste no sandbox que demonstra um único convite** (sem clientes reais, só endereços em `CLICKSIGN_SANDBOX_TEST_RECIPIENTS`):

1. Deixe `CLICKSIGN_INITIAL_INVITE` vazio e envie um dossiê sintético.
2. Na caixa de teste do contratante, conte os convites recebidos e registre a observação em Assinatura → "registrar o que chegou na caixa de teste".
3. **1 convite** → defina `CLICKSIGN_INITIAL_INVITE=activation`. **0 convites** → defina `notify`.
4. Envie outro dossiê sintético e confirme que chegou **exatamente 1** convite.
5. Peça um lembrete e confirme que chegou **1** e-mail de lembrete, registrado separado do convite.
6. Assinem os dois signatários e confira os avisos de conclusão (registrados como automáticos do provedor).

Os testes automáticos cobrem os três modos com o provedor simulado:
- modo vazio: 0 notificações;
- `activation`: 0 notificações;
- `notify`: exatamente 1, mesmo avançando de novo.

### 1.2 Conciliação verificada (a marca é só um localizador)

"Verificar no Clicksign" encontra o envelope pelo nome com a marca. **Antes de adotar**, confere:

- **Conexão, conta e ambiente:** a conexão é a mesma que criou o envio. A listagem só mostra envelopes da conta do token.
- **Quantidade e estado:** exatamente **um** envelope com aquele nome, ainda em rascunho.
- **Atributos = plano autorizado:** prazo, `deadline_partial_signature_action`, idioma, fechamento automático, lembretes e assunto.
- **Documentos:** nenhum, ou só o nosso.
- **Signatários:** só os do plano.
- **Requisitos:** só para esses signatários, com relacionamento visível.

Resultado **múltiplo, incompatível ou inconclusivo** (por exemplo, um atributo ausente) **não é adotado**. A tela mostra o motivo, como em [04-conciliacao-nao-adotado.png](conferencia-etapa-8/04-conciliacao-nao-adotado.png).

"Não ocorreu" para criação de envelope é **recusado** se existir qualquer envelope com a marca. Isso evita um segundo envelope.

### 1.3 Arquivo

**Coleta:** PDF assinado, pacote `ziped` e o **log de eventos** do documento (`GET …/events`, em JSON, guardado só no armazenamento privado). Tudo com proveniência e hash.

**Arquivamento automático:** depois do armazenamento privado, o Finance **enfileira sozinho** o arquivamento no Drive.
- Só vai para a pasta do cliente **já vinculada e validada** (`ACTIVE`, sob a raiz configurada).
- Nunca escolhe pasta homônima.
- Nunca manda assinatura de **sandbox** para a raiz de **produção**.

Cada uma destas faltas vira **pendência explícita** (`DRIVE_PENDING`, com o motivo):
- dossiê sem cliente;
- cliente sem pasta;
- pastas homônimas;
- Google não configurado ou sem Drive;
- raiz ausente.

**Recuperação manual:** o botão "Arquivar no Drive agora" continua disponível.

**Falha no Drive:** não desfaz a assinatura nem apaga a cópia privada. O adaptador do Drive só lê o arquivo privado.

### 1.4 Conferência visual (dados sintéticos)

Em [conferencia-etapa-8/](conferencia-etapa-8/):

| Imagem | O que mostra |
|---|---|
| 01 | Conexão |
| 02 | Plano e autorização |
| 03 | Andamento, com convite não verificado, lembrete e observação humana |
| 04 | Conciliação não adotada |
| 05 | Cancelamento |
| 06 | Concluído, com log de eventos e pendência de Drive |

**Achados corrigidos pela conferência:**
- **Busca pelo nome:** falhava com nomes que têm parênteses (`encodeURIComponent` não codifica `( )`). Corrigido e coberto por teste.
- **Formulário de envio depois de concluído:** aparecia sob o envelope já concluído. Corrigido.
- **Tabelas no celular:** passaram a rolar na horizontal.

---

## 2. Fluxo financeiro e telas

### 2.1 Vínculo explícito

Um registro de conciliação (`ContractFinancialReconciliation`) liga o **dossiê** à **versão assinada**, ao **acordo** (`Contract`), à **parcela** (`ContractPaymentScheduleItem.billingId`, 1:1) e à **cobrança** (`Billing`).

- O vínculo é feito por IDs, nunca por nome ou texto.
- O dono vem do escopo de todas as consultas.
- O cliente precisa ser **o mesmo id** no dossiê, no acordo e nas cobranças.

**Origem da assinatura:**
- envelope Clicksign **concluído** (produção ou sandbox); ou
- **declaração legada** (status manual antigo). Ela continua identificada assim e o dossiê permanece `NEEDS_RECONCILIATION`.

### 2.2 Fluxo

1. **Assinatura concluída.** O webhook enfileira `finance_link_schedule`, com uma chave por versão: callback repetido não cria nada novo. O adaptador só **prepara a proposta**:
   - acordos candidatos, com critérios e divergências explicados;
   - cobranças já existentes por parcela (mesmo cliente, mesma competência e tipo, não vinculadas a outra obrigação);
   - divergências de valor, vencimento e "já paga";
   - bloqueios: competência fechada, mensalidade de outro acordo, sandbox, dossiê sem cliente.
2. **Aba Financeiro do dossiê.** Uma pessoa com `contratos.editar` **e** `recebimentos.gerar_cobranca`:
   - escolhe vincular um acordo existente ou criar um novo;
   - escolhe, por parcela, vincular a cobrança existente ou criar uma nova.
3. **Confirmação.**
   - Roda numa transação com o dossiê travado, recalcula a proposta e exige o **mesmo hash** que a pessoa viu (senão, **409**).
   - Cria só o necessário:
     - **acordo:** com `autoRenew=false` sempre, e `renewalOfContractId` quando o dossiê é uma renovação;
     - **cobranças:** com `contractObligationKey` (a obrigação permanente).
   - Vincular uma cobrança existente grava apenas a obrigação e o acordo (se estavam vazios). **Valor e estado nunca mudam.**
4. **Nunca registra recebimento.** TCV antecipado só fica pago pelo fluxo de Recebimentos. Cobrança paga antes da assinatura é **vinculada e preservada**.

**Telas** (em [conferencia-etapa-8/](conferencia-etapa-8/)):

| Imagem | O que mostra |
|---|---|
| 07 | Sandbox: só prévia |
| 08 | Vincular acordo e cobrança já paga |
| 09 | Prévia de criação. *Capturada antes da correção que esconde a renovação expressa em declaração legada.* |
| 10 e 11 | Confirmação feita pela tela |
| 12 | Acordo vinculado, renovação, prestação e cancelamento explícito |
| 13 | Legado |
| 14 | Celular |

### 2.3 Prazo, ciclos, parcelas e renovação (separados)

- **Competência da parcela:**
  - MRR: mês do período de serviço (ou do vencimento original);
  - demais modalidades: mês do vencimento original.
- **Vencimento:** a cobrança usa o vencimento **ajustado**; o original continua na parcela.
- **Caso C10:** 15/10/2026 a 14/01/2027, 3 × R$ 1.300 = R$ 3.900, vencimentos em 25/10, 25/11 e 25/12. Resultado: **3 cobranças, nenhuma em janeiro**.
- **Contrato de 1 mês sem renovação:** uma cobrança e nenhum novo ciclo.
- **Vencimento depois do término**, quando está no cronograma: é mantido, e a proposta mostra a observação.
- **Renovação automática:** o campo `autoRenew` e a política `AUTOMATIC` **não executam nada**. A tela diz que o processo automático não está implementado.
- **Renovação expressa:**
  - cria um **novo dossiê** vinculado (`renewalOfCaseId`) com a ficha do ciclo seguinte (início no dia seguinte ao término e mesmos vencimentos deslocados), editável;
  - passa por revisão, aprovação, assinatura e conciliação próprias;
  - na conciliação, o acordo novo nasce com `renewalOfContractId`;
  - exige versão assinada com evidência do provedor.
- **Feriados:** nenhum calendário é inventado. Só vale o calendário gravado na ficha.

### 2.4 Encerramento e ajustes (separados)

- **Encerrar a prestação** (término ou rescisão) só muda `serviceState` e a data, com motivo e auditoria.
  - A **prévia de impacto** classifica cada cobrança: paga e preservada; continua devida; vence depois mas está no cronograma; candidata a cancelamento explícito.
  - Não cancela, não estorna, não calcula multa, retenção ou reembolso.
- **Cancelamento de cobrança:** explícito, escolhido uma a uma, pelo **motor financeiro existente** (`cancelBilling`: permissão, motivo, guarda de período, auditoria). Cobrança paga é recusada.
- **Ajuste de obrigação** (`adjustObligation`): só para cobrança em aberto, **sem pagamento**, em competência aberta, com motivo, e volta ao valor ou data **assinados**. Cobrança paga ou parcial vai por renegociação ou aditivo no financeiro.
- **Contrato assinado:** uma nova versão documental é **recusada** (exige aditivo). A proposta só reaproveita as obrigações (KEEP). Uma diferença feita no financeiro aparece como divergência e não é corrigida sozinha.
- **Cancelar o envelope (Etapa 7)** é outra ação e não mexe no financeiro.

### 2.5 Legado — "Contratos existentes × financeiro" (`/contratos/legado-financeiro`)

**Inventário:**
- acordos financeiros sem dossiê;
- clientes possivelmente duplicados (mesmo CPF/CNPJ ou mesmo nome normalizado);
- declarações legadas de assinatura.

**Candidatos** (documentos gerados e dossiês **do mesmo cliente**), com critérios e divergências explicados.
- Mais de um candidato → a pessoa escolhe.

**Decisões imutáveis** (`ContractLegacyLink`):
- vincular;
- sem documento;
- manter clientes separados.

**O que nunca acontece aqui:**
- envio, cobrança ou renovação;
- mescla de clientes;
- ID ou evidência de assinatura inventados. Status manual antigo vira `signatureEvidence=LEGACY_DECLARATION`.

O que já está cadastrado é aproveitado, sem recadastro geral.

---

## 3. Política de vínculo/criação e proteções contra duplicidade

| Risco | Proteção |
|---|---|
| Duas cobranças para a mesma parcela | `Billing.contractObligationKey` = `case:<id>:seq:<n>`, **único para sempre** (índice parcial, inclusive cancelada) e imutável depois de gravado (gatilho) |
| Callback, retry ou evento repetido | Tarefa única por `fin_prop:<versão>` e uma proposta aberta por versão (índice parcial). Repetir só recalcula a proposta. |
| Confirmação repetida ou concorrente | Dossiê travado (`FOR UPDATE`), estado `PROPOSED` exigido, hash conferido. Testado com 3 confirmações simultâneas: 1 grava, as demais recebem 409. Também há uma conciliação **confirmada** por versão (índice) e a confirmada é imutável. |
| Nova versão documental virar nova obrigação | A obrigação é por dossiê e parcela, não por versão. A parcela de outra versão solta o vínculo; a cobrança continua a mesma. |
| Duplicar acordo | O dossiê já vinculado só aceita o mesmo acordo; "criar novo" é recusado. |
| Duplicar mensalidade MRR | A competência com mensalidade de **outro** acordo ou obrigação vira bloqueio, nunca segunda cobrança. A unicidade MRR existente continua valendo. |
| Teste virar real | `isTest` imutável (gatilho) em acordo e cobrança. Cobrança e acordo precisam ser ambos de teste ou ambos reais (gatilho). Conciliação de sandbox só confirma com `isTest` (CHECK). |
| Sandbox no financeiro de produção | Padrão "só prévia". `CONTRACT_FINANCE_SANDBOX_MODE=synthetic` só funciona fora de produção **e** com banco local. |
| Competência fechada | Criar cobrança na competência fechada é bloqueado (`assertPeriodAllows("REVENUE_RECOGNIZED")`). Ajuste usa `BILLING_ADJUSTED`. |
| Agente ou n8n | Confirmar, ajustar, encerrar e renovar exigem uma pessoa na tela. Testado com origem API/CHAT/JOB: recusado. A tarefa da fila só prepara a prévia. |
| Pagamento fictício | Nenhum caminho cria `Payment`, `Income` ou altera `paidTotal`. Testado. |

---

## 4. Arquivos e migrações

**Novos:**
- `src/lib/contract-finance/` (`reconciliation.ts`, `lifecycle.ts`, `legacy.ts`, `adapter.ts`)
- `src/lib/clicksign/notices.ts`
- `src/lib/actions/contract-finance.ts`
- `src/app/contratos/dossies/[caseId]/finance-panel.tsx`
- `src/app/contratos/legado-financeiro/{page,legacy-panel}.tsx`
- `tests/contratos-financeiro.test.ts`
- `docs/contracts/08-FINANCEIRO-E-LEGADO.md` (cópia do prompt)
- este relatório e `conferencia-etapa-8/`

**Alterados:**
- `src/lib/clicksign/{steps,send,events}.ts`: convite, conciliação, log, arquivamento automático, proposta financeira.
- `contract-automation/{adapters,catalog}.ts`: `finance_link_schedule` implementado; política de conciliação manual.
- `contract-review/changes.ts`: exportação de `carregarBase`.
- `actions/clicksign.ts`, `signature-panel.tsx`, configuração Clicksign, página do dossiê (abas Assinatura e Financeiro), link em `/contratos`.
- `prisma.ts` (OWNED_MODELS).
- `.env.example`.
- Testes: `contratos-clicksign`, `contratos-automacao`, `vercel-build`, `support/db.ts`.

**Migrações** (aplicadas **só** no banco local de testes):

1. `20261019090000_contract_clicksign_complements`:
   - `ContractSignatureNotice`, com CHECKs, convite inicial único e observação com nota;
   - `eventsLogArtifactId` (write-once);
   - formato `JSON` no artefato.
2. `20261020090000_contract_finance_link`:
   - `Billing.contractObligationKey` (único permanente e formato fixo) e `Billing.isTest`;
   - `Contract.isTest` e `Contract.renewalOfContractId`;
   - `ContractCase.renewalOfCaseId`, `serviceEndDate`, `serviceEndedById`;
   - `ContractFinancialReconciliation`, com CHECKs de estado, origem, ambiente, decisão, confirmação e sandbox, os índices "uma aberta" e "uma confirmada" por versão, e o gatilho de imutabilidade;
   - `ContractLegacyLink`, com CHECKs de forma, decisões únicas e imutáveis;
   - gatilhos de `isTest`;
   - RLS ligado.

**Variáveis:**

| Variável | Uso |
|---|---|
| `CLICKSIGN_INITIAL_INVITE` | `activation` / `notify` / vazio. Substitui `CLICKSIGN_NOTIFY_AFTER_ACTIVATION`. |
| `CONTRACT_FINANCE_SANDBOX_MODE` | `preview` (padrão) / `synthetic` (só local, fora de produção) |

---

## 5. Testes (16/10/2026)

| Verificação | Resultado |
|---|---|
| `tests/contratos-financeiro.test.ts` | **19/19** |
| `tests/contratos-clicksign.test.ts` | **30/30** (inclui 6 dos complementos) |
| Suíte completa | **1.226/1.227**. A única falha é a já conhecida `integracao-n8n › prompt do agente Telegram`, mantida por decisão sua. |
| `tsc`, `next lint`, `lint:tokens`, `n8n:check`, `next build` | ok |

**Cenários pedidos e cobertos:**
- contrato já cadastrado;
- parcela já paga antes da assinatura;
- callback, tarefa e confirmação repetidos;
- três confirmações simultâneas;
- prévia mudou antes da confirmação (409);
- total alterado em rascunho (só a versão assinada vira obrigação);
- nova versão sem cobrança duplicada (recusada por aditivo; obrigações reaproveitadas; divergência e ajuste explícito; parcela paga não ajustada);
- três ciclos tocando quatro meses;
- TCV antecipado (em aberto, sem baixa);
- contrato de 1 mês sem renovação;
- renovação expressa;
- vencimento depois do término;
- encerramento preservando histórico, com cancelamento explícito e recusa da paga;
- competência fechada;
- isolamento entre donos;
- sandbox só prévia e sintético imutável;
- agente/API/chat/JOB e falta de permissão;
- legado (inventário, critérios, escolha, imutabilidade, declaração legada, duplicidade de cliente, nada enviado ou cobrado).

**Regressões de caixa, contas a receber, dashboard e relatórios:** as suítes existentes passam. `fluxo-de-caixa`, `liquidez`, `dashboard-*`, `relatorios-*`, `billing-generation`, `renewal-*`, `payment-*` e `fechamento-periodo` fazem parte do total de 1.226.

**Achado durante os testes:** o primeiro gatilho de `isTest` referenciava uma coluna de `Billing` também em `Contract`, o que quebrava `salvarContrato`. Foi detectado pela suíte e separado em duas funções.

---

## 6. Simulado × homologado de verdade

| Item | Situação |
|---|---|
| Clicksign (envio, eventos, arquivos, conciliação) | **Simulado** (servidor em memória com o formato v3). Sandbox real **pendente**. |
| Comportamento do convite inicial | **Não verificado.** O roteiro está no §1.1. |
| Assinatura que alimenta o financeiro | Nos testes, simulada por envelope concluído gravado direto ou por declaração legada. Produção da Clicksign continua desligada. |
| Drive automático | Testada a pendência (sem Google configurado). O upload real usa o adaptador já homologado na Etapa 3, sem novo teste real aqui. |
| Financeiro | Real no banco **local de testes**: acordos, cobranças, gatilhos e guarda de período. Nenhum dado de produção. |

---

## 7. Pendências para a Etapa 9

- Homologação no sandbox Clicksign: convite único (§1.1), divergências da Etapa 7 e webhook HTTPS.
- Decisão de habilitar produção da Clicksign (com `CLICKSIGN_INITIAL_INVITE` verificado, CHECK do provedor e nova migração).
- Fluxo documental de **aditivo** (hoje a nova versão de contrato assinado é recusada). Ajuste só para cobrança sem pagamento.
- Renovação automática: só se a política for decidida e implementada com regras, avisos e testes próprios. Hoje não executa.
- Workflows do n8n para `finance_link_schedule` e drive (credenciais específicas); nada foi ativado.
- Registros `isTest` não são filtrados das métricas. Eles só existem em banco local isolado, mas um filtro explícito nas métricas seria uma proteção extra.
- Unificação de clientes duplicados (hoje só "manter separados", sem mescla).
- **Higiene do banco de testes:** a suíte completa apaga o usuário da prévia local. A prévia precisa ser semeada de novo depois de rodar a suíte.
