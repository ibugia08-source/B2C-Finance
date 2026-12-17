# Etapa 9A — preparação final para homologação

Estado em 16/10/2026. **Revisto pela 9B.1 ([ETAPA-9B1-BASE.md](ETAPA-9B1-BASE.md)):** a identificação da homologação deixou de depender de "homolog"/"staging" no nome; a porta `db-local-only.mjs` foi substituída por `scripts/db-descartavel.ts` (banco descartável explicitamente autorizado); os pontos abaixo que falam do nome valem só como histórico.

Esta etapa faz tudo o que dá para implementar e validar **localmente, sem novas credenciais**.

**O sistema não está operacionalmente concluído.** Nenhuma conexão real (Google, OpenAI, Clicksign, worker em servidor, n8n) foi exercitada nesta etapa, e todos os critérios C01–C48 seguem **PENDENTES** de execução real ([ETAPA-9B-ROTEIRO.md](ETAPA-9B-ROTEIRO.md)).

Não houve push, deploy, migração em banco compartilhado ou de produção, publicação nem execução de workflow no n8n real, nem envio a cliente.

Documentos desta etapa:

| Documento | Conteúdo |
|---|---|
| [GUIA-HOMOLOGACAO.md](GUIA-HOMOLOGACAO.md) | guia único: variáveis, onde nasce cada credencial, URLs, ordem, testes por conexão |
| [ETAPA-9B-ROTEIRO.md](ETAPA-9B-ROTEIRO.md) | roteiro real, matriz C01–C48, checklist, plano de piloto |
| [RUNBOOK-CONTRATOS.md](RUNBOOK-CONTRATOS.md) | implantação deliberada, backup e restauração, reversão, incidentes, conciliação, rotação |
| [BACKLOG.md](BACKLOG.md) | aditivo, renovação automática, fusão de clientes e outras evoluções registradas |

---

## 1. Correções realizadas

### 1.1 Registros de teste fora das consultas de produção

O filtro é **central**, na extensão de dono do Prisma (`src/lib/prisma.ts`). Toda leitura escopada (`findMany`, `findFirst`, `count`, `aggregate`, `groupBy`) é filtrada assim:

| Modelo | Filtro aplicado |
|---|---|
| `Billing`, `Contract` | `isTest: false` |
| `Payment`, `PaymentApplication` | cobrança não-teste |
| `Income` | cobrança **e** acordo não-teste (com `OR` para os campos nulos, sem perder receitas avulsas) |

Isso cobre, sem editar consulta por consulta:
- dashboard;
- caixa, fluxo e liquidez;
- contas a receber e inadimplência;
- fila de cobrança;
- relatórios e **todas as exportações** (mesma função `executarRelatorio`);
- renovações;
- API v1, rotina diária e busca.

Exceções explícitas:
- **Homologação ou local com `B2C_SHOW_TEST_RECORDS=1`:** mostra os registros de teste, identificados pelo título `[TESTE]`. Produção **nunca** mostra, mesmo com a variável.
- **`withTestRecords(fn)`:** a aba Financeiro e os serviços de conciliação do dossiê veem as obrigações de teste do próprio dossiê.
- **Checagens de duplicidade** (o índice único de MRR não distingue teste) declaram `isTest: undefined`:
  - `receivables-cycle`;
  - `contract-metrics`;
  - `renewal-engine`;
  - `billings` (3 pontos);
  - `receivables-inline` (3 pontos).

Bugs achados pelo mapeamento e corrigidos:
- **Gerar cobranças de acordo de teste** quebrava na trava teste × real. Agora as cobranças geradas herdam `isTest` do acordo.
- **Excedente de pagamento** podia quitar cobrança real com dinheiro de teste. Agora só aplica em cobrança da mesma marca.
- **Crédito do cliente:** só conta pagamentos reais.
- **Pagamento de cobrança sintética** não posta no razão nem publica `pagamento.registrado` para o CRM.
- **SQL cru da saúde contábil** passou a ignorar pagamentos de cobrança de teste.

Ambiente efetivo (`src/lib/env/environment.ts`): `APP_ENV` declarado **e** coerente com o banco inferido (mesma regra de `scripts/guard.ts`).
- **Produção:** registros sintéticos nunca são criados.
- **Conciliação sintética** (`CONTRACT_FINANCE_SANDBOX_MODE=synthetic`) passou a funcionar também na homologação coerente, e não só em banco local.
- **Identificação imutável:** `isTest` continua imutável (gatilhos da Etapa 8).

