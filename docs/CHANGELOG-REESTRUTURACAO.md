# Reestruturação do B2C Finance — o que mudou (dez/2026)

Branch `reestruturacao-2026-12`. Commits sobre `main`: plano (`cefbead`), trava da Vercel (`628f31c`), fase 1 (`7d86921`), fase 2 (`7b9a644`), fase 3 (`5fe1f61`) e fase 4 (este pacote, ainda não commitado). O detalhe de cada decisão está em `docs/PLANO-REESTRUTURACAO.md` (seções 4, 6, 7 e 9).

**Nada foi publicado.** O deploy depende de aprovação explícita do Israel (seção 7 deste documento).

---

## 1. Corrigido

### Fase 1 — dados e cálculos
- **Totais com fonte única** (`src/lib/metrics/recebimentos-mes.ts`): Início, `/cobrancas`, relatórios, CSV/PDF e API leem a mesma função. "Recebido referente ao mês" soma as aplicações de pagamento, inclusive parciais; "recuperação", "adiantamentos" e "outros recebimentos" (receita extra manual + avulsas) ficam em linhas separadas, com a ponte caixa × competência.
- **Cobrança renegociada** não conta mais como dívida em "A receber", "Atrasado" e "Vencidos".
- **Projeção de caixa** única (`liquidity.ts`) para `/caixa`, `/fluxo`, Início e `/api/v1/cash/summary`, com despesas vencidas de meses anteriores em linha própria.
- **% da folha** com uma definição só (folha aprovada/paga, desconto negativo ÷ faturamento da competência; "Não calculável" se o denominador for zero).
- **Status × cobrança:** só gera cobrança automática quem tem status de receita na competência (linha do tempo). Prospecção que paga recebe o aviso "Ativar a partir de DD/MM?" (nada muda sem confirmação). Perda do cliente encerra os contratos ativos (sem apagar).
- **Mudar para TCV** na ficha: prévia, contrato MRR encerrado, mensalidades futuras não pagas canceladas (vão para "Removidos do mês"), contrato e cobrança TCV, trilha com `correlationId`.
- **"Gerar cobranças"** com prévia, seleção por cliente, meses passados só se marcados, motivo de quem fica de fora.
- **Contas a pagar:** data, valor (parcial) e forma do pagamento; fornecedor; forma não é mais sobrescrita na edição; "esta e as próximas" propaga categoria/fornecedor/forma; "Todas as vencidas" de qualquer mês; excluir e encerrar recorrência viram **cancelamento com motivo** (fim do `deleteMany`); `POST /expenses/{id}/pay` aceita `paidAt`, `paidAmount`, `method` opcionais; `GET /expenses/overdue` novo.
- **Folha:** editar item (item pago gera linha de ajuste, com motivo), data e forma no pagamento, "Pagar itens pendentes" vinculado à folha, histórico de reajuste (`EmployeeSalaryHistory`), "Referente a MM/AAAA · paga em DD/MM/AAAA".
- **Proteções:** "Limpar o sistema" recusado em produção e oculto fora dela (flag `acao.limpar_sistema`); `scripts/inicio-limpo.ts` com a mesma recusa; exclusão de cliente só sem movimento (os demais são **arquivados**); exclusão de receita e estorno guardam o retrato na trilha.
- **Forma de pagamento sem Pix presumido** no diálogo e nas ações em massa da tela (a API mantém o padrão, decisão do Israel).
- Teste de guarda de migration (F11): falha se uma migration tiver `DROP`/`TRUNCATE`/`DELETE`/`RENAME`/`ALTER TYPE`.

### Fase 3 — interface
- Hidratação: datas sem fuso fixo em componentes de cliente; "mês atual" do MonthNav.
- Baixa em um passo ("Pago" na lista do mês pede data, valor e forma).

