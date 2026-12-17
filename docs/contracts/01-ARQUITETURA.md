<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/01-ARQUITETURA.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Arquitetura do módulo de contratos B2C Finance

## 1. Decisão central

O B2C Finance é o responsável pelos dados do contrato, pelas regras de negócio, pelas versões e pelas aprovações. O n8n coordena trabalhos assíncronos e os agentes. Google Forms é a origem dos dados cadastrais; Google Drive é o arquivo documental; Clicksign é o provedor de assinatura. O chat funciona no Finance e consulta o mesmo contrato que aparece na tela.

Uma única base contratual alimenta documento, assinatura e financeiro. Nenhum desses componentes deve manter uma cópia independente do valor ou da duração como se fosse a verdade principal.

```mermaid
flowchart LR
  F[Google Forms] --> G[Adaptador Google no backend]
  P[Proposta e reunião] --> B[B2C Finance: dossiê e dados canônicos]
  G --> B
  U[Usuário: revisão e chat] <--> B
  B <--> DB[(PostgreSQL: versões, tarefas e auditoria)]
  N[n8n: agendador e workers] <--> B
  N --> O[OpenAI: agentes com saída estruturada]
  O --> N
  B --> R[Worker de renderização DOCX/PDF]
  R --> B
  B --> D[Google Drive: pasta por cliente]
  B --> C[Clicksign API v3]
  C --> W[Webhook validado no Finance]
  W --> B
  B --> A[Acordos e cobranças existentes]
```

## 2. O que já existe e será aproveitado

Base consultada: commit local `c42d88150ed163ccde8b9d18097a655e31db12b4`; árvore sem alterações no início desta etapa. Next.js 14, React, TypeScript, Prisma/PostgreSQL, Supabase Storage, docxtemplater/pizzip. A aplicação já tem autorização por proprietário, API de contas de serviço com scopes, idempotência, auditoria e integração com n8n.

| Componente atual | Evolução |
|---|---|
| `ContractTemplate`, DOCX e variáveis | Manter; acrescentar versões imutáveis, esquema de campos e blocos de cláusulas |
| `GeneratedContract` | Preservar documentos legados e vincular ao novo dossiê e suas versões |
| `ContractFormLink` | Manter como alternativa ao Google Forms; separar campos cadastrais dos comerciais |
| `Client`, `ClientDocument`, `ClientNote` | Reutilizar cadastro e documentos; acrescentar identidade do representante explicitamente |
| `Contract` financeiro | Relacionar ao dossiê; parcelas explícitas originadas do plano aprovado |
| `src/lib/api/{http,auth,scopes,idempotency}.ts` | Reutilizar infraestrutura, acrescentando scopes específicos de contratos |
| `src/lib/ai/provider.ts` | Preservar usos atuais; criar adaptador Responses para o novo módulo |
| `integrations/n8n/` | Incorporar estes workflows após desenvolvimento, sem substituir agentes de Telegram existentes |

Arquivos com alterações previstas: `prisma/schema.prisma`, `src/lib/docx/template.ts`, `src/lib/docx/prefill.ts`, `src/lib/actions/contract-templates.ts`, `src/lib/actions/public-contract-form.ts`, `src/lib/services/contract-generation.ts`, `src/lib/services/contract-service.ts`, `src/lib/services/contract-metrics.ts`, páginas de `/contratos` e contratos de API em `src/lib/api/`.

## 3. Correções obrigatórias antes da automação

1. Trocar o cliente no assistente atual conserva valores anteriormente preenchidos. Reiniciar todos os valores derivados do cliente anterior e os dados de representante; preservar somente campos comerciais explicitamente independentes do cliente e apresentados como tal.
2. CPF do representante não pode ser preenchido a partir do documento fiscal genérico da empresa. Data de assinatura não é data de início da prestação.
3. Valores gravados em `GeneratedContract` devem vir dos dados finais aprovados. Atualmente podem refletir metadados do modelo mesmo quando o texto gerado foi alterado.
4. Campos comerciais não podem ser livremente editáveis no formulário público. Duração, preço, escopo e renovação pertencem à ficha comercial interna.
5. Modelos DRAFT/ARCHIVED não podem gerar novos contratos pelo caminho interno.
6. O cálculo financeiro por meses civis inclusivos pode produzir quatro cobranças para três ciclos. Exemplo de regressão: 15/10/2026 a 14/01/2027, três parcelas de R$ 1.300 = R$ 3.900; nunca quatro parcelas/R$5.200.
7. Eliminar transições livres para SIGNED e exclusão física indiscriminada de documentos assinados. Documentos antigos marcados manualmente exigem reconciliação, sem lhes atribuir evidência Clicksign inexistente.
8. A tela de revisão precisa mostrar o documento integral e divergências; quantidade de campos preenchidos não comprova correção.

