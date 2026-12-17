# Etapa 7 — Clicksign (envio para assinatura) e correções da Etapa 6

Estado em 16/10/2026. Implementação completa com **Clicksign simulado** nos testes.
A homologação no **sandbox real está PENDENTE**: não havia token de sandbox nem
endpoint HTTPS público nesta máquina. O roteiro está na seção 8.
Nada foi enviado a cliente real. Não houve push, deploy, migração em banco
compartilhado nem ativação de workflow do n8n. A migração foi aplicada só no banco
local de testes.

---

## 1. Correções da Etapa 6

| Pendência | O que mudou |
|---|---|
| **Restauração fiel** | `restoreVersion` gera a nova versão candidata com a **mesma versão do modelo** usada na versão de origem (`templateVersionId`), nunca com o modelo publicado hoje. O DOCX gerado é **comparado texto a texto** com o DOCX da versão de origem, com o hash conferido; se divergir, a restauração é bloqueada. Também é bloqueada, com explicação, quando falta artefato: versão sem modelo ou sem versão de modelo, arquivo do modelo ausente, ou versão de **edição externa** (o caminho certo nesse caso é importar o DOCX de novo). As versões anteriores e seus PDFs ficam intactos. |
| **"Atualizar para o modelo atual"** | Ação **separada** (`upgradeToCurrentTemplate`, origem `TEMPLATE_UPGRADE`): mesma ficha e mesmas escolhas, com a versão PUBLICADA do modelo. Vira nova versão candidata, comparável na aba Versões, com nova revisão; a aprovação vigente é revogada. O botão aparece na aba Documento só quando o modelo publicado é outro. |
| **Análise parcial** | Cada execução grava `coverageGaps`: fonte ou documento, caracteres analisados × total, **primeiro local omitido** e quantidade de trechos. A aprovação passa a exigir **revisão humana complementar registrada** por trecho (`recordCoverageReview`: só pela tela, nota ≥ 30 caracteres, presa à impressão digital atual, auditada). A caixa genérica de "ciência" foi removida, e o `partialCoverageAck` enviado é ignorado. A aprovação grava os IDs das revisões complementares. Os bloqueios de integridade e de dados essenciais continuam. |
| **Edições não suportadas** | O contexto marca cada trecho com `editavel:false` e o motivo (tabela, caixa de texto, campo do Word, imagem, cabeçalho/rodapé) e com `numeracaoAutomatica`. Proposta de parágrafo em local não editável vira `applicable:false`. No chat, a mensagem termina como `FAILED / EDIT_NOT_SUPPORTED` e **nada é aplicado** (nem em parte); a resposta explica e indica baixar o DOCX, editar no Word e importar. A aba Documento traz o texto da limitação e o **upload de DOCX** como nova versão (`importUploadedDocx`: .docx de até 15 MB, trava de concorrência, revogação da aprovação, recusado se já enviado para assinatura). |
| **Números estruturais × comerciais** | `commercialNumbers()` ignora numeração e remissões ("3.4 …", "cláusula 3.4", "item 2.1", "§ 1º", "inciso II", "anexo 2"). Só número **comercial** novo (valor, data, %, quantidade, prazo) recusa a edição de texto, porque esses passam pelos campos tipados. *Corrigido também*: o padrão `itens?` não reconhecia "item" (encontrado pelos testes). |

## 2. Fluxo e telas

**Configurações → Integrações → Clicksign** (`integracoes.gerenciar`)
- Conexão **sandbox**. Produção aparece como "desligada nesta etapa" e é recusada no código e no banco (CHECK do provedor).
- O token é colado, conferido com `GET /api/v3/envelopes` antes de gravar e cifrado (AES-256-GCM com AAD por conexão); o segredo HMAC do webhook segue o mesmo caminho. Nenhum dos dois volta para a tela.
- A tela mostra a URL do webhook `/api/webhooks/clicksign/<publicId>`, os eventos usados e a exigência de HTTPS.
- **Signatário da B2C** (nome, e-mail, qualidade), configurado ali e nunca inferido de contratos antigos.
- Padrões: assunto, mensagem, prazo do convite, lembretes. A política de assinatura parcial é exibida como `canceled`, fixa.
- Mostra os endereços de teste configurados e se a notificação separada está ligada.