### Fase 4 — pendências e polimento
- **F3 — trilha (`AuditLog`) onde faltava:** cadastro e edição do cliente (campo a campo, só o que mudou), campos inline da carteira (modalidade, mensalidade, expectativa de renovação, observação, edição em massa), contatos (criar/editar/excluir com retrato), motivo da perda; cobrança manual (criar/editar), inclusão no mês, reagendamento, status inline, inadimplência anterior, dia/valor/prazo inline em Recebimentos; receita avulsa (criar/editar); contrato (salvar, encerrar, cancelar, excluir sem cobrança). Despesa e folha já gravavam. Helpers novos em `src/lib/audit.ts`: `auditCtxDeDominio`, `auditCtxDeUsuario`, `paraTrilha`.
- **`/rotina`** usa a função única de despesas vencidas (`despesas-vencidas.ts`), a mesma de Contas a Pagar, Caixa e `GET /expenses/overdue`.
- **MRR → TCV pela célula da carteira ou pela edição em massa:** recusado com a mensagem que leva ao fluxo "Mudar para TCV" da ficha (antes só trocava o campo e deixava o contrato MRR gerando mensalidade). Cliente sem modalidade continua podendo virar TCV pela célula. Mudança intencional, refletida em `tests/carteira-auditoria.test.ts`.
- **"Gerar cobranças"** na ficha do cliente, com o mesmo diálogo de prévia, escopo só naquele cliente.
- **Pagar folha por `/cobrancas`** pede data e forma (sem "hoje/Pix" presumido).
- **Prévia do agente para `expenses.pay`** mostra data, valor (parcial) e forma quando informados; antes a prévia descartava esses campos e a execução pagava sempre hoje/saldo.
- **Interface:** cartão "Deixe o sistema pronto para usar" no celular (375px) não espreme mais o texto; menu do topo cabe em 1280px (pílulas mais justas e busca só com ícone abaixo de 1536px); erro de hidratação #418/#422 em `/configuracoes` (causa: `<div>` do Badge dentro de `<p>` no cartão Módulos).

---

## 2. Ocultado (fase 2) — e como religar

Ocultar = sai do menu e da paleta, e a página mostra "módulo oculto". **Tabelas, dados, endpoints `/api/v1`, `/api/docs`, bots, n8n, agente e crons continuam funcionando.**

| Módulo | Flag (`FeatureFlag.key`) | Rota |
|---|---|---|
| Upsell | `modulo.upsell` | `/upsell` |
| Serviços | `modulo.servicos` | `/servicos` |
| Planos | `modulo.planos` | `/ofertas` |
| Resultado (DRE) | `modulo.dre` | `/dre` |
| Regras de Categoria | `modulo.regras` | `/regras` |
| E-mails do sistema | `modulo.emails` | `/configuracoes/emails` |
| Relatórios agendados | `modulo.relatorios_agendados` | `/configuracoes/relatorios` |
| Grupo "Avançado" recolhido no menu | `grupo.avancado` (ligada por padrão) | — (nada ocultado) |
| "Limpar o sistema" (fase 1) | `acao.limpar_sistema` (desligada; em produção recusa sempre) | Configurações |

**Religar** (qualquer um): Configurações → **Módulos** → "Religar" (ADMIN; grava `FeatureFlag` + `AuditLog`); ou linha em `FeatureFlag` com `key = 'modulo.<chave>'` e `enabled = true` no workspace; ou variável `B2C_MODULOS_VISIVEIS=upsell,dre` (`*` = todos). A linha em `FeatureFlag` tem precedência sobre a variável.

Fases 3 e 4 **não criaram flag nova**.

---

## 3. Adicionado

- **Fase 1:** `GET /api/v1/expenses/overdue`; campos adicionais (só acréscimo) em `/reports/monthly` (`receipts`) e `/cash/summary` (`projection.*`, `overdueExpenses`); tela "Módulos" (F10).
- **Fase 3:** Início com painel do dia (números clicáveis); listas do Israel com "Copiar lista" + CSV/PDF (relatórios `recebimentos-mensal`, `clientes-ativos-mes`, `pagou-falta-mes`); alertas de incoerência (F1) e cadastro incompleto (F2), só sinalizam; menu na ordem do uso; barra do celular Início · Mês · Clientes · Pagar · Mais.
- **Fase 4 (F5, só leitura, só acréscimo):**
  - `GET /api/v1/reports/recebimentos-mes?competence=AAAA-MM` — `reports.read` + `receivables.read`;
  - `GET /api/v1/reports/clientes-ativos?competence=AAAA-MM` — `reports.read` + `clients.read`;
  - `GET /api/v1/reports/pagou-falta?competence=AAAA-MM` — `reports.read` + `receivables.read`.
  Mesmos números e mesmo texto da tela. Documentados na OpenAPI (`docs/api/openapi.json`) e em `docs/API.md` §3.10.1. Nenhum contrato existente mudou.

