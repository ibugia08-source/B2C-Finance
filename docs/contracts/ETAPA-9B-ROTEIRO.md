# Etapa 9B — roteiro de execução real em homologação

Preparado em 16/10/2026 (Etapa 9A). **Nada deste roteiro foi executado de verdade ainda.**

- **Pré-requisitos:** [GUIA-HOMOLOGACAO.md](GUIA-HOMOLOGACAO.md) completo e pré-voo sem falhas.
- **Dados:** sintéticos, com e-mails de teste controlados. Nenhum cliente real.
- **Registro:** cada passo anota data, hora, responsável, IDs de teste (dossiê, versão, envelope, tarefa, execução n8n), evidência visual e log **sanitizado** (sem CPF, contrato ou token).

Legenda da matriz C01–C48 (§6):
- **Real (9B):** PASSOU / FALHOU / PENDENTE / NÃO APLICÁVEL JUSTIFICADO. Hoje tudo está **PENDENTE**: nada foi executado no ambiente de homologação com provedores reais.
- **Evidência local:** o que já existe e de que tipo.
  - *auto-local*: teste automatizado com o código real e o banco local, sem provedor externo.
  - *simulado*: provedor falso em memória (Google, Clicksign, OpenAI ou worker).
  - Nenhuma das duas substitui a execução real.

---

## 1. Jornada completa (uma por modalidade: MRR 3 × R$ 1.300, TCV antecipado, um mês sem renovação)

| # | Passo | O que conferir | Evidência a guardar |
|---|---|---|---|
| 1 | Resposta no **Forms de teste** | Sincronização pela Agenda (n8n) ou "sincronizar agora"; uma entrada por revisão | ID da resposta e da entrada; print |
| 2 | **Entrada → cliente e proposta** | Vínculo com cliente fictício (sem resíduo de outro cliente); proposta aceita como fonte | Print do dossiê (Resumo e Fontes) |
| 3 | **Ficha comercial** | Prazo, parcelas, vencimentos, renovação; pendências objetivas | Print da ficha |
| 4 | **DOCX/PDF** pelo worker real | Sem tokens; logo, marca d'água, fontes e referências; `fonts.missing` | PDF, hash e print das páginas |
| 5 | **Revisão por IA real** (comercial, risco, final) | Achados com citações verificáveis; nunca `APPROVED`; custo registrado | IDs das execuções; custo e latência |
| 6 | **Ajuste pelo chat** ("o total dos três meses é R$ 3.000", "somente Meta Ads") | Nova versão com diff; nada além do pedido | Diff (aba Versões) |
| 7 | **Nova versão e revisão** | Revisões anteriores desatualizadas; novas rodam | Estados antes e depois |
| 8 | **Aprovação humana** | Elegibilidade explícita; hash do PDF | Registro de aprovação |
| 9 | **Clicksign sandbox** | Plano completo; autorização única; passos pela fila; **convite inicial único** (§2) | IDs do envelope e do documento; print do painel |
| 10 | **Assinaturas de teste** (dois signatários, caixas de teste) | Parcial → concluído; `close` antes das assinaturas não conclui | Eventos recebidos (aba Assinatura) |
| 11 | **Arquivos privados e Drive** | PDF assinado, pacote e log de eventos no storage privado; hash diferente do original; arquivamento automático na pasta de teste | Hashes; IDs no Drive |
| 12 | **Conciliação financeira sintética** | Proposta, confirmação humana, acordo e cobranças `isTest`/`[TESTE]`, nenhum pagamento; métricas de produção não contam | Print da aba Financeiro; contagem `isTest` |

## 2. Convite inicial único (Clicksign)

1. `CLICKSIGN_INITIAL_INVITE` vazio (NÃO VERIFICADO). Enviar dossiê sintético. Contar os convites na caixa de teste e registrar a observação na tela.
2. Se chegou **1** convite → `activation`. Se chegaram **0** → `notify`. Se chegaram **2 ou mais** → **parar**: comportamento inesperado, abrir chamado no Clicksign.
3. Novo envio com o modo definido: **exatamente 1** convite.
4. Lembrete manual: 1 e-mail, registrado separado do convite. Avisos de conclusão: automáticos, sem prova de entrega.