**Dossiê → aba Assinatura**
1. Só aparece para a versão atual, **aprovada**, com PDF congelado e conexão ativa. Caso contrário, mostra o motivo.
2. **Plano de envio**, editável e mostrado inteiro:
   - versão e hash do PDF aprovado;
   - signatários (CONTRATANTE, vindo do representante *desta versão*, e CONTRATADA, vindo da configuração), com nome, e-mail, papel, qualificação, autenticação "e-mail" e ordem;
   - prazo do **convite**;
   - lembretes;
   - assunto e mensagem;
   - ambiente sandbox;
   - política "ao fim do prazo com assinaturas parciais: **cancelar o envelope**" (`deadline_partial_signature_action=canceled`).
3. Aviso explícito: **o prazo do convite não é o prazo do serviço**, que aparece ao lado.
4. **Autorização única**: caixa de confirmação mais o botão "Autorizar e enviar para assinatura" (permissão `contratos.enviar`). Mudar qualquer campo desmarca a caixa. Os passos técnicos seguem sem nova confirmação.
5. **Acompanhamento**:
   - estado, etapa técnica, ID no Clicksign, hash do PDF enviado, datas de ativação e notificação;
   - signatários e quem assinou;
   - **passos parados**: conciliação, com "Verificar no Clicksign", "não ocorreu" e, só para a notificação, "ocorreu"; e "Retomar passos pendentes";
   - eventos recebidos;
   - arquivos assinados, com "Baixar de novo" quando há pendência;
   - **Cancelar envelope** (permissão `contratos.cancelar_assinatura` e motivo).

**Aba Aprovação.** No lugar da ciência genérica, a lista de trechos não analisados com o formulário de revisão complementar. O antigo botão desativado "Aprovar e enviar" virou o link para a aba Assinatura (aprovar não envia nada).

**Aba Documento.** Texto da limitação, importação de DOCX e "Atualizar para o modelo atual" (quando o modelo publicado é outro).

### Execução (pela fila existente, a mesma do n8n)

`authorizeSend` (transação com o dossiê travado):
- confere a versão APROVADA, a aprovação ACTIVE da mesma versão e o PDF congelado com o mesmo hash;
- confere o plano válido e a conexão ativa;
- cria a **autorização** (imutável no banco), o **envelope** `PREPARING` com marca única `B2C-XXXXXXXXXX` e os **signatários** (imutáveis);
- enfileira `clicksign_create_envelope`.

Índices parciais únicos garantem **uma autorização ACTIVE e um envelope aberto por dossiê**, o que barra o duplo clique.

Em seguida, `advanceEnvelope` executa os passos já, com o mesmo lease e fencing do n8n:

| Passo | Requisição v3 | Repetição segura |
|---|---|---|
| criar envelope | `POST /envelopes` com name (contém a marca), locale pt-BR, auto_close, remind_interval, block_after_refusal, deadline_at, default_subject, default_message, **deadline_partial_signature_action=canceled** | **não** se repete às cegas. Efeito incerto → conciliação; "Verificar no Clicksign" procura pelo **nome exato** (`filter[name]`) e só adota um único rascunho |
| documento | `POST /envelopes/:id/documents` com `content_base64` dos **bytes congelados** (`frozenPdf` + hash conferido) e `metadata {b2c_envelope, b2c_marker, b2c_pdf_sha256}` | antes, `GET /documents` pelo nome do arquivo com a marca |
| signatários | `POST /envelopes/:id/signers`, um por signatário (refusable, group, communicate_events por e-mail) | antes, `GET /signers` pelo e-mail |
| requisitos | `POST /requirements`: qualificação `agree` + `role` e autenticação `provide_evidence` + `auth: email`, com relationships de documento e signatário | antes, `GET /requirements` (só confia com relationships; sem eles, numa repetição → conciliação) |
| ativar | `PATCH /envelopes/:id` `status: running` | antes, `GET /envelopes/:id`; `running` → só registra |
| notificar | `POST /envelopes/:id/notifications` | **não** se repete às cegas; conciliação humana ("o convite chegou?") |

