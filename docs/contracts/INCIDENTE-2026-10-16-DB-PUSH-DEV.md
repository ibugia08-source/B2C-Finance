# Incidente — `prisma db push` no banco local de desenvolvimento (16/10/2026)

Registro feito na Etapa 9B.1 **a partir da transcrição da sessão** e do script de reversão que ficou guardado. Nada foi repetido no banco para produzir este documento.

| | |
|---|---|
| Banco afetado | `b2c_finance_dev` em `127.0.0.1:55432` (Postgres local embarcado, só desenvolvimento) |
| Bancos não afetados | teste (`b2c_finance_test`), homologação e produção: nenhum foi tocado |
| Quando | 16/10/2026, 17:16:11 a 17:17:28 (horário da Bahia; 20:16–20:17 UTC) |
| Quem | o agente (Claude), durante a Etapa 9A |
| Dados perdidos | nenhum (ver evidências e limitações) |
| Estado final | estrutura igual à de antes do comando; as migrações do módulo de contratos continuam pendentes ali, como antes |

## 1. O que aconteceu

**Comando executado.** O agente criou a porta `scripts/db-local-only.mjs`, que só deixava `db push`/`migrate dev` rodarem com banco **local**. Para testar, executou o comando de verdade, sem `--help` e sem modo de verificação:

```
node scripts/db-local-only.mjs db push
```

**Causa.**
1. **A guarda considerava "local" suficiente.** O `.env` do repositório aponta para o banco de desenvolvimento em `127.0.0.1`, então a porta deixou passar e chamou `npx prisma db push`.
2. **O teste era de recusa, mas foi feito com um destino que a guarda aceitava.** O certo era testar só a recusa, ou um modo que não chama o Prisma.
3. **O `.env` completava a configuração em silêncio.** O próprio Prisma lê o `.env` (`Environment variables loaded from .env`), então o destino era o banco de desenvolvimento sem que ninguém o tivesse informado.

**Saída registrada** (só as três primeiras linhas foram capturadas):

```
Environment variables loaded from .env
Prisma schema loaded from prisma/schema.prisma
Datasource "db": PostgreSQL database "b2c_finance_dev", schema "public" at "127.0.0.1:55432"
```

## 2. Objetos afetados

O `db push` aplicou ao banco de desenvolvimento a parte do `schema.prisma` que vem das 10 migrações do módulo de contratos ainda pendentes ali (`20261015120000_contract_case_dossier` … `20261021090000_contract_obligation_guard`), **sem registrar histórico** em `_prisma_migrations`.

Pelo script de reversão gerado depois (`prisma migrate diff` do banco afetado contra a referência, 11.462 bytes, SHA-256 iniciando em `12126eba8b1ec4a7`):

| Tipo | Quantidade | Detalhe |
|---|---|---|
| Tabelas criadas | 42 | todas do módulo de contratos (`Contract*`, `ClientDriveFolder`), com seus índices e chaves estrangeiras |
| Tipos enum criados | 44 | `Contract*State`, `ContractCaseOrigin`, `ClientDriveFolder*`… |
| Colunas adicionadas em tabelas existentes | 4 | `Billing.contractObligationKey`, `Billing.isTest`, `Contract.isTest`, `Contract.renewalOfContractId` |
| Chaves estrangeiras novas em tabela existente | 1 | `Contract_renewalOfContractId_fkey` |
| Colunas alteradas, removidas ou com tipo trocado | 0 | o diff só continha remoções do que fora acrescentado |

**Não foram criados pelo `db push`** (ele não executa o SQL das migrações):
- as funções e gatilhos do módulo (`b2c_is_test_immutable`, `b2c_billing_obligation_guard`, `b2c_billing_obligation_lock`);
- as restrições CHECK;
- os dados semeados pelas migrações.

## 3. Evidências da comparação e da restauração (já relatadas)

Na ordem em que foram feitas:

