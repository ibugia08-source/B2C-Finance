# Plano de reestruturação do B2C Finance (dezembro/2026)

**Branch:** `reestruturacao-2026-12` (criada da `main` = produção, commit `13a2dbe`)
**Preparado em:** 15/12/2026
**Base:** `docs/auditoria-2026-12/RELATORIO.md` (auditoria de uso), `docs/auditoria-2026-12/relato-gestor-empresarial.md` (relato do operador) e leitura do código desta branch.
**Status:** **PROPOSTA. Nada foi implementado.** Cada fase depende de aprovação do Israel; o deploy de produção depende de aprovação explícita à parte.

---

## 0. Regras que valem para todas as fases

1. **Zero perda de dados.** Migrations só aditivas: tabela nova, coluna nova `NULL` ou com default seguro, índice. Proibido `DROP`, `TRUNCATE`, `DELETE`, renomear coluna e mudar tipo. Backfill só preenche onde está `NULL` e pode rodar várias vezes com o mesmo resultado.
2. **"Remover módulo" é ocultar.** O módulo sai do menu e a rota fica bloqueada por uma flag que pode ser religada. Tabelas, dados, código e endpoints usados por integrações (`/api/v1`, `/api/docs`, bot Telegram/WhatsApp, n8n, agente) continuam como estão.
3. **Dado incompleto não é corrigido sozinho.** TCV de R$ 1, "cliente desde" 04/09 (data da importação), vencimento errado e casos parecidos são **sinalizados** na tela, nunca reescritos.
4. Só o banco local `127.0.0.1:55432` (`b2c_finance_dev` / `b2c_finance_test`) é usado no desenvolvimento. Nada de `prisma migrate dev/reset/db push`, `vercel` ou `git push`.

---

## 1. Diagnóstico: cada problema e sua causa no código

### 1.1 Totais que não batem entre telas (auditoria, Alta 1; relato §4 e §6)

Já existe uma camada central de métricas: `src/lib/metrics/engine.ts` (`computePeriodMetrics`), que usa `src/lib/services/dashboard-main.ts` e `src/lib/services/revenue-metrics.ts`. Ela é usada pelo Dashboard, por `/comparativo`, pela DRE, pelas fotografias e pela API (`src/lib/api/v1/insights.ts`). **As outras telas calculam por conta própria.**

| Sintoma | Causa no código |
|---|---|
| **Setembro, recebido:** card R$ 54.306, tabela de Cobranças R$ 53.206, relatório R$ 52.966 | **Card** (`revenue-metrics.ts:405-486`, `getReceiptsSummaryImpl`): soma `Payment.paidAt` do mês, aplicação por aplicação, mais Receita Extra manual e `Income` avulsa. **Tabela de `/cobrancas`** (`src/app/cobrancas/page.tsx:713-723`): soma `paidTotal` das cobranças da competência e **descarta as cobranças `PAID_OTHER_MONTH`**. Assim, uma cobrança de setembro paga em parte em setembro e quitada em outubro perde a parte de setembro, que o card conta. Por isso a auditoria viu "a tabela omite parciais". A tabela **inclui** Receita Extra (`:721`), ao contrário do que a auditoria supôs. **Relatório e CSV** (`src/lib/reports/definitions/recebimentos.ts:9-56`): soma `Payment.amount` cru, sem Receita Extra, sem `Income` avulsa e contando o excedente de pagamentos a maior. |
| **Dezembro, faturamento:** R$ 36.190 em Cobranças, R$ 36.390 no Dashboard | Dashboard (`dashboard-main.ts:71`): MRR pelo `Client.monthlyValue` dos clientes ativos na linha do tempo, mais TCV e avulsos das cobranças, mais Receita Extra manual. Cobranças (`revenue-metrics.ts:373-383`, `expectedTotal`): soma das cobranças não canceladas da competência, sem extra. Um cliente ativo com a cobrança removida continua contando no Dashboard. |
| **MRR:** R$ 9.366 em Acordos, R$ 36.390 no Dashboard | Comparação de coisas diferentes: os R$ 36.390 são o **faturamento total**, não o MRR. Acordos (`src/lib/services/contract-metrics.ts:29-41`, `mrrAtivo`) soma `Contract.monthlyValue` dos contratos ativos. Clientes cujo MRR só existe no cadastro (as cobranças do ciclo nascem sem `contractId`) ficam de fora. |
| **Renovações com 4 contagens** (36, 12, 9, 8) | Quatro fontes: livro mensal `src/lib/services/renewal-schedule.ts:97` (`/renovacoes`, `/cobrancas`, Dashboard, que soma todos os meses do período); `/rotina` (`src/lib/services/daily-routine.ts:117,238`, só pendentes do mês); `/acordos` (`src/app/acordos/page.tsx:107-115`, **contratos** com `renewalDate` em 30/60/90 dias); relatório (`src/lib/reports/definitions/renovacoes.ts:12`, sempre 6 meses, ignora o filtro). A ligação de cada número a cada tela é provável, não comprovada sem os dados. |
| **Fluxo +R$ 9.692 em 30 dias × Caixa −R$ 78.645,53** | `/caixa` (`src/lib/services/liquidity.ts:139-198`, `projecaoDeCaixa`) desconta **todas** as despesas vencidas não pagas, de qualquer mês, e as parcelas de passivos. `/fluxo` (`src/lib/services/cash-flow.ts:151-229`, `fluxoProjetado`) só conta despesas que vencem **dentro** da janela e não tem passivos. As janelas também diferem (+29 dias inclusivo × +30 exclusivo). |
| **Compromisso imediato:** R$ 88.337,53 no Caixa × R$ 73.537,53 em Contas a Pagar | O Caixa (`liquidity.ts:215-236`) soma as despesas **não pagas de todos os meses** (vencidas mais as que vencem em 7 dias). A tela mensal de Contas a Pagar (`src/app/despesas/page.tsx:152-155`) filtra por `date` dentro do mês e soma inclusive as pagas. São números de natureza diferente, mostrados com nomes parecidos. |
| **% da folha:** 70,7% no Dashboard × 1980% / 612,9% no Histórico Anual | Dashboard (`engine.ts:87`): folha APPROVED/PAID líquida ÷ **faturamento da competência**. Histórico Anual (`src/app/projecoes/annual-table.tsx:98-100,146-151`; `src/lib/services/annual-panel.ts:63-69`): folha de **qualquer status, inclusive rascunho** ÷ **recebido em caixa**, com a linha rotulada "/ Faturamento". `/cobrancas` (`page.tsx:811-815`) usa um terceiro denominador. A base de `/projecoes` (`src/app/projecoes/page.tsx:73-89`) ainda **soma** os descontos em vez de subtrair. |
| **"Recebido no mês" × "referente ao mês"** (relato §6) | As duas leituras existem no código, mas nenhuma tela as mostra lado a lado com nome claro. |

**Erros que também distorcem totais (achados nesta análise):**
- **Cobrança `RENEGOTIATED` aparece como dívida em `/cobrancas`.** `cycleStatusOf` (`src/lib/services/receivables-cycle.ts:298-322`) não trata esse status, e a página não filtra (`page.tsx:161-178`). Isso infla "A receber", "Atrasado" e "Vencidos".
- **Parcela de renegociação conta como receita nova.** Ela é criada sem `revenueType` e cai no default MRR (`src/lib/services/renegotiation.ts:115-130`). Nenhuma função de receita olha `recognitionMode` (só `contribution-margin.ts:100` olha).
- **`/caixa` conta a dívida renegociada duas vezes:** a cobrança original e as parcelas (`liquidity.ts:154,161`).
- **Pagamento a maior infla a "recuperação":** o `Income` leva o valor cheio do pagamento (`src/lib/services/payment-accounting.ts:227,238`) e alimenta a tabela de `/cobrancas` e o "Recuperado" de `/inadimplencia` (`src/app/inadimplencia/page.tsx:57-64`).
- **Chave de métrica com dois valores:** `faturamento_esperado` aponta para `M.faturamentoTotal` no motor (`engine.ts:72`), mas `/cobrancas` mostra `expectedTotal` com a mesma chave (`page.tsx:920`).
- **Comentário desatualizado no schema:** `prisma/schema.prisma:1924-1930` diz que a Receita Extra de recuperação é gerada automaticamente. O código atual não gera mais (`payment-accounting.ts:21-25`, `src/lib/extra-revenue-meta.ts`). A regra vigente é a de `docs/METRICAS_FINANCEIRAS.md`: Receita Extra só manual.

`docs/ARQUITETURA_FINANCEIRA.md` (seção "Divergências conhecidas", itens 2, 3, 4, 7, 8 e 9) já registrava parte disso em 20/07/2026, sem correção.

### 1.2 Cliente em Prospecção que paga fica sem cobrança (Alta 3; relato §3)

- O ciclo automático `ensureMonthlyBillings` (`src/lib/services/receivables-cycle.ts:47`) roda ao abrir `/cobrancas` (`page.tsx:156`, no máximo uma vez por hora). Ele só cria cobrança para cliente `modality = MRR` com `monthlyValue > 0` e status de receita na linha do tempo: `ACTIVE`, `RENEWAL` ou `DELINQUENT` (`src/lib/client-status.ts:11`; `src/lib/clients/status-history.ts:225-234`). **`PROSPECT`, `LEAD`, `PAUSED`, `INACTIVE` e `CHURNED` ficam de fora.**
- **Não existe nenhum alerta** de "Prospecção com pagamento", "Perdido/Pausado com cobrança aberta" ou "Perdido com contrato ativo". O único aviso parecido é "MRR ativo sem cobrança" no checklist de fechamento (`src/lib/services/closing-checklist.ts:108-116`).
- Caminhos que cobram mesmo assim: criar o cliente já com modalidade (`src/lib/services/client-service.ts:371-412`, que sempre abre contrato ativo), "Incluir cliente no mês" (`src/lib/actions/billings.ts:318`, sem checar status) e a célula da carteira (`receivables-cycle.ts:136`).