- **Checkpoint**: cada passo grava o ID do provedor (*write-once* por gatilho) **e** enfileira o próximo **na mesma transação**. Se o processo cair depois de gravar o ID e antes de concluir a operação, o próximo ciclo reconhece o ID gravado (`alreadyRecorded`) sem chamar o provedor de novo.
- **Autorização conferida em TODO passo**, antes da versão (`checkAuthorization`): autorização ACTIVE; aprovação ACTIVE; versão não substituída; PDF com o hash autorizado; hash do plano gravado = hash autorizado; signatários = plano; ambiente habilitado.
  - Se falhar, o passo vira `NEEDS_ATTENTION / APPROVAL_REQUIRED` e o envelope mostra **o que já existe no Clicksign**.
  - Nada é cancelado sozinho.
  - Tarefa enfileirada pelo n8n ou por um agente sem autorização não chama o provedor.
- **Revogar a aprovação ou criar nova versão** (`revokeApprovals`) revoga a autorização:
  - envelope ainda **não ativado** → `NEEDS_ATTENTION`, passos pendentes param;
  - envelope **ativo** → continua `SENT`/parcial, com o alerta "NÃO foi cancelado automaticamente: decida cancelar". O cancelamento externo é ação própria.
- Erros do provedor:

  | Resposta | Tratamento |
  |---|---|
  | 401 | AUTH (reconectar) |
  | 403 | PERMANENT |
  | 400/404/422 | DATA |
  | 429 | nova tentativa respeitando `X-Rate-Limit-Reset` |
  | 503 | indisponível, nova tentativa |
  | 500, timeout ou queda de rede | **AMBÍGUO** |

## 3. Webhook e estados

`POST /api/webhooks/clicksign/<publicId>`, direto no Finance:
- **HMAC SHA256 do corpo bruto** (`Content-Hmac: sha256=<hex>`), comparação em tempo constante, limite de **1 MB**, `publicId` com formato fixo.
- **Inbox persistente** com deduplicação (conexão + sha256 do corpo bruto; a documentação não traz ID de evento) e payload **mínimo**: nome do evento, datas, chave do documento, `metadata.b2c_envelope`, chave e e-mail do signatário, chave da conta. Sem CPF, sem links e sem conteúdo.
- **ACK 200 depois de gravar**. O processamento segue pela fila, em seguida e sem segurar a resposta; se falhar, a própria fila retoma.
- **Dono = conexão** do publicId. O envelope é localizado pelo ID que o Finance gravou (`metadata.b2c_envelope`) **e** pela chave do documento gravada. A conta do evento é conferida quando informada. Qualquer `ownerId` no corpo é ignorado.
- **Estado derivado de marcas** (`deriveState`), independente da ordem de chegada:

  | Marcas recebidas | Estado |
  |---|---|
  | todos os obrigatórios assinaram **e** houve fechamento | concluído |
  | cancelado sem todas as assinaturas, com evento de prazo | expirado |
  | cancelado (sem evento de prazo) | cancelado |
  | recusa | recusado |
  | evento de prazo | expirado |
  | fechamento **sem** todas as assinaturas | requer atenção |
  | alguma assinatura | parcialmente assinado |
  | ativado | enviado |

- **`close`/`auto_close`/`document_closed` não bastam.** Se faltar assinatura registrada, o Finance faz **uma** consulta pontual, disparada pelo evento (não é polling), aos eventos `sign` do documento. Se ainda faltar, o estado fica "requer atenção".
- Estados do dossiê (`signatureState`):

  | Envelope | Dossiê |
  |---|---|
  | PREPARING | CREATING |
  | SENT | SENT |
  | PARTIALLY_SIGNED | PARTIALLY_SIGNED |
  | COMPLETED | FULLY_SIGNED |
  | REFUSED | DECLINED |
  | EXPIRED | EXPIRED |
  | CANCELED | CANCELED |
  | NEEDS_ATTENTION | NEEDS_RECONCILIATION |

- Na conclusão: a autorização vira CONSUMED; a versão vira **SIGNED**, só se ainda for a aprovada (senão, alerta); a coleta dos arquivos é enfileirada.
- **Sem polling periódico.**

## 4. Documentos assinados

