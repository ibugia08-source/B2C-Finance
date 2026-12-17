# Guia único — ambiente de homologação dos contratos

Versão de 17/10/2026 (Etapa 9B.1; substitui a de 16/10). Serve para montar um ambiente de homologação reproduzível e **isolado de produção**.

Aqui não há nenhum valor secreto. Cada credencial é criada no serviço indicado e colada direto no destino: variável da Vercel, arquivo local fora do repositório, tela do Finance ou credencial do n8n. **Nunca no chat, no repositório ou em JSON de workflow.**

Regra que vale para tudo: **nenhuma configuração aponta, mesmo sem querer, para recurso de produção.** O pré-voo (§5) confere isso antes de qualquer passo.

---

## 0. Como o sistema reconhece a homologação

O nome não decide nada. O Supabase identifica o projeto por um código opaco: `db.<ref>.supabase.co`, usuário `postgres.<ref>` no pooler, banco `postgres`. A Vercel usa `<projeto>.vercel.app`. Por isso **"homolog" ou "staging" no host ou no banco não autoriza nada**, e a ausência deles também não impede nada.

A homologação é reconhecida (`src/lib/env/environment.ts`, `homologAuthorization`) só quando **todas** as condições abaixo valem:

| Conferência | Regra |
|---|---|
| `APP_ENV` | `staging`. Sozinho não autoriza |
| Projeto Supabase esperado | `B2C_HOMOLOG_SUPABASE_PROJECT_REF` (20 caracteres) |
| Conexão da aplicação | `POSTGRES_PRISMA_URL` no projeto esperado. No pooler de transação (6543), com `pgbouncer=true` |
| Conexão de migração | `POSTGRES_URL_NON_POOLING` no mesmo projeto e no mesmo banco. Conexão direta ou pooler de **sessão**, nunca a 6543 |
| `DATABASE_URL` | se existir, no mesmo projeto |
| Storage | `NEXT_PUBLIC_SUPABASE_URL` = `https://<ref>.supabase.co` do mesmo projeto. A chave de serviço precisa ser do mesmo projeto (o pré-voo confere) |
| Bucket | `B2C_STORAGE_BUCKET` = `B2C_HOMOLOG_STORAGE_BUCKET`. Nunca o padrão `b2c-finance-files` nem um marcador de produção |
| Host do app | `NEXT_PUBLIC_APP_URL` em HTTPS, com host = `B2C_HOMOLOG_APP_HOST` |
| Separação de produção | `B2C_PRODUCTION_SUPABASE_PROJECT_REFS` e `B2C_KNOWN_PRODUCTION_MARKERS` preenchidos. Nenhuma conexão, Storage ou host coincide com eles |

Qualquer item desconhecido, incoerente ou de produção faz o sistema tratar o ambiente como **produção**. Nesse caso:
- registros sintéticos ficam bloqueados;
- scripts de escrita recusam;
- a fila do n8n responde `environment: "production"`, e os workflows de homologação param.

**Não altere URLs para satisfazer a guarda.** Se uma conferência falha, a configuração está errada ou o recurso não é o de homologação.

## 1. Peças e onde cada credencial nasce