### 1.2 Contrato assinado × edição de cobrança

Três tipos de mudança, separados ([billing-guard.ts](../../src/lib/contract-finance/billing-guard.ts)):

1. **Correção de cadastro.** Descrição, observações, cobrador e contato. Continua liberada.
2. **Ajuste operacional.** Explícito, com motivo, permissão e auditoria; só em cobrança sem pagamento e em competência aberta. O cronograma assinado não muda. Casos:
   - **prorrogação** do vencimento: `rescheduleBilling` passou a exigir motivo e registra auditoria;
   - **desconto, multa, juros ou baixa** como ajuste registrado (`ajustarCobranca`, que agora tem guarda de período e recusa `CORRECTION` em obrigação);
   - **realinhar ao cronograma assinado** (aba Financeiro).
3. **Renegociação ou aditivo.** Valor, competência, cliente e acordo da obrigação só mudam pelo processo próprio. O aditivo documental está no backlog.

Trava no banco (migração `20261021090000_contract_obligation_guard`):
- Em cobrança com `contractObligationKey`, **valor, vencimento e competência** só mudam com a marca de transação `b2c.obligation_change`, ligada apenas pelos caminhos do tipo 2.
- **Cliente e acordo** nunca mudam, nem com a marca.
- Status (pagamento, cancelamento com motivo, renegociação) segue pelos fluxos existentes.

Caminhos de tela e automáticos ajustados para não editar parcela assinada em silêncio:
- `saveBilling`;
- `setClientPaymentDay` e `setClientChargeAmount`, que recusam com a explicação;
- importação total, que registra revisão em vez de reescrever ou cancelar;
- ciclo mensal e inclusão manual, que não reaproveitam parcela cancelada de contrato;
- renovação, que não regrava valor de obrigação.

### 1.3 Outras correções
- **Divergência antiga entre schema e migrações:** resolvida **só no `schema.prisma`** (detalhes em §5.2).
- **Comandos que reescrevem schema** (`npm run db:push`, `npm run prisma:migrate`): agora passam por `scripts/db-local-only.mjs` e só rodam com banco **local**.
- **`prisma/seed-dev.ts`:** recusa produção também em banco vazio (antes passava sem guarda).
- **"Limpar sistema"** (no app): recusado em produção se houver contrato assinado ou conciliação confirmada.
- **C47:** com a automação desligada, `authorizeSend` recusa novos envios (423). Callbacks, eventos, coleta, conciliação e histórico seguem.
- **Flag da automação:** novo `scripts/contratos-automacao-flag.ts --on/--off`, só em local ou homologação (guarda F0.1).

## 2. Arquivos

**Novos:**
- `src/lib/env/environment.ts`
- `src/lib/contract-finance/billing-guard.ts`
- `src/app/api/v1/contract-automation/alerts/route.ts`
- `scripts/homologacao-preflight.ts`, `scripts/ensaio-migracoes.mjs`, `scripts/db-local-only.mjs`, `scripts/contratos-automacao-flag.ts`
- `integrations/n8n/scripts/build-contracts-homologacao.mjs`
- `integrations/n8n/contracts/homologacao/{00-alertas,01-agenda,02-agentes,03-operacoes}.json`
- `prisma/migrations/20261021090000_contract_obligation_guard/`
- testes `tests/registros-teste.test.ts`, `tests/ambiente-homologacao.test.ts`, `tests/contratos-n8n-homologacao.test.ts`
- documentos desta etapa: o guia, o roteiro, o runbook, o backlog e este relatório

**Alterados:**

| Área | Arquivos |
|---|---|
| Base | `src/lib/prisma.ts`, `prisma/schema.prisma` |
| Financeiro | `src/lib/services/{contract-metrics,payment-accounting,customer-credit,receivables-cycle,billing-adjustment,limpar-sistema}.ts`, `src/lib/engines/renewal-engine.ts`, `src/lib/actions/{billings,receivables-inline}.ts`, `src/lib/imports/total/aplicar.ts`, `src/lib/accounting/health.ts` |
| Contratos | `src/lib/contract-finance/{reconciliation,lifecycle}.ts`, `src/lib/clicksign/send.ts`, `src/app/contratos/dossies/[caseId]/page.tsx`, `src/app/cobrancas/note-dialog.tsx` |
| API | rotas `tick`, `claim`, `execute`, `ai-context`, `ai-result` (campo `environment`); `src/lib/api/{scopes,activity-meta,openapi}.ts`; `src/lib/api/v1/contract-automation.ts`; `docs/api/openapi.json` |
| Ferramentas | `package.json`, `prisma/seed-dev.ts`, `integrations/n8n/scripts/validate-with-n8n.cjs` |
| Testes | `contratos-financeiro`, `contratos-clicksign`, `vercel-build` |