- `GET /envelopes/:e/documents/:d`: o ID devolvido tem de ser o documento gravado. O Finance usa `links.files.signed` (PDF assinado) e `links.files.ziped` (pacote).
- Download só **HTTPS**, só dos **hosts do ambiente** (as duas grafias do bucket do sandbox), `redirect: manual` (3xx recusado), limite de **30 MB**, assinatura do tipo conferida (`%PDF-` / `PK\x03\x04`).
- Guardado **primeiro no armazenamento privado** (`contract-artifacts/<dono>/signed/…`). Depois são criados artefatos `SIGNED` (PDF) e `EVIDENCE` (zip), com proveniência:
  - IDs de envelope e documento;
  - ambiente e datas;
  - `originalPdfSha256` (o enviado);
  - sha256 do assinado;
  - `differsFromOriginal`, que deve ser `true`: o PDF assinado traz o registro de assinaturas.
- **Não se guarda link temporário.**
- O arquivamento no Drive usa o fluxo existente da aba Arquivos (prévia das permissões da pasta, confirmação humana, ID pré-alocado).
- Falha no download vira `archiveState=DOWNLOAD_ERROR` com o motivo e o botão "Baixar de novo". A assinatura confirmada **não é desfeita**.
- **Assinatura não equivale a pagamento**: nenhum recebimento ou cobrança é criado.

## 5. Arquivos, migração e variáveis

**Novos**
- [src/lib/clicksign/http.ts](../../src/lib/clicksign/http.ts): hosts fixos, cabeçalhos, erros, segredos.
- [src/lib/clicksign/plan.ts](../../src/lib/clicksign/plan.ts): plano, validação, hash canônico.
- [src/lib/clicksign/send.ts](../../src/lib/clicksign/send.ts): conexão, configuração, autorização, guarda, revogação, avanço, cancelamento, verificação.
- [src/lib/clicksign/steps.ts](../../src/lib/clicksign/steps.ts): os seis passos.
- [src/lib/clicksign/events.ts](../../src/lib/clicksign/events.ts): webhook, estados, coleta.
- [src/lib/actions/clicksign.ts](../../src/lib/actions/clicksign.ts): ações de tela da Etapa 7 e das correções da 6.
- `src/app/api/webhooks/clicksign/[publicId]/route.ts`
- `src/app/configuracoes/integracoes/clicksign/{page,clicksign-panel}.tsx`
- `src/app/contratos/dossies/[caseId]/signature-panel.tsx`
- `tests/support/fake-clicksign.ts`, `tests/contratos-clicksign.test.ts`
- `scripts/clicksign-sandbox-check.mjs`
- `docs/contracts/07-CLICKSIGN.md` (cópia do prompt) e este relatório.

**Alterados**
- Fila: `contract-automation/{operations,adapters,catalog}.ts` — guarda de autorização no lugar da recusa genérica, adaptadores, `alreadyRecorded`, "aconteceu" permitido só para a notificação.
- Revisão: `contract-review/{approval,changes,agent-context,agent-runs}.ts`.
- `services/contract-generation.ts` (versão de modelo fixa e conferência de fidelidade).
- `docx/paragraph-edit.ts`, `contract-chat/service.ts`, `contract-integrations/version-documents.ts`.
- `prisma.ts` (OWNED_MODELS), `permissions.ts` (`contratos.enviar` e `contratos.cancelar_assinatura`: sensíveis, nenhum papel padrão; admin tem todas).
- Telas do dossiê (`page.tsx`, `dossier-panels.tsx`) e abas de integrações.
- Testes: `contratos-chat-aprovacao.test.ts` e `vercel-build.test.ts`.

**Migração** `20261018090000_contract_clicksign_send` (aplicada **só** no banco local de testes)

Tabelas novas:
- `ContractCoverageReview`
- `ContractSignatureSettings`
- `ContractSendAuthorization`
- `ContractSignatureEnvelope`
- `ContractSignatureSigner`

Colunas novas:
- `coverageGaps`
- `environment`, `publicId`, `accountKey` na conexão
- `webhookSecretCipher`

CHECKs:
- origem `TEMPLATE_UPGRADE`;
- nota de revisão ≥ 30 caracteres;
- ambiente;
- qualificação e autenticação;
- `partialPolicy='canceled'`;
- **provedor ∈ {GOOGLE, CLICKSIGN_SANDBOX}**.

Índices parciais: uma autorização ACTIVE e um envelope aberto por dossiê.

Gatilhos:
- autorização imutável, transições só ACTIVE→CONSUMED|REVOKED, revogação com motivo;
- IDs externos, hash enviado e marca *write-once*;
- signatário imutável.

