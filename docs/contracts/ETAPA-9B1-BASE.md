# Etapa 9B.1 — base do ambiente de homologação

Estado em 17/10/2026, na branch `feat/contratos-etapa-1-dominio`. As alterações anteriores foram preservadas, e tudo continua só no diretório de trabalho: não há commit.

**Nada foi implantado.** Não houve push, deploy nem migração remota. Nenhum projeto Supabase ou Vercel foi criado, nenhum provedor configurado, nenhum workflow n8n ativado e nenhum contrato enviado. O ambiente de homologação ainda não existe. Esta etapa deixa pronto, para revisão:
- o código que o reconhece com segurança;
- o pré-voo por fases;
- a sequência exata da primeira implantação.

## 1. Identificação do ambiente

**Antes:** "homologação" era deduzida de `homolog`/`staging` no host ou no nome do banco.

**Agora:** a homologação só é reconhecida pela **configuração explícita dos recursos autorizados** (`homologAuthorization` em `src/lib/env/environment.ts`). O código confere:
- o projeto Supabase esperado (`B2C_HOMOLOG_SUPABASE_PROJECT_REF`), lido do host direto `db.<ref>.supabase.co` e do usuário `postgres.<ref>` do pooler;
- que as conexões de **aplicação** e **migração** estão no mesmo projeto e no mesmo banco, com a migração fora do pooler de transação e a aplicação na 6543 com `pgbouncer=true`;
- o Storage no mesmo projeto, e a chave de serviço com papel `service_role` desse projeto (pré-voo);
- o bucket e o host do app iguais aos esperados;
- a separação dos recursos de produção (`B2C_PRODUCTION_SUPABASE_PROJECT_REFS`, `B2C_KNOWN_PRODUCTION_MARKERS`).

`APP_ENV=staging` sozinho não autoriza. Recurso desconhecido, incoerente ou de produção vira **produção**: o sistema bloqueia registros sintéticos, os scripts recusam e os workflows de homologação param. As mesmas regras valem em:

| Onde | O que passa a valer |
|---|---|
| `effectiveEnv` (app em execução) | memoriza o resultado; é o que a extensão do Prisma consulta |
| `scripts/guard.ts` | `resolveTarget`, `checkDestructive`, `checkNotProduction` |
| pré-voo e implantação do banco | as conferências acima |
| n8n | o nó Configuração não confere mais o nome do host. Recusa placeholder, `http` e host de produção listado. A prova continua sendo `environment: "staging"` na resposta |
| `GET /api/v1/health` | devolve `environment`, para o smoke test conferir o app implantado |

## 2. Pré-voo por fases

`scripts/homologacao-preflight.ts --fase=base|google|worker|ia|clicksign|n8n|jornada|todas [--conectividade]`

- **A fase base passa sem nenhum outro provedor.** Os provedores não configurados aparecem como `DESABILITADO` e ficam indisponíveis no app.
- **Cada linha declara o nível de prova:** CONFIGURAÇÃO, ESTÁTICA, CONECTIVIDADE ou FUNCIONAL. O pré-voo **nunca** marca FUNCIONAL; isso é a matriz C01–C48.
- **`--conectividade` (fase base, só leitura):**
  - transação `READ ONLY` nas duas conexões;
  - migrações aplicadas, pendentes e estranhas;
  - contagem de usuários;
  - bucket existe e é privado;
  - `/login` por HTTPS.

**Fase base** (o modelo sem valores está em `.env.staging.example`):

```
env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-preflight.ts
env -i PATH="$PATH" HOME="$HOME" npx tsx --env-file=$HOME/b2c-homolog/.env.homologacao scripts/homologacao-preflight.ts --conectividade
```

**Funcionalidade sem configuração fica desabilitada.** Isso já valia para Google, worker, IA e Clicksign. Faltava o Storage: na homologação (`APP_ENV=staging`), sem Supabase configurado, ele agora fica **indisponível** com motivo, em vez de gravar no disco efêmero da Vercel.

## 3. Banco errado