| Peça | O que criar (exclusivo da homologação) | Onde se cria | Onde entra |
|---|---|---|---|
| Banco | **Projeto Supabase próprio.** Nunca um banco dentro do projeto de produção | Supabase | Vercel e arquivo local: `POSTGRES_PRISMA_URL`, `POSTGRES_URL_NON_POOLING`, `B2C_HOMOLOG_SUPABASE_PROJECT_REF` |
| Storage privado | Bucket **privado** no mesmo projeto. O nome é livre | Supabase Storage | `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `B2C_STORAGE_BUCKET`, `B2C_HOMOLOG_STORAGE_BUCKET` |
| App | **Projeto Vercel próprio, sem conexão Git.** Não use Preview do projeto de produção: Preview herda variáveis e Git dele | Vercel | `NEXT_PUBLIC_APP_URL`, `B2C_HOMOLOG_APP_HOST` |
| Separação de produção | Reference ID do projeto Supabase de produção, host do app de produção, bucket de produção | painéis de produção (só leitura) | `B2C_PRODUCTION_SUPABASE_PROJECT_REFS`, `B2C_KNOWN_PRODUCTION_MARKERS` |
| Sessão e chaves internas | `SESSION_SECRET`, `CONTRACT_INTEGRATION_ENCRYPTION_KEY` (32 bytes em base64), `CONTRACT_AUTOMATION_LEASE_SECRET`, `CRON_SECRET`, todos **novos** | gerados localmente com `openssl rand` | Vercel e arquivo local |
| Administrador inicial | e-mail próprio da homologação. A senha é digitada na sessão de implantação e nunca fica guardada | — | `ADMIN_EMAIL` (arquivo local). `ADMIN_PASSWORD` só na sessão |

Os demais provedores entram nas fases seguintes, cada um com o seu bloco no pré-voo. Até lá, ficam desabilitados.

| Peça | O que criar (exclusivo da homologação) | Onde se cria | Onde entra |
|---|---|---|---|
| Google (OAuth do aplicativo) | Projeto Google Cloud de homologação. Tela de consentimento em "Testing", com usuários de teste. Cliente OAuth "Web" com redirect da homologação. APIs Forms, Drive e Picker. Chave do Picker restrita ao host de homologação | Google Cloud Console | `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_REDIRECT_URI`, `GOOGLE_PICKER_API_KEY`, `GOOGLE_CLOUD_PROJECT_NUMBER` |
| Formulário e pasta de teste | Google Form de teste (mesmas perguntas, só dados fictícios). Pasta "HOMOLOGAÇÃO – Contratos B2C" na conta de teste | Google Forms / Drive | Tela: Integrações → Google (marque a raiz como **HOMOLOGAÇÃO**) |
| OpenAI | Projeto OpenAI de homologação, com limite de gasto mensal e só os modelos autorizados (`gpt-6.1-sol`, `gpt-6-astra`). Uma chave para o chat (Finance) e outra para os agentes (n8n) | platform.openai.com → Projects | `CONTRACT_CHAT_OPENAI_API_KEY`; credencial n8n "OpenAI Contratos HOMOLOG" |
| Clicksign sandbox | Conta sandbox, Access Token e webhook (JSON, HMAC SHA256) | sandbox.clicksign.com | Tela: Integrações → Clicksign (**nunca em variável**) |
| Worker de renderização | Contêiner da imagem `workers/document-renderer` atrás de HTTPS, com as fontes licenciadas | host de contêiner | `CONTRACT_RENDER_URL`, `CONTRACT_RENDER_TOKEN`, `CONTRACT_RENDER_CALLBACK_SECRET`, `CONTRACT_RENDER_CALLBACK_ID`; no worker: `RENDER_WORKER_TOKEN`, `RENDER_CALLBACK_SECRET`, `FINANCE_CALLBACK_URL` |
| Contas de serviço (n8n) | Três contas no Finance de homologação, com escopos mínimos (§6) | Finance: Configurações → Integrações → Chaves de API (o token aparece **uma vez**) | n8n: credenciais Header Auth |
| n8n | Os 4 workflows de `integrations/n8n/contracts/homologacao/`, importados como novos e **inativos** | instância n8n | — |

## 2. Variáveis

### 2.1 Fase base (necessárias para a primeira implantação)

O modelo sem valores está em `.env.staging.example`.

**Identificação e separação de produção**

| Variável | O que é | Observação |
|---|---|---|
| `APP_ENV` | `staging` | |
| `B2C_HOMOLOG_SUPABASE_PROJECT_REF` | Reference ID do projeto de homologação | identificador, não segredo |
| `B2C_HOMOLOG_APP_HOST` | host do projeto Vercel de homologação | sem `https://` |
| `B2C_HOMOLOG_STORAGE_BUCKET` | nome do bucket privado | |
| `B2C_PRODUCTION_SUPABASE_PROJECT_REFS` | Reference ID dos projetos de produção | lista separada por vírgula |
| `B2C_KNOWN_PRODUCTION_MARKERS` | host do app de produção, bucket de produção (`b2c-finance-files`)… | casa por nome inteiro: `api.x` casa com `x`; `homolog-x` não casa |