### 1.3 Mudança de MRR para TCV não gera cobrança (relato §3 e §6: caso Costa)

- A edição (`src/app/clientes/client-dialog.tsx:239` → `salvarCliente`, `client-service.ts:279-324`) só altera campos do cliente: no TCV, zera `monthlyValue` e `paymentDay` (`:187-213`). O mesmo vale para `setClientModality` (`src/lib/actions/clients.ts:286-330`) e para a edição em massa (`:463`).
- **Não cria a cobrança TCV.** Contrato e cobrança só são criados no cadastro novo (`client-service.ts:371-426`).
- **Não cancela as cobranças MRR futuras** já geradas.
- **Não encerra o contrato MRR antigo.** É o caso "Contrato ÓTICA BELA — MRR" ainda ativo (auditoria, Média 7).

### 1.4 "Gerar cobranças do mês" criou cobrança para cliente perdido (Média 5: Livi Concept)

- Botão: `src/app/acordos/generate-all-button.tsx`, reaproveitado em `/cobrancas` (`page.tsx:35,1141`) → `generateAllBillings` (`src/lib/actions/contracts.ts:136`) → `generateBillingsForAllActive` (`contract-metrics.ts:265`).
- **Seleciona por `Contract.status IN (ACTIVE, RENEWAL)` e nada mais** (`contract-metrics.ts:19,266-268`). Não lê o status do cliente, a linha do tempo de status, a modalidade nem `churnedAt`.
- A perda do cliente (`src/lib/services/lifecycle.ts:243-278`, `encerrarRelacoes`) cancela cobranças futuras, mas **não encerra o contrato**. O botão então encontra o contrato "ativo" e cria cobrança para os meses que não têm linha.
- **Não gera só o mês atual:** percorre todos os meses desde `startDate` até hoje (ou até `endDate`) e cria como `OVERDUE` os meses passados que faltarem (`contract-metrics.ts:217-255`).
- Não tem prévia, confirmação nem escopo por cliente. Mostra só um aviso com a contagem.

### 1.5 "Remover da lista" e "Removidos do mês" (Média 6; relato §10.2)

- Tudo é **soft delete**, e isso deve continuar. `bulkRemoveClientsFromList` (`src/lib/actions/receivables-inline.ts:624`) marca `CANCELED` com `canceledAt`, `canceledBy` e `cancelReason` e grava em `CollectionHistory`. Sem cobrança, cria uma cobrança "marcador" cancelada para o ciclo não recriá-la (`:677-709`).
- "Removidos do mês" é o filtro `REMOVED` (`src/app/cobrancas/page.tsx:420`, `:352-354`, `:277-280`). Restaurar: `restoreBilling` (`billings.ts:724`).
- O bot usa `POST /api/v1/receivables/{id}/remove-from-month` (`src/lib/api/v1/receivables-remove.ts:17`), também soft delete e com `AuditLog`.
- Detalhe: a remoção automática na perda (`lifecycle.ts:209-231`) **não grava `canceledBy`**, e a remoção pela tela grava em `CollectionHistory`, mas não em `AuditLog`.
- **Conclusão:** o mecanismo está certo. O problema é o nome do botão. Não existe exclusão física de cobrança avulsa (só em cascata: exclusão de cliente, reversão de importação e "Limpar o sistema").

### 1.6 Contas a Pagar incompleto (Alta 2; Média 8; relato §6)

Despesa é o modelo `Transaction` (`prisma/schema.prisma:720`).
- **Data de pagamento:** não existe. Marcar como pago (`src/lib/engines/expense-engine.ts:31-80`) só muda `status`.
- **Forma de pagamento:** a coluna `origin` existe (texto: cartao, pix, debito, boleto, dinheiro), mas o formulário não mostra. O serviço grava `origin = isCard ? "cartao" : "debito"` em toda criação e edição (`src/lib/services/expense-service.ts:75`), o que sobrescreve pix e boleto vindos da importação.
- **Categoria:** a coluna `categoryId` e o modelo `Category` existem. O campo só aparece se houver categorias cadastradas (`src/app/despesas/expense-dialog.tsx:122`), e em 05/12 não havia nenhuma.
- **Fornecedor:** não existe.
- **Pagamento parcial:** não existe.
- **Vencidas de meses anteriores escondidas:** a lista e o card de vencidas filtram por `date` dentro do mês selecionado (`src/app/despesas/page.tsx:152-155,185-196`). `/rotina` (`daily-routine.ts:84-90`) e `/caixa` (`liquidity.ts:215-236`) não têm limite de mês. Por isso uma tela mostrava R$ 0 e as outras mostravam 12 vencidas.
- `date` sempre recebe o valor de `dueDate` na criação (`expense-service.ts:77`). Mas "Alterar vencimento" na `/rotina` (`src/lib/actions/expenses.ts:104-122`) só muda `dueDate`, e a partir daí o filtro do mês fica errado.
- **Exclusões físicas sem auditoria:** "Encerrar recorrência" (`actions/expenses.ts:58-75`) e "Excluir todas" (`:85-88`) usam `transaction.deleteMany`. O segundo apaga **inclusive vencidas não pagas**.
- **API:** `GET /api/v1/expenses` usa o mês atual como padrão (`src/app/api/v1/expenses/route.ts:29-31`). Não há visão de todas as vencidas. `POST /expenses/{id}/pay` não aceita data nem valor.

### 1.7 Folha (Alta 4; relato §6 e §10.5)

Arquivos: `src/app/folha/page.tsx`, `src/app/folha/dialogs.tsx`, `src/lib/actions/payroll.ts` e `src/lib/services/payroll-complement.ts`.
- **Linha não editável:** não existe ação para editar o valor de um item. Só dá para remover (`deletePayrollItem`, `payroll.ts:275-291`) e adicionar de novo. Remover um item de comissão não devolve a `Commission` para pendente, e ela fica órfã como APPROVED.
- **Data de pagamento:** `paidAt = new Date()` no clique (`payroll.ts:319`). Não há campo para informar a data real. Por isso a folha ficou com 05/12 em vez de 04/12. A despesa gerada (`:336-350`) leva a data do clique, origem "pix" fixa e não tem vínculo com a folha.
- **Item em folha paga:** entra com `settledAt = null` e vira "complemento a pagar". O botão "Pagar complemento" (`payroll-complement.ts:34-118`) cria **outra** despesa, "Complemento da folha MM/AAAA", com a data de hoje.
- **Reabrir folha paga:** bloqueado ("Folha paga não pode voltar de status.", `payroll.ts:310-311`). Isso impede resolver a pendência "comissão da Bianca na folha de novembro".
- **Reajuste:** não há histórico. `saveEmployee` (`payroll.ts:44-86`) sobrescreve `Employee.baseSalary`. O item SALARY só é criado com o salário atual quando a folha ainda é rascunho.
- **Gerar folha sem prévia:** `ensurePayroll` (`payroll.ts:121-164`) cria o rascunho na hora.
- **Mês de referência × mês de pagamento:** `Payroll.month/year` é a competência (a tela mostra "Competência MM/AAAA", `page.tsx:91`). Mas, na prática, a folha paga em 04/12 foi criada como 12/2026 (relato §10.5: "a folha paga em um mês se refere ao anterior"). A tela não mostra as duas datas.
- **Sem auditoria:** nada em `actions/payroll.ts` grava `AuditLog`.
- **API:** não existe endpoint de folha. `src/lib/api/scopes.ts:163` diz que a folha nunca é exposta, de propósito.

### 1.8 "Zerar" e "Limpar o sistema" (Baixa 14; relato §10.3)

- **"Zerar" não apaga dado.** O único botão com esse nome está em `src/app/projecoes/simulator.tsx:180-182` e só limpa o cenário do simulador na tela (estado do navegador). A auditoria se enganou neste ponto. Basta mudar o rótulo para "Limpar simulação".
- **"Limpar o sistema" apaga tudo.** `src/app/configuracoes/danger-card.tsx` → `src/lib/actions/limpar-sistema.ts:25` → `src/lib/services/limpar-sistema.ts:52`. Roda `TRUNCATE ... RESTART IDENTITY CASCADE` em todas as tabelas, menos a estrutura (usuários, workspace, plano de contas, categorias, flags...). Clientes, cobranças, pagamentos, despesas, folha e **a própria `AuditLog`** são apagados. A proteção é só ser ADMIN e digitar "APAGAR TUDO". **Não há backup** (o próprio comentário em `actions/limpar-sistema.ts:21` diz isso). A mesma lógica existe em `scripts/inicio-limpo.ts`.
- **Outras exclusões físicas pela tela:** excluir cliente (`src/lib/services/client-purge.ts:17`, apaga pagamentos, cobranças, contratos e receitas, **sem auditoria**), excluir despesa e encerrar recorrência (acima), `deleteIncome` (`src/lib/actions/incomes.ts:146`, sem auditoria) e itens, colaboradores e comissões da folha (sem auditoria). O estorno de pagamento (`payment-accounting.ts:436`) apaga `Payment` e `Income`, mas grava REVERSE na auditoria.

### 1.9 Outros pontos da auditoria

- **Pix presumido** (Média 10): `src/app/cobrancas/payment-dialog.tsx:77` e `billings.ts:174,503` usam PIX como padrão.
- **Planos dá 404** (Baixa 13): não existe `src/app/planos`. O menu aponta para `/ofertas` (`nav-items.ts:109`). Algum link externo ou favorito usava `/planos`.
- **DRE "razão desligado"** (Baixa 12): vem da flag de banco `ledger_enabled` (`src/lib/accounting/posting-rules.ts:233`; `src/app/dre/page.tsx:79`), não de variável de ambiente.
- **E-mails e Relatórios agendados** (Baixa 16): não há entregador de e-mail. `scripts/outbox-worker.ts` recusa o canal e os eventos ficam na fila. Nenhum cron da Vercel depende deles (o único cron é `src/app/api/cron/status-programado`).
- **`/cobrancas` e `/inadimplencia` não exportam** (relato §4). Só há link para os relatórios, que usam fórmulas diferentes das telas.