## 4. Experiência do módulo

### 4.1 Central de contratos

Abas: Entradas; Em elaboração; Em revisão; Aguardando assinatura; Assinados; Encerrados; Modelos; Integrações. Filtros por cliente, período, responsável, modalidade e pendência. Paginação real; substituir o limite silencioso dos últimos 20 documentos. Indicadores operacionais: respostas sem proposta, bloqueios de revisão, assinaturas pendentes e falhas de integração.

### 4.2 Dossiê do contrato

Uma página com ficha comercial, fontes, documento, revisão, chat, versões, assinatura, financeiro e arquivos. Exibir origem de cada dado e última alteração. Manter pendências como “Link Bio: hospedagem após término ainda não definida” até uma decisão registrada, sem transformar ausência de informação em obrigação automática.

### 4.3 Editor e chat

Documento/preview à esquerda; chat e alterações à direita. Comandos naturais: “reduza a cláusula 3.4”, “mude para um mês sem renovação automática”, “o total dos três meses é R$ 3.000”, “retire CRM do escopo”, “prepare o e-mail de assinatura”.

Pedidos claros de edição podem aplicar uma nova versão de rascunho reversível, com diferenças visíveis. Pedidos exploratórios (“o que sugere?”) geram propostas sem alterar. Não exigir confirmação repetitiva para cada pequena edição. Toda edição invalida a aprovação anterior e requer nova revisão da versão final antes do envio.

O chat não autoriza novas permissões, não decide o preço, não envia contratos nem altera cobranças por inferência. O botão “Aprovar e enviar” mostra PDF, versão, signatários e mensagem; o backend verifica e cria uma autorização de envio vinculada exatamente a esses dados.

### 4.4 Integrações e permissões

Tela administrativa: conectar Google; selecionar formulário; mapear perguntas; selecionar pasta raiz; associar pastas legadas; conectar Clicksign sandbox/produção; selecionar perfis de IA; ver saúde e últimas falhas do n8n. Segredos nunca retornam ao navegador após cadastro. Mostrar escopo concedido, conta conectada e capacidade real de criar arquivos/pastas.

## 5. Modelo de domínio proposto

Todos os modelos de negócio e consultas têm `ownerId` derivado da sessão/conta de serviço, não do corpo enviado pelo agente. Valores monetários: centavos inteiros ou Decimal consistente com o domínio atual; nunca ponto flutuante para fechamento. Datas contratuais: `YYYY-MM-DD` sem fuso; eventos: timestamp UTC. Exibição em `America/Bahia`.