**Banco e Storage**

| Variável | O que é | Observação |
|---|---|---|
| `POSTGRES_PRISMA_URL` | Transaction pooler (6543) + `?pgbouncer=true` | **segredo** (contém senha). **Sem `connection_limit`**: o padrão do Prisma, como em produção. Com `connection_limit=1`, o Dashboard falhou por esgotar o pool (17/10). O pré-voo recusa limite abaixo de 3 |
| `POSTGRES_URL_NON_POOLING` | conexão direta ou Session pooler (5432) | **segredo**. A conexão direta pode exigir IPv6. Sem IPv6, use o Session pooler |
| `NEXT_PUBLIC_SUPABASE_URL` | `https://<ref>.supabase.co` | |
| `SUPABASE_SERVICE_ROLE_KEY` | chave `service_role` (legada, JWT) | **segredo**. O formato `sb_secret_` não foi verificado com o driver de Storage |
| `B2C_STORAGE_BUCKET` | igual a `B2C_HOMOLOG_STORAGE_BUCKET` | |

**Aplicação e build**

| Variável | O que é | Observação |
|---|---|---|
| `NEXT_PUBLIC_APP_URL` | `https://<B2C_HOMOLOG_APP_HOST>` | entra no build: defina **antes** de publicar |
| `SESSION_SECRET`, `CONTRACT_AUTOMATION_LEASE_SECRET`, `CRON_SECRET` | `openssl rand -hex 32` | **segredos novos**, todos diferentes |
| `CONTRACT_INTEGRATION_ENCRYPTION_KEY` | `openssl rand -base64 32` | **segredo novo** |
| `B2C_SKIP_DB_STEPS` | nome da migração mais nova (hoje `20261021090000_contract_obligation_guard`) | o build não toca o banco |
| `ADMIN_EMAIL` (+ `ADMIN_NAME` opcional) | administrador inicial | só no arquivo local. **Não vai para a Vercel** |

**Não definir na homologação:**
- `CONTRACT_AI_SIMULATED` e `CONTRACT_CHAT_SIMULATED`;
- `ADMIN_PASSWORD` na Vercel;
- `*_PREVIOUS` (só existem em rotação);
- `DATABASE_URL` (se definir, precisa ser do mesmo projeto).

### 2.2 Fases seguintes (sem elas, a funcionalidade fica desabilitada)

**Google**

| Variável | Valor esperado | Observação |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_PICKER_API_KEY`, `GOOGLE_CLOUD_PROJECT_NUMBER` | do projeto Google de homologação | |
| `GOOGLE_OAUTH_REDIRECT_URI` | `https://<B2C_HOMOLOG_APP_HOST>/api/integrations/google/callback` | o pré-voo exige exatamente isso |

**Worker**

| Variável | Valor esperado | Observação |
|---|---|---|
| `CONTRACT_RENDER_URL` | `https://<host-do-worker>` | nunca o host do app |
| `CONTRACT_RENDER_TOKEN`, `CONTRACT_RENDER_CALLBACK_SECRET` | ≥ 32 caracteres, iguais aos do worker | diferentes entre si |
| `CONTRACT_RENDER_CALLBACK_ID` | 16–80 caracteres `[A-Za-z0-9_-]` | |

**IA**

| Variável | Valor esperado | Observação |
|---|---|---|
| `CONTRACT_CHAT_OPENAI_API_KEY` | chave do projeto OpenAI de homologação | |
| `CONTRACT_CHAT_MODEL` | `gpt-6.1-sol` | |
| `CONTRACT_AI_BUDGET_USD_PER_CASE` | até 10 (padrão 5) | |
| `CONTRACT_AI_MAX_CALLS_PER_CASE`, `CONTRACT_AI_MAX_CONCURRENCY` | padrões (40 e 2) | |
| `CONTRACT_AI_PRICES_JSON` | tabela com fonte e data | sem ela, vale a tabela padrão do código |
| `CONTRACT_APPROVAL_REQUIRED_REVIEWS` | ex.: `commercial_reviewer,risk_reviewer,final_reviewer` | |
| `CONTRACT_LEGAL_RESEARCH_PROVIDER`, `CONTRACT_LEGAL_RESEARCH_OPENAI_API_KEY` | opcionais | sem elas, a pesquisa fica "não verificado" |

