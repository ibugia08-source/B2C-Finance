# Solicitação inicial de assinatura — correção e recuperação (23/10/2026)

Estado: implementado e testado **só localmente** (PostgreSQL de testes descartável, Clicksign SIMULADA). Nada foi publicado, migrado ou enviado à Clicksign real.

## 1. Causa e evidência

- **Homologação, 23/10/2026, 13:20Z (só leitura):**
  - envelope `e8dbefb5-…` está `running`, e o Finance o registra como `SENT/DONE`;
  - `notifiedAt` é nulo;
  - há um registro `INITIAL_INVITE/ACTIVATION/UNVERIFIED`;
  - não existe tarefa `clicksign_notify`.
- **O que chegou:** na caixa `ibugia08@gmail.com` só apareceu o aviso “Documento perto da data limite”. Isso não é a solicitação inicial.
- **Código publicado (`5d97049`):**
  - no modo não verificado, `runActivate` concluía em `DONE` e gravava o marcador **sem chamar o provedor**;
  - `runNotify` pulava o pedido se existisse **qualquer** `INITIAL_INVITE`, inclusive esse marcador.
  - Por isso, só trocar a variável não recupera o envelope.
- **Documentação oficial (consulta de 23/10/2026):**
  - o guia lista “6. Ativar Envelope” e “7. Enviar Notificação” como passos distintos, e nenhuma página diz que ativar envia a solicitação;
  - `POST /envelopes/{id}/notifications` responde 200 com `data.attributes.summary: [{signer_id, notified}]`;
  - existe também `POST /envelopes/{id}/signers/{signer_id}/notifications`;
  - limite: 1 notificação por minuto por endpoint;
  - nenhuma página promete confirmação de entrega.
- **Limite do diagnóstico:** isso prova a ausência do pedido pelo caminho do Finance. Não prova a ausência de qualquer envio da plataforma nem um problema de entrega do Gmail.

## 2. Correção

| Frente | Antes | Agora |
|---|---|---|
| Ativação no modo não verificado | `DONE` + marcador `ACTIVATION/UNVERIFIED` | `INVITE_PENDING`, **sem** registro de convite: ativado ≠ solicitado |
| Situações na tela | “não verificado” | ativado/pendente, só marcador (“NÃO é prova de solicitação”), na fila, aceito (sem prova de entrega), parcial, incerto, recusado |
| `runNotify` | pulava qualquer `INITIAL_INVITE` | aceito → nada a fazer; incerto ou recusado → para (conciliação); marcador → segue **só** com a recuperação humana gravada na tarefa e presa a esse marcador |
| Resposta do provedor | 2xx = enviado | aceito só com `notified: true` explícito para **cada** signatário; ilegível, sem resumo, signatário faltando ou estranho → INCERTO (conciliação, sem repetir); recusa parcial → guarda os aceitos e a nova tentativa pede **só** para os que faltam, pelo endpoint por signatário |
| Marcador antigo | — | vira o registro do pedido real (mesmo id, sem violar o índice único); o antes fica na auditoria (`AuditLog`, campo a campo). Nada é apagado |
| HTTP 503 (ou status não previsto) no POST de notificação, geral ou por signatário | `UNAVAILABLE` → nova tentativa automática | INCERTO → conciliação, sem repetição: a documentação lista o 503 sem garantir que o pedido não foi processado. Os aceitos ficam no checkpoint. Só a recusa explícita (400/401/403/404/422/429) volta para a fila. GETs e outros passos não mudam (revisão de 23/10/2026) |
| Lembrete | podia ser usado sem convite inicial | recusado enquanto o convite inicial não foi aceito |
| “Encerrar sem reenviar” | criava outro `INITIAL_INVITE` (quebraria o índice) e sugeria “Enviar lembrete” | converte o marcador em INCERTO, com auditoria; orienta conferir no painel e conciliar, sem reenvio por outra ação (caixa vazia não prova que nada saiu) |

- **Concorrência:** a solicitação é **uma** operação lógica por envelope: tarefa única `cs_notify:<envelope>` e `ContractProviderOperation` única.
  - Duplo clique: o pedido trava o dossiê e revalida.
  - Workers concorrentes: protegidos pelo lease da tarefa.
  - Queda depois do POST: a operação fica `UNKNOWN` ou `IN_FLIGHT`, e o resultado é conciliação, sem repetição cega.
- **Sem migração:** a estrutura existente comporta a correção (`step` é texto, `input` da tarefa, `checkpoint` da operação, auditoria).

## 3. Recuperação explícita (só sandbox) — `lib/clicksign/invite-recovery.ts`

Na tela (aba Assinatura): **“Pedir solicitação inicial…”**. Exige:
- uma pessoa com a permissão “Autorizar envio para assinatura”;
- uma nota com o que foi conferido;
- a marcação do consentimento.