---

## 2. O que já existe no schema (não precisa criar)

| Necessidade | Já existe | Observação |
|---|---|---|
| Flags religáveis | `FeatureFlag` (`schema.prisma:634`, `@@unique([workspaceId, key])`) | Hoje só `ledger_enabled` usa. Não há tela nem helper genérico (`src/lib/accounting/health.ts:85` grava só essa). |
| Trilha de auditoria | `AuditLog` append-only, com trigger que recusa UPDATE/DELETE; helpers em `src/lib/audit.ts` (`auditUpdate`, `auditEvent`, `assertReason`) | Cobertura parcial (ver 1.5, 1.6, 1.7 e 1.8). |
| Status com vigência | `ClientStatusHistory` + `src/lib/clients/status-history.ts` | Fonte oficial do status por mês. |
| Remoção de cobrança como trilha | `Billing.canceledAt`, `canceledBy`, `cancelReason`, status `CANCELED` | Base de "Removidos do mês". |
| Recebido por data × competência | `Payment.paidAt`, `PaymentApplication`, `Billing.competence`, `Billing.paidInDifferentMonth`, `Income.revenueType = RECOVERY` | Basta uma função única que use isso. |
| Forma de pagamento de recebimento | `Payment.method` (enum PIX, TRANSFER, BOLETO, CARD, CASH, OTHER) | O padrão PIX está na UI e nas actions, não no banco. |
| Forma de pagamento de despesa | `Transaction.origin` (texto) | Existe, mas o formulário não mostra e o serviço sobrescreve. |
| Categoria de despesa | `Transaction.categoryId` → `Category` | Falta cadastrar categorias e sempre mostrar o campo. |
| Tipo de despesa | `Transaction.expenseType` (enum) | Há dados inconsistentes, como cartão marcado como Imposto. Sinalizar, não corrigir sozinho. |
| Data de pagamento da folha | `Payroll.paidAt`, `PayrollItem.settledAt` | Falta deixar o usuário informar a data. |
| Histórico de valor do cliente | `CommercialTerm` (vigência por relação) | Útil para a mudança MRR → TCV. |
| Renovação | `ClientRenewal`, `Client.expectedRenewalAt` | |
| Arquivar cliente | `Client.archivedAt`, `Client.deletedAt` | Alternativa à exclusão física. |
| Proveniência de importação | `ImportedRecord`, `ImportBatch` | Permite detectar "cliente desde" igual à data da importação. |
| Fechamento e fotografia | `ClosingPeriod`, `Snapshot` | |

**O que não existe:** data de pagamento, valor pago e fornecedor da despesa; histórico de salário; vínculo entre a despesa da folha e a folha; endpoints de folha, contratos e renovações; bloqueio de rota por flag.

---

## 3. Mapa de módulos alvo

### 3.1 Como os módulos se ligam

```
Clientes (status com vigência, modalidade MRR/TCV)
   └─> Contratos / Renovações (dentro da ficha do cliente)
          └─> Cobranças por competência (Billing)  ── "Gerar cobranças do mês" (com prévia)
                 └─> Recebimentos (Payment + PaymentApplication; parcial; forma informada)
                        ├─> Recebimentos do mês (fonte única: por data de pagamento × por competência)
                        ├─> Inadimplência (saldo vencido, mesma fonte)
                        └─> Caixa e fluxo (entradas)
Contas a pagar (Transaction tipo despesa: vencimento, pagamento, forma, categoria, fornecedor)
   └─> Caixa e fluxo (saídas)
Folha (Payroll/PayrollItem + histórico de salário)
   └─> despesa PAYROLL vinculada à folha ─> Contas a pagar ─> Caixa
Relatórios / Início ─> leem as MESMAS funções de métrica (src/lib/metrics)
Bot Telegram/WhatsApp, n8n, agente ─> /api/v1 (mesmas funções; contrato da API preservado)
```

### 3.2 O que fica, o que se funde e o que se oculta

| Módulo (rota) | Decisão | Como |
|---|---|---|
| Visão geral `/dashboard` | **Fica, vira "Início"** | Novo painel (seção 6.2). Os indicadores atuais descem para uma seção recolhida. |
| Mês (Recebimentos) `/cobrancas` | **Fica** | Ganha a aba "Inadimplência" (que reusa `/inadimplencia`) e exportação CSV/PDF. |
| Inadimplência `/inadimplencia` | **Funde** com Recebimentos | A rota continua (links, bot). No menu, vira aba de Recebimentos. |
| Clientes `/clientes` | **Fica** | Contratos e Renovações acessíveis pela ficha do cliente e como subpáginas. |
| Renovações `/renovacoes`, Contratos `/contratos`, Acordos `/acordos` | **Fundem** em Clientes | Saem do grupo Comercial e entram como subpáginas de Clientes. As rotas continuam. |
| Contas a Pagar `/despesas` | **Fica** | Com a visão "Todas as vencidas" e os campos novos. |
| Folha `/folha` | **Fica** | Edição de linha, data de pagamento, reajuste. |
| Caixa e contas `/caixa` + Fluxo `/fluxo` | **Fundem** | Uma única projeção (seção 4.1). `/fluxo` vira aba de `/caixa`; a rota antiga redireciona. |
| Relatórios `/relatorios` | **Fica** | Ganha os relatórios no formato do Israel. |
| Rotina do dia/semana `/rotina` | **Fica fora do menu principal** | "Vencimentos de hoje" vai para o Início. A rota continua, porque a API `/api/v1/routine/*` e o bot dependem do serviço. |
| **Upsell** `/upsell` | **Oculta** (flag `modulo.upsell`) | `/api/v1/upsells` continua ativo. |
| **Serviços** `/servicos` | **Oculta** (flag `modulo.servicos`) | O modelo `Service` continua sendo usado por contratos. |
| **Planos** `/ofertas` | **Oculta** (flag `modulo.planos`) | Mais o redirecionamento `/planos` → `/ofertas` em `ROTAS_APOSENTADAS` (`next.config.mjs:19`). |
| **Resultado (DRE)** `/dre` | **Oculta** (flag `modulo.dre`) | `src/app/api/dre` continua. Independe de `ledger_enabled`. |
| **Regras de Categoria** `/regras` | **Oculta** (flag `modulo.regras`) | `CategorizationRule` continua para a importação. |
| **E-mails do sistema** `/configuracoes/emails` | **Oculta** (flag `modulo.emails`) | |
| **Relatórios agendados** `/configuracoes/relatorios` | **Oculta** (flag `modulo.relatorios_agendados`) | Os scripts manuais continuam. |
| Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA, Notificações, Comparar meses, Histórico Anual | **Grupo "Avançado"** (flag `grupo.avancado`, **ligada por padrão**) | Continuam visíveis num grupo próprio no fim do menu. **Precisa de decisão do Israel** sobre ocultar, fundir ou manter cada um. |
| Configurações, Usuários, Integrações (API), Importar Dados, Tempos do sistema | **Ficam** em "Sistema" | |
| "Limpar o sistema" (card em Configurações) | **Oculto e bloqueado em produção** (flag `acao.limpar_sistema` + ambiente) | Ver 4.6. |

### 3.3 Como implementar a flag (sem migration)

- Adicionar `flag?: string` em `NavPage` (`src/components/nav-items.ts`) e filtrar em `visibleAreas()`. **A flag tem que valer também para ADMIN**, porque hoje o admin vê tudo (`nav-items.ts:165`).
- `src/app/layout.tsx:118-123` carrega as flags uma vez e as repassa no `UserLike`. `src/lib/commands.ts:83` (paleta de comandos) lê `NAV_AREAS` direto e precisa do mesmo filtro. `mobile-nav.tsx` e `mobile-menu.tsx` já usam `visibleAreas()`.
- Guarda de página nova, `requireModule(key)`, ao lado de `requirePagePermission` (`src/lib/auth/viewer.ts:87`), que mostra "Módulo desativado" com link para religar (ADMIN). O middleware (`src/middleware.ts`) roda na Edge e não lê o banco, por isso a guarda fica na página.
- Os padrões ficam no código (`src/lib/modules.ts`, novo). **Flag ausente = padrão do código** (os 7 módulos ocultos, o grupo Avançado visível). Religar = criar ou atualizar a linha em `FeatureFlag` com `enabled = true`, por uma tela nova em Configurações → "Módulos" e pelo helper genérico `setFeatureFlag` (generalizando `setLedgerEnabled`). **Não há migration nem gravação em produção no deploy.**
- `/api/v1/**`, `/api/docs`, `/api/openapi.json`, `/api/webhooks/**` e `/api/cron/**` **não** passam pela guarda.

---

## 4. Correções

### 4.1 Totais com fonte única

Criar `src/lib/metrics/recebimentos-mes.ts`, uma função **única** usada pelo Início, `/cobrancas`, relatórios, CSV/PDF e `/api/v1/reports/*`. Ela parte de `getReceiptsSummaryImpl` (`revenue-metrics.ts`), que já trabalha com aplicações. Para uma competência M, ela devolve:

| Campo | Definição |
|---|---|
| `esperado` | Soma das cobranças da competência M com `recognitionMode = REVENUE`, sem `CANCELED` e sem `RENEGOTIATED` |
| `recebidoReferenteAoMes` | Valor aplicado (`PaymentApplication`) às cobranças de M, **inclusive parciais**, em qualquer data de pagamento até o corte. Mostra junto a parte paga dentro do mês e a paga depois. |
| `recebidoNoMes` | Valor aplicado com `Payment.paidAt` dentro de M (caixa), seja qual for a competência |
| `recuperacaoInadimplentes` | Parte de `recebidoNoMes` aplicada a competências **anteriores** a M |
| `adiantamentos` | Parte de `recebidoNoMes` aplicada a competências **posteriores** a M |
| `outrosRecebimentos` | Receita Extra manual + `Income` avulsa do mês, **sempre em linha separada** e nunca misturada ao recebido de cobranças |
| `inadimplentes` | Saldo (`amount − paidTotal`) das cobranças de M vencidas (`dueDate < hoje`) |
| `aindaAberto` | Saldo das cobranças de M ainda não vencidas |
| `excedenteCredito` | Valor pago a maior que foi para crédito (não entra em recuperação) |