**Clicksign**

| Variável | Valor esperado | Observação |
|---|---|---|
| `CLICKSIGN_SANDBOX_TEST_RECIPIENTS` | e-mails ou `@domínio` de teste | sem ela, nenhum envio é autorizado |
| `CLICKSIGN_INITIAL_INVITE` | vazio até o teste do convite único | depois, `activation` ou `notify` |

**Jornada**

| Variável | Valor esperado | Observação |
|---|---|---|
| `CONTRACT_FINANCE_INTEGRATION_ENABLED` | não definir | integração financeira **adiada** (21/10/2026): sem aba Financeiro e sem conciliação. Só `true` liga |
| `CONTRACT_FINANCE_SANDBOX_MODE` | `synthetic` | conciliação sintética. Só vale com a integração ligada, em local ou em homologação **autorizada** |
| `B2C_SHOW_TEST_RECORDS` | `1` | mostra os registros `[TESTE]`. Produção ignora |

## 3. URLs de retorno e webhooks

| Quem chama | URL (homologação) | Autenticação |
|---|---|---|
| Google OAuth | `https://<host>/api/integrations/google/callback` | `state`, cookie e PKCE |
| Worker → Finance | `https://<host>/api/webhooks/document-render/<CONTRACT_RENDER_CALLBACK_ID>` | HMAC + carimbo de tempo |
| Clicksign → Finance | `https://<host>/api/webhooks/clicksign/<publicId>`. O `publicId` aparece em Integrações → Clicksign depois de conectar | HMAC SHA256 (`Content-Hmac`) |
| n8n → Finance | `https://<host>/api/v1/contract-automation/{tick, tasks/claim, tasks/{id}/ai-context, tasks/{id}/ai-result, tasks/{id}/execute, alerts}` | Bearer da conta de serviço + Idempotency-Key |
| Cron da Vercel | `https://<host>/api/cron/status-programado` (diário, `vercel.json`) | `Bearer <CRON_SECRET>` |

O n8n **não** precisa de webhook público: ele consome a fila autenticada do Finance.

## 4. Primeira implantação (fase base)

Objetivo: app de homologação no ar, com login e banco migrado, **sem nenhum outro provedor**. Nenhum passo desta seção foi executado ainda: cada um depende de autorização e ação humana (§8).

### 4.1 Supabase — projeto exclusivo

1. **Criar o projeto.** supabase.com → New project. Região São Paulo (`sa-east-1`, a mesma da função na Vercel, `gru1`). Gere uma senha forte do banco e guarde no seu gerenciador de senhas. O nome do projeto é livre.
2. **Reference ID.** Project Settings → General → Reference ID → `B2C_HOMOLOG_SUPABASE_PROJECT_REF`.
3. **Conexões.** Botão **Connect**:
   - **Transaction pooler** (porta 6543) → `POSTGRES_PRISMA_URL`, acrescentando `?pgbouncer=true` (sem `connection_limit`);
   - **Direct connection** (`db.<ref>.supabase.co:5432`) → `POSTGRES_URL_NON_POOLING`. Se a sua rede não tiver IPv6, use o **Session pooler** (porta 5432 do host `*.pooler.supabase.com`).
4. **API.**
   - Project URL → `NEXT_PUBLIC_SUPABASE_URL`;
   - API Keys → chave **service_role** (legada) → `SUPABASE_SERVICE_ROLE_KEY`;
   - a chave `anon` não é usada pelo Finance.
5. **Bucket.** Storage → New bucket, **Public bucket desligado**. O nome vai em `B2C_STORAGE_BUCKET` e `B2C_HOMOLOG_STORAGE_BUCKET`.
6. **Produção, só leitura.** No painel do projeto de **produção**, copie o Reference ID para `B2C_PRODUCTION_SUPABASE_PROJECT_REFS`. Anote o host do app de produção e o bucket de produção em `B2C_KNOWN_PRODUCTION_MARKERS`. Não altere nada em produção.

### 4.2 Arquivo local da homologação

