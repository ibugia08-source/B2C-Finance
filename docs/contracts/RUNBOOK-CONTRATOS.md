# Runbook — contratos (implantação, backup, reversão, incidentes, conciliação, rotação)

Versão de 17/10/2026 (Etapas 9A e 9B.1). Vale para **homologação** e, depois do aceite, **produção**. Nenhum passo deste runbook foi executado em banco compartilhado ou de produção nesta etapa.

Princípios:
- **Nada de rollback de banco que apague contrato, assinatura, conciliação ou pagamento.** O schema só avança (migrações aditivas). Erro de dado se corrige para frente, com trilha.
- Reverter **aplicação** (código) é possível e seguro: as migrações das Etapas 1–9A são aditivas e o código anterior convive com elas (§3).
- Restaurar backup é **último recurso**, por decisão registrada. Perde tudo o que entrou depois do backup, incluindo callbacks de assinatura e pagamentos. Nunca é "desfazer uma migração".

---

## 1. Implantação deliberada

O build atual da Vercel (`npm run build` → `scripts/vercel-build.mjs`) roda, nesta ordem:
1. `prisma generate`;
2. `prisma migrate deploy` **no banco configurado**;
3. bootstrap;
4. `next build`.

Com `B2C_SKIP_DB_STEPS=<nome da última migração>`, pula os passos de banco. A trava recusa qualquer valor que não seja exatamente a migração mais nova.

Procedimento proposto (separa "mudar o banco" de "publicar código"):

1. **Janela e responsáveis.** Quem aplica, quem confere, quem decide uma reversão. Avise os usuários.
2. **Congelar automações.**
   - `scripts/contratos-automacao-flag.ts --off` (em produção, por procedimento próprio, nunca pelo script local);
   - desativar os agendamentos do n8n;
   - callbacks continuam entrando (§4).
3. **Backup** (§2) e **conferência do backup** (`pg_restore --list` sem erro, tamanho plausível).
4. **Ensaio na cópia** (§2.3). As migrações precisam aplicar sem erro numa cópia restaurada do banco de destino. `npm run db:ensaio` só cobre os bancos sintéticos locais (do zero e com legado representativo).
5. **Aplicar migrações deliberadamente**, de uma máquina de operação, com a URL **não pooled** do destino só naquela sessão.
   - **Homologação:** use `scripts/homologacao-implantar-banco.ts` ([GUIA-HOMOLOGACAO.md](GUIA-HOMOLOGACAO.md) §4.5). Ele exige o projeto digitado, o pré-voo base sem falhas e backup quando o banco já tem migrações. Ele aplica só `migrate deploy`, confere o diff vazio e roda o bootstrap create-only.
   - **Produção:** comandos abaixo, por procedimento próprio. Os scripts do repositório recusam produção.
   - Em nenhum destino: `db push`, `migrate dev` ou `migrate reset`. Só rodam em banco local descartável autorizado (`B2C_DISPOSABLE_DATABASES`).
   ```
   npx prisma migrate status   # conferir quais faltam (lista esperada)
   npx prisma migrate deploy   # aplica só as pendentes, em ordem
   npx prisma migrate diff --from-url "$POSTGRES_URL_NON_POOLING" --to-schema-datamodel prisma/schema.prisma --script
   ```
   O resultado esperado é `-- This is an empty migration.`
6. **Publicar o código** com `B2C_SKIP_DB_STEPS=<última migração>` para que o build não toque o banco de novo. Conferir o deploy.
   - Com o pulo, o build **não roda o bootstrap**. O administrador inicial de um banco novo é criado no passo 5 (create-only: nunca altera usuário existente).
7. **Smoke tests:**
   - login;
   - Contratos, Dashboard, Caixa, Recebimentos e Relatórios abrem;
   - `GET /api/v1/health`: o campo `environment` precisa ser o esperado (`staging` na homologação);
   - Integrações → Google, Clicksign e Atividades sem erro.