**Ponte exibida em toda tela:** `recebidoNoMes = (referente ao mês pago dentro do mês) + recuperação + adiantamentos`, e o total geral soma `outrosRecebimentos`. Cada número mostra a legenda "inclui/não inclui receita extra; inclui parciais".

Correções de código que acompanham:
- `src/app/cobrancas/page.tsx:713-729`: trocar o cálculo inline pela função única. A linha `PAID_OTHER_MONTH` continua visível, e a parte paga dentro do mês passa a contar.
- `src/lib/reports/definitions/recebimentos.ts`: usar aplicações, não `Payment.amount`, e mostrar colunas separadas para extra e avulsa.
- `src/lib/services/receivables-cycle.ts:298-322`: tratar `RENEGOTIATED` como estado próprio ("Renegociada"), fora de "A receber" e "Atrasado".
- `src/lib/services/renegotiation.ts:115-130`: novas parcelas com `revenueType` coerente. As funções de receita passam a filtrar `recognitionMode = REVENUE`. **Nenhuma linha existente é alterada:** a leitura passa a ignorar `SETTLEMENT_ONLY`.
- `src/lib/services/payment-accounting.ts:227,238` e `src/app/inadimplencia/page.tsx:57-64`: a recuperação passa a ser lida pelas aplicações, sem mudar os `Income` existentes.
- **Projeção de caixa:** uma função só em `src/lib/services/liquidity.ts`, usada por `/caixa`, `/fluxo`, Dashboard e `/api/v1/cash/summary`. Ela mostra em linhas separadas: saldo das contas, a receber na janela, **despesas vencidas de meses anteriores** (linha própria), despesas da janela, folha aprovada, passivos. `src/lib/services/cash-flow.ts` passa a ler essa função. Janela padrão de 30 dias, igual nas duas telas.
- **"Compromisso imediato"** passa a se chamar "Contas vencidas + vencendo em N dias" e abre a lista (seção 4.4).
- **% folha:** uma definição só, em `src/lib/metrics/engine.ts`: folha APPROVED/PAID líquida (desconto negativo) ÷ faturamento da competência. Corrigir `src/app/projecoes/annual-table.tsx` e `src/lib/services/annual-panel.ts` (sem rascunho; denominador correto; rótulo coerente) e `src/app/projecoes/page.tsx:73-89` (sinal do desconto). `/cobrancas` (`page.tsx:811-815`) passa a ler do motor. Quando o denominador for zero, mostrar "Não calculável".
- **MRR em Acordos:** mostrar `getPeriodRevenue().mrr` como "MRR oficial" e o valor por contratos com o rótulo "MRR em contratos formalizados", mais a diferença e a lista de clientes sem contrato.
- **Renovações:** uma função (`renewal-schedule.ts`) e um rótulo por recorte ("pendentes deste mês", "vencendo em 30 dias", "próximos 6 meses"). O relatório passa a respeitar o filtro.
- `src/lib/metrics/registry.ts` e `engine.ts:72-73`: alinhar os nomes (`faturamento_esperado`, `recebido_competencia`, `mrr_oficial`) com o que cada função calcula de fato.
- `prisma/schema.prisma:1924-1930`: corrigir só o **comentário** sobre a Receita Extra automática (sem mudança de schema).
- **Contrato da API preservado:** `/api/v1/dashboard/summary`, `/reports/daily` e `/reports/monthly` mantêm os campos atuais. Os campos novos entram como **adicionais**. Se o valor de um campo existente mudar por causa da correção, isso fica registrado em `docs/API.md` e na OpenAPI (`src/lib/api/openapi.ts`).

> **Qual número é o "oficial" do recebido no card principal** (por data de pagamento ou por competência) é decisão do Israel (seção 11). A proposta mostra os dois, lado a lado, com a ponte.

### 4.2 Status do cliente × geração de cobrança

**Regra proposta (explícita e documentada em `docs/REGRAS_MRR_TCV.md`):**
1. Só gera cobrança automática o cliente com status de receita **na competência** (`ACTIVE`, `RENEWAL`, `DELINQUENT`), pela linha do tempo de status. Isso vale para o ciclo e para o botão.
2. `PROSPECT`/`LEAD` **não** geram cobrança automática, mas:
   - quem registra pagamento para um cliente em Prospecção vê o aviso "Este cliente está em Prospecção. Ativar a partir de DD/MM?", com um clique para registrar `ACTIVE` na data do primeiro pagamento, via `changeClientStatus` (`status-history.ts:448`). **Nada muda sem confirmação.**
   - o alerta de incoerência (seção 7) lista as Prospecções com pagamento ou cobrança.
3. `CHURNED`/`INACTIVE` nunca recebem cobrança nova automática. `PAUSED` também não.
4. **Perda do cliente** (`lifecycle.ts:243-278`): além de cancelar as cobranças futuras, passa a mudar os contratos `ACTIVE/RENEWAL` do cliente para `ENDED` (sem apagar), com `canceledAt` e auditoria, e passa a gravar `canceledBy` nas cobranças canceladas.

**Mudança de modalidade MRR → TCV**, num fluxo próprio "Mudar para TCV" na ficha do cliente (nova action em `src/lib/actions/clients.ts` e serviço em `src/lib/services/client-lifecycle.ts`), com **prévia** e confirmação. O fluxo:
- pede o valor total, o prazo (obrigatório ou "indeterminado"), a competência da cobrança e o parcelamento;
- muda o contrato MRR ativo para `ENDED` (sem apagar) e cria o contrato TCV;
- encerra o `CommercialTerm` vigente e abre o novo;
- cancela as cobranças MRR futuras **não pagas** (soft delete, `cancelReason = "Mudança para TCV"`, `canceledBy`), que aparecem em "Removidos do mês";
- cria a cobrança TCV (ou as parcelas, pelo fluxo de parcelamento que já existe, F1.7);
- grava `AuditLog` com um `correlationId` para a operação toda.

A edição simples da modalidade no formulário (`client-service.ts:187-213`) passa a **abrir esse fluxo** em vez de só trocar o campo. A API `PATCH /api/v1/clients/:id` continua aceitando a troca de campo como hoje (compatibilidade) e passa a devolver um aviso no corpo, `avisos: ["modalidade alterada sem gerar cobrança TCV"]`. O fluxo inverso (TCV → MRR) segue a mesma lógica.

### 4.3 "Gerar cobranças do mês" com prévia, confirmação e escopo

- Nova função de **simulação** em `src/lib/services/contract-metrics.ts` (ou `src/lib/services/billing-generation.ts`, novo), que devolve a lista do que seria criado: cliente, contrato, competência, valor, motivo. A execução usa a **mesma** lista (mesma função, com `dryRun`).
- Critérios novos, somados ao `Contract.status`:
  - o status do cliente **na competência** tem que ser de receita (linha do tempo);
  - a modalidade do cliente tem que bater com o tipo do contrato (contrato MRR de cliente TCV é ignorado e vai para alerta);
  - cliente sem `startedAt` até a competência fica de fora;
  - os **meses passados** ausentes aparecem separados na prévia ("meses anteriores sem cobrança") e só são criados se forem marcados um a um.
- UI: `src/app/acordos/generate-all-button.tsx` vira um diálogo com a lista, as caixas de seleção por cliente, o total e a confirmação ("Gerar N cobranças, total R$ X"). A lista de ignorados mostra o motivo (Perdido, Inativo, Prospecção, contrato incoerente).
- Escopo por cliente: o mesmo diálogo, aberto na ficha do cliente ou na linha de `/cobrancas`, já filtrado.
- Auditoria: `auditEvent` com `correlationId` por execução.

### 4.4 Contas a Pagar

- **Campos novos** (migration M1, seção 8.1): `paidAt`, `paidAmount` e `supplier`.
- **Forma de pagamento:** reusar `Transaction.origin` (sem coluna nova) e mostrar o campo no formulário. `expense-service.ts:75` passa a gravar o valor informado e **só usa o padrão quando o campo vier vazio na criação** (em edição, mantém o que já existe).
- **Categoria:** o campo aparece sempre. Sem categorias cadastradas, mostra o link "Cadastrar categorias". Despesas sem categoria são sinalizadas, não preenchidas sozinhas.
- **Marcar como pago** (`expense-engine.ts`): diálogo com data de pagamento (padrão hoje, editável), valor pago (padrão o valor; menor = parcial, status continua `pendente` com o saldo mostrado) e forma. A API `POST /api/v1/expenses/{id}/pay` passa a aceitar `paidAt`, `paidAmount` e `method` **opcionais**; sem corpo, o comportamento é o de hoje.
- **Visão "Todas as vencidas"**: novo filtro em `src/app/despesas/page.tsx`, sem limite de mês, por `dueDate < hoje` e status não pago, **com a mesma função do Caixa** (`liquidity.ts`), para os números baterem. O card "Vencidas" do mês mostra ao lado "+ N vencidas de meses anteriores (R$ X)" com link.
- **Filtro do mês:** passa a usar `coalesce(dueDate, date)` (decisão na seção 11), o que corrige o caso de "Alterar vencimento".
- **Fim das exclusões físicas:** "Encerrar recorrência" e "Excluir" (`src/lib/actions/expenses.ts:58-88`) passam a marcar `status = cancelado` com motivo e `AuditLog`, sem `deleteMany`. As vencidas não pagas nunca somem por exclusão em grupo.
- **Edição "esta e as próximas"** (`expense-service.ts:94-111`): passa a propagar a categoria, o fornecedor e a forma.
- Auditoria em `salvarDespesa` e na mudança de vencimento.