1. Copie `.env.staging.example` para **fora do repositório**:
   ```
   mkdir -p ~/b2c-homolog && cp .env.staging.example ~/b2c-homolog/.env.homologacao && chmod 600 ~/b2c-homolog/.env.homologacao
   ```
2. Preencha os campos.
3. Gere as chaves internas no terminal e cole direto no arquivo:
   - `openssl rand -hex 32` para `SESSION_SECRET`, `CONTRACT_AUTOMATION_LEASE_SECRET` e `CRON_SECRET`;
   - `openssl rand -base64 32` para `CONTRACT_INTEGRATION_ENCRYPTION_KEY`.
4. Em `B2C_SKIP_DB_STEPS`, ponha a migração mais nova: `ls prisma/migrations | grep -E '^[0-9]{14}_' | tail -1`.
5. `B2C_HOMOLOG_APP_HOST` e `NEXT_PUBLIC_APP_URL` só são conhecidos depois do §4.3, passo 2.

### 4.3 Vercel — projeto exclusivo, sem Git

O código ainda está só na máquina local, e esta pasta (`bugia-Finance`) está **vinculada ao projeto de produção** `b2c-finance` (`.vercel/project.json`). Nunca rode `vercel` daqui.

O caminho que não aciona o projeto de produção:
- sem push para o GitHub;
- uma **exportação limpa** do commit (sem `.git`, `.env` nem `.vercel`), vinculada só ao projeto de homologação;
- deploy pela CLI.

1. **Commit local** do trabalho (sem push). Hoje as mudanças das Etapas 1–9B.1 estão só no diretório de trabalho, e a exportação parte de um commit. Anote o SHA.
2. **Exportar e criar o projeto:**
   ```
   SHA=<commit>; DEST=~/b2c-homolog/src-$SHA
   mkdir -p "$DEST" && git archive "$SHA" | tar -x -C "$DEST"
   cd "$DEST" && npx vercel@latest link    # "Link to existing project?" → No → nome novo (ex.: b2c-finance-hml)
   ```
   - Sem `.git`, a CLI não conecta repositório. Confira em Settings → Git que o projeto está **sem conexão Git**.
   - O host `<nome>.vercel.app` → `B2C_HOMOLOG_APP_HOST`; `https://<host>` → `NEXT_PUBLIC_APP_URL`.
3. **Variáveis** (Settings → Environment Variables, ambiente **Production** do projeto de homologação, marcando os segredos como *Sensitive*):
   - todas as da §2.1, **exceto** `ADMIN_EMAIL`, `ADMIN_NAME` e `ADMIN_PASSWORD`;
   - sem variáveis de Preview ou Development.

   Pela CLI, uma a uma, sem eco no terminal:
   ```
   npx vercel@latest env add NOME production
   ```
4. **Não publique ainda.** Primeiro o pré-voo (§4.4) e o banco (§4.5).

### 4.4 Pré-voo da fase base

Rode no repositório. O `env -i` impede que variáveis do seu terminal ou do `.env` de desenvolvimento entrem:

```
env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-preflight.ts
env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-preflight.ts --conectividade
```

- **Primeiro, sem rede:** precisa terminar com `✔ Sem falhas nas fases base`.
- **Depois, com `--conectividade` (só leitura):**
  - abre uma transação `READ ONLY` nas duas conexões;
  - conta migrações aplicadas e usuários (banco novo: "banco vazio: N migrações a aplicar");
  - confere que o bucket existe e é **privado**;
  - tenta o `/login` (antes do deploy, AVISO esperado).

### 4.5 Banco: migrações deliberadas e administrador inicial

Antes do código, numa sessão humana contra o destino conferido:

1. **Conferência** (só leitura; repete as travas e mostra o destino sem senha):
   ```
   env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-implantar-banco.ts --projeto=<ref>
   ```
2. **Execução:**
   ```
   read -s ADMIN_PASSWORD
   env -i PATH="$PATH" HOME="$HOME" ADMIN_PASSWORD="$ADMIN_PASSWORD" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-implantar-banco.ts --projeto=<ref> --executar
   unset ADMIN_PASSWORD
   ```