## 3. Modelos reais B2C anonimizados e comparação visual

- Escolher pelo menos **5 modelos reais** (MRR, TCV, um mês, Link Bio, Google Docs convertido) e **anonimizar**: nomes, CNPJ/CPF, endereços e valores fictícios.
- Para cada um:
  - gerar o PDF pelo worker;
  - comparar lado a lado com o PDF de referência, página a página (fontes, quebras, tabelas, numeração, cabeçalho e rodapé);
  - registrar `fonts.missing` e diferenças.
- **Reprovado:** sobreposição, corte, token, numeração quebrada, fonte substituída sem decisão.

## 4. Imagem Docker do worker

```
cd workers/document-renderer
docker build -t b2c-render:homolog .
docker run --rm -e RENDER_WORKER_TOKEN=… -e RENDER_CALLBACK_SECRET=… -e FINANCE_CALLBACK_URL=https://<homolog>/api/webhooks/document-render/<id> -p 8787:8787 b2c-render:homolog
```

- **Conferir:**
  - a imagem fixada por digest (`debian:bookworm-…@sha256`);
  - `fc-list` com as fontes licenciadas copiadas para `fonts/`;
  - usuário não-root (`render`);
  - porta 8787 só atrás do proxy HTTPS;
  - timeout (`RENDER_TIMEOUT_MS`), concorrência (`RENDER_CONCURRENCY`) e retenção (`RESULT_TTL_HOURS`).
- **Executar:** os documentos de fixture de `docs/contracts/homologacao-etapa-4/`, comparando os hashes do DOCX de entrada.
- Esta máquina não tem Docker: o build da imagem é **pendente**.

## 5. Qualidade dos agentes e do chat, custo e latência

- **Conjunto:** ao menos 15 contratos anonimizados e 30 pedidos de edição, anotados pelo responsável. Separar desenvolvimento e avaliação (04-HOMOLOGACAO.md).
- **Medir por execução:**
  - fidelidade a preço, prazo e escopo;
  - falhas críticas detectadas;
  - mudanças extras não pedidas;
  - citações verificáveis;
  - **latência** (ponta a ponta e por chamada);
  - **custo** (tabela de preços com fonte e data, tokens de entrada, cache e saída).
- **Comparar** `gpt-6.1-sol` × `gpt-6-astra` nos mesmos casos.
- **Reprovar** prompt ou modelo que invente identidade ou valor, ou que declare aprovação de envio.
- **Registrar:** custo médio por dossiê, p95 de latência e quantidade de chamadas versus os limites (40 por dossiê, US$ 5).

## 6. Falhas simuladas em cada fronteira (retomada sem duplicar)

| Fronteira | Como provocar (homologação) | Esperado |
|---|---|---|
| Token | Revogar a conta de serviço da Agenda | 401; alerta `HTTP_401`; nenhuma tarefa perdida; nova credencial retoma |
| Lease | Parar o n8n no meio de uma operação (execução cancelada) | Agenda recupera; operação em voo vira conciliação; nada repetido às cegas |
| Renderização | Parar o worker durante um job | Job pendente; coleta retoma ao voltar; um único PDF por versão |
| Upload (Drive) | Revogar o acesso à pasta de teste no meio do arquivamento | Pendência explícita; "Verificar e retomar" sem arquivo duplicado |
| Ativação | Rede instável (proxy) na ativação | `RETRY_SCHEDULED`; confere status antes; sem segundo PATCH |
| Notificação | Timeout na notificação (modo `notify`) | Conciliação; nenhum convite em dobro; "Encerrar sem reenviar" disponível |
| Callback (webhook) | Reenviar o mesmo evento pelo painel; enviar fora de ordem | Dedupe; estado coerente; nada novo no financeiro |
| Parcelas | Confirmar a conciliação em duas abas ao mesmo tempo | Uma grava, a outra recebe 409; nenhuma cobrança duplicada |
| Provedor indisponível | Desligar a OpenAI (chave inválida) por 1 h | Tarefas em atenção com motivo; nada aprovado; registros preservados |
| Desligamento | Flag `--off` + desativar o n8n | Novos envios recusados (423); webhooks e histórico seguem |