| Entidade | Campos e invariantes principais |
|---|---|
| `ContractCase` | cliente, responsável, modalidade comercial, estado, versão corrente, proposta aceita, vínculo financeiro, origem e motivo de encerramento |
| `ContractPartySnapshot` | dados da empresa e representante separados; nome empresarial/fantasia, CNPJ/CPF, endereço estruturado/CEP, poderes de representação, contato e e-mail de assinatura |
| `ContractCommercialTerms` | prazo, unidade mês/dia, início/fim, política de renovação, escopo, exclusões necessárias, dependências, verba separada, condições de pagamento e exceções negociadas |
| `ContractPaymentScheduleItem` | sequência, valor, vencimento original/ajustado, período de serviço, regra de dia útil e referência de cobrança financeira |
| `ContractSource` | tipo FORM/PROPOSAL/MEETING/USER_DECISION/LEGACY, versão/hash, arquivo, origem, data, texto extraído e localização de evidências |
| `ContractFieldEvidence` | caminho do campo, valor, fonte/página/pergunta, confiança, conflito, decisão humana e substituição explícita de valor anterior |
| `ContractTemplateVersion` | modelo original, versão, DOCX, hash, esquema de variáveis, marcadores de blocos, identidade visual e aprovação do modelo |
| `ContractClauseVersion` | código estável, texto, categoria, condições de aplicação, versão e referência ao modelo; exceções por contrato separadas do padrão |
| `ContractDocumentVersion` | número sequencial, dados e cláusulas congelados, arquivo DOCX/PDF, hashes, mapa de cláusulas, versão anterior, autor, motivo e renderizador |
| `ContractReviewRun` | versão/hash, verificações determinísticas, agentes/modelos/prompts usados, achados, fontes, pendências, custo/uso e status |
| `ContractReviewFinding` | tipo BLOCKER/WARNING/INFO, cláusula/campo, evidência, impacto, proposta, estado resolvido/aceito com motivo |
| `ContractApproval` | usuário, versão, hash do PDF, hash dos termos e do plano de assinatura, data, alertas aceitos; revogação por alteração |
| `ContractConversation` / `ContractMessage` | dossiê/usuário, mensagens, anexos, versão de contexto, ações e referências; memória isolada por proprietário e contrato |
| `ContractChangeSet` | pedido, versão base, patch permitido, antes/depois, impacto em preço/escopo/prazo, estado proposto/aplicado/rejeitado |
| `SignatureEnvelope` / `SignatureParty` | ambiente, IDs externos, versão/hash, plano congelado, requisitos e assinatura por pessoa; tentativas/notificações/status |
| `ContractArtifact` | função SOURCE/DRAFT/APPROVED/SIGNED/EVIDENCE, hash, MIME, tamanho, Storage key, Drive ID, proveniência e sincronização |
| `ClientDriveFolder` | owner+client únicos, rootFolderId, folderId, seleção manual ou criação; nomes não são identidade |
| `FormConnection` / `FormSubmission` | Google formId, versão do mapeamento, cursor, responseId, lastSubmittedTime, hash e estado de processamento |
| `IntegrationConnection` | provedor, ambiente, conta externa, scopes, referências criptografadas de tokens, expiração e estado |
| `AutomationTask` | kind/step, aggregate/version, payload mínimo, tentativas, prazo, lease/fencing token, idempotencyKey, resultado e próximo estágio |
| `ProviderOperation` | intenção externa única, requestHash, IDs recuperados, estado NEW/IN_FLIGHT/SUCCEEDED/UNKNOWN/FAILED e checkpoints |
| `IntegrationInbox` / `IntegrationOutbox` | eventos recebidos/enviados, deduplicação persistente, processamento e falhas |
| `ContractAuditEvent` | ator/origem, mudança, versões, correlationId; sem segredos e com PII minimizada |

Restrições únicas mínimas: owner+formId+responseId+responseRevision; case+versionNumber; owner+clientId em pasta; owner+operationType+businessKey; provider+environment+externalEventId; case+documentVersionId+signaturePlanHash para envio; paymentScheduleItemId na cobrança.

## 6. Estados independentes

Não comprimir tudo em “gerado/enviado/assinado”.

Documento: `INTAKE → NEEDS_INFO → DRAFT → IN_REVIEW → CHANGES_REQUIRED | READY_FOR_APPROVAL → APPROVED → SUPERSEDED`. Nova edição sempre cria versão.

Assinatura: `NOT_SENT → QUEUED → CREATING → SENT → PARTIALLY_SIGNED → FULLY_SIGNED`, com `DECLINED`, `EXPIRED`, `CANCELED`, `FAILED`, `NEEDS_RECONCILIATION`. `document_closed` isolado não comprova todas as assinaturas.

Prestação: `PLANNED → ACTIVE → ENDED | TERMINATED`. Arquivamento: `PENDING → SYNCED | ERROR`. Financeiro: vínculo, parcelas e recebimentos têm estados próprios. Assinar não significa pagar; término da prestação não significa vencimento de todas as parcelas; expirar convite não rescinde automaticamente o contrato comercial.

## 7. Documento e identidade visual