O que o script faz e o que ele recusa:
- **Travas antes de executar:**
  - `--projeto` digitado precisa ser igual ao `B2C_HOMOLOG_SUPABASE_PROJECT_REF`;
  - o pré-voo base sem falhas;
  - banco que **já** tem migrações exige `--backup=<arquivo>` existente (RUNBOOK §2).
- **Migrações:** `prisma migrate deploy` (só as pendentes, nunca reset ou push), depois diff contra o `schema.prisma`, que precisa vir vazio.
- **Administrador inicial:** `prisma/bootstrap.ts`, **create-only**:
  - cria o administrador, o workspace, a entidade, a agência, o plano de contas, as métricas e as regras só se faltarem;
  - **não altera nem redefine usuário existente**: havendo um ADMIN, não faz nada com usuários;
  - se o `ADMIN_EMAIL` já é de outro usuário, para sem mudar nada.
- **Isolamento das variáveis:** todas as variáveis vão explícitas aos processos filhos (`B2C_NO_DOTENV=1`). Nada é completado pelo `.env` de desenvolvimento.

**Por que fora do build:** com `B2C_SKIP_DB_STEPS`, o build da Vercel pula `migrate deploy` **e** o bootstrap. Sem este passo, a homologação subiria sem administrador. Rodá-lo à mão, uma vez, resolve isso sem dar ao build acesso de escrita ao schema.

### 4.6 Publicar o código (sem reaplicar migrações)

```
cd ~/b2c-homolog/src-<SHA>
npx vercel@latest deploy --prod
```

- O log do build precisa mostrar `⚠ B2C_SKIP_DB_STEPS=<migração>: publicação SÓ DE CÓDIGO`. Se o commit trouxer migração mais nova que a variável, o build **falha** (não migra em silêncio).
- Confira na saída que o projeto é o de **homologação**: o nome aparece na URL e em `npx vercel@latest inspect <url>`.

### 4.7 Login e smoke tests

1. **Login** em `https://<host>/login` com `ADMIN_EMAIL` e a senha digitada.
2. **Telas abrem:** Contratos, Dashboard, Caixa, Recebimentos, Relatórios e Integrações.
3. **Ambiente efetivo:**
   - crie uma conta de serviço de teste com um único escopo de leitura, por exemplo `contract_automation.ai_context` (Integrações → Chaves de API). O app exige ao menos um escopo, e o health não usa nenhum;
   - chame `GET https://<host>/api/v1/health` com ela;
   - esperado: `200` com `"environment": "staging"`;
   - `"production"` significa configuração incoerente na Vercel: pare e confira o §0;
   - revogue a conta de teste depois.
4. **Funcionalidades fora da fase base:**
   - Integrações → Google e Integrações → Clicksign mostram o que falta configurar;
   - gerar PDF informa o worker indisponível;
   - a automação de contratos fica **desligada**: sem a flag `contract_automation` no workspace, o padrão é desligado, e o envio para assinatura responde 423.
5. **Pré-voo final:** `--conectividade` de novo. Esperado: 0 migrações pendentes, 1 usuário e `/login` 200.
6. **Registro:** SHA do commit, URL do deploy, horário, quem aplicou as migrações, resultado do pré-voo.

## 5. Pré-voo por fases

```
env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=<arquivo> scripts/homologacao-preflight.ts [--fase=base|google|worker|ia|clicksign|n8n|jornada|todas] [--conectividade]
```

Toda fase roda a **base** antes. Cada linha diz qual nível de prova ela dá, e só esse:

| Nível | Significa | Não significa |
|---|---|---|
| CONFIGURAÇÃO | a variável existe | que funciona |
| ESTÁTICA | formato, coerência entre recursos e separação de produção conferidos sem rede | que a credencial vale |
| CONECTIVIDADE | conexão e permissão testadas de verdade, só leitura (hoje: banco, Storage e app da fase base) | que o fluxo de negócio funciona |
| FUNCIONAL | **o pré-voo nunca marca.** É a matriz C01–C48 ([ETAPA-9B-ROTEIRO.md](ETAPA-9B-ROTEIRO.md)) que registra, com evidência | — |