8. **Religar as automações** (flag + agendamentos do n8n) só depois do smoke.
9. **Registrar** a migração aplicada, o hash do backup, o deploy e os responsáveis.

Migrações deste ciclo, em ordem: as 11 do módulo de contratos, de `20261015120000_contract_case_dossier` a `20261022090000_contract_signer_correction` (a última é aditiva: correção autorizada de cadastro de signatário — [CORRECAO-CADASTRO-SIGNATARIO.md](CORRECAO-CADASTRO-SIGNATARIO.md) §5; aplicada na homologação em 23/10/2026 com `--sem-bootstrap`, backup conferido antes). A correção da solicitação inicial ([CONVITE-INICIAL.md](CONVITE-INICIAL.md)) não tem migração. Detalhes e riscos em [ETAPA-9A-PREPARACAO.md](ETAPA-9A-PREPARACAO.md) §5.

## 2. Backup e restauração

### 2.1 Banco
- **Antes de qualquer migração:**
  ```
  pg_dump --format=custom --no-owner --no-privileges --file "b2c-<ambiente>-<AAAAMMDD-HHMM>.dump" "$POSTGRES_URL_NON_POOLING"
  pg_restore --list "b2c-<…>.dump" > /dev/null
  shasum -a 256 "b2c-<…>.dump"
  ```
- Guarde o arquivo **cifrado**, fora do repositório e fora do Drive de contratos, com retenção definida pelo responsável.
- Se o plano do Supabase tiver PITR, registre também o instante.
- O dump contém dados pessoais: o acesso é só de quem opera.

### 2.2 Arquivos (storage privado)
- O bucket privado (`B2C_STORAGE_BUCKET`) guarda DOCX/PDF gerados, PDFs assinados, pacotes de evidência e logs de eventos.
- Faça cópia periódica para destino privado, com a ferramenta S3-compatível do Supabase. **Cópias assinadas nunca entram em limpeza de temporários.**
- O Drive é arquivo **secundário**: o arquivo privado é a fonte do hash.

### 2.3 Ensaio em cópia
1. Restaure o dump num banco **local descartável**: `createdb b2c_ensaio_copia`, depois `pg_restore --no-owner -d b2c_ensaio_copia …`. Nunca restaure num banco compartilhado.
2. Aplique `npx prisma migrate deploy` contra essa cópia. Confira o diff vazio e os números das telas principais.
3. Apague a cópia ao terminar (dados pessoais).

### 2.4 Restauração (desastre)
Só com decisão registrada do responsável. Depois de restaurar:
- reconcilie com o Clicksign (envelopes concluídos depois do backup: o webhook pode ser reenviado pelo painel ou a coleta refeita);
- reconcilie com o Drive (arquivos com `appProperties.b2cRef`);
- reconcilie com o financeiro (pagamentos registrados depois do backup precisam ser relançados com evidência).

## 3. Reversão da aplicação

- **Código:** pela Vercel, promover o deploy anterior ("Instant Rollback"). As migrações continuam aplicadas, e o código anterior é compatível:
  - **colunas novas** têm padrão (`isTest=false`, `contractObligationKey=NULL`);
  - **tabelas novas** são ignoradas pelo código antigo;
  - **gatilhos novos** só agem em cobranças com obrigação contratual, que o código antigo não cria.
- **Banco:** **não há "down migration".** Para desligar uma funcionalidade nova, use flag ou permissão, não drop.
  - Nunca dropar `ContractSignatureEnvelope`, `ContractSendAuthorization`, `ContractFinancialReconciliation`, `ContractArtifact`, `Billing`, `Payment`.
  - Erro de dado corrige-se para frente, com auditoria.
- **Workflows n8n:** desativar o workflow. O que já está na fila fica no banco do Finance, e as tarefas com lease vencido são recuperadas pela Agenda quando religar.

## 4. Desligamento de emergência (C47)

1. **Desligar a automação.** `contract_automation=false` no workspace:
   - **o que para:** a agenda não cria tarefas novas e o Finance recusa novos envios para assinatura (`authorizeSend` → 423);
   - **o que continua:** webhooks do Clicksign e do worker, processamento de eventos, coleta de arquivos, conciliação e histórico.