### 4.5 Folha

- **Editar linha:** nova action `updatePayrollItem` em `src/lib/actions/payroll.ts`, com o valor e a observação.
  - Item não pago: edição livre.
  - Item já pago (`settledAt` preenchido): pede **motivo** e não altera a despesa já lançada. A diferença vira uma linha "Ajuste de <item>" (positiva, ou DEDUCTION se negativa) **dentro da mesma folha**, marcada "a pagar".
  - Remover um item de comissão devolve a `Commission` para `PENDING`.
- **Data de pagamento:** o diálogo "Marcar como paga" pede a data (padrão hoje). Vale para `Payroll.paidAt`, `PayrollItem.settledAt` e `Transaction.date/paidAt` da despesa gerada. Também pede a forma de pagamento (hoje é "pix" fixo).
- **Itens em folha paga, sem "complemento" confuso:** a folha paga mostra cada item com o status "Pago em DD/MM" ou "A pagar". O botão "Pagar itens pendentes" pede a data e cria uma despesa **vinculada à folha** (coluna `Transaction.payrollId`, migration M2), com a descrição "Folha MM/AAAA — itens pagos em DD/MM". A palavra "complemento" sai da tela. A lógica de `payroll-complement.ts` é reaproveitada.
- **Reabrir folha paga:** ação "Reabrir para correção", só ADMIN e com motivo. Volta o status para `APPROVED` **sem apagar** as despesas e os `settledAt` já gravados. Os itens pagos continuam marcados como pagos. Ao pagar de novo, só os pendentes entram. Fica registrada no `AuditLog`. Isso atende a pendência da comissão da Bianca, mas **executar** a correção é decisão do Israel.
- **Mês de referência × mês de pagamento:** a tela passa a mostrar "Referente a MM/AAAA (mês trabalhado) · paga em DD/MM/AAAA". A geração pergunta "Mês trabalhado" e sugere o mês anterior ao atual. **Os dados existentes não são renumerados** (decisão na seção 11).
- **Histórico de reajuste:** tabela nova `EmployeeSalaryHistory` (migration M2). O formulário do colaborador ganha "Registrar reajuste" (novo valor, vigência, motivo), sem desativar e recriar o cadastro. A geração da folha usa o salário **vigente na competência**. `Employee.baseSalary` continua como cache do valor atual.
- **Prévia ao gerar:** `ensurePayroll` ganha o modo simulação (colaboradores, salários vigentes, comissões pendentes, total) antes de criar o rascunho.
- Auditoria em todas as ações de `src/lib/actions/payroll.ts`.

### 4.6 "Zerar" e "Limpar o sistema"

- **"Zerar"** (`src/app/projecoes/simulator.tsx:182`): só trocar o rótulo para "Limpar simulação" e explicar que nada é apagado.
- **"Limpar o sistema"** (`src/app/configuracoes/danger-card.tsx`, `src/lib/actions/limpar-sistema.ts`, `src/lib/services/limpar-sistema.ts`):
  - **desativado em produção:** a action recusa se `APP_ENV = production` (ou equivalente em `.env.example`), seja qual for a flag;
  - fora de produção, fica oculto atrás da flag `acao.limpar_sistema` (desligada por padrão);
  - quando ligado, exige confirmação forte (digitar o nome do workspace e "APAGAR TUDO") e mostra as contagens por tabela antes, mais um aviso de backup;
  - `scripts/inicio-limpo.ts` ganha a mesma recusa em produção.
- **Exclusão de cliente** (`src/lib/services/client-purge.ts`): bloquear quando houver cobrança, pagamento, receita ou contrato e oferecer "Arquivar" (`Client.archivedAt`, já existe). A exclusão física fica só para cliente sem nenhum movimento, com `AuditLog`.
- **`deleteIncome`** (`src/lib/actions/incomes.ts:146`): gravar `AuditLog` com os valores antigos antes de apagar (é o comportamento atual; a proposta só acrescenta a trilha). Trocar por soft delete exige uma coluna nova (OPCIONAL, seção 7).
- **Estorno de pagamento** (`payment-accounting.ts:436`): continua como está (já auditado), mas passa a guardar no `AuditLog` o retrato do `Payment` apagado (valor, data, forma).

### 4.7 "Removidos do mês" continua como trilha

- Nada muda no mecanismo de soft delete (seção 1.5). O botão "Remover da lista" passa a se chamar **"Remover do mês"**, com a dica "não apaga: fica em Removidos do mês e pode ser restaurado".
- Passam a gravar `AuditLog`: a remoção pela tela (`receivables-inline.ts:624`, `billings.ts:582,633`) e a restauração (`billings.ts:724`), além do `CollectionHistory`, que já gravam.
- A remoção automática na perda e na mudança para TCV grava `canceledBy` ("sistema: perda do cliente" / "sistema: mudança para TCV").

### 4.8 Forma de pagamento sem Pix presumido

- `src/app/cobrancas/payment-dialog.tsx:77`: **sem valor padrão**. O usuário precisa escolher (a opção "Não informado" grava `OTHER` com a nota "forma não informada").
- `billings.ts:174,503` (ações em massa): o mesmo, com a forma escolhida uma vez para o lote.
- **API:** `POST /api/v1/receivables/{id}/payments` mantém o padrão atual para não quebrar o bot. Quando a forma não vier, a resposta traz `avisos: ["forma de pagamento presumida"]`, e `docs/API.md`/OpenAPI recomendam enviar sempre. Trocar o padrão da API é decisão do Israel.

---

## 5. Erros de dados conhecidos que este plano NÃO corrige

São correções de **dados em produção** (relato §5, "Pendências sem resposta"). **Não fazemos.** As telas novas vão **sinalizar** vários deles (seção 7), mas a correção é do operador, com ok do Israel:
- aluguel de janeiro em diante; Magalu de novembro (R$ 5.794,88, vencimento 16/11); 3 contas da Embasa (R$ 122,28) × água de R$ 80,65;
- TCV de R$ 1 (Aura Clinic, Edific, Sofá Realeza); "cliente desde" 04/09;
- Galeria Arte em Casa e Ótica Bela ativas com dezembro removido; janeiro do The Burger em R$ 700 (deveria ser R$ 1.000);
- "Nubank escritório"; comissão da Bianca na folha de novembro; data da folha de dezembro (05/12 → 04/12);
- contrato "ÓTICA BELA — MRR" ativo; vencimento da CNA; WD sem duração.

---

## 6. Simplificação da interface

### 6.1 Navegação enxuta (`src/components/nav-items.ts`)

| Grupo | Páginas |
|---|---|
| **Início** | Painel do mês (`/dashboard`) |
| **Recebimentos** | Mês (`/cobrancas`), Inadimplência (`/inadimplencia`, como aba) |
| **Clientes** | Carteira (`/clientes`), Renovações, Contratos |
| **Contas a Pagar** | `/despesas` |
| **Folha** | `/folha` |
| **Caixa** | Caixa e fluxo (`/caixa`, com a aba Fluxo) |
| **Relatórios** | `/relatorios` |
| **Avançado** (flag `grupo.avancado`) | Rotina do dia/semana, Fechamento, Fotografia, Histórico Anual, Comparar meses, Avaliação mensal, Retenção, Assistente IA, Notificações |
| **Sistema** | Configurações, Módulos (novo), Usuários, Integrações (API), Importar Dados, Tempos do sistema |

O grupo Comercial some (Upsell, Serviços e Planos ocultos; Renovações e Contratos vão para Clientes). Barra inferior do celular (`primary`): Início, Recebimentos, Clientes, Pagar, e "Mais".

### 6.2 Tela inicial (`src/app/dashboard/page.tsx`, bloco novo no topo)

Cada número é um link para a lista que o compõe, com o mesmo filtro:

1. **Recebido no mês** (por data de pagamento) e **Recebido referente ao mês** (por competência, com parciais), lado a lado, com a ponte (recuperação, adiantamento, outros recebimentos).
2. **A receber** do mês (ainda aberto, não vencido).
3. **Atrasados**: quem e quanto. Separa o mês atual dos meses anteriores (devedores antigos).
4. **Vencimentos de hoje**: recebimentos e contas a pagar (vem de `src/lib/services/daily-routine.ts`).
5. **Despesas por status**: pagas, a vencer no mês, **vencidas (todas, inclusive de meses anteriores)**.
6. **Próxima folha**: mês trabalhado, total previsto, data prevista, itens a pagar.
7. **Alertas**: status incoerente e cadastros incompletos (seção 7), com contagem e link.

Os indicadores atuais (MRR, ticket, churn, gráficos) ficam numa seção "Indicadores" recolhida, abaixo.

### 6.3 Listas no formato do Israel

- **Recebimentos por mês** (relatório novo em `src/lib/reports/definitions/`, mais a tabela em `/cobrancas`): uma linha por mês, com as colunas *Mês/Ano · Esperado · Recebido referente ao mês · Recuperação de inadimplentes · Outros recebimentos · Inadimplentes · Ainda aberto*. Usa a função da seção 4.1. Exporta CSV e PDF.
- **Clientes ativos por mês**: uma lista por competência, com "TCV - Nome" ou "MRR - Nome" e o valor. Usa `getClientsByStatusForCompetence` (`src/lib/clients/status-history.ts`). Exporta CSV e PDF.
- **Quem pagou / quem falta** no mês: filtro rápido em `/cobrancas` mais exportação.
- **Contas a pagar mês a mês**: valor, vencimento, status, data de pagamento, forma, total do mês, total pago.
- **Exportação nas telas:** `/cobrancas` e `/inadimplencia` ganham CSV/PDF próprios, usando a mesma função da tela, para o arquivo bater com o que se vê. O PDF segue as correções de `docs/ANALISE-E-PLANO-DE-MELHORIAS.md` (colunas sem corte, filtros e data de corte no cabeçalho).