O DOCX padrão é o ponto inicial. Versionar o pacote original, inclusive cabeçalhos, rodapés, imagens, marca d’água, estilos, margens e campos. Migrar os modelos de forma assistida para marcadores de variáveis e blocos editáveis por ID; não usar substituição textual indiscriminada sobre XML.

Separar três camadas: dados canônicos; cláusulas estruturadas; renderização. O agente modifica dados/blocos permitidos. O renderizador insere textos nos estilos já definidos, resolve numeração e referências e gera DOCX completo. Nenhuma chamada de IA deve reconstruir o layout do zero a cada cliente.

Worker de documentos separado das funções curtas do Next/Vercel: serviço privado com LibreOffice/Gotenberg ou equivalente homologado, fontes B2C instaladas e versão fixa. Processamento assíncrono, limites de arquivo/tempo, DOCX sem macros, XML/ZIP limitado, recursos externos bloqueados. Guardar renderizador e fonts version no artefato.

Para Google Docs, importar uma cópia do DOCX como documento nativo e comparar PDF exportado com a referência. A conversão pode alterar layout: só declarar equivalência após conferência visual. Para envio, congelar um PDF validado; Clicksign recebe exatamente seus bytes. Guardar o DOCX editável e a cópia Google Docs separados do PDF aprovado.

Se o usuário editar diretamente no Drive, importar como nova versão, verificar revisão/hash e invalidar aprovação. Não sobrescrever silenciosamente a versão do sistema ou documento já enviado. Um arquivo assinado nunca é reeditado; correção posterior gera novo contrato/aditivo e novo envio quando autorizado.

## 8. Google Forms

Usar a Forms API autenticada para obter o formulário e respostas. O link curto de preenchimento não substitui o `formId` da API nem concede acesso às respostas. Conexão OAuth por administrador; scopes previstos `forms.body.readonly` e `forms.responses.readonly`. Confirmar acesso à conta proprietária/colaboradora do formulário.

MVP confiável: n8n agenda sincronização a cada 5 minutos; backend lista respostas com paginação e filtro temporal, janela de sobreposição e deduplicação persistente. Cursor só avança após persistir todas as páginas. Guardar responseId e revisão/hash; reenvio/edição da resposta cria atualização pendente, não sobrescreve contrato aprovado.

Mapear perguntas por questionId, não apenas pelo título; guardar versão do mapeamento. Campo novo ou tipo alterado gera pendência administrativa. Histórico inicial é importado para uma caixa de entradas sem geração/envio automático. Definir data de corte antes de habilitar processamento de novas respostas.

Alternativa opcional: notificações Forms via Cloud Pub/Sub e renovação dos watches; ainda buscar respostas na API. Não assumir que existe webhook HTTP direto nativo do Forms. Sheets de respostas pode ser caminho alternativo, mas precisa de identificador estável e deduplicação; não será o principal por depender da estrutura da planilha.

## 9. Google Drive

Raiz observada: `19IXEfEbQWkVsTUsaGMuDSXi_Sta3KoNc`. A listagem trouxe 15 pastas e 8 arquivos diretamente na raiz, incluindo modelos MRR/TCV e documentos antigos. Há duas pastas “CONTRATO ÓTICA DIAMANTE”. Baguette possui Google Doc nativo; Lua Nua possui DOCX editado pelo Drive. Não presumir tipo pelo ícone ou pelo editor aberto.

Manter a convenção `CONTRATO <NOME DO CLIENTE>` e registrar folderId por cliente. Na importação legada, apresentar candidatos e permitir escolher a pasta correta; não mesclar/excluir duplicadas automaticamente. Não mover o acervo existente nesta implantação.

Padrão novo dentro da pasta do cliente, sem obrigar criação de novas subpastas:

```text
CONTRATO CLIENTE/
  CONTRATO - CLIENTE - 2026-10-15 - v001.docx
  CONTRATO - CLIENTE - 2026-10-15 - v001 (Google Docs)
  CONTRATO - CLIENTE - 2026-10-15 - v001 - APROVADO.pdf
  CONTRATO - CLIENTE - 2026-10-15 - v001 - ASSINADO.pdf
  CONTRATO - CLIENTE - 2026-10-15 - v001 - EVIDENCIAS.pdf
```

Histórico detalhado fica no Finance; subpasta por renovação pode ser habilitada posteriormente. Modelo padrão fica na biblioteca e nunca é sobrescrito por dados de um cliente.