2. **Desativar os agendamentos do n8n** (01, 02, 03). Não apague workflows.
3. **Envelope já enviado** continua no Clicksign. Cancelar é decisão própria (aba Assinatura, permissão `contratos.cancelar_assinatura`).
4. **Religar** na ordem inversa, depois da causa resolvida.

## 5. Incidentes — sintoma → ação

| Sintoma | Onde aparece | Ação |
|---|---|---|
| Alertas de edição de versão já substituída ou Forms após reconexão | Central de Contratos | A agenda encerra a IA obsoleta com auditoria, sem repetir edição. A falha Forms só sai da atenção após outra janela concluída cobrir o intervalo; reconectar isoladamente não basta. Ver [ALERTAS-E-NAVEGACAO.md](ALERTAS-E-NAVEGACAO.md). Não reenviar convites nem aumentar orçamento para limpar alertas |
| Tarefa em `NEEDS_RECONCILIATION` | Contratos → fila de atenção; envelope "Passos parados" | **Não repetir às cegas.** Clicksign: "Verificar no Clicksign" (só adota envelope compatível). Drive: "Verificar e retomar". "Não ocorreu" só depois de conferir no provedor |
| Lease vencido / worker n8n caiu | Tarefa `LEASED` antiga | A Agenda recupera no próximo tick (operação em voo vira conciliação). Não editar estado à mão |
| 401/403 do Finance no n8n | Execução com erro; alerta `HTTP_401/403` | Conferir a conta de serviço (expirada, revogada, escopo). Recriar e trocar a credencial (§7). **Não ampliar escopos** |
| `AMBIENTE_INCORRETO` | Alerta do n8n | O workflow de homologação falou com outro ambiente. **Parar** e conferir o host no nó Configuração e a variável `APP_ENV` do Finance |
| 409 / `stale_version` | Execução n8n | Versão substituída ou lease reassumido: esperado; nada a fazer |
| OpenAI: orçamento do dossiê esgotado | Chat/agentes recusam com motivo | Decisão humana: aumentar `CONTRACT_AI_BUDGET_USD_PER_CASE` ou seguir sem IA. Nunca contornar no n8n |
| OpenAI: `incomplete`/recusa/JSON inválido | Execução do agente; tarefa `NEEDS_ATTENTION` | Nada é aprovado. Repetir manualmente só depois de entender a causa |
| Worker sem resposta | PDF não chega; tarefa de coleta em espera | Conferir saúde e fontes do worker. A coleta por fila retoma. Nunca gerar PDF "à mão" fora do worker |
| Webhook Clicksign 401 | Painel do Clicksign com falhas | Segredo HMAC divergente: recadastrar o segredo em Integrações → Clicksign. Eventos perdidos: reenviar pelo painel (dedupe garante efeito único) |
| Envelope "requer atenção" depois de close | Aba Assinatura | Fechamento sem todas as assinaturas: conferir no painel. **Não marcar como assinado à mão** |
| Arquivo assinado com pendência | Aba Assinatura → Arquivos | "Baixar de novo" / "Arquivar no Drive agora". Falha no Drive não desfaz a assinatura |
| Conciliação financeira 409 | Aba Financeiro | O financeiro mudou desde a prévia: recarregar e conferir de novo |
| "Conectar conta Google" não sai da tela, sem mensagem | Integrações → Google; console do navegador: `violates … "form-action 'self'"` | A CSP do `vercel.json` precisa permitir `https://accounts.google.com` em `form-action` (o redirecionamento depois do POST é verificado pelo navegador). Corrigido em 20/10/2026; a tela agora mostra o código `CSP_FORM_ACTION` se voltar a acontecer. O seletor de pastas (Picker) carrega scripts do Google e vai exigir ajuste próprio de `script-src`/`frame-src`/`connect-src` |
| "Escolher no Google Drive…" termina em "Falha ao carregar o Google" | Integrações → Google; console: `script-src-elem` bloqueando `accounts.google.com/gsi/client` e `apis.google.com/js/api.js`; depois `frame-src` bloqueando `docs.google.com` | Corrigido em 20/10/2026 na CSP do `vercel.json`. `script-src` recebeu `https://accounts.google.com/gsi/client` e `https://apis.google.com`; `frame-src` recebeu `'self' https://accounts.google.com/gsi/ https://docs.google.com`; `connect-src` recebeu `https://accounts.google.com/gsi/`; `style-src` recebeu `https://accounts.google.com/gsi/style`. Erros do seletor agora trazem código (`SCRIPT_FALHOU`, `PICKER_NAO_ABRIU`…) e o botão nunca fica preso. Nova violação de CSP no console: registrar diretiva e origem e tratar com evidência, nunca liberando curinga |
| Primeira abertura do seletor: "autorização cancelada ou negada" sem ninguém negar | Console: `[GSI_LOGGER]: Failed to open popup window … Maybe blocked by the browser?` | O pedido de token acontecia depois de aguardar a sessão e os scripts; o Chrome só abre janela até ~5 s após o clique (ativação transitória) e o GIS devolvia `popup_failed_to_open`. Corrigido em 20/10/2026: o primeiro clique prepara (sessão + bibliotecas) e o botão vira "Abrir o Google"; esse segundo clique pede o token na hora. Códigos distintos: `POPUP_BLOQUEADO`, `JANELA_FECHADA`, `AUTORIZACAO_RECUSADA`, `AUTORIZACAO_FALHOU`. Não liberar pop-ups em geral nem desativar proteções do navegador |
| Reabrir o seletor depois de Cancelar: modal branco e, após ~30 s, `PICKER_NAO_ABRIU` | A mensagem traz `dialogos=N;conteudo=…` (rótulos fixos, sem token) | A biblioteca do Picker só ESCONDE a instância ao cancelar/escolher; o Finance não chamava `dispose()`. Desde 20/10/2026 toda instância é descartada em qualquer desfecho (cancelar, escolher, erro, prazo, saída da página). Causa do branco ainda não confirmada com token real: se repetir, anotar o diagnóstico da mensagem (`dialogos=1` esperado) e o console, sem aumentar prazos nem revogar a conexão |
| "Sincronizar agora" do Forms incremental diz "Sincronizado", mas a janela fica OPEN com zero páginas e a tarefa em `RETRY_SCHEDULED`/`FORMS_PAGE_ERROR` | Tarefa `forms_sync_page` da janela; horários da operação (adaptador ~14 s); a partir da correção, o código da falha | A página inteira era gravada numa transação só. Medido em 20/10/2026 (READ ONLY, pooler da homologação): ~0,41–0,46 s por consulta; 9 consultas cabem no prazo padrão de 5 s do Prisma e 16 falham com P2028. UMA resposta incremental que abre dossiê exigia ≈14 consultas; o histórico (≈7) passava. P2028 é o mecanismo REPRODUZIDO e consistente com o incidente; a exceção original não foi registrada. Correção (20/10/2026): uma transação por resposta (o contador da janela sobe junto) + transação final cercada, prazo explícito, páginas de 10 respostas e orçamento de execução por clique; P2002 só conta como duplicata se a mesma revisão (responseId + hash) existir íntegra; falhas viram código seguro (`FORMS_DB_TX_TIMEOUT`, `FORMS_DB_P####`, `FORMS_DB_UNIQUE_CONFLICT`, `FORMS_DUPLICATE_INCONSISTENT`). A tela só diz "Sincronizado" com a janela COMPLETED e mostra as revisões já gravadas numa falha parcial. Formulário pausado com janela incremental pendente: a página fecha a janela com `FORM_NOT_ACTIVE` sem gravar (antes gravava como HISTORY). Recuperar: reativar com a MESMA data de corte e "Retomar sincronização pendente" — nunca SQL manual |
| Pesquisa jurídica NOT_VERIFIED; evidência do Planalto em `FETCH_FAILED` | Evidência da pesquisa; desde 21/10/2026 o status diz o motivo (`FETCH_CONNECTION_RESET`, `HTTP_403`, `FETCH_TIMEOUT`…) e a limitação traz o resumo por host | Diagnóstico de 21/10/2026: o Planalto conclui TCP+TLS e derruba a requisição de clientes não-navegador (Node: ECONNRESET 6/6; Chrome: 200). Não contornar (nada de imitar navegador nem usar espelho). A página também é Windows-1252 sem charset: o leitor agora respeita a codificação. Conferir abrindo o link; a citação continua NÃO verificada |
| Guia/PDF oficial em `UNSUPPORTED_TYPE` | Tipo da resposta | Desde 21/10/2026 PDF com texto é lido pelo pdfjs-dist (já no projeto; sem OCR). PDF digitalizado → `PDF_WITHOUT_TEXT`; inválido → `PDF_INVALID`; limites de 3 MB, 150 páginas e 20 s. As chamadas da ferramenta de busca aparecem à parte do custo estimado em tokens |
| Revisão de agente `REJECTED` com `QUOTE_TOO_SHORT` repetido | `failureCodes` da execução; desde 21/10/2026 o `result` da tarefa guarda também o CAMINHO (`findings[i].evidence[j]`) | Os prompts pediam "citação curta" sem dizer o mínimo (8) que o backend exige. v4 (`b2c-contracts-4`) traz a regra na política e no schema; trecho de local menor que o mínimo é citado por inteiro; a correção automática recebe código, caminho e regra. Não baixar o mínimo nem completar citações depois |
| Revisão `STALE`/`CONTEXT_CHANGED` logo após "pedir revisão" | Horários: reserva × atualização do dossiê × despacho do `contract.version_created` | Caso de 21/10/2026: a tela enfileirava sem mover DRAFT → IN_REVIEW; o evento represado fez a transição no meio da reserva (mudança legítima, conferência correta). Agora a tela usa o mesmo `onVersionCreated` (fila + estado na mesma transação) e as consultas do contexto têm ordem explícita |
| Chat lento (minutos) | `details.tempos` da mensagem: `preparacaoMs`, `primeiroDeltaMs`, `emissaoMs`/`deltas`, `persistenciaMs`/`gravacoes` (em segundo plano), `esperaGravacaoMs` (laço esperando o banco), `esperaProvedorMs` (estimativa por subtração), `raciocinioTokens` | Ensaio de 21/10/2026: 159 gravações AGUARDADAS somando 153,9 s em 156,2 s. Desde então a gravação é coalescida (no máximo uma a cada 1,5 s, uma por vez, sem segurar a emissão; registro final antes de COMPLETED). Repetir a medição depois de publicar antes de afirmar ganho; não atribuir a região, pool ou modelo sem esses números |
| n8n alerta `HTTP_500` em "Registrar resultado e próximo estágio" (ai-result); log Vercel com `P2028` (transação não encontrada/encerrada) | ApiActivity/alerta, tarefa ainda `LEASED`, nenhuma execução registrada para a tentativa | Reproduzido em 21/10/2026 com o banco de testes atrás de um proxy de 420 ms por ida: a transação única do registro (incluindo o recálculo do estado do documento da revisão final) passava dos 5 s padrão. Correção: transação só com as escritas atômicas (prazo explícito); estado do documento recalculado depois do commit; resultado GUARDADO na tarefa antes do processamento; ao vencer a reserva, a agenda reprocessa o resultado guardado (até 3 vezes) sem nova chamada ao provedor, depois `AI_RESULT_UNPROCESSED`. Reentrega do MESMO resultado lógico (hash canônico de saída, status, usage, código, responseId e contextHash; sem lease) responde 200 `duplicate`; mesmos ids com conteúdo diferente → 409 `result_conflict` e o primeiro recebido fica. Não editar a tarefa à mão; não reativar o workflow para "tentar de novo" sem conferir se há resultado guardado |
| "Aprovar esta versão" mostra "O banco demorou demais e a aprovação NÃO foi registrada" (`APPROVAL_DB_TIMEOUT`) ou "Não foi possível confirmar o registro" (`APPROVAL_FAILED`); log `[aprovação] registro não concluído (code=…, versionId=…)` | Aba Aprovação do dossiê (aprovação vigente?), log da função pelo `versionId` | Antes de 21/10/2026 a transação passava dos 5 s padrão com a latência da homologação (P2028, tela de erro; reproduzido com proxy local de 420 ms: 27 idas na transação). Agora 16 idas, prazo explícito de 20 s só nesta transação, revalidação completa com o dossiê travado, e a falha aparece na aba sem derrubar a página. `APPROVAL_DB_TIMEOUT` = rollback, nada gravado: a pessoa pode aprovar de novo. `APPROVAL_FAILED` = resultado incerto: atualizar e conferir a aba antes de repetir. Nunca aprovar por SQL nem pela homologação para testar |
| Envelope `running`, Finance `SENT/DONE`, `notifiedAt` nulo, convite “não verificado” e só aviso de prazo na caixa | Aba Assinatura → “Solicitação inicial de assinatura”; avisos; tarefas `clicksign_notify` e operação `cs_notify:<envelope>` | Até 23/10/2026 a ativação no modo não verificado gravava um MARCADOR (`ACTIVATION/UNVERIFIED`, sem chamada) e o passo de notificação o tratava como convite. Agora: ativado ≠ solicitado (`INVITE_PENDING`), só `notified: true` por signatário conta como aceito e nada consta como entregue. Recuperar: “Pedir solicitação inicial…” (só sandbox, pessoa com permissão, nota e consentimento; confere conta, autorização, aprovação, PDF, destinatários, C47, histórico e o envelope `running` na Clicksign). Pedido anterior aceito ou incerto (convite, lembrete, operação) BLOQUEIA: conciliar no painel. Nunca usar lembrete no lugar do convite, nunca SQL manual, nunca apagar o marcador — ver [CONVITE-INICIAL.md](CONVITE-INICIAL.md) |
| Logs Vercel com `Transaction already closed` (10–60 s) em webhook/tick/claim; evento `sign` parado em LEASED até o lease vencer; envelope concluído e arquivos `SYNCED` com rótulo `DRIVE_QUEUED` | Logs por horário (o erro aparece na requisição que DESCONGELOU a instância, não na que abriu a transação); inbox, tarefas `clicksign_process_event`/`clicksign_collect_artifacts`, `lastErrorCode` da operação | Até 24/10/2026 o webhook processava com `setTimeout` depois de responder: na Vercel o trabalho em segundo plano congelava junto com a função. Agora o evento é processado antes da resposta (sem encadear a coleta), a transição é decidida sob trava do envelope e exceções de adaptador gravam `ADAPTER_EXCEPTION:<código seguro>`. O rótulo do arquivamento é derivado do PDF e do ZIP e a agenda corrige rótulos antigos. Não reprocessar à mão, não reenviar arquivos — ver [ROBUSTEZ-EVENTOS-E-ARQUIVO.md](ROBUSTEZ-EVENTOS-E-ARQUIVO.md) |
| "Autorizar envio" mostra "O banco demorou demais e a autorização de envio NÃO foi registrada" (`SEND_AUTH_DB_TIMEOUT`), "Não foi possível confirmar se a autorização de envio foi registrada" (`SEND_AUTH_FAILED`) ou "A autorização de envio FOI registrada, mas não foi possível confirmar os passos no Clicksign" (`SEND_STEPS_UNCERTAIN`); log `[autorização de envio] …` | Aba Assinatura (autorização, envelope e passos), log pelo `caseId`/`envelopeId` | Reproduzido em 22/10/2026 só no banco local com proxy de 420 ms: a transação (18 idas) passava dos 5 s padrão (P2028 em `contractSignatureSigner.createMany`; rollback, nada no provedor). Agora 14 idas, prazo explícito de 20 s só nela, trava do dossiê seguida da revalidação (aprovação vigente da versão e PDF, envelope aberto, C47). `SEND_AUTH_DB_TIMEOUT` = rollback, nada criado nem enviado: pode autorizar de novo. `SEND_AUTH_FAILED` = incerto: atualizar e conferir antes. `SEND_STEPS_UNCERTAIN` = autorização gravada: NÃO autorizar de novo; conferir o que existe no Clicksign e retomar pela aba (passos não se repetem). Nunca há nova tentativa automática |
| Envio parado em “Cadastrar signatário” com `CLICKSIGN_VALIDATION:…name…` ou `SIGNER_NAME_INVALID:…` (tarefa `NEEDS_ATTENTION`/`DATA`); envelope pode aparecer “Preparando” | Aba Assinatura (caixa “Cadastro do signatário parado”), tarefa e operação do passo | **Correção de dados** (incidente de 22/10/2026: número em “B2C”). Retomar NÃO resolve: o mesmo pedido teria a mesma recusa. Uma pessoa com permissão de envio usa “Corrigir cadastro…”: novo consentimento específico, no MESMO envelope, sem nova aprovação documental ([CORRECAO-CADASTRO-SIGNATARIO.md](CORRECAO-CADASTRO-SIGNATARIO.md)). Não editar nome por SQL, não desativar gatilhos, não marcar operação como SUCCEEDED, não cancelar o envelope para refazer |
| Cadastrar signatário em `RETRY_SCHEDULED` ou `NEEDS_ATTENTION` com `SIGNER_LOOKUP_INCONCLUSIVE:<motivo>`; ou “Corrigir cadastro” recusado com `PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE` | Tarefa do passo (motivo: `DATA_NULL`, `BODY_UNREADABLE`, `INCOMPLETE_LISTING`…); lista de signatários do envelope no painel da Clicksign | **Resultado incerto da consulta** (não é dado nem sucesso): a Clicksign respondeu à listagem num formato que não prova se o cadastro existe. Nada foi criado nem gravado. A fila tenta de novo; se continuar, conferir no painel da Clicksign se o e-mail já está no envelope. Com um cadastro de nome compatível, a próxima consulta válida o reutiliza. Não marcar SUCCEEDED, não criar o signatário à mão no painel, não editar a tarefa por SQL |
| Passo do envio em `RETRY_SCHEDULED` (limite de requisições, indisponível) | Tarefa (`failureClass` TRANSIENT) e horário da próxima tentativa | **Falha transitória**: a fila tenta de novo com recuo e limite; “Retomar passos pendentes” antecipa. Cada passo confere no provedor antes de criar |
| Passo do envio em `NEEDS_RECONCILIATION` ou “Sem confirmação do Clicksign” (efeito incerto) | Operação `UNKNOWN`, envelope no painel da Clicksign | **Resultado incerto**: nada é repetido às cegas. Usar “Verificar no Clicksign” (criação) ou registrar a conciliação com o que foi conferido. Cadastro/requisito/ativação conferem sozinhos na próxima tentativa (pelo e-mail, pela relação, pelo status) |
| Revisão de agente concluída, mas aparece "desatualizada"; documento volta para `IN_REVIEW` (próximo passo `final_review_outdated`) | `reviewReadiness` da versão (`agentRuns[].fresh`), fontes e aceite de proposta do dossiê com horário, `contextIssuedAt` da tarefa | Esperado quando uma fonte ou proposta muda depois da entrega do contexto ao agente: desde 21/10/2026 a execução é carimbada com a impressão digital do snapshot ENTREGUE (guardado na tarefa em `result.emitido`), nunca com uma leitura posterior — a revisão não conta como atual para o que não leu, e o estado do documento só avança com revisão final atual. Pedir nova revisão; não editar impressão digital nem estado à mão |
| Aba "Financeiro" do dossiê e "Contratos existentes × financeiro" sumiram; ação financeira responde "integração … desativada"; tarefa `finance_link_schedule` `CANCELED` com `FINANCE_INTEGRATION_DISABLED` | Valor de `CONTRACT_FINANCE_INTEGRATION_ENABLED` no ambiente | Esperado: integração contratos ↔ financeiro **adiada** em 21/10/2026, desligada por padrão. Nada foi gravado pela ação recusada; ficha comercial, assinatura, coleta e Drive seguem normais; cobranças já vinculadas continuam travadas. Não ligar a variável sem a retomada planejada no BACKLOG; não editar tarefas à mão |
| Pergunta no chat ("Sem alterar este documento…, responda…") virou pedido de edição na fila do editor | `intent` da mensagem do usuário; tarefa `editor` com o mesmo `messageId` | Desde 21/10/2026 a classificação é por frase: pedido explícito de não alterar o documento, pergunta ou pedido de explicação → consulta; edição misturada com consulta → consulta (responde sem mudar). Negações que pedem mudança ("Sem renovação automática", "Não inclua multa") continuam edição |
| Parcela de contrato assinado "não edita" | Recebimentos | Esperado: ajuste explícito (prorrogação com motivo, ajuste registrado, realinhamento) ou renegociação/aditivo |

