# Ambientes do B2C Finance

Referência normativa: `docs/spec/03-engenharia-seguranca-roadmap.md` §4.6.
Tarefa de origem: **F0.1** do `EXECUTAR.md`.

## Os três ambientes

| Ambiente | Banco | Para quê | `APP_ENV` |
| --- | --- | --- | --- |
| **local** | `b2c_finance_dev` (Postgres embarcado, porta 55432) | desenvolvimento do dia a dia | `local` |
| **staging** | `b2c_finance_staging` (mesma instância, banco separado) | validar os GATES de fase (cenários S1–S27) com dados migrados | `staging` |
| **produção** | Supabase (Vercel) | uso real da agência | `production` |

Produção e staging **nunca** compartilham banco. O `.env` do repositório
aponta para **local** por padrão; os valores de produção vivem só na Vercel.

## Subir o ambiente local

```bash
cd ~/Desktop/B2C-FINANCE && node .devdb/start-db.mjs   # deixa rodando
cd bugia-Finance && cp .env.example .env               # já vem local
npx prisma migrate deploy && npm run db:seed:dev
npm run dev                                            # http://localhost:3100
```

## Trabalhar em staging

```bash
cp .env.staging.example .env
npx prisma migrate deploy      # o banco b2c_finance_staging já existe
npm run dev
```

Para voltar ao local, `cp .env.example .env`. O arquivo `.env` é o único
seletor de ambiente — não há flag escondida.

## Publicar em produção SEM migration e SEM bootstrap

A Vercel roda `npm run build` (`vercel.json`), que é `scripts/vercel-build.mjs`:

- **Padrão:** `prisma generate` → `prisma migrate deploy` → `tsx prisma/bootstrap.ts` → `next build`.
- **Publicação só de código:** defina no ambiente de build da Vercel `B2C_SKIP_DB_STEPS=<nome da última migration do repositório>` (ex.: `20260929100000_messaging_identity_preferences`). O build roda só `prisma generate` → `next build`, e o log mostra "publicação SÓ DE CÓDIGO".
- **Trava:** o valor tem de ser **exatamente** a migration mais nova do commit publicado.
  - Se o commit trouxer migration nova, o build **falha** (não pula em silêncio): código que depende de coluna nova não pode ir sem a migration.
  - `1` ou nome inexistente também falha.
- **Depois da publicação,** remova a variável, a menos que a regra passe a ser "nunca migrar no deploy". Nesse caso cada migration precisa de um procedimento próprio e revisado.
- `npm run build:ci` continua sendo o build sem banco do CI; ele não substitui o `build` da Vercel.

## A guarda dos scripts (`scripts/guard.ts`)

Todo script que **altera dados** chama `assertDestructiveAllowed()` e só roda
com as três travas satisfeitas:

1. `APP_ENV` declarado explicitamente (`local` | `staging` | `production`);
2. `ALLOW_DESTRUCTIVE=true`;
3. o `APP_ENV` declarado **bate** com o destino reconhecido:
   - `local` só com todas as URLs no mesmo banco local;
   - `staging` só com a configuração explícita da homologação (`B2C_HOMOLOG_*`, ver `docs/contracts/GUIA-HOMOLOGACAO.md` §0);
   - o resto é produção.
4. **(9B.1)** Scripts que **apagam** (`kind: "apaga"`: início limpo, limpeza, scripts arquivados de teste), `db push` e `migrate dev/reset` só rodam em banco **descartável** listado em `B2C_DISPOSABLE_DATABASES` (`127.0.0.1:<porta>/<banco>`):
   - ser localhost não basta;
   - `b2c_finance_dev` nunca é descartável (`docs/contracts/INCIDENTE-2026-10-16-DB-PUSH-DEV.md`).

A trava 3 impede um `APP_ENV=local` apontando para o banco de produção. A trava 4
impede apagar ou reescrever o banco de desenvolvimento por engano. Exemplo de uso:

```bash
B2C_DISPOSABLE_DATABASES=127.0.0.1:55432/b2c_rascunho APP_ENV=local ALLOW_DESTRUCTIVE=true \
  POSTGRES_PRISMA_URL=postgres://…/b2c_rascunho POSTGRES_URL_NON_POOLING=postgres://…/b2c_rascunho \
  npx tsx scripts/archive/wipe-data.ts --confirmar
```

Produção exige, além disso, `allowProduction: true` **no código** do script.
Nenhum script do repositório passa essa opção: rodar contra produção é uma
mudança revisada, não uma variável de ambiente.

Scripts sensíveis que não apagam nada (ex.: `mint-token.ts`, que emite sessão
de administrador) usam `assertNotProduction()` — dispensam `ALLOW_DESTRUCTIVE`,
mas recusam produção.

## Staging hospedado (quando existir)

**Revisto na Etapa 9B.1.** O nome do host ou do banco não identifica mais o
ambiente: o Supabase usa identificadores opacos. A homologação é reconhecida só pela
configuração explícita dos recursos autorizados (projeto Supabase esperado,
conexões, Storage, bucket e host do app, separação de produção). Veja
`docs/contracts/GUIA-HOMOLOGACAO.md` §0. Configuração incompleta ou incoerente
é tratada como produção, e a execução é recusada (falha fechada, por decisão).