- **Incidente documentado:** [INCIDENTE-2026-10-16-DB-PUSH-DEV.md](INCIDENTE-2026-10-16-DB-PUSH-DEV.md). Traz o comando, a causa, os objetos afetados (42 tabelas, 44 enums, 4 colunas, 1 chave estrangeira), as evidências e as limitações. Foi escrito a partir da transcrição e do script de reversão guardado, sem repetir nada no banco.
- **`db push`, `migrate dev`, `migrate reset` e scripts que apagam** (`kind: "apaga"`) só rodam em banco listado em `B2C_DISPOSABLE_DATABASES`, com todas as URLs nele. Ser localhost não basta. `b2c_finance_dev` é protegido no código. A porta nova é `scripts/db-descartavel.ts` (substitui `db-local-only.mjs`).
- **Banco de testes de volta a um propósito só.** A prévia local usava o banco de testes, e a carga dela criou um segundo workspace, que derrubava um teste de estorno (que pega "o primeiro workspace"). Agora:
  - o banco de testes foi recriado limpo (`b2c_finance_test`, só a suíte);
  - a prévia tem banco descartável próprio (`b2c_previa`);
  - o banco de desenvolvimento não foi tocado.

## 4. Primeira implantação — preparada, não executada

Passo a passo em [GUIA-HOMOLOGACAO.md](GUIA-HOMOLOGACAO.md) §4:

| Passo | Seção |
|---|---|
| Supabase exclusivo e bucket privado | §4.1 |
| Arquivo local fora do repositório, com segredos novos | §4.2 |
| Vercel exclusivo **sem Git** | §4.3 |
| Pré-voo | §4.4 |
| Migrações deliberadas no destino conferido (`scripts/homologacao-implantar-banco.ts`) | §4.5 |
| Build com `B2C_SKIP_DB_STEPS` | §4.6 |
| Login e smoke tests | §4.7 |

- **Administrador inicial com os passos de banco desligados.** O build com `B2C_SKIP_DB_STEPS` não roda o bootstrap. Quem cria o administrador é o script de implantação do banco, na mesma sessão das migrações:
  - o `prisma/bootstrap.ts` é create-only;
  - só cria se não houver ADMIN;
  - agora também **para sem mudar nada** se o `ADMIN_EMAIL` já pertence a outro usuário;
  - a senha é digitada (`read -s`) e não fica na Vercel nem em arquivo.
- **Código local → Vercel de homologação sem acionar produção.** Esta pasta está vinculada ao projeto de produção `b2c-finance` (`.vercel/project.json`). O caminho é:
  1. commit local (sem push);
  2. `git archive <SHA>` para uma pasta limpa (sem `.git`, `.env` nem `.vercel`);
  3. `vercel link` só ao projeto novo, que fica sem Git;
  4. `vercel deploy --prod` dessa pasta.

  Nenhum push significa nenhum build no projeto de produção.

## 5. Arquivos e verificações

**Código**
- `src/lib/env/environment.ts` (reescrito)
- `src/lib/storage/index.ts`
- `src/app/api/v1/health/route.ts`
- `src/lib/api/openapi.ts` e `docs/api/openapi.json`
- `prisma/bootstrap.ts`

**Scripts**
- `scripts/guard.ts` (reescrito)
- `scripts/homologacao-preflight.ts` (reescrito)
- `scripts/homologacao-implantar-banco.ts` (novo)
- `scripts/db-descartavel.ts` (novo; `db-local-only.mjs` removido)
- `scripts/env.ts` (`B2C_NO_DOTENV`)
- `scripts/inicio-limpo.ts` e os scripts de teste e limpeza em `scripts/archive/` (`kind: "apaga"`)
- `package.json` (`db:push`, `prisma:migrate`, `homologacao:implantar-banco`)

**n8n**
- `integrations/n8n/scripts/build-contracts-homologacao.mjs` e os 4 JSONs regenerados
- `integrations/n8n/scripts/check-secrets.mjs`: referência `$VAR` não é tratada como senha