## 3. Testes (16/10/2026)

| Verificação | Resultado |
|---|---|
| Suíte completa | **1.240/1.241**. A única falha é a conhecida `integracao-n8n › prompt do agente Telegram`, mantida por sua decisão |
| Testes novos | `registros-teste` 5, `ambiente-homologacao` 3, `contratos-n8n-homologacao` 4, mais 1 em `contratos-financeiro` (cobrança assinada) e 1 em `contratos-clicksign` (C47) |
| `tsc`, `next lint`, `lint:tokens`, `n8n:check`, `next build`, `api-openapi` | ok |
| Ensaio de migrações (`npm run db:ensaio`) | **do zero:** todas aplicadas, schema = banco. **Com legado representativo:** 96 anteriores, dados legados sintéticos e depois as 10 do módulo; backfill correto, legado intacto e editável, schema = banco |

**Regressões de caixa, contas a receber, dashboard e relatórios:** todas as suítes existentes passam com o filtro central ligado, entre elas:
- `fluxo-de-caixa`, `liquidez`, `dashboard-*`;
- `relatorios-*`, `recebido-consistente`, `billing-generation`;
- `payment-*`, `customer-credit`, `renewal-*`, `fechamento-periodo`.

## 4. Workflows n8n — consolidação e compatibilidade

- **Base** (`integrations/n8n/contracts/0{1,2,3}`): idêntica ao pacote original, exceto os ids-placeholder de credencial (normalizados para o verificador de segredos).
- **Protocolo:**
  - as 6 chamadas cobrem as 5 rotas;
  - listas de tarefas idênticas ao catálogo (6 tipos de IA, 15 operações);
  - `protocolVersion: "1"`;
  - Idempotency-Key em toda escrita.
- **Versões de homologação** (`contracts/homologacao/`, geradas por `npm run n8n:contratos:homologacao`):
  - nomes `B2C Contratos HOMOLOG | …`;
  - credenciais próprias com escopo mínimo;
  - host de homologação como placeholder, com trava: o host precisa conter `homolog`/`staging`;
  - **trava de ambiente:** toda resposta do Finance precisa trazer `environment: "staging"`, senão `AMBIENTE_INCORRETO`;
  - `enabled=false`;
  - **retenção zero** (sucesso, erro, manual e progresso);
  - `errorWorkflow` → **00 Alertas de falha**: envia só códigos (workflow, nó, código, HTTP) para o novo `POST /alerts` (escopo `contract_automation.alert`, schema estrito sem texto livre).
- **Limites:**
  - uma tarefa por execução;
  - sem retry HTTP;
  - timeout de 300 s;
  - lease, tentativas e concorrência de IA ficam no Finance.
- **Versão do n8n:**
  - a documentação do repositório cita 1.123.x (Telegram) e 2.39.x (atualização via PUT);
  - os nós usam `code` v2, `httpRequest` 4.2, `scheduleTrigger` 1.2 e `errorTrigger` 1, disponíveis nas duas linhas;
  - **não validado contra a instalação real** (não há n8n nesta máquina);
  - `validate-with-n8n.cjs` agora inclui os workflows de contratos;
  - pendente na 9B: `N8N_MODULES=… npm run n8n:validate`.
- **Rascunhos da entrega inicial** (`2riCaVwp03tSgoFA`, `047rbZ8vbdsA7Hc8`, `eL0CVU3D1Iha8aYi`):
  - são referência histórica, e o estado atual não foi consultado;
  - os de homologação devem ser importados **como novos**, sem sobrescrever esses nem os de Telegram/WhatsApp.

## 5. Revisão das migrações

### 5.1 Ordem e efeitos