### 6.4 Celular

- Barra inferior com 4 atalhos e "Mais" (`src/components/mobile-nav.tsx`); a gaveta (`mobile-menu.tsx`) segue a nova ordem.
- Tela inicial em uma coluna, com os cards na ordem da seção 6.2.
- Baixa de pagamento em um passo na lista do mês (data, valor, forma) em um diálogo que caiba na tela.
- As tabelas de `/cobrancas`, `/despesas` e `/folha` viram cartões empilhados abaixo de 640 px.

---

## 7. Funcionalidades faltantes

| # | Funcionalidade | Classe | Justificativa | Arquivos |
|---|---|---|---|---|
| F1 | **Alerta de status incoerente**: Prospecção/Pausado/Perdido com pagamento ou cobrança aberta; Perdido/Inativo com contrato ativo; contrato MRR de cliente TCV; Ativo MRR sem cobrança no mês | **ESSENCIAL** | Óticas Freitas, CNA, Livi, Ótica Bela, Habit (seções 1.2 a 1.4) | `src/lib/services/coherence-alerts.ts` (novo); reusa `closing-checklist.ts:108-170`; Início e ficha do cliente |
| F2 | **Sinalização de cadastro incompleto**: TCV ≤ R$ 1; "cliente desde" igual à data de importação (`ImportedRecord`/`ImportBatch`); TCV sem prazo e sem "indeterminado"; MRR sem dia de pagamento; despesa sem categoria; tipo de despesa suspeito (cartão como imposto); despesa paga sem data de pagamento | **ESSENCIAL** | Relato §3 e §10.1; regra "sinalizar, não sobrescrever" | `src/lib/services/data-quality.ts` (novo); selo na linha + painel "Pendências de cadastro" |
| F3 | **Auditoria nas mutações que hoje não gravam** (cadastro de cliente, cobrança, despesa, folha, receitas, exclusões) | **ESSENCIAL** | `AuditLog` existe, mas a cobertura é parcial (seção 1.8) | `src/lib/audit.ts`; actions citadas nas seções 4.4 a 4.7 |
| F4 | **API: despesas vencidas de todos os meses** (`GET /api/v1/expenses?status=vencida&todas=1` ou `GET /api/v1/expenses/overdue`) | **ESSENCIAL** | Pedido no relato §8; hoje a API só vê o mês | `src/app/api/v1/expenses/`, `src/lib/api/v1/expenses.ts`, `src/lib/api/openapi.ts`, `docs/API.md` |
| F5 | **API: recebimentos por mês e clientes ativos por mês** no formato do Israel (somente leitura) | **ESSENCIAL** | É o pedido mais frequente; o Gestor monta à mão | `src/app/api/v1/reports/`, `src/lib/api/v1/insights.ts` |
| F6 | **API: folha somente leitura** (`GET /api/v1/payroll?competence=`, sem salários individuais para escopos sem permissão) | **ESSENCIAL**, sujeito à decisão do Israel (hoje a folha é excluída da API de propósito, `src/lib/api/scopes.ts:163`) | Relato §8 | `src/app/api/v1/payroll/` (novo), `scopes.ts` |
| F7 | API: escrita de folha (marcar paga com data, adicionar item) | OPCIONAL | Só depois de F6 e com decisão | idem |
| F8 | API: contratos e renovações (leitura) | OPCIONAL | Relato §8 | `src/app/api/v1/contracts/`, `renewals/` |
| F9 | `POST /expenses/{id}/pay` com data, valor e forma | **ESSENCIAL** | Contas a pagar sem data de pagamento (seção 4.4) | `src/lib/api/v1/expenses-write.ts:143-155` |
| F10 | Tela "Módulos" para ligar e desligar flags | **ESSENCIAL** | Requisito "religável" | `src/app/configuracoes/modulos/` (novo) |
| F11 | Teste de guarda de migration (falha se a SQL tiver DROP/TRUNCATE/DELETE/RENAME/ALTER TYPE) | **ESSENCIAL** | Regra de zero perda | `tests/migrations-aditivas.test.ts` (novo) |
| F12 | Soft delete de despesa e receita avulsa (`deletedAt`) em vez de `status = cancelado` | OPCIONAL | `status = cancelado` resolve sem coluna nova | migration M3 |
| F13 | Fornecedor como cadastro (tabela `Supplier`) em vez de texto | OPCIONAL | Começar com texto (M1) | — |
| F14 | Baixa por comprovante, leitura de fatura em PDF, lembretes de cobrança | OPCIONAL | Relato §8 ("poderia ser automático"); fora do escopo da reestruturação | — |
| F15 | Fila COP → Finance (434 eventos pendentes) | Fora do escopo; **decisão do Israel** | Relato §8 | — |

---

## 8. Segurança de dados

### 8.1 Migrations aditivas previstas

Nomes seguindo o padrão de `prisma/migrations/` (as datas finais são definidas na implementação). Todas **posteriores** a `20260929100000_messaging_identity_preferences`.

| Migration | Mudança | Nulidade / default | Fase |
|---|---|---|---|
| **M1** `2026121xxxxxxx_despesa_pagamento_fornecedor` | `Transaction.paidAt TIMESTAMPTZ(3) NULL`; `Transaction.paidAmount DECIMAL(14,2) NULL`; `Transaction.supplier TEXT NULL`; índice `(type, status, dueDate)` | todas NULL, sem default | 1 |
| **M2** `2026121xxxxxxx_folha_reajuste_vinculo` | tabela nova `EmployeeSalaryHistory` (`id`, `employeeId` FK com `onDelete: Restrict`, `baseSalary DECIMAL(14,2) NOT NULL`, `validFrom DATE NOT NULL`, `reason TEXT NULL`, `createdBy TEXT NULL`, `ownerId TEXT NULL`, `createdAt DEFAULT now()`; índices `(employeeId, validFrom)` e `ownerId`); `Transaction.payrollId TEXT NULL` + índice (sem FK obrigatória, para não cascatear); `PayrollItem.updatedAt TIMESTAMPTZ(3) NULL` | colunas novas NULL; tabela nova | 4 |
| **M3** (OPCIONAL) `..._soft_delete_lancamentos` | `Transaction.deletedAt`, `deletedBy`, `deleteReason`; `Income.deletedAt`, `deletedBy`, `deleteReason` | todas NULL | 4 |

**Sem migration:** flags (linhas em `FeatureFlag`, que já existe), alertas e sinalizações (calculados na hora), forma de pagamento da despesa (`origin` já existe), mês de referência da folha (`Payroll.month/year` + `paidAt` já existem).

**Regras para quem escrever as migrations:**
- nada de `@updatedAt` sem `NULL` em tabela existente, porque o Prisma gera `NOT NULL` sem default; usar `DateTime?`;
- nada de enum novo nem valor novo em enum existente nesta rodada (não é necessário);
- conferir a SQL gerada antes do commit (F11 automatiza isso);
- gerar a migration com `prisma migrate diff` contra o banco **local** de dev, nunca com `migrate dev`, `reset` ou `db push`.

### 8.2 Backfills idempotentes

Todos com `WHERE <coluna> IS NULL`, em script `scripts/backfill-*.ts` com `--dry-run` padrão (mostra contagens) e `--aplicar`. **Nenhum roda no deploy automaticamente**: rodar em produção é decisão do Israel.

| Backfill | Regra | Evidência |
|---|---|---|
| B1 `EmployeeSalaryHistory` inicial | Para cada colaborador **sem nenhuma linha** no histórico: inserir uma linha com `baseSalary` atual, `validFrom = startedAt ?? createdAt`, `reason = "Valor no momento da migração"` | O valor atual existe; não inventa histórico passado |
| B2 `Transaction.payrollId` | Despesas `expenseType = PAYROLL` com `payrollId IS NULL` cuja descrição é exatamente "Folha de pagamento MM/AAAA" ou "Complemento da folha MM/AAAA…" **e** que batem com **uma única** folha do mesmo dono e mês/ano | Formato fixo em `payroll.ts:336-350` e `payroll-complement.ts`; se houver mais de uma folha possível, não preenche e lista |
| B3 `Transaction.paidAt` (somente folha) | Despesas PAYROLL `status = pago` com `paidAt IS NULL`: `paidAt = date` | Na folha, `date` é gravada no momento do pagamento (`payroll.ts:336`). **As outras despesas pagas ficam NULL** e aparecem como "data de pagamento não informada" (F2) |

Não há backfill de TCV, "cliente desde", vencimentos nem categorias: esses casos só são **sinalizados**.

### 8.3 Rollback

- **Código:** cada fase em commits separados. Rollback = reverter o commit (ou promover o deploy anterior na Vercel) e/ou **desligar a flag** correspondente. As fases 2 e 3 são quase todas reversíveis só por flag.
- **Banco:** as colunas e tabelas novas **ficam**. O código anterior as ignora, porque são NULL e não são lidas. Não se escreve migration de "down". Os backfills só preencheram colunas novas e não alteraram dado antigo.
- **Fórmulas:** se um total corrigido for contestado, dá para religar a fórmula antiga com a flag `metricas.formula_antiga` durante a transição (fase 1), e a tela mostra qual está em uso.

### 8.4 Checklist de backup antes de qualquer deploy com migration