1. **Estado logo depois do comando:** `prisma migrate status` continuou listando as 10 migrações do módulo como "not yet applied". O diff do banco contra o `schema.prisma` deu vazio. Isso confirma que a estrutura foi aplicada sem histórico.
2. **Referência do estado anterior:** foi criado o banco descartável `b2c_ensaio_pre`, ao qual se aplicaram só as migrações do repositório **anteriores** ao módulo (`0_init` e as `< 20261015120000`). É o estado em que o banco de desenvolvimento estava, já que `migrate status` mostrava exatamente essas pendentes.
3. **Diferença:** `prisma migrate diff --from-url <dev> --to-url <b2c_ensaio_pre> --script` gerou o script de reversão. A revisão manual mostrou só `DROP` de objetos do módulo e das 4 colunas novas, nenhum `ALTER COLUMN` em coluna antiga.
4. **Antes de reverter, conferir que nada se perderia:**
   - as **42 tabelas** a remover tinham **0 linhas** no total;
   - `Billing` tinha **0** linhas com `contractObligationKey` preenchido ou `isTest = true`;
   - `Contract` tinha **0** linhas com `isTest = true` ou `renewalOfContractId` preenchido.
5. **Reversão:** o script foi aplicado com `prisma db execute`, protegido por uma checagem que só aceitava a URL `127.0.0.1:55432/b2c_finance_dev` → `Script executed successfully.`
6. **Conferência final:**
   - diff do banco de desenvolvimento contra `b2c_ensaio_pre`: `-- This is an empty migration.`;
   - `prisma migrate status`: as mesmas migrações do módulo pendentes, como antes do incidente.

## 4. Limitações da verificação

- **Saída incompleta do `db push`:** só as três primeiras linhas foram capturadas, e o código de saída registrado (`0`) era o do `head`, não o do Prisma. A extensão do que o comando fez foi reconstruída pelo diff (§3), não pela saída dele.
- **A referência não é uma cópia do banco de antes.** `b2c_ensaio_pre` foi reconstruído a partir das migrações do repositório. A equivalência vale para o que essas migrações criam. Ajuste manual feito no banco de desenvolvimento antes do incidente, fora de migração, não seria visível nessa comparação.
- **O `prisma migrate diff` não compara tudo.** Funções, gatilhos, restrições CHECK, políticas RLS, permissões (GRANT), comentários e extensões ficam de fora. O `db push` não cria nem remove esses objetos, mas isso não foi conferido objeto a objeto.
- **Dados não foram comparados linha a linha.** Não havia checksum de antes. A conclusão "nenhum dado perdido" se apoia em quatro fatos:
  - o diff só tinha acréscimos;
  - as tabelas removidas na reversão estavam vazias;
  - as colunas removidas não tinham valor diferente do padrão;
  - nenhuma coluna antiga foi alterada.
- **Efeitos que não se desfazem e não afetam o uso:** estatísticas internas e espaço do catálogo do Postgres podem ter mudado com a criação e remoção dos objetos.
- **Banco descartável remanescente:** `b2c_ensaio_pre` continua na instância local e pode ser apagado.

## 5. Correções

| Correção | Onde |
|---|---|
| `db push`, `migrate dev` e `migrate reset` só rodam em banco **descartável explicitamente autorizado**: o banco precisa estar em `B2C_DISPOSABLE_DATABASES` (`host:porta/banco`), todas as URLs locais e no mesmo banco. **Ser localhost não basta.** | `scripts/db-descartavel.ts` (substitui `db-local-only.mjs`), `src/lib/env/environment.ts` (`disposableDatabase`) |
| `b2c_finance_dev` é **protegido no código**: nunca é descartável, mesmo listado. `B2C_PROTECTED_DATABASES` acrescenta outros | `ALWAYS_PROTECTED_DATABASES` |
| Scripts que **apagam** (início limpo, scripts arquivados de teste e de limpeza) usam `kind: "apaga"`: mesma exigência de banco descartável. Homologação também é recusada para eles | `scripts/guard.ts`, `scripts/inicio-limpo.ts`, `scripts/archive/*` |
| Testes da porta com **URLs sintéticas**. O caso permitido roda com `--verificar`, que confere e sai **sem chamar o Prisma**. Os testes passam as três URLs explicitamente para o `.env` do repositório não completar nada | `tests/ambiente-homologacao.test.ts` |
| O banco de desenvolvimento não é usado como banco de testes. A suíte só aceita `b2c_finance_test`, e o ensaio de migrações só bancos `b2c_ensaio_*` que ele mesmo cria | `tests/support/db.ts`, `scripts/ensaio-migracoes.mjs` |

**Como mudar o schema no desenvolvimento agora:**
1. Crie a migração contra um banco descartável (`B2C_DISPOSABLE_DATABASES=127.0.0.1:55432/<rascunho> npm run prisma:migrate -- --create-only`, com as URLs apontando para ele).
2. Aplique no banco de desenvolvimento com `npm run db:migrate:deploy`, que só aplica as pendentes e nunca reseta.