| Migração | Cria / altera | Toca dado existente? |
|---|---|---|
| `20261015120000_contract_case_dossier` | dossiê, partes, ficha, cronograma, versões; gatilhos de imutabilidade; RLS | não |
| `20261015180000_contract_automation_queue` | fila, operações, inbox, outbox; CHECK do catálogo | não |
| `20261015220000_contract_google_forms_drive` | Google, Forms, Drive, artefatos, acervo | não |
| `20261016090000_contract_template_versions_render` | versões de modelo, render | **sim:** cria a versão 1 de cada modelo **com dono** (ativo → publicado, arquivado → arquivado) e vincula versões. Modelo **sem dono** não recebe versão |
| `20261016150000_contract_review_agents` | revisões, achados, propostas, pesquisa jurídica | não |
| `20261017090000_contract_chat_approval` | chat, aprovação, guarda de fontes | não |
| `20261018090000_contract_clicksign_send` | autorização, envelope, signatários; CHECK do provedor | não |
| `20261019090000_contract_clicksign_complements` | avisos, log de eventos, formato JSON | não |
| `20261020090000_contract_finance_link` | conciliação, legado; `Billing.contractObligationKey/isTest`, `Contract.isTest/renewalOfContractId`; gatilhos teste × real | **colunas novas em tabelas legadas**, com padrão. O índice único e o CHECK travam `Billing` enquanto são criados (rápido; fazer em janela) |
| `20261021090000_contract_obligation_guard` | gatilho de obrigação contratual em `Billing` | só age em linhas com obrigação (nenhuma no legado) |

- **Redefinições:**
  - `b2c_contract_version_guard` é redefinida nas Etapas 4 e 6, e cada versão mantém as travas anteriores.
  - Três CHECKs são recriados com DROP+ADD, sempre como superconjunto: origem da versão, formato do artefato e provedor da conexão.
  - Esses DROP não usam `IF EXISTS`. Se uma migração anterior tiver sido aplicada de forma diferente, eles falham. Por isso o banco precisa estar exatamente na sequência registrada; confira com `migrate status`.
- **Transação:** cada arquivo roda numa transação implícita. Uma falha deixa a migração marcada como falha em `_prisma_migrations`, e a correção é por `migrate resolve` depois de entender a causa. **Nunca** editar SQL já aplicado em banco compartilhado.

### 5.2 Divergência antiga (schema × migrações)

- **O que era:** todo `migrate diff` propunha três mudanças:
  - `DROP INDEX "User_scopeAgencyId_idx"`;
  - `DROP INDEX "User_workspaceOwnerId_idx"`;
  - `ALTER TABLE "ClientStatusHistory" ALTER COLUMN "updatedAt" DROP DEFAULT`.
- **A causa:** os dois índices e o default foram criados por SQL manual em migrações de julho a setembro e nunca declarados no `schema.prisma`.
- **Aplicar o diff seria perigoso:**
  - derrubaria índices usados pelo escopo de dados;
  - **quebraria** a função `b2c_status_apply`, que grava histórico de status contando com o default.
- **Solução adotada nesta etapa:** **declarar no schema** o que já existe no banco: `@@index` dos dois índices, com os nomes reais, e `@default(now())` no `updatedAt`.
  - Nenhuma migração nova, nenhuma mudança no banco.
  - O ensaio confirma diff **vazio** do zero e sobre o legado.
- **Impacto:**
  - `migrate diff` deixa de propor essas três linhas;
  - `db push` deixa de ser perigoso por esse motivo (e agora só roda em banco local);
  - nenhum código muda de comportamento.

### 5.3 Build da Vercel e implantação

- Hoje o build aplica migrações e roda o bootstrap no banco configurado.
- Procedimento proposto:
  1. aplicar as migrações **deliberadamente**, depois de backup e ensaio em cópia;
  2. publicar o código com `B2C_SKIP_DB_STEPS=<última migração>`.
- Detalhes, backup, restauração e reversão da aplicação (código antigo compatível com o schema novo) estão em [RUNBOOK-CONTRATOS.md](RUNBOOK-CONTRATOS.md).
- **Rollback de banco não é prometido.**

### 5.4 Scripts de reset e teste × bancos compartilhados

| Script | Guarda |
|---|---|
| Suíte (`vitest`) | URL fixada e `assertTestDatabase` (só `127.0.0.1` + `b2c_finance_test`) |
| `scripts/setup-test-db.mjs` | host, porta e banco fixos (local) |
| `scripts/ensaio-migracoes.mjs` | só `127.0.0.1:55432` e bancos `b2c_ensaio_*` |
| `db:push`, `prisma:migrate` | só banco local (novo) |
| `inicio-limpo`, `ledger-toggle`, `contratos-automacao-flag`, `archive/*` | guarda F0.1: `APP_ENV` coerente com a URL, `ALLOW_DESTRUCTIVE`, produção proibida |
| `seed-dev` | recusa produção também em banco vazio (novo) |
| `semear-relatorios-estresse` | só host local |
| "Limpar sistema" (app) | recusado em produção se houver assinatura ou conciliação confirmada (novo). Continua sem backup automático: uso deliberado |
| `prisma/bootstrap.ts` | não destrutivo (só cria o que falta); roda no build |