---

## 4. Números que mudam de propósito

Comparar antes/depois do deploy **depois** de corrigir as pendências de dados do relato §5 (seção 5 do plano), senão a diferença mistura as duas coisas.

| Onde | Antes | Depois |
|---|---|---|
| "Recebido" em `/cobrancas` | Somava `paidTotal` das linhas e descartava a parte paga dentro do mês de cobrança quitada depois | Aplicações de pagamento, inclusive parciais, com ponte |
| A receber / Atrasado / Vencidos | Incluíam cobranças renegociadas | Renegociadas fora (as parcelas do acordo é que contam) |
| Receita extra / avulsas | Misturadas ao recebido em algumas telas | Sempre em "Outros recebimentos" |
| % da folha | Rascunho entrava; desconto com sinal errado em Projeções | Só aprovada/paga, desconto negativo |
| Projeção de caixa | Duas contas diferentes (Caixa × Fluxo) | Uma só, vencidas antigas em linha própria |
| Despesas vencidas | Só do mês; valor cheio | Todas as competências; **saldo** (parcial descontado); compra já numa fatura de cartão fica fora |
| Rotina → pagamentos vencidos (tela e `GET /routine/daily`) | Até 25 itens, valor cheio, só com vencimento | Todas as vencidas pela função única (fase 4) |
| "Gerar cobranças" | Criava para Perdido/Inativo/Prospecção com contrato ativo | Só status de receita na competência |

---

## 5. Migrations a aplicar depois (todas aditivas)

Aplicadas pelo `prisma migrate deploy` do build da Vercel (ver seção 6). Fases 2, 3 e 4 **não têm migration**.

| Migration | SQL resumido |
|---|---|
| `20261215100000_despesa_pagamento_fornecedor` (M1) | `ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "paidAt" TIMESTAMPTZ(3)`, `"paidAmount" DECIMAL(14,2)`, `"supplier" TEXT` (todas NULL, sem default); `CREATE INDEX IF NOT EXISTS "Transaction_type_status_dueDate_idx"` |
| `20261215110000_folha_reajuste_vinculo` (M2) | `CREATE TABLE IF NOT EXISTS "EmployeeSalaryHistory"` (RLS ligado, zero policies; FK para `Employee` com `ON DELETE RESTRICT`) + 2 índices; `ALTER TABLE "Transaction" ADD COLUMN IF NOT EXISTS "payrollId" TEXT` (sem FK) + índice; `ALTER TABLE "PayrollItem" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMPTZ(3)` |

**Backfill opcional** (não roda no deploy; só com `--dry-run` revisado e ok do Israel):
- **B1** — histórico de salário inicial: `scripts/backfill-salario-inicial.ts` (simulação por padrão; `--aplicar` passa pela guarda de ambiente). Só insere para colaborador sem nenhuma linha no histórico.
- **B2** (`Transaction.payrollId` das folhas antigas) e **B3** (`paidAt` das despesas de folha pagas) estão descritos no plano §8.2, mas **não há script** nesta branch. Sem eles, despesas pagas antigas aparecem como "data de pagamento não informada" (só sinalização).

---

## 6. Riscos e pontos de atenção