## 7. Matriz C01–C48

| ID | Cenário | Evidência local (tipo, arquivo) | Real (9B) |
|---|---|---|---|
| C01 | Forms repete resposta | simulado (Google): contratos-google | PENDENTE |
| C02 | Resposta muda | simulado: contratos-google | PENDENTE |
| C03 | Formulário muda pergunta | simulado: contratos-google | PENDENTE |
| C04 | Várias páginas de respostas | simulado: contratos-google | PENDENTE |
| C05 | Histórico inicial sem envios | simulado: contratos-google | PENDENTE |
| C06 | Cliente A→B no wizard | auto-local: contratos-dominio | PENDENTE |
| C07 | CPF × CNPJ | auto-local: contratos-dominio, contratos-dossie | PENDENTE |
| C08 | Assinatura × início | auto-local: contratos-dominio | PENDENTE |
| C09 | Um mês com datas incompatíveis | auto-local: contratos-dominio | PENDENTE |
| C10 | 15/10→14/01, 3 × R$ 1.300 | auto-local: contratos-dominio, contratos-dossie, contratos-financeiro | PENDENTE |
| C11 | TCV trimestral | auto-local: contratos-dominio, contratos-financeiro | PENDENTE |
| C12 | Fim de mês, bissexto, feriado | auto-local: contratos-dominio | PENDENTE |
| C13 | Apenas Meta Ads | simulado (editor IA): contratos-chat-aprovacao | PENDENTE |
| C14 | Sem renovação automática | auto-local: contratos-financeiro | PENDENTE |
| C15 | Qualquer canal escrito | simulado (editor IA): contratos-chat-aprovacao, contratos-revisao | PENDENTE |
| C16 | Retirar CRM/limite | simulado (editor IA): contratos-chat-aprovacao | PENDENTE |
| C17 | Reduzir cláusula 3.4 | simulado (editor IA): contratos-chat-aprovacao | PENDENTE |
| C18 | Modelo DRAFT/ARCHIVED | auto-local: contratos-modelos | PENDENTE |
| C19 | Formulário público altera preço | auto-local: contratos-dominio, contratos-dossie | PENDENTE |
| C20 | Geração completa (fontes, logo) | auto-local com LibreOffice local (Etapa 4: homologacao-etapa-4) | PENDENTE (worker real + modelos reais) |
| C21 | Nome/endereço longos | auto-local (fixtures Etapa 4) | PENDENTE |
| C22 | Preço muda após revisão | auto-local: contratos-chat-aprovacao | PENDENTE |
| C23 | Versão alterada em outra aba (409) | auto-local: contratos-chat-aprovacao | PENDENTE |
| C24 | Edição no Drive | simulado (Google): contratos-google, contratos-picker-drive | PENDENTE |
| C25 | Pastas homônimas | simulado: contratos-google | PENDENTE |
| C26 | Pasta compartilhada × análise interna | simulado: contratos-google | PENDENTE |
| C27 | Timeout do Drive após upload | simulado: contratos-google | PENDENTE |
| C28 | Revisão sem fontes | simulado (IA): contratos-revisao | PENDENTE |
| C29 | Instruções maliciosas na proposta | simulado (IA): contratos-revisao | PENDENTE (com modelo real) |
| C30 | Esquema inválido/recusa/incomplete | simulado: contratos-automacao, contratos-revisao | PENDENTE |
| C31 | Citação inexistente | simulado: contratos-revisao | PENDENTE |
| C32 | Duas execuções do n8n | auto-local (rotas reais): contratos-automacao | PENDENTE (n8n real) |
| C33 | Lease expirado e reassumido | auto-local: contratos-automacao | PENDENTE |
| C34 | Duas tentativas de envio | simulado (Clicksign): contratos-clicksign | PENDENTE |
| C35 | Timeout do Clicksign | simulado: contratos-clicksign | PENDENTE |
| C36 | HMAC inválido | simulado: contratos-clicksign | PENDENTE |
| C37 | Webhook duplicado ou fora de ordem | simulado: contratos-clicksign, contratos-financeiro | PENDENTE |
| C38 | Fechado com assinatura parcial | simulado: contratos-clicksign | PENDENTE |
| C39 | Assinatura concluída: arquivos e hash | simulado: contratos-clicksign | PENDENTE |
| C40 | Assinatura em sandbox | simulado + auto-local: contratos-financeiro, registros-teste | PENDENTE |
| C41 | Já no financeiro / parcela paga | auto-local: contratos-financeiro | PENDENTE |
| C42 | Assinado sem pagamento | auto-local: contratos-financeiro | PENDENTE |
| C43 | Usuário sem permissão (403) | auto-local: contratos-* (permissões) | PENDENTE |
| C44 | Dono diferente | auto-local: contratos-dossie, contratos-financeiro, contratos-clicksign | PENDENTE |
| C45 | Conta n8n tenta aprovar | auto-local: contratos-automacao, contratos-chat-aprovacao | PENDENTE |
| C46 | OAuth expirado ou revogado | simulado (Google): contratos-google | PENDENTE |
| C47 | Desligar a feature flag | auto-local + simulado: contratos-clicksign (C47), contratos-automacao | PENDENTE |
| C48 | Legado "assinado" no nome | auto-local: contratos-financeiro (legado), contratos-google (acervo) | PENDENTE |