## 6. Matriz de pendências por provedor

| Provedor | Pronto localmente | Pendente (real) | Quem age |
|---|---|---|---|
| Banco e storage de homologação | migrações ensaiadas; pré-voo; guardas | criar projeto/banco/bucket; aplicar migrações pelo procedimento | responsável técnico |
| Vercel (homologação) | variáveis documentadas; build ok | projeto separado; variáveis; deploy | responsável técnico |
| Google (OAuth, Forms, Drive) | fluxo testado com Google simulado (Etapa 3) | projeto Cloud, consentimento, redirect, chave Picker, formulário e pasta de teste; C01–C05, C24–C27, C46 reais | responsável + conta Google de teste |
| Worker de renderização | Dockerfile fixado; testes com LibreOffice local | build da imagem (sem Docker aqui); host HTTPS; fontes licenciadas; comparação visual com modelos reais | responsável técnico |
| OpenAI | limites, preços e travas; agentes e chat simulados | projeto com limite de gasto; chaves; avaliação de qualidade, custo e latência; C13–C17, C28–C31 reais | responsável |
| Clicksign sandbox | fluxo completo com provedor simulado | conta sandbox; token e HMAC na tela; webhook HTTPS; convite único; C34–C40 reais | responsável |
| n8n | workflows de homologação com travas; Code nodes testados contra as rotas reais | validar na versão real; importar como novos; credenciais; ativar só na 9B; C32–C33 reais | responsável do n8n |
| Financeiro | conciliação, obrigações e isolamento de teste testados | conciliação sintética na homologação; piloto com conciliação real | responsável financeiro |

## 7. Incidentes, conciliação e rotação

Ver [RUNBOOK-CONTRATOS.md](RUNBOOK-CONTRATOS.md):
- §4 desligamento de emergência;
- §5 sintoma → ação;
- §6 rotina de conciliação;
- §7 rotação de cada credencial.

## 8. Plano de piloto

Ver [ETAPA-9B-ROTEIRO.md](ETAPA-9B-ROTEIRO.md) §9. Resumo:
- **Quando:** um contrato real, escolhido pelo responsável, só depois da 9B sem falhas e da habilitação deliberada da produção do Clicksign.
- **Como:** acompanhamento em tempo real, com processo manual de reserva sem envio duplicado.
- **Rollback:** desligar a flag e cancelar o envelope, sem apagar nada.

## 9. Ações humanas necessárias, na ordem

1. Decidir quem é o responsável técnico e o responsável de negócio da homologação e do piloto.
2. Criar o **projeto Supabase de homologação** (banco com `homolog` no host ou nome, e bucket privado com `homolog` no nome).
3. Criar o **projeto Vercel de homologação** (não usar Preview do de produção) com domínio HTTPS.
4. Gerar os segredos internos novos (sessão, cifra, lease) e preencher as variáveis do [GUIA](GUIA-HOMOLOGACAO.md) §2, incluindo `B2C_KNOWN_PRODUCTION_MARKERS`.
5. Rodar o **pré-voo** localmente com essas variáveis até `✔ Sem falhas`.
6. Aplicar as migrações na homologação pelo procedimento (RUNBOOK §1) e fazer o primeiro deploy.
7. Criar os usuários de teste e conceder as permissões sensíveis só a quem homologa.
8. Construir e publicar a **imagem do worker** com as fontes licenciadas, atrás de HTTPS.
9. Criar o **projeto Google Cloud de homologação** (OAuth, Forms, Drive, Picker), o **formulário** e a **pasta** de teste, e conectar no Finance, com a raiz marcada como HOMOLOGAÇÃO.
10. Criar o **projeto OpenAI de homologação** com limite de gasto e as duas chaves.
11. Criar a **conta Clicksign sandbox**: token e segredo HMAC na tela do Finance, webhook cadastrado no painel, signatário da B2C com e-mail de teste e `CLICKSIGN_SANDBOX_TEST_RECIPIENTS`.
12. Criar as **3 contas de serviço** com escopos mínimos e as credenciais no n8n.
13. **Conferir o estado atual** dos rascunhos antigos no n8n. Importar os 4 workflows HOMOLOG como novos, configurar host, credenciais e error workflow, e validar contra a versão real.
14. Ligar a automação **só na homologação** e executar o roteiro da 9B, começando pelo convite único.
15. Preencher a matriz C01–C48 com evidência real, avaliar agentes, custos e latência, e decidir o piloto.