1. [ ] Aprovação explícita do Israel para **aquele** deploy.
2. [ ] Backup do banco de produção: snapshot/PITR do Supabase confirmado **e** `pg_dump -Fc` guardado fora da Vercel, com data/hora e tamanho anotados. (Executado pelo Israel ou com autorização dele; não por este agente.)
3. [ ] Contagem por tabela **antes** (pelo menos `Client`, `Billing`, `Payment`, `PaymentApplication`, `Income`, `ExtraRevenue`, `Transaction`, `Payroll`, `PayrollItem`, `Employee`, `Contract`, `AuditLog`, `ClientStatusHistory`, `FeatureFlag`), salva em arquivo.
4. [ ] Conferir que **`scripts/vercel-build.mjs` roda `prisma migrate deploy` e `prisma/bootstrap.ts` no build da Vercel**: a migration é aplicada no banco de produção **durante o build**, antes do `next build`. Um build que falhe depois disso deixa a migration aplicada (o que é inofensivo, por ser aditiva).
5. [ ] Para fases **sem migration**, publicar com `B2C_SKIP_DB_STEPS=<nome da última migration já em produção>` (o script recusa se houver migration nova) e remover a variável depois.
6. [ ] Revisar a SQL de cada migration nova (F11 verde).
7. [ ] Conferir que `prisma/bootstrap.ts` continua só criando (create-only) e não ganhou nenhuma gravação nova.
8. [ ] Contagem por tabela **depois**: as contagens devem ser iguais (só tabelas novas podem ter linhas a mais). Qualquer diferença leva a parar e a reverter o código.

---

## 9. Fases de implementação

### Fase 1: correções de dados e cálculos (sem mudar o visual)
- **Totais (4.1):** `src/lib/metrics/recebimentos-mes.ts` (novo), `src/lib/services/revenue-metrics.ts`, `src/lib/metrics/engine.ts`, `src/lib/metrics/registry.ts`, `src/app/cobrancas/page.tsx`, `src/lib/reports/definitions/recebimentos.ts`, `src/lib/reports/definitions/renovacoes.ts`, `src/lib/services/receivables-cycle.ts`, `src/lib/services/renegotiation.ts`, `src/app/inadimplencia/page.tsx`, `src/lib/services/liquidity.ts`, `src/lib/services/cash-flow.ts`, `src/lib/services/annual-panel.ts`, `src/app/projecoes/annual-table.tsx`, `src/app/projecoes/page.tsx`, `src/lib/services/contract-metrics.ts` (`mrrAtivo`), `src/lib/services/renewal-schedule.ts`, `src/lib/api/v1/insights.ts` (campos adicionais), `prisma/schema.prisma` (só comentário).
- **Status × cobrança (4.2) e Gerar cobranças (4.3):** `src/lib/services/contract-metrics.ts`, `src/lib/services/billing-generation.ts` (novo), `src/lib/actions/contracts.ts`, `src/app/acordos/generate-all-button.tsx`, `src/lib/services/lifecycle.ts`, `src/lib/services/client-service.ts`, `src/lib/services/client-lifecycle.ts`, `src/lib/actions/clients.ts`, `src/app/clientes/client-dialog.tsx`, `src/app/cobrancas/payment-dialog.tsx`.
- **Contas a pagar, parte de dados (4.4):** migration **M1**, `src/lib/services/expense-service.ts`, `src/lib/engines/expense-engine.ts`, `src/lib/actions/expenses.ts` (fim do `deleteMany`), `src/lib/api/v1/expenses*.ts`.
- **Proteções (4.6, 4.7, 4.8):** `src/lib/actions/limpar-sistema.ts`, `src/lib/services/limpar-sistema.ts`, `scripts/inicio-limpo.ts`, `src/lib/services/client-purge.ts`, `src/lib/actions/incomes.ts`, `src/lib/actions/receivables-inline.ts`, `src/lib/actions/billings.ts`.
- **Testes:** seção 10.

### Fase 2: ocultar módulos (sem migration)
> **Status (15/12/2026, branch `reestruturacao-2026-12`): implementada, sem migration.** Lista central em `src/lib/modulos.ts` (leitura/gravação em `src/lib/modulos-server.ts`); guarda `guardaDeModulo()` em `src/components/modulo-oculto.tsx` nas 7 páginas; cartão "Módulos" em Configurações (ADMIN, grava `FeatureFlag` + `AuditLog`); paleta de comandos com o mesmo filtro do menu. Religar: Configurações → Módulos, ou linha em `FeatureFlag` (`modulo.<chave>` com `enabled = true`), ou `B2C_MODULOS_VISIVEIS=upsell,dre` (`*` = todos); a linha em `FeatureFlag` tem precedência. Grupo "Avançado" recolhido (flag `grupo.avancado`, ligada por padrão) com Fechamento, Fotografia, Histórico Anual, Comparar meses, Avaliação mensal, Retenção, Rotina do dia/semana, Assistente IA e Notificações: **nada foi ocultado; a decisão é do Israel (seção 12, item 4)**. Ficaram para depois: `/planos` em `ROTAS_APOSENTADAS`, blocos do Dashboard/relatórios ligados a Upsell, card "Limpar o sistema" (já protegido pela flag da fase 1), rótulo "Zerar".
- `src/components/nav-items.ts`, `src/lib/modules.ts` (novo), `src/lib/auth/viewer.ts` (`requireModule`), `src/app/layout.tsx`, `src/lib/commands.ts`, `src/lib/accounting/health.ts` (helper genérico de flag), `src/app/configuracoes/modulos/` (novo; F10).
- Guarda nas páginas: `src/app/upsell`, `src/app/servicos`, `src/app/ofertas`, `src/app/dre`, `src/app/regras`, `src/app/configuracoes/emails`, `src/app/configuracoes/relatorios`, e o card "Limpar o sistema" em `src/app/configuracoes/danger-card.tsx`.
- `next.config.mjs` (`/planos` → `/ofertas`) e `tests/rotas-aposentadas.test.ts`.
- Blocos do Dashboard e relatórios que dependem de Upsell (relatório 17, conversão no Executivo) passam a respeitar a flag.
- Rótulo "Zerar" → "Limpar simulação" (`src/app/projecoes/simulator.tsx`).
- Publicável com `B2C_SKIP_DB_STEPS` se a fase 1 já estiver em produção.

### Fase 3: interface
> **Status (15/12/2026, branch `reestruturacao-2026-12`): implementada sem migration e sem flag nova.** Menu na ordem do uso real (`nav-items.ts`: Início, Recebimentos, Clientes, Inadimplência, Contas a Pagar, Folha, Caixa, Relatórios, Comercial, Avançado, Sistema; barra do celular Início · Mês · Clientes · Pagar · Mais). Início com o painel do dia no topo (`src/lib/services/inicio.ts` + `src/app/dashboard/inicio-painel.tsx`), lendo `recebimentos-mes`, `despesas-vencidas`, `metrics/folha`, `coherence-alerts` e o novo `data-quality.ts` (cadastro incompleto, só sinaliza). Listas do Israel puras em `src/lib/listas-israel.ts`, com "Copiar lista" + CSV/PDF por três relatórios novos (`recebimentos-mensal`, `clientes-ativos-mes`, `pagou-falta-mes`) em `/cobrancas` (seção "Listas do mês") e `/relatorios`. "Pago" na lista do mês abre a baixa em um passo (data, valor, forma obrigatória); pagamento em massa sem Pix presumido. Hidratação: datas formatadas sem fuso fixo em componentes de cliente e o "mês atual" do MonthNav (fuso da máquina) foram corrigidos. **Ficaram para depois:** fusões de rota (`/inadimplencia` como aba de `/cobrancas`, `/fluxo` como aba de `/caixa`, Contratos/Renovações dentro de Clientes), recolher os indicadores antigos do Dashboard, relatório "Contas a pagar mês a mês".
- Navegação (6.1): `src/components/nav-items.ts`, `src/components/mobile-nav.tsx`, `src/components/mobile-menu.tsx`, `src/components/site-header.tsx`.
- Início (6.2): `src/app/dashboard/page.tsx` + componentes novos em `src/app/dashboard/`.
- Fusões: `/inadimplencia` como aba de `/cobrancas`; `/fluxo` como aba de `/caixa` (`src/app/caixa/page.tsx`, `src/app/fluxo/page.tsx` redireciona); Renovações e Contratos em Clientes.
- Listas e exportações (6.3): `src/lib/reports/definitions/` (recebimentos-mensal, clientes-ativos-mes, contas-pagar-mensal), `src/app/relatorios/[tipo]/export/route.ts`, export em `/cobrancas` e `/inadimplencia`.
- Contas a pagar, parte visual: `src/app/despesas/page.tsx`, `expense-dialog.tsx`, `filters.tsx`, `row-actions.tsx` (Todas as vencidas, diálogo de pagamento).
- Celular (6.4).

### Fase 4: funcionalidades essenciais
> **Status (15/12/2026, branch `reestruturacao-2026-12`): implementada sem migration e sem flag nova.** F3: trilha (`AuditLog`) no cadastro/edição de cliente, campos inline da carteira e de Recebimentos, contatos, motivo da perda, cobrança manual/inclusão no mês/reagendamento/status inline/inadimplência anterior, receita avulsa, contrato (salvar, encerrar, cancelar, excluir sem cobrança); helpers `auditCtxDeDominio`, `auditCtxDeUsuario` e `paraTrilha` em `src/lib/audit.ts` (despesa e folha já gravavam). F5: `GET /api/v1/reports/recebimentos-mes`, `/clientes-ativos` e `/pagou-falta` (`src/lib/api/v1/listas.ts`), na OpenAPI e em `docs/API.md` §3.10.1. Pendências da fase 1: `/rotina` com a função única de vencidas; MRR → TCV pela célula/edição em massa recusado com mensagem que leva ao fluxo da ficha; "Gerar cobranças" na ficha do cliente; pagar folha por `/cobrancas` com data e forma; prévia do agente para `expenses.pay` com data/valor/forma. Interface: cartão de primeiros passos no celular, menu do topo em 1280px, hidratação de `/configuracoes` (`<div>` dentro de `<p>` no cartão Módulos). **Ficaram para depois:** F6/F7 (folha na API, decisão do Israel), ferramentas do agente n8n para as listas (exigem `npm run n8n:build`), F1/F2 já entregues na fase 3. Resumo de todas as fases: `docs/CHANGELOG-REESTRUTURACAO.md`.
- **Folha (4.5):** migration **M2** + backfills **B1, B2, B3** (scripts; execução em produção só com ok), `src/lib/actions/payroll.ts`, `src/lib/services/payroll-complement.ts`, `src/app/folha/page.tsx`, `src/app/folha/dialogs.tsx`, `src/lib/services/finance-metrics.ts` (`getPayrollSummary`).
- **F1 alertas:** `src/lib/services/coherence-alerts.ts`. **F2 cadastro incompleto:** `src/lib/services/data-quality.ts`. **F3 auditoria:** actions listadas.
- **API F4, F5, F6, F9:** `src/app/api/v1/**`, `src/lib/api/v1/**`, `src/lib/api/scopes.ts`, `src/lib/api/openapi.ts`, `docs/API.md`, `docs/api/openapi.json` (`scripts/openapi-export.ts`), `docs/N8N_*.md`.
- M3 (OPCIONAL).