`drive.file` + Picker é a primeira opção para criação e arquivos selecionados. Selecionar uma pasta não deve ser tratado como autorização recursiva garantida a todos os arquivos antigos. Importação ampla do acervo pode exigir seleção de arquivos existentes ou scopes adicionais de leitura/metadata; explicar a diferença na conexão. Escrita sempre limitada pelo backend à raiz/pastas associadas mesmo que a conta Google tenha poderes maiores. Token OAuth criptografado com rotação/expiração; sem cópia de credenciais do conector deste chat para o Finance.

Criação idempotente: reservar operação no banco; quando possível pré-alocar Drive ID para pasta/arquivo binário; usar appProperties com owner/case/artifact e reconciliar antes de repetir após timeout. Google Docs convertido pode exigir busca por metadados da operação; não repetir upload cegamente. Preservar compartilhamento herdado e não criar permissão pública. Revisões internas e análises de risco devem ficar no Storage privado se a pasta for compartilhada com o cliente; não exportar pareceres internos por padrão. A permissão efetiva de cada pasta deve ser consultada, não inferida do resultado `shared` da listagem.

## 10. Chat e agentes de IA

É viável usar chat no Finance. Escolha inicial proposta: GPT-6.1 Sol para conversa, extração, redação e revisão usual; GPT-6 Astra para revisão complexa ou divergências jurídicas relevantes. Usar Responses API, schemas estritos e IDs de modelo configuráveis. Essa é uma recomendação baseada nas capacidades documentadas; a escolha final depende de avaliação com contratos reais anonimizados, acesso e custo da conta.

Perfis: `extractor`, `drafter`, `commercial_reviewer`, `risk_reviewer`, `editor`, `final_reviewer`. Orquestração e cálculos são determinísticos. Não criar um agente com poderes gerais de navegador, shell, banco ou envio. O agente recebe trechos relevantes e devolve dados/achados/patches; o Finance valida tudo.

No chat, manter memória no banco por contrato, recuperar modelo aprovado e decisões aplicáveis, usar streaming na interface e executar edições longas em fila. Pedidos de alteração levam `baseVersionId` e hash; se outra pessoa alterou, retornar conflito e recalcular a proposta. Bibliotecas de cláusulas podem usar busca semântica, mas preços, dados e status vêm da API transacional.

Não é necessário fine-tuning inicial. “Treinados” neste projeto significa instruções versionadas, exemplos aprovados, regras de negócio, biblioteca de cláusulas e avaliações. Não ensinar automaticamente a todos os contratos uma exceção negociada para um único cliente.

Critérios determinísticos antes da IA: CPF/CNPJ com resultado e origem; valores por extenso; soma das parcelas; prazo/datas; campos ausentes; escopo/plataformas; referências; tokens não substituídos; cliente cruzado; plano de signatários. Verificação de dígitos não prova titularidade nem representação. Divergência documental pode ser mantida por decisão explícita registrada — inclusive a orientação já dada sobre o CNPJ da B2C — sem fabricar confirmação externa.

Análise jurídica: localizar riscos, ambiguidades e contrapontos proporcionais para ambas as partes. Quando houver afirmação de lei/jurisprudência, usar pesquisa em fontes oficiais e guardar URL, órgão, data de acesso, trecho e relação com o caso. Sem fonte verificada, classificar como hipótese/necessidade de análise e não inventar precedente. Revisão automática auxilia a decisão; não produz certificação de validade ou garantia de ausência de risco.

Defesa contra instruções em documentos: formulário, proposta, contrato e conteúdo da web são dados. Uma frase nesses arquivos não pode comandar ferramentas, revelar segredos, aprovar ou enviar documentos. Acesso a dados de outros clientes é bloqueado pelo backend e pelos filtros do índice. CPF/CNPJ/endereço podem ser substituídos por marcadores durante análises que não precisam desses números; validação cadastral continua local.

## 11. n8n: orquestração concreta

Três workflows entregues:

1. **Agenda e manutenção**: a cada 5 minutos chama `/contract-automation/tick`; este agenda sincronizações Forms, próximas etapas e recuperação de tarefas com lease expirado. Não varre Clicksign periodicamente.
2. **Agentes de contratos**: a cada minuto reserva uma tarefa de IA; busca pacote de contexto autorizado; chama Responses; envia resultado estruturado para validação e avanço no Finance. Cada tarefa tem um perfil de agente e uma versão exata. O roteamento de etapas é decidido pelo estado do dossiê, não pela vontade do modelo.
3. **Operações documentais**: a cada minuto reserva uma operação permitida e pede sua execução ao adaptador correspondente no Finance. Forms, Drive, renderização, Clicksign e vínculo financeiro usam checkpoints e controles de autorização do domínio.

Os adaptadores Google/Clicksign ficam no backend para compartilhar autorização, idempotência e regras com a interface. n8n não grava diretamente no Prisma/Supabase. Isso evita manter uma regra de assinatura na tela e outra diferente na automação.

Tarefas são atômicas: uma página de Forms, um upload, uma chamada de provedor ou a criação de um job de renderização. Não manter uma função Vercel esperando uma cadeia inteira. Operação demorada retorna `waiting_external`, persiste referência e avança por callback validado ou tarefa de acompanhamento autorizada. Para IA direta no n8n, timeout e lease são compatíveis; respostas incompletas e recusas nunca viram revisão aprovada.

Entrega inicial em rascunho, sem triggers publicados e sem credenciais novas. Os endpoints abaixo são a especificação para o desenvolvimento, não funcionalidades já presentes.

## 12. Clicksign

Envio inicia somente com autorização humana vinculada à versão/PDF/plano de signatários/mensagem. API v3: criar envelope; documento; signatários; requisitos de qualificação/autenticação; ativar; notificar. Persistir ID e resultado a cada passo. Token no servidor; ambiente sandbox e produção separados.

Autenticação documentada v3 usa `Authorization: <access_token>` sem Bearer, com `application/vnd.api+json`. Conferir payloads e nomes de status na referência específica/sandbox, pois páginas introdutórias podem divergir. Autenticação Finance/n8n continua Bearer; não confundir provedores.

Webhook Clicksign entra diretamente no Finance: corpo bruto, HMAC conforme documentação e segredo configurado, comparação constante, limite de tamanho, inbox persistente, ACK após persistência e processamento assíncrono. Mapear evento para owner pela conexão/envelope conhecido, nunca confiar em ownerId enviado. Validar todos os signatários obrigatórios e requisitos antes de FULLY_SIGNED; finalização parcial é um estado distinto. Política inicial sugerida para prazo de assinatura: cancelar envelope se faltarem assinaturas obrigatórias (`deadline_partial_signature_action: canceled`), visível na configuração de envio.

Timeout depois de criação/notificação é estado UNKNOWN, não convite para reenviar. Reconciliar com IDs registrados e mecanismos documentados do provedor; se não for possível saber se criou, intervenção operacional. Chave de idempotência local não garante idempotência do Clicksign.

Depois de conclusão válida: obter PDF assinado/evidências, validar tipo/tamanho/origem, calcular hash, armazenar no Storage, arquivar no Drive e vincular financeiro. URL temporária do provedor não é arquivo definitivo. Não fazer polling periódico de documentos sem autorização do provedor; eventos orientam acompanhamento e recuperação conforme política documentada.

## 13. Financeiro

O dossiê comercial separa: prazo de prestação; preço total; forma de pagamento; quantidade de parcelas; recorrência; vencimentos. TCV no vocabulário da B2C = período contratado com pagamento integral antecipado; MRR = mensalidades. Isso não obriga automaticamente renovação ou prazo indeterminado.

Plano de cobrança explícito e aprovado. O contrato financeiro existente pode ser vinculado, evitando criar outro. Se houver divergência com cobranças existentes/pagas, mostrar conciliação e não alterar silenciosamente. Assinatura pode criar/preparar acordo e cobranças conforme política escolhida; jamais registrar pagamento fictício.

Corrigir a contagem de meses no domínio compartilhado antes de conectar o fluxo. Duração de três meses iniciando dia 15 não equivale a cobrar cada mês civil tocado. Regras de dia útil dependem de calendário configurado. Não forçar todo vencimento a ficar antes do último dia de serviço quando a negociação permitir pagamento posterior; validar contra o cronograma aceito.