Alertas do n8n chegam em Integrações → Atividades (ação `contract_automation.alert`). Contêm só códigos. **Nunca** cole payload, documento, CPF ou token em mensagem de incidente.

## 6. Conciliação (rotina)

- **Diária**, na homologação ou durante o piloto, conferir:
  - fila de atenção vazia ou explicada;
  - envelopes "Requer atenção";
  - arquivos com pendência;
  - propostas financeiras aguardando confirmação.
- **Semanal**, comparar Clicksign × Finance:
  - envelopes concluídos no painel ↔ `COMPLETED` no Finance;
  - PDF assinado guardado, com hash;
  - Drive ↔ artefatos `SYNCED`;
  - cobranças com `contractObligationKey` ↔ parcelas do cronograma assinado.
- **Sandbox:** registros `isTest` só existem na homologação. Em produção, a consulta `SELECT count(*) FROM "Billing" WHERE "isTest"` precisa dar 0.

## 7. Rotação de credenciais

| Credencial | Como rotacionar | Efeito |
|---|---|---|
| Tokens das contas de serviço (n8n) | Criar nova conta com os mesmos escopos; trocar a credencial no n8n; testar; revogar a antiga | Sem janela: as duas valem até a revogação |
| `CONTRACT_AUTOMATION_LEASE_SECRET` | Atual → `CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS`; novo assume; redeploy | Reservas em andamento continuam válidas |
| `CONTRACT_INTEGRATION_ENCRYPTION_KEY` | Atual → `_PREVIOUS`; novo assume; redeploy; reconectar/regravar segredos (Google, Clicksign) para recifrar; depois remover `_PREVIOUS` | Segredos antigos continuam legíveis durante a troca |
| Token Clicksign | Gerar no painel; colar em Integrações → Clicksign (validado na hora) | Imediato |
| Segredo HMAC do webhook Clicksign | Regenerar no painel e colar no Finance **na mesma janela** | Eventos no intervalo voltam por reenvio (dedupe) |
| Google OAuth (client secret) | Novo secret no Cloud Console; trocar a variável; redeploy; reconectar se pedido | Tokens de refresh seguem enquanto o cliente for o mesmo |
| Chaves OpenAI (chat/n8n) | Nova chave no projeto; trocar a variável ou credencial; revogar a antiga | Imediato |
| Worker (`CONTRACT_RENDER_TOKEN`, callback secret) | Trocar **nos dois lados** na mesma janela | Jobs em voo podem falhar o callback; a coleta pela fila retoma |
| `SESSION_SECRET` | Trocar e redeploy | Todos os usuários saem |

Segredos nunca passam por chat, e-mail, repositório ou JSON de workflow.