- **Trava do build da Vercel** (`scripts/vercel-build.mjs`, `planoDeBuild`): qualquer build na Vercel de ref `reestruturacao-*` é **recusado**, a menos que `B2C_PERMITIR_BUILD_REESTRUTURACAO=sim`. Depois do merge na `main` o ref deixa de casar e o build volta ao normal — ou seja, **o merge na `main` dispara o build de produção normalmente**. Decidir no merge se a trava fica (inofensiva) ou sai. Para preview, definir a variável **só no ambiente Preview** com `POSTGRES_*` apontando para o banco de **desenvolvimento**.
- **O build da Vercel roda `prisma migrate deploy` e `prisma/bootstrap.ts`** antes do `next build`: as migrations M1 e M2 são aplicadas no banco de produção **durante o build**. Um build que falhe depois disso deixa a migration aplicada (inofensivo, por ser aditiva). Publicação só de código: `B2C_SKIP_DB_STEPS=<última migration já em produção>` (o script recusa se houver migration nova).
- **API:** só acréscimos, mas os **valores** de campos existentes mudam onde a correção mexeu (tabela da seção 4), inclusive `GET /routine/daily` (pagamentos vencidos). Avisar o Gestor Empresarial.
- **Prévia do agente `expenses.pay`:** a proposta agora guarda a data da prévia; se for confirmada noutro dia, paga com a data da prévia (mesmo comportamento de `payments.register`).
- **MRR → TCV pela célula** agora é recusado para cliente MRR; quem usava esse atalho precisa abrir a ficha.
- **Hidratação e layout (fase 4)** foram corrigidos por análise de código; conferir no navegador (375px, 1280px, `/configuracoes` com ADMIN) no preview.
- **Artefatos gerados nesta sessão:** `docs/api/openapi.json` recebeu os 3 caminhos novos em formato compacto (o conteúdo é o que a fonte gera; o teste passa). Rodar `npm run openapi:export` reformata o arquivo. `npm run n8n:build` **não pôde ser executado** nesta sessão: o pacote de conhecimento (`integrations/n8n/knowledge/b2c-finance-knowledge.json`) está desatualizado em relação a `docs/API.md` e o teste `tests/integracao-n8n.test.ts` ("o pacote versionado é exatamente o que o gerador produz") falha até rodar `npm run n8n:build`.
- **Ferramentas do agente para as listas F5** (padrão claro em `integrations/n8n/schemas/agent-tools.json`): ficaram de fora porque exigem `npm run n8n:build` e a atualização das contagens fixas (11 ferramentas) em `tests/integracao-n8n.test.ts`. Proposta: `listar_recebimentos_do_mes` (`/reports/recebimentos-mes`), `listar_clientes_ativos_do_mes` (`/reports/clientes-ativos`), `listar_quem_pagou_e_quem_falta` (`/reports/pagou-falta`), todas `GET`, `scope: reports.read`, parâmetro `competence`.

---

## 7. Para decisão do Israel

Do plano §12 (resumo): qual "Recebido" é o oficial (caixa × competência); origem do "esperado"; quem corrige as pendências de dados do relato §5 e quando; o que fazer com os candidatos do grupo Avançado; Prospecção com pagamento (só alertar × ativar sozinho); "Gerar cobranças" para meses passados; convenção da folha (competência = mês trabalhado); reabrir a folha de novembro (comissão da Bianca) e corrigir a data da de dezembro; **folha na API (F6/F7 — não implementado)**; Pix como padrão na API; "Limpar o sistema" bloqueado em produção para sempre; filtro do mês em Contas a Pagar; fornecedor texto × cadastro; troca da senha possivelmente vazada; arquivar a cópia antiga na Vercel; fila COP → Finance (434 eventos); desligamento do Caio em 05/01/2027 × deploy da folha; rodar os backfills; aprovar o deploy.

---

## 8. Checklist de deploy (só com aprovação explícita do Israel)

1. [ ] Aprovação explícita do Israel para **este** deploy.
2. [ ] **Backup** do banco de produção: snapshot/PITR do Supabase confirmado **e** `pg_dump -Fc` guardado fora da Vercel (data, hora e tamanho anotados). Feito pelo Israel ou com autorização dele.
3. [ ] **Contagem de linhas por tabela antes** (no mínimo `Client`, `Billing`, `Payment`, `PaymentApplication`, `Income`, `ExtraRevenue`, `Transaction`, `Payroll`, `PayrollItem`, `Employee`, `Contract`, `AuditLog`, `ClientStatusHistory`, `FeatureFlag`), salva em arquivo.
4. [ ] `npm run openapi:export` e `npm run n8n:build`; `npx tsc --noEmit`, `npm run lint` e `npx vitest run` verdes.
5. [ ] **Preview com banco de dev:** `B2C_PERMITIR_BUILD_REESTRUTURACAO=sim` só no ambiente Preview, `POSTGRES_*` do Preview apontando para o banco de desenvolvimento. Conferir telas (Início, `/cobrancas`, `/despesas`, `/folha`, `/caixa`, `/rotina`, `/configuracoes`), celular (375px) e desktop (1280px), sem erro de hidratação no console.
6. [ ] Revisar a SQL de M1 e M2 (teste F11 verde) e conferir que `prisma/bootstrap.ts` continua só criando.
7. [ ] Decidir a trava de `scripts/vercel-build.mjs` no merge; lembrar que o build de produção roda `prisma migrate deploy`.
8. [ ] Merge na `main` → build de produção (aplica M1 e M2).
9. [ ] **Contagem de linhas por tabela depois:** iguais às de antes (só `EmployeeSalaryHistory` pode ter linhas a mais, e só se B1 rodar). Qualquer diferença: parar e reverter o código (as colunas novas ficam; não há migration de volta).
10. [ ] Flags anotadas (seção 2) e deploy anterior identificado na Vercel para voltar, se preciso.
11. [ ] Backfills (B1; B2/B3 quando existirem) só depois, com `--dry-run` revisado e ok do Israel.
12. [ ] Avisar o Gestor Empresarial sobre os endpoints novos e os valores que mudaram (seção 4).
13. [ ] **`B2C_DEMO_ACESSO` NÃO existe em produção** (Vercel → Settings → Environment Variables, ambiente Production, e nenhum `.env` de produção). Mesmo com as travas da seção 9, a variável nunca pode ser criada lá. No Preview, só se o banco for fictício e local.