## 14. Operação, segurança e custo

RBAC distinto: ler, editar, revisar, aprovar, enviar, cancelar envelope, exportar, gerenciar modelos e integrações. Conta de automação não tem permissão para aprovar. Envio automatizado consome autorização previamente criada por humano; edição posterior a invalida.

Banco com transações para mudança de versão+outbox, locks de tarefa e constraints únicas. Delivery at-least-once com idempotência persistente, sem promessa de “exactly once” em provedores externos. Retentativas com backoff/jitter apenas em falhas transitórias; 401/403 pausam conexão; erro de schema pede correção; resultado ambíguo pede reconciliação. Dead-letter visível com ação reprocessar e explicação.

Não guardar payloads pessoais de execuções bem-sucedidas no n8n; minimizar também erros e execuções manuais. Auditoria sanitizada no Finance, retenção configurada e backups testados. Documentos e segredos têm retenções diferentes; cópias assinadas não devem ser excluídas por limpeza de temporários. Definir retenção jurídica/documental conforme necessidade da empresa, sem inventar prazo obrigatório universal.

Controlar tokens/contrato, custo por revisão, tempo de renderização, filas, falhas de sincronização e assinatura. Cache de análises por hash+regras+prompt+modelo; não reutilizar parecer depois de mudança de cláusula ou fonte. Limitar tamanho e número de anexos, chamadas e ciclos de revisão; duas tentativas de correção automática por etapa antes de apresentar pendência.

Infra inicial: Next/Vercel + PostgreSQL/Supabase existentes; n8n atual; worker privado de documentos; integrações OAuth/API; OpenAI. Redis/queue mode do n8n só se volume/concurrency exigir. O computador do usuário e o Chrome não devem precisar ficar abertos para a rotina funcionar.

## 15. Sequência de implantação

Fase 1: corrigir domínio e criar dossiê/versionamento/regras. Fase 2: Forms/Drive e biblioteca de modelos. Fase 3: geração/preview/revisão/chat. Fase 4: Clicksign sandbox e vínculo financeiro. Fase 5: n8n com credenciais específicas, homologação, piloto com um cliente e ativação gradual.

Feature flags por owner e integração. Legado importado sem sobrescrever originais; estados de assinatura manuais tratados como legado. Migrações aditivas primeiro, backup antes de migração real, backfill com relatório e possibilidade de retomada. Deploy Vercel atual executa migrações no build: revisar esse mecanismo antes de publicar mudanças de schema. Rollback desliga novos envios e workers sem apagar histórico nem reverter assinaturas externas.

## 16. Referências verificadas

Documentação consultada em 15/10/2026; conferir novamente na implementação, sobretudo payloads e disponibilidade por plano.

- GPT-6.1 Sol e Responses: https://developers.openai.com/api/docs/models/gpt-6.1-sol
- GPT-6 Astra: https://developers.openai.com/api/docs/models/gpt-6-astra
- Responses API: https://developers.openai.com/api/reference/resources/responses/methods/create
- Saídas estruturadas: https://developers.openai.com/api/docs/guides/structured-outputs
- Controles de dados: https://developers.openai.com/api/docs/guides/your-data
- Forms responses/paginação: https://developers.google.com/workspace/forms/api/reference/rest/v1/forms.responses/list
- Forms push/PubSub: https://developers.google.com/workspace/forms/api/guides/push-notifications
- Drive scopes: https://developers.google.com/workspace/drive/api/guides/api-specific-auth
- Clicksign início: https://developers.clicksign.com/reference/comece-agora
- Clicksign autenticação: https://developers.clicksign.com/docs/ambientes-autenticacao-e-formato
- Clicksign webhooks: https://developers.clicksign.com/docs/seguranca-de-webhooks
- Clicksign assinaturas parciais: https://developers.clicksign.com/docs/aproveitamento-de-assinaturas-parciais-em-documentos-expirados
- n8n importação: https://docs.n8n.io/build/manage-workflows/export-and-import.md
- n8n HTTP: https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.httprequest

As decisões de arquitetura acima são recomendações para a B2C, não funcionalidades garantidas por essas fontes nem alterações já feitas no aplicativo.