RLS ligado nas tabelas novas.

**Variáveis** (em `.env.example`)

| Variável | Uso |
|---|---|
| `CLICKSIGN_SANDBOX_TEST_RECIPIENTS` | e-mails ou `@domínio` de **teste** que podem receber convite; sem ela, nenhum envio é autorizado |
| `CLICKSIGN_INITIAL_INVITE` | (complemento, Etapa 8) `activation` \| `notify` \| vazio = NÃO VERIFICADO (sem notificação separada, produção bloqueada). Substitui `CLICKSIGN_NOTIFY_AFTER_ACTIVATION` |
| `CONTRACT_INTEGRATION_ENCRYPTION_KEY` | já existente; cifra token e segredo |

Token e segredo **não** ficam em variável de ambiente: vão pela tela.

## 6. Resultados dos testes (16/10/2026)

| Verificação | Resultado |
|---|---|
| `tests/contratos-clicksign.test.ts` | **24/24** |
| `tests/contratos-chat-aprovacao.test.ts` (com as 4 novas das correções da Etapa 6) | **42/42** |
| Suíte completa (`vitest run`) | **1.200/1.201**. A única falha é a já conhecida `integracao-n8n › prompt do agente Telegram`, anterior a esta etapa e mantida por decisão sua |
| `tsc --noEmit` | sem erros |
| `next lint` | sem avisos |
| `lint:tokens` | dentro da linha de base |
| `n8n:check` | nenhum segredo |
| `next build` | ok |

Cenários cobertos com o provedor simulado:
- envio completo, com ordem dos passos, cabeçalhos sem Bearer, bytes do PDF iguais ao hash aprovado e `canceled` no corpo;
- duplo clique;
- três workers concorrentes;
- aprovação revogada no meio;
- plano adulterado (o gatilho bloqueia);
- timeout depois de **criar** (conciliação, verificação pela marca, sem segundo POST);
- timeout depois de **ativar** (confere status, sem novo PATCH);
- timeout depois de **notificar** (sem segundo convite; confirmação humana);
- 429 seguido de retomada;
- HMAC inválido ou ausente, publicId desconhecido, corpo acima de 1 MB;
- evento duplicado;
- fora de ordem (`document_closed` antes das assinaturas não conclui);
- consulta pontual no fechamento;
- assinatura parcial, recusa, prazo com cancelamento → expirado, cancelamento;
- envelope e documento de **outro dono**, `ownerId` no corpo, conta diferente;
- arquivo indisponível, pendência e retomada (hash assinado ≠ original, proveniência, nenhum recebimento criado);
- host, protocolo e tipo de download;
- revogar depois de enviado não cancela, e cancelar exige permissão própria;
- tarefa sem autorização (n8n/agente) não chama o provedor;
- varredura de que nenhuma rota de API autoriza envio.

## 7. Referências oficiais e divergências

Documentação da **API do Envelope v3**, developers.clicksign.com, versão em Markdown pelo índice `llms.txt`, consultada em 16/10/2026. Nenhum exemplo da API v1 nem de outros produtos (ClickFlow, ClickForm, Aceite) foi usado.

- Ambientes, autenticação e formato: `/docs/ambientes-autenticacao-e-formato`, `/docs/access-token`
- Mensagens de erro e limites: `/docs/mensagens-de-erro`, `/docs/limite-de-requisicoes`, `/docs/integracao-resiliente`
- Guia de criação: `/docs/guia-de-criacao-o-passo-a-passo-padrao`; consultas: `/docs/gerenciamento-consultas-envelope`
- Envelope: `/reference/api-criar-envelope`, `/reference/api-listar-envelopes`, `/reference/api-editar-envelope`, `/reference/api-detalhes-do-envelope`, `/reference/envelope-campos-e-regras-de-negocio`, `/docs/aproveitamento-de-assinaturas-parciais-em-documentos-expirados`
- Documento: `/reference/api-upload-documentos`, `/reference/api-listar-documentos`, `/reference/detalhes-do-documento`, `/reference/documento-campos-e-regras-de-negocio`
- Signatários e requisitos: `/reference/api-criar-signatario`, `/reference/api-listar-signatarios`, `/reference/criar-requisito-qualificacao`, `/reference/criar-requisito-de-autenticacao`, `/reference/api-listar-requisitos`, `/docs/tipos-de-requisitos-de-autenticacao`
- Notificação: `/reference/api-notificar-envelope`, `/reference/notificacao-campos-e-regras-de-negocio`
- Eventos: `/reference/eventos-de-um-documento`, `/docs/eventos`, `/docs/envelope-eventos`, `/docs/evento-{sign,close,auto-close,document-closed,refusal,cancel,deadline}`, `/docs/exemplo-documento`, `/docs/exemplo-signers`
- Webhooks: `/docs/introducao-a-webhooks`, `/docs/cadastro-de-webhooks`, `/docs/melhores-praticas-webhooks`, `/reference/webhooks`