---

## 10. Plano de testes

**Base atual:** `npm test` (`vitest run`), 110 arquivos e 956 testes passando. Cada fase só termina com a suíte inteira verde, mais os testes novos.

**Testes novos (unitários e de integração com `b2c_finance_test`):**
1. **Fonte única de recebimentos:**
   - parcial em setembro + quitação em outubro: setembro mostra a parte paga em "referente ao mês" e em "recebido no mês"; outubro mostra o resto como recuperação;
   - adiantamento;
   - pagamento a maior vai para crédito e não para recuperação;
   - Receita Extra manual aparece só em "outros recebimentos";
   - `RENEGOTIATED` fora de "A receber" e as parcelas `SETTLEMENT_ONLY` fora do esperado;
   - a ponte fecha (`recebidoNoMes = referente pago no mês + recuperação + adiantamentos`);
   - **card, tabela, relatório, CSV e API devolvem o mesmo número** para a mesma massa de dados (teste de paridade).
2. **% folha:** rascunho excluído; desconto negativo; denominador zero dá "Não calculável".
3. **Caixa × Fluxo:** a mesma projeção nas duas telas; as vencidas antigas em linha própria.
4. **Geração de cobranças:**
   - contrato ACTIVE de cliente CHURNED não gera;
   - PROSPECT, INACTIVE e PAUSED não geram;
   - contrato MRR de cliente TCV é ignorado e vai para alerta;
   - os meses passados só são criados se forem selecionados;
   - **a prévia é igual à execução**;
   - execução idempotente (rodar duas vezes cria uma vez).
5. **Perda:** encerra o contrato (ENDED, sem apagar) e grava `canceledBy`.
6. **MRR → TCV:** contrato antigo ENDED, MRR futuras não pagas canceladas (e não as pagas), TCV criada, `CommercialTerm` trocado, `AuditLog` com `correlationId`.
7. **Prospecção com pagamento:** aparece o aviso; o status não muda sem confirmação.
8. **Despesas:**
   - "Todas as vencidas" = compromisso vencido do Caixa;
   - pagamento com data, valor parcial e forma;
   - `origin` não é mais sobrescrita;
   - encerrar recorrência **não apaga** linhas (contagem igual antes e depois);
   - `POST /expenses/{id}/pay` sem corpo continua funcionando.
9. **Folha:**
   - editar item não pago; editar item pago gera linha de ajuste e não mexe na despesa;
   - data de pagamento informada vale para `paidAt`, `settledAt` e a despesa;
   - reabrir não apaga a despesa;
   - salário vigente na competência pelo histórico;
   - backfills B1/B2/B3 idempotentes (rodar duas vezes dá o mesmo resultado; nunca sobrescreve um valor existente).
10. **Flags:**
    - módulo oculto some do menu, da paleta e do celular **também para ADMIN**;
    - página bloqueada mostra "Módulo desativado";
    - religar devolve tudo;
    - `/api/v1/upsells` e os demais endpoints continuam respondendo com flag desligada.
11. **Proteções:** "Limpar o sistema" recusa em produção; exclusão de cliente com movimento é recusada e sugere arquivar.
12. **Contrato da API:** a OpenAPI gerada (`buildOpenApiSpec`) só **ganha** campos; nenhum campo existente some ou muda de tipo (comparar com `docs/api/openapi.json` atual).
13. **Migrations (F11):** varrer `prisma/migrations/*/migration.sql` posteriores a `20260929100000_*` e falhar em `DROP`, `TRUNCATE`, `DELETE FROM`, `RENAME`, `ALTER COLUMN ... TYPE` e `SET NOT NULL` sem default.

**Teste manual local** (banco `127.0.0.1:55432/b2c_finance_dev`, com massa sintética ou anonimizada, **nunca** uma cópia de produção sem autorização):
- reproduzir setembro com parcial atravessando o mês e conferir que card, tabela, relatório e CSV batem;
- simular a Livi (perdido com contrato ativo) e ver o cliente na lista de ignorados da prévia;
- simular a Costa (MRR → TCV);
- dar baixa sem informar a forma;
- pagar folha com data retroativa, adicionar item depois, pagar os pendentes;
- registrar reajuste;
- ocultar e religar cada módulo;
- abrir no celular (390 px);
- chamar pela API local as rotas usadas pelo bot (`/api/v1/receivables`, `/payments`, `/remove-from-month`, `/reports/daily`, `/dashboard/summary`, `/expenses`, `/routine/daily`) e comparar com as respostas anteriores;
- rodar `npm run lint` e `npm run build:ci` localmente (sem `migrate deploy`).

---

## 11. Checklist de deploy futuro (depende de aprovação explícita do Israel)

1. [ ] Israel aprova a fase e o deploy, por escrito.
2. [ ] Suíte verde (`npm test`), lint e `build:ci` locais.
3. [ ] **Preview** na Vercel (time **israel-bugia**) **apontando para o banco de dev**. Confirmar, antes do build, que as variáveis do ambiente Preview (`POSTGRES_PRISMA_URL` e afins) **não** são as de produção, porque o build de preview também roda `prisma migrate deploy` e `bootstrap`.
4. [ ] Israel navega no preview e aprova (link enviado a ele).
5. [ ] Backup e contagens (seção 8.4, itens 2 e 3).
6. [ ] Fase com migration: deploy normal (o build aplica `migrate deploy`). Fase sem migration: `B2C_SKIP_DB_STEPS=<última migration em produção>`.
7. [ ] Contagens depois (8.4, item 8).
8. [ ] Teste rápido em produção, só leitura: Início, `/cobrancas`, `/despesas`, `/folha`; uma consulta pelo bot Telegram; relatório diário do n8n (`/api/v1/reports/daily`); cron `status-programado` no dia seguinte (`vercel.json`, 03:10).
9. [ ] Backfills (B1 a B3) **só** depois, com `--dry-run` revisado pelo Israel e ok para `--aplicar`.
10. [ ] Atualizar `docs/API.md`, `docs/METRICAS_FINANCEIRAS.md`, `docs/ARQUITETURA_FINANCEIRA.md` e `docs/REGRAS_MRR_TCV.md`; avisar o Gestor Empresarial sobre os campos novos da API e as mudanças de rótulo.
11. [ ] Plano de volta pronto: deploy anterior identificado na Vercel e flags anotadas.

---

## 12. Precisa de decisão do Israel

1. **Qual número é o oficial no card "Recebido"**: por data de pagamento (caixa) ou referente ao mês (competência)? A proposta mostra os dois com a ponte, mas um deles precisa ser o destaque e o valor de `recebido` na API.
2. **Faturamento do mês**: o "esperado" deve vir das cobranças emitidas (`/cobrancas`) ou do cadastro dos clientes ativos (Dashboard atual)? Isso define se uma cobrança removida reduz o esperado.
3. **Pendências de dados do relato §5** (seção 5 deste plano): são correções de **dados em produção**, que **não fazemos**. Quem corrige e quando? Elas mudam os totais, então convém corrigir antes de comparar números depois do deploy.
4. **Candidatos fracos** (grupo Avançado): Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA, Notificações, Comparar meses, Histórico Anual, e também Rotina. Para cada um: manter, fundir ou ocultar.
5. **Prospecção com pagamento**: só alertar (proposta) ou ativar sozinho na data do primeiro pagamento?
6. **"Gerar cobranças"**: deve continuar podendo criar meses passados (só com seleção manual, como na proposta) ou só o mês atual?
7. **Convenção da folha**: confirmar "competência = mês trabalhado, paga no mês seguinte". As folhas existentes (ex.: 12/2026 paga em 04/12) **não serão renumeradas**; elas devem ganhar só uma nota?
8. **Reabrir a folha de novembro** (comissão da Bianca) e corrigir a data da folha de dezembro: autorizar o operador a fazer isso pela tela nova depois do deploy?
9. **Folha na API** (F6/F7): hoje é excluída de propósito (`src/lib/api/scopes.ts:163`). Liberar a leitura? E a escrita?
10. **Forma de pagamento na API**: manter Pix como padrão (com aviso) ou exigir a forma?
11. **"Limpar o sistema"**: aceitar que fique bloqueado em produção para sempre?
12. **Filtro do mês em Contas a Pagar**: por vencimento (proposta) ou pela data de lançamento como hoje?
13. **Fornecedor**: texto livre (proposta) ou cadastro?
14. **Senha possivelmente vazada** (alerta do Chrome em 05/12, relato §10.7): confirmar se foi trocada. Recomendação: trocar a senha do usuário admin e revisar os tokens de integração (Configurações → Integrações).
15. **Cópia antiga na Vercel** (`b2c-finance`, time b2c-gestaos-projects, desatualizada): arquivar?
16. **Fila COP → Finance** com 434 eventos pendentes (relato §8): investigar agora ou depois?
17. **Desligamento do Caio** programado para 05/01/2027 (relato §10.4): confirmar que não conflita com o deploy da fase 4 (folha).