Nenhum item está NÃO APLICÁVEL: todos os 48 cenários se aplicam ao sistema implementado.

## 8. Checklist da 9B (marcar só com evidência)

- [ ] Pré-voo sem falhas; nenhum marcador de produção
- [ ] Migrações aplicadas na homologação pelo procedimento; diff vazio
- [ ] Imagem do worker construída e testada; fontes conferidas
- [ ] Google conectado (Forms e Drive); raiz HOMOLOGAÇÃO
- [ ] OpenAI com limite de gasto; modelos disponíveis na conta
- [ ] Clicksign sandbox conectado; webhook com HMAC testado
- [ ] Contas de serviço com escopos mínimos; workflows HOMOLOG importados e travados em `staging`
- [ ] Validação dos JSONs contra a versão real do n8n (`N8N_MODULES=… npm run n8n:validate`)
- [ ] Jornada §1 nas três modalidades
- [ ] Convite único §2 e `CLICKSIGN_INITIAL_INVITE` definido
- [ ] Comparação visual de modelos reais anonimizados §3
- [ ] Avaliação de agentes e chat, custos e latência §5
- [ ] Falhas §6, todas com retomada sem duplicação
- [ ] Matriz §7 preenchida (real)
- [ ] Desligamento de emergência testado (C47)
- [ ] Backup e restauração ensaiados em cópia (RUNBOOK §2.3)

## 9. Plano de piloto (um contrato escolhido pelo responsável)

- **Pré-condições:**
  - 9B concluída com a matriz real sem FALHOU;
  - produção do Clicksign decidida e habilitada por etapa própria;
  - workflows de produção publicados conscientemente.
- **Execução:**
  1. O responsável escolhe **um** contrato real e um cliente ciente do piloto.
  2. O processo manual fica disponível em paralelo, sem envio duplicado: o manual só entra se o piloto for abortado e o envelope cancelado.
  3. A jornada completa roda **com acompanhamento em tempo real**: aprovação humana, envio, assinatura, arquivos e conciliação financeira **real**, sem pagamento lançado pela assinatura.
  4. Conferência de todos os artefatos: PDF assinado, hash, Drive, cobranças e trilha de auditoria.
- **Critério de sucesso:** zero intervenção manual de banco; zero duplicidade; métricas de produção sem registro de teste.
- **Rollback do piloto:** desligar a flag, cancelar o envelope (se ainda não assinado) e seguir pelo processo manual. Nada é apagado.
- **Ampliação:** só depois da conciliação do piloto, aumentando o volume gradualmente.