**Divergências encontradas, e a escolha feita:**

1. **Status de ativação.** O texto do guia diz "active"; o exemplo do guia e a página de edição usam `"running"`, e a tabela de campos lista draft/running/canceled/closed. → `running`. *Conferir no sandbox.*
2. **Authorization.** A página de "ativação em escala" usa `Bearer` e se declara "em desenvolvimento"; a página de autenticação manda o token puro. → token puro, conforme pedido.
3. **Padrão de `deadline_partial_signature_action`.** "closed (padrão)" nas regras × `null` na tabela de campos. → enviado sempre explicitamente: `canceled`.
4. **Host dos downloads.** `clicksign-content-sandbox` (página de limites) × `clicksign-sandbox-content` (exemplo de upload). → as duas grafias permitidas no sandbox, e nenhuma outra.
5. **A ativação dispara o convite?** A documentação não diz. → (complemento) sem verificação NÃO há notificação separada (no máximo um convite) e produção fica bloqueada; `CLICKSIGN_INITIAL_INVITE` registra o resultado do teste no sandbox. Ver ETAPA-8-FINANCEIRO.md §1.
6. **ID de evento no webhook.** Não existe na documentação. → deduplicação pelo hash do corpo bruto.
7. **Chave do signatário no webhook × ID do signatário na v3.** A equivalência não é documentada. → casamento pelo ID **ou** pelo e-mail do envelope.
8. **Relationships na listagem de requisitos.** O exemplo não as mostra. → só confia quando vêm; senão, conciliação numa repetição.
9. **Conteúdo do `ziped`.** O pacote existe, mas a lista de arquivos não é detalhada. → guardado como `EVIDENCE`. *Conferir no sandbox* se contém o log/evidências esperados.

## 8. Simulado × sandbox real e roteiro de homologação

**Validado aqui (simulado):** encanamento, travas, autorização, concorrência, conciliação, webhooks, estados e arquivos, contra um servidor em memória com o formato JSON:API da v3 (`tests/support/fake-clicksign.ts`).

**Não validado (exige sandbox):**
- respostas reais e códigos de erro exatos;
- se a ativação já envia o convite;
- formato real dos eventos (`occurred_at`, chave do signatário, metadata);
- host real dos downloads e conteúdo do zip;
- HMAC real do painel;
- limite de 20 requisições a cada 10 s.

**Roteiro** (dados sintéticos e endereços de teste; nunca cliente real):
1. Crie uma conta sandbox e gere o **Access Token** no painel. Rode `CLICKSIGN_SANDBOX_TOKEN=… node scripts/clicksign-sandbox-check.mjs`; o esperado é HTTP 200 e os cabeçalhos `X-Rate-Limit-*`. Não cole o token no chat.
2. Configure `CLICKSIGN_SANDBOX_TEST_RECIPIENTS` com caixas de teste suas (ex.: `@homologacao.b2c.example` ou e-mails específicos) e `CONTRACT_INTEGRATION_ENCRYPTION_KEY`.
3. Publique o Finance de homologação com **HTTPS público** (ou um túnel HTTPS para o ambiente local).
4. Em Integrações → Clicksign, cole o token. Cadastre no painel do sandbox o webhook com a URL exibida, formato JSON e eventos sign, refusal, close, auto_close, document_closed, deadline e cancel. Copie o **segredo HMAC** gerado para a mesma tela.
5. Rode `CLICKSIGN_WEBHOOK_SECRET=… node scripts/clicksign-sandbox-check.mjs --webhook <URL>`; o esperado é 200 com o HMAC correto e 401 com o errado.
6. Cadastre o signatário da B2C com uma caixa de teste.
7. Crie um dossiê com **dados sintéticos** (ex.: "Cliente Sintético Homologação LTDA", CNPJ de teste, representante com e-mail de teste), gere o PDF, revise, aprove e autorize o envio. Confira no painel do sandbox:
   - nome com a marca;
   - PDF idêntico (baixe o original e compare o sha256 com o da tela);
   - signatários e requisitos;
   - `deadline_partial_signature_action=canceled`;
   - quantos convites chegaram (roteiro do convite único em ETAPA-8-FINANCEIRO.md §1.1).