- **Provedor não configurado:** aparece como `DESABILITADO`, e a funcionalidade fica indisponível no app.
- **Fase pedida com `--fase` sem configuração:** vira `FALHA`.
- **Resumo:** cada fase termina com uma linha `→ <fase>: configuração · estática · conectividade · funcional`.

| Fase | Confere hoje | Conectividade |
|---|---|---|
| base | §0 inteiro; varredura de marcadores em todas as variáveis; chave de serviço do mesmo projeto e com papel `service_role`; chaves internas novas, diferentes e no formato; `CRON_SECRET`; `ADMIN_EMAIL`; `B2C_SKIP_DB_STEPS` = migração mais nova; simulação desligada | `--conectividade`: banco (somente leitura), bucket privado, `/login` |
| google | variáveis; redirect exato no host autorizado; formato do cliente e do número do projeto | PENDENTE: tela Integrações → Google (§7) |
| worker | URL HTTPS fora do host do app; segredos no formato e diferentes | PENDENTE: imagem e PDF sintético (roteiro 9B §6) |
| ia | modelo autorizado; formato da chave; orçamento ≤ 10; tabela de preços | PENDENTE: limite de gasto no painel e chat sintético |
| clicksign | destinatários de teste; convite inicial | PENDENTE: `scripts/clicksign-sandbox-check.mjs` |
| n8n | os 4 JSONs do repositório (inativos, `enabled=false`, sem token) | PENDENTE: execução manual da Agenda (§6, passo 7) |
| jornada | todos os provedores presentes; conciliação sintética; registros de teste visíveis | — |

## 6. n8n — contas de serviço, credenciais e importação

| Workflow (homologação) | Credencial no n8n (Header Auth) | Escopos da conta de serviço |
|---|---|---|
| 00 Alertas de falha | B2C Contratos HOMOLOG Agenda | `contract_automation.tick`, `contract_automation.alert` |
| 01 Agenda e manutenção | B2C Contratos HOMOLOG Agenda | (mesma conta) |
| 02 Agentes | B2C Contratos HOMOLOG IA + OpenAI Contratos HOMOLOG | `contract_automation.claim_ai`, `contract_automation.ai_context`, `contract_automation.ai_result` |
| 03 Operações | B2C Contratos HOMOLOG Operações | `contract_automation.claim_operation`, `contract_automation.execute_operation` |

Nenhuma conta recebe escopos de aprovar ou enviar: eles não existem para contas de serviço (`FORBIDDEN_SCOPES`).

Passos na instância n8n (fase n8n, depois da base e dos provedores; nada é publicado ou ativado antes do pré-voo e dos testes):

1. **Antes de importar,** confira a lista atual. Os rascunhos de 15/10/2026 são `2riCaVwp03tSgoFA` (Agenda), `047rbZ8vbdsA7Hc8` (Agentes) e `eL0CVU3D1Iha8aYi` (Operações).
   - Os IDs são referência histórica: confira o estado atual.
   - **Não importe por cima deles** (no n8n 2.x isso despublica).
   - Não toque nos workflows de Telegram/WhatsApp.
2. Importe os 4 JSONs de `integrations/n8n/contracts/homologacao/` **como novos**. Os nomes começam com `B2C Contratos HOMOLOG |`.
3. Crie as credenciais e vincule cada nó HTTP à sua credencial. Os ids `CONFIGURAR_*` são placeholders.
4. Em cada nó **Configuração**:
   - troque `configurar-finance-homologacao.invalid` pelo `B2C_HOMOLOG_APP_HOST`;
   - em `hostsDeProducao`, troque `CONFIGURAR_HOST_DE_PRODUCAO` pelo host do app de produção.

   O nó recusa placeholder, `http` e host de produção. O **nome** do host não é conferido: a prova de ambiente é a resposta do Finance (passo 7).
5. Nas configurações dos workflows 01–03, ajuste **Error workflow** para o ID do "00 Alertas de falha".
6. Confira na instância que a retenção do JSON foi respeitada:
   - não salvar execuções com sucesso nem com erro;
   - não salvar execuções manuais;
   - não salvar progresso.