**Antes de gravar, fora da transação.** Qualquer incerteza e nada é gravado:
- sandbox, e a conta/ambiente da conexão são os do envio;
- autorização original, aprovação vigente, versão, PDF, plano e signatários (`checkAuthorization`);
- os dois destinatários são endereços de teste autorizados;
- C47 ligado;
- envelope `SENT`, ativado, sem `notifiedAt`, sem assinatura ou recusa;
- histórico **sem** convite aceito ou incerto, **sem** lembrete aceito ou incerto, **sem** tarefa ou operação de notificação, e ativação conciliada;
- na Clicksign: envelope `running` e cada signatário cadastrado uma vez, com o ID gravado.

**Dentro da transação:**
- trava do dossiê e, **depois**, revalidação numa consulta;
- enfileira a tarefa com a autorização (quem, quando, marcador, signatários, nota, conferência);
- audita.

**Depois:** a fila executa o pedido. `notifiedAt` nulo ou caixa vazia **não** provam ausência de envio, e por isso qualquer indício de pedido anterior bloqueia.

## 4. Testes (locais)

- `tests/contratos-clicksign-convite.test.ts`: 20 cenários.
  - Resposta documentada: aceito, parcial, ilegível, sem resumo, signatário faltando, estranho ou duplicado, `errors` em 2xx.
  - Modo não verificado sem registro; lembrete recusado.
  - Recuperação do marcador: um POST, mesmo id, auditoria, preservação de envelope, documento, signatários, requisitos, prazo, plano e aprovação.
  - Pendente sem marcador; já aceito, incerto ou lembrete prévio bloqueiam.
  - Permissão, origem, consentimento, nota e tela desatualizada.
  - C47 desligado antes e depois; aprovação revogada antes e depois; conferência no provedor (status, listagem inconclusiva, timeout, duplicado).
  - Duplo clique; workers concorrentes; timeout depois do POST; queda depois do POST e antes do commit; `IN_FLIGHT` órfão.
  - Resposta ilegível ou incompleta; recusa parcial com retomada por signatário; modo `notify` automático e marcador sem recuperação no modo `notify`.
  - 503 com o efeito aplicado ANTES, no pedido geral e no individual: INCERTO; `tick` e retomada não repetem; aceito anterior preservado; mensagem de encerramento sem lembrete. 503 sem efeito também fica incerto; 429 continua com nova tentativa.
- `tests/clicksign-painel-convite.test.ts`: renderização do quadro (marcador, bloqueios, sem permissão, incerto, parcial, aceito).
- O simulador responde no formato documentado; **não** reproduz a entrega real nem outras regras da Clicksign.

## 5. Configuração proposta para a homologação (NÃO alterada)

- Manter `CLICKSIGN_INITIAL_INVITE` **vazio** (não verificado) até observar, num envelope novo de teste, se ativar sem notificar gera e-mail de solicitação.
- O fluxo novo deixa o envelope em `INVITE_PENDING` e a pessoa pede a solicitação uma vez.
- Se o teste mostrar que a ativação **não** envia, propor `CLICKSIGN_INITIAL_INVITE=notify`, só no projeto Vercel da homologação.
- Produção continua bloqueada (`productionBlockers`).

## 6. Publicação e recuperação do envelope `B2C-S1CYG6FO7C` (exigem autorização própria)

1. Revisão do diff. Build `build:ci` com código 0 em cópia isolada no disco interno. Suíte pertinente.
2. Commit local e exportação limpa (sem push), conferência do destino (`njhgeytzbobirubzpaaa`, `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`).
   - **Sem migração:** `B2C_SKIP_DB_STEPS` continua `20261022090000_contract_signer_correction`.
3. Snapshot de leitura antes: v5, aprovação `cmvix336…`, autorização `cmvjlzci…`, envelope e documento externos, os dois signatários e os 4 requisitos, nome corrigido e consentimento, marcador `INITIAL_INVITE`, tarefas, operações e avisos.
4. Publicar só o código e fazer os smoke tests. Snapshot depois: tudo do passo 3 inalterado.
   - O envelope continua `DONE` com o marcador; a tela passa a mostrar “só marcador — NÃO é prova de solicitação”.
5. **Recuperação, por uma pessoa, em janela autorizada:**
   1. conferir as duas caixas de teste e o painel da Clicksign;
   2. registrar a nota e “Pedir solicitação inicial”;
   3. o Finance confere tudo do §3 e faz **um** POST.
   - Com resultado incerto, nada é repetido: conciliar no painel.
6. **Conferir:**
   - registro “aceito pelo provedor (sem prova de entrega)”, mesmo id do marcador, auditoria do antes;
   - `notifiedAt` gravado; nenhum envelope ou documento novo;
   - as duas caixas de teste, com observação humana registrada na linha do convite.