**Modelos de variáveis:** `.env.example`, `.env.staging.example` (reescrito para a fase base).

**Testes**
- `tests/ambiente-homologacao.test.ts` (reescrito, 16 testes)
- `tests/support/homolog-env.ts` (novo)
- ajustes em `tests/registros-teste.test.ts`, `tests/contratos-financeiro.test.ts` e `tests/contratos-n8n-homologacao.test.ts`

**Documentação**
- este relatório
- `INCIDENTE-2026-10-16-DB-PUSH-DEV.md`
- `GUIA-HOMOLOGACAO.md` (reescrito)
- `RUNBOOK-CONTRATOS.md` (contagem de migrações corrigida: são 10 no módulo, incluindo a da trava)
- `ETAPA-9A-PREPARACAO.md` (nota de revisão)
- `docs/AMBIENTES.md`
- `docs/contracts/README.md`

**Verificações locais**

| Verificação | Resultado |
|---|---|
| `tsc`, `lint`, `lint:tokens`, `n8n:check`, `next build` | OK |
| Suíte completa | **1.253 de 1.254**. A única falha é a conhecida de `tests/integracao-n8n.test.ts` (agente do Telegram, não alterado por decisão anterior) |
| Testes das guardas, todos com URLs sintéticas | banco de desenvolvimento recusado, mesmo listado; descartável listado permitido (com `--verificar`, sem chamar o Prisma); local fora da lista recusado; homologação reconhecida só pela configuração explícita (identificadores sem "homolog"); "homolog" no nome sem configuração recusado; produção recusada; mistura local+remoto recusada |
| `db:ensaio` | do zero e sobre legado: tudo ✔ |
| Conectividade do pré-voo, exercitada só contra o banco local de testes | transação somente leitura funciona; falha de conexão não expõe senha |
| Prévia local | http://127.0.0.1:3199/login, agora no banco `b2c_previa`, mesmo login. Login, dossiês e telas principais respondem 200 |

## 6. Ações humanas, na ordem

1. **Criar o projeto Supabase exclusivo de homologação** (São Paulo) e o **bucket privado**. Anotar o Reference ID. *(primeira ação)*
2. No painel de **produção**, só leitura: copiar o Reference ID do projeto de produção, o host do app e o nome do bucket (marcadores).
3. Criar `~/b2c-homolog/.env.homologacao` a partir de `.env.staging.example` (`chmod 600`) e gerar as chaves internas com `openssl rand`, direto no arquivo.
4. **Autorizar o commit local** das Etapas 1–9B.1 (sem push). Eu posso fazer o commit se você pedir.
5. Exportar o commit (`git archive`) e criar e vincular o **projeto Vercel de homologação sem Git**. Preencher host e URL no arquivo.
6. Cadastrar as variáveis da §2.1 do guia no ambiente Production do projeto de homologação, sem `ADMIN_*`.
7. Rodar o pré-voo base, sem rede e com `--conectividade`. Só seguir com `✔`.
8. Rodar a implantação do banco: conferência, depois `--executar` com a senha digitada.
9. `vercel deploy --prod` a partir da pasta exportada. Conferir no log a publicação só de código.
10. Login, smoke tests, `GET /api/v1/health` com `environment: "staging"`, pré-voo final. Registrar a execução.

## 7. O que depende de autorização para a implantação remota

Cada item abaixo é uma ação sobre recurso remoto ou que muda o histórico, e precisa de autorização explícita sua:
- **Criar recursos:** o projeto Supabase e o projeto Vercel. Cadastrar segredos nesses serviços.
- **Commit local** (pedido seu) e **qualquer push**.
  - Antes de um push futuro, confira no projeto de **produção** (`b2c-finance`) as variáveis do ambiente Preview e o "Ignored Build Step". Um push de branch pode disparar um build de Preview que roda `prisma migrate deploy` no banco configurado lá.
  - Com `B2C_SKIP_DB_STEPS` desatualizado, o build falha, em vez de migrar.