8. Assine com um dos signatários: deve aparecer "parcialmente assinado". Assine com o outro: "concluído", PDF assinado e pacote guardados com hash diferente do original.
9. Repita para as outras situações:
   - **recusa** → recusado;
   - **cancelamento** pela tela, que exige a permissão → cancelado;
   - **prazo curto** (1–2 h) com uma assinatura → expirado/cancelado conforme a política.
10. Reenvie um evento pelo painel (se houver a opção): deve ser deduplicado.
11. Registre as respostas das divergências 1, 5, 7 e 9 deste relatório.

**Pendências:**
- homologação real (acima);
- produção continua desligada (exige decisão, nova migração do CHECK do provedor e homologação própria);
- arquivamento do assinado no Drive é ação humana na aba Arquivos (não automático);
- autenticações além de e-mail dependem do plano contratado.

## 9. Limites numéricos efetivos de IA

Valores padrão, configuráveis por variável e limitados à faixa indicada (`aiLimits()` em `src/lib/contract-review/catalog.ts`).

| Limite | Padrão | Faixa | Variável |
|---|---|---|---|
| Tokens de saída por chamada de agente | **10.000** | 1.000–16.000 | `CONTRACT_AI_MAX_OUTPUT_TOKENS` |
| Tokens de saída por resposta do chat | **1.500** | 200–4.000 | `CONTRACT_CHAT_MAX_OUTPUT_TOKENS` |
| Tamanho do pedido serializado | **200.000** caracteres | 20.000–200.000 | `CONTRACT_AI_MAX_REQUEST_CHARS` |
| Caracteres por fonte no contexto | **40.000** (documento gerado: **80.000**, o dobro) | 2.000–60.000 | `CONTRACT_AI_MAX_SOURCE_CHARS` |
| Chamadas de IA por dossiê (agentes + chat + pesquisa) | **40** | 1–500 | `CONTRACT_AI_MAX_CALLS_PER_CASE` |
| Orçamento por dossiê | **US$ 5** | 0–200 | `CONTRACT_AI_BUDGET_USD_PER_CASE` |
| Execuções de agente por versão | **12** | 1–50 | `CONTRACT_AI_MAX_RUNS_PER_VERSION` |
| Tarefas de IA simultâneas por dono | **2** | 1–10 | `CONTRACT_AI_MAX_CONCURRENCY` |
| Respostas de chat simultâneas por dossiê | **1** | 1–5 | `CONTRACT_CHAT_MAX_CONCURRENCY` |
| Pesquisas jurídicas por dossiê | **5** | 0–30 | `CONTRACT_LEGAL_RESEARCH_MAX_PER_CASE` |
| Tentativas por tarefa | **3** | — | fixo (`DEFAULT_MAX_ATTEMPTS`) |
| Correções automáticas de saída inválida por etapa | **2** | — | registro dos agentes |

Preços padrão, em US$ por milhão de tokens (entrada / entrada em cache / saída), da tabela consultada em 15/10/2026 e substituível por `CONTRACT_AI_PRICES_JSON`, com fonte e data obrigatórias:
- `gpt-6.1-sol`: 2 / 0,10 / 10;
- `gpt-6-astra`: 10 / 1 / 50.

Modelo sem preço na tabela tem a chamada bloqueada; uso sem `usage` conta como custo desconhecido, nunca como zero.

> **Atualização (Etapa 8):** complementos desta etapa — convite inicial não verificado, avisos registrados separadamente, conciliação que não adota resultado incompatível, log de eventos e arquivamento automático no Drive — estão em [ETAPA-8-FINANCEIRO.md](ETAPA-8-FINANCEIRO.md) §1.