7. **Só depois do §7:** troque `enabled=false` para `true` no nó Configuração dos 4 workflows e rode **manualmente** a Agenda uma vez. A resposta precisa trazer `environment: "staging"`, o que só acontece com a homologação autorizada (§0). Qualquer outra coisa para o workflow com `AMBIENTE_INCORRETO`.
8. **Publicação/ativação** dos agendamentos: só na 9B, com o roteiro em andamento e o responsável acompanhando.

Limites aplicados:
- **No n8n:** uma tarefa por execução; agendas de 5 min, 1 min e 1 min; timeout de 300 s; nenhum retry HTTP automático.
- **No Finance:**
  - lease de 600 s com *fencing*;
  - até 3 tentativas;
  - `CONTRACT_AI_MAX_CONCURRENCY` (padrão 2);
  - orçamento e chamadas por dossiê.
- **Concorrência global da instância:** `N8N_CONCURRENCY_PRODUCTION_LIMIT`. Definir é ação humana.

## 7. Como testar cada conexão (homologação)

| Conexão | Teste | Esperado |
|---|---|---|
| Ambiente | `GET /api/v1/health` com uma conta de serviço | `200`, `environment: "staging"` |
| Banco + migrações | pré-voo `--conectividade` | 0 pendentes; nenhuma migração estranha |
| Storage privado | pré-voo `--conectividade`; depois, subir um DOCX de teste e baixá-lo | bucket privado; o arquivo volta idêntico (hash) |
| Worker | dossiê sintético → gerar PDF | PDF chega pelo callback; `fonts.missing` vazio ou conhecido |
| Google | Integrações → Google mostra a conta e os escopos; criar "arquivo de teste" na pasta de um cliente fictício | arquivo no Drive de teste; nada na raiz de produção |
| Forms | enviar uma resposta fictícia e sincronizar | uma entrada; repetir não duplica |
| OpenAI (chat) | pergunta no chat de um dossiê sintético | resposta progressiva; custo registrado; dentro do orçamento |
| OpenAI (agentes) | pedir revisão; a Agenda e os Agentes rodam | `READY_FOR_APPROVAL` ou `CHANGES_REQUIRED`, nunca `APPROVED` |
| Clicksign | `CLICKSIGN_SANDBOX_TOKEN=… node scripts/clicksign-sandbox-check.mjs` e `CLICKSIGN_WEBHOOK_SECRET=… node scripts/clicksign-sandbox-check.mjs --webhook <URL>` (no terminal; não cole no chat) | 200 no token; 200 / 401 no webhook |
| n8n → Finance | execução manual da Agenda (`enabled=true`) | `environment: "staging"`, sem `AMBIENTE_INCORRETO` |
| Alertas | forçar um erro (credencial errada na Agenda de teste) | "00 Alertas" registra o alerta (ação `contract_automation.alert`) só com códigos |

## 8. Bancos locais (desenvolvimento, testes, rascunho)

| Banco | Uso | O que pode |
|---|---|---|
| `b2c_finance_dev` | desenvolvimento | **protegido no código**: só `npm run db:migrate:deploy` (aplica pendentes). Nunca `db push`, `migrate dev/reset` ou scripts que apagam, mesmo listado como descartável |
| `b2c_finance_test` | suíte (`vitest.config.ts`) | só a suíte e `npm run db:test:setup`. Nunca o de desenvolvimento como banco de testes |
| `b2c_ensaio_*` | `npm run db:ensaio` | criados e recriados pelo próprio script |
| rascunhos | `npm run db:push`, `npm run prisma:migrate` (`--create-only`), `scripts/inicio-limpo.ts` | só com `B2C_DISPOSABLE_DATABASES=127.0.0.1:<porta>/<banco>` e todas as URLs nele. **Ser localhost não basta** |

O motivo está registrado em [INCIDENTE-2026-10-16-DB-PUSH-DEV.md](INCIDENTE-2026-10-16-DB-PUSH-DEV.md).

## 9. Ações humanas e autorizações

A lista ordenada da 9B.1 está em [ETAPA-9B1-BASE.md](ETAPA-9B1-BASE.md) §6. As das fases seguintes estão em [ETAPA-9A-PREPARACAO.md](ETAPA-9A-PREPARACAO.md) §9.