- **Pré-voo `--conectividade`:** lê o banco remoto, sem escrever.
- **`homologacao-implantar-banco.ts --executar`:** aplica migrações e cria o administrador no banco remoto de homologação.
- **`vercel deploy --prod`** no projeto de homologação.
- **Fases seguintes** (Google, worker, IA, Clicksign, n8n): cada uma com autorização própria. Nenhuma foi configurada nesta etapa.

**O sistema não está operacionalmente concluído:** o ambiente de homologação ainda não existe, e os critérios C01–C48 seguem PENDENTES.

## 8. Primeira implantação e correção do Dashboard (17/10/2026)

**Implantação (fase base).** Tudo na homologação:
- commit `ce688a8`, exportado para `~/b2c-homolog/src-ce688a8`;
- 106 migrações aplicadas pelo script deliberado, diff vazio entre banco e schema;
- administrador `b2cgestao@gmail.com` criado pelo bootstrap create-only;
- deploy `dpl_BLifiRkEnUURcvh4e4T9yJXafm7E`, com o build pulando migrações e bootstrap;
- health com `environment: staging` e Storage privado conferidos.

**Falha do Dashboard.** A conferência autenticada encontrou `/dashboard` com "Algo deu errado aqui", códigos `400173232` (21:56) e `2442176326` (22:01).

| Código (digest) | Requisição nos logs da Vercel (Brasília) | Erro |
|---|---|---|
| 400173232 | `GET /dashboard` 21:56:25 | 44 × `Timed out fetching a new connection from the connection pool (timeout: 10, connection limit: 1)` |
| 2442176326 | `GET /dashboard` 22:00:36 | idem: 44 esperas estouradas, em 13 tabelas |

`/clientes` (3 esperas, código 3797820339) e `/avaliacoes` (20) também esperaram por conexão na mesma janela.

**Causa.** O guia e o `.env.staging.example` recomendavam `?pgbouncer=true&connection_limit=1`. Com isso, o Prisma tinha **uma única conexão** por função. O Dashboard dispara dezenas de consultas em paralelo; elas entraram numa fila e estouraram a espera de 10 s.

A distância entre as funções (São Paulo, `gru1`) e o banco (Oregon, `us-west-2`) alonga cada consulta e **agrava** a fila, mas o erro é o esgotamento do pool, como a própria mensagem registra. Produção não usa `connection_limit`: só `pgbouncer=true`, com o pool padrão do Prisma.

**Correção.**
- `connection_limit` removido da `POSTGRES_PRISMA_URL` da homologação, no arquivo protegido e na Vercel, voltando ao padrão do Prisma como em produção;
- guia e modelo corrigidos;
- o pré-voo base passa a recusar `connection_limit` abaixo de 3.

A região do banco ficou como está; mudá-la exigiria outro projeto Supabase.

### Complemento: concorrência na revalidação do cache

A verificação independente confirmou os dois digests nos logs do deploy original.
O primeiro ajuste já estava no commit `3a0b6b0`, publicado no deploy
`dpl_HVD3qoNrsRj3dAB6C2TEW63iTWSE`. A tela passou a abrir, mas às 22:24:45
os logs desse novo deploy ainda registraram `P2024` na revalidação de
`dashboard-main-metrics`, agora com `connection_limit: 5`. Portanto, remover
o limite de uma conexão não bastava para considerar o incidente resolvido.

`dualPeriodSnapshot` disparava seis agregadores ao mesmo tempo (receita,
recebimentos e despesas, nos dois períodos); cada um já dispara suas próprias
consultas. O cálculo agora aguarda cada fonte antes da próxima, preservando
as fórmulas, os períodos, os filtros de acesso e o paralelismo interno.
Nenhum timeout ou região foi alterado neste complemento.

O teste `dashboard-pool.test.ts` simula capacidade para um lote interno de cada
vez, rejeita sobreposição com `P2024` e verifica valores do mês, comparativo e
variação. Os testes existentes do Dashboard e da homologação também passaram
(24 testes no conjunto direcionado). O procedimento continua sendo exportação
limpa, publicação só de código e nenhuma migração ou bootstrap.