---

## 9. Tour de novidades e acesso demo

**Tour "O que mudou"** (`src/components/tour-novidades.tsx`, lógica pura em `src/lib/tour-novidades.ts`, testes em `tests/tour-novidades.test.ts`):
- 8 passos: menu novo (barra inferior no celular), Início com números clicáveis, baixa em um passo + "Remover do mês", listas com Copiar/CSV/PDF, Contas a Pagar, Folha editável, módulos ocultos/Avançado (religar em Configurações → Módulos), proteções (nada é apagado; "Limpar o sistema" bloqueado).
- Destaca o item de menu pela âncora `data-tour` (`menu`, `area-<chave>`, `sistema` no desktop; `menu-mobile`, `mobile-<chave>`, `mobile-mais` no celular). Sem âncora visível, o passo vira cartão centralizado. Não troca de página.
- Abre sozinho no primeiro acesso de cada usuário; "já vi" em `localStorage`, chave `b2c-tour-reestruturacao-2026-12:<userId>` (sem migration). Pular, Anterior, Próximo/Concluir, indicador `3/8`, Esc fecha, setas navegam, `role="dialog"` com foco preso no cartão. Em 375px o cartão fica fixo embaixo, acima da barra inferior, com rolagem interna.
- **Reabrir:** ícone ✨ "Ver novidades" ao lado do avatar (desktop) ou "Ver novidades" no rodapé do "Mais" (celular).
- `UserLike` ganhou `id` opcional (preenchido no `layout.tsx`).

**Acesso demo** (`src/lib/auth/demo-access.ts`, rota `src/app/demo/route.ts`, testes em `tests/demo-access.test.ts`):
- Para um preview com banco **fictício**: botão "Entrar como demonstração" no `/login` (POST `/demo`; GET `/demo` também funciona) cria a sessão do **primeiro ADMIN ativo** (`createdAt` mais antigo) pelo mesmo cookie assinado do login, válida por 1 dia. Faixa "Ambiente de demonstração — dados fictícios" no topo de todas as telas.
- Ligado **só se todas** forem verdadeiras: `B2C_DEMO_ACESSO=sim`; host de `POSTGRES_PRISMA_URL` é `127.0.0.1` ou `localhost`; `APP_ENV≠production`; `VERCEL_ENV≠production`; `VERCEL_GIT_COMMIT_REF≠main`; e não (`NODE_ENV=production` + `VERCEL` definido + `VERCEL_ENV≠preview`). `next start` local (NODE_ENV=production sem Vercel) passa.
- A decisão é só do servidor (função pura única, lida a cada requisição). Desligado → `/demo` responde **403** sem tocar no banco; sem ADMIN ativo → 503.
- Middleware: `/demo` liberado sem sessão, com o mesmo limite por IP do login. CSP: só `frame-ancestors 'self'` (sem `form-action`), nada a mudar — o POST é para a mesma origem.
- **Ligar (local):** no `.env.local`, `B2C_DEMO_ACESSO=sim` com `POSTGRES_PRISMA_URL` apontando para `127.0.0.1:55432`; reiniciar o `next dev`/`next start`. **Nunca em produção** (checklist, item 13).

## 10. Refino visual (dez/2026)

Passe único de design system — **só apresentação** (nenhuma regra de negócio, cálculo, API, action, serviço, schema ou texto de dado mudou). Âncoras `data-tour`, ids, `name`s, roles/aria e itens de menu preservados.

**Tipografia**
- Fonte da interface: **Geist Sans** (pacote npm `geist`, carregada por `next/font/local` a partir de `node_modules` — auto-hospedada, compatível com a CSP `font-src 'self'`; o build não depende mais do Google Fonts). Variáveis `--font-sans`/`--font-mono` mantidas.
- Valores em R$ saem da JetBrains Mono e passam para a **sans com `tabular-nums`** (`.stat-number`, `.num`, e toda `td`/`th` e campo numérico) — colunas continuam alinhadas, sem cara de terminal. **Geist Mono** só para códigos, IDs e atalhos (`code`, `kbd`).
- Escala única (`globals.css` + `tailwind.config.ts`): `.t-page` 24/32, `.t-section` 16/24, `.t-label` 13/18, `.t-overline` 11/16, `.t-caption` 12/16, `.t-kpi` 26–28; tokens Tailwind novos `text-micro`, `text-label`, `text-kpi`.
- Rótulos em CAIXA ALTA com tracking 0,12–0,18em suavizados para 0,04em; rótulos de card de KPI em sentence case.
- `cn()` (tailwind-merge) agora conhece a escala e os raios próprios — antes `text-caption` + `text-muted-foreground` descartava o tamanho em silêncio.

**Navegação**
- Desktop (lg+): **sidebar lateral fixa** (`components/app-sidebar.tsx`, 248px) — logo, busca ⌘K, espaços com ícone, item ativo com fundo de marca suave + barra de marca, páginas do espaço ativo aninhadas (preservando `?mes=`), "Avançado" recolhido, Sistema separado, rodapé com tema, usuário, novidades e sair. Fim do menu horizontal que cortava "Avançado" em 1440px. Mesmas permissões, módulos ocultos e âncoras (`menu`, `area-<chave>`, `sistema`).
- Barra superior do desktop vira **barra de contexto**: espaço › página à esquerda; escopo, mês e notificações à direita.
- Celular: barra inferior com pílula suave no item ativo; gaveta "Mais" com item ativo discreto e títulos de grupo leves; tema saiu do cabeçalho abaixo de 640px (continua na gaveta).

**Componentes**
- `PageHeader`: título + descrição à esquerda, ações à direita alinhadas pelo topo e quebrando em ordem; empilha no celular. Em /cobrancas: "Adicionar inadimplência anterior" virou ação terciária (ghost), "Iniciar fechamento" secundária, "Incluir cliente no mês" segue primária.
- Botões: raio de controle 8px, alturas 36 (default) / 32 (sm) / 40 (lg), mínimo de 40px de toque no celular, anel de foco de marca.
- Input/Select/Textarea: mesma família (36px, raio 8px, foco = borda de marca + halo, disabled com fundo `muted`); traço de controle levemente mais claro, ainda ≥ 3:1.
- Card/MetricCard: raio 12px, borda sutil, sombra mínima, padding uniforme; hierarquia rótulo → valor grande → meta; ícones de ajuda em meio-tom até o hover. Correção: `CardContent` não zera mais o padding superior de quem passa `p-*`.
- Tabelas: cabeçalho discreto (12px, sem caixa alta), linhas de ~44px, hover suave, divisórias leves, rolagem horizontal contida.
- Chips/filtros (`.chip`, `.chip-count`) e controle segmentado (`.segmented`, `.segmented-item`, usado em `Tabs`, abas de Contas a Pagar e período do gráfico). Pílulas de status de /cobrancas migradas para tokens semânticos (42 cores cruas a menos; linha de base de tokens baixou de 186 para 143).
- Estados vazios, `EstadoDaTela`, skeleton (brilho suave no lugar do pulso, nas medidas reais) e badges (`-ink` sobre `-soft`) padronizados.

**Paleta**
- Identidade azul #216FD3 mantida. Papel levemente frio e mais neutro (#F5F7FA), cards brancos, bordas mais sutis, hover neutro (não azul); raios contidos (controle 8 · card 12 · modal 16). Tema escuro com bordas e superfícies de hover ajustadas.

**Conferido** em 390, 1024 e 1440px (claro e escuro) nas telas /login, /dashboard, /cobrancas, /clientes, /despesas, /folha, /caixa, /relatorios e /configuracoes — sem rolagem horizontal da página.
