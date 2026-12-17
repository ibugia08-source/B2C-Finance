# Etapa 3 — Google Forms e Drive (15/10/2026)

Branch local `feat/contratos-etapa-1-dominio`, a mesma das Etapas 1 e 2. Nada
foi publicado. A migração foi aplicada só no banco de testes local. Nenhum
workflow n8n foi ativado e nenhuma chamada ao Google real foi feita: os testes
usam um Google **simulado** no transporte HTTP.

## Situação

| Parte | Código e testes automatizados | Google real |
|---|---|---|
| Conexão OAuth | pronta | **não testada**: faltam as credenciais do cliente OAuth |
| Forms | pronto | **não testado** |
| Drive (raiz, pastas, arquivamento de teste) | pronto | **não testado** |
| Acervo (inventário assistido) | pronto | **não testado**. Com `drive.file`, o acervo antigo não fica visível (ver "Decisão pendente") |
| Seletor do Google (Picker) | pronto (complemento de 15/10/2026, ver abaixo); o lado do navegador não roda nos testes automáticos | **não testado** |

## Telas

| Tela | Para quê | Permissão |
|---|---|---|
| Configurações → Integrações → **Google** (`/configuracoes/integracoes/google`) | conectar/reconectar/desconectar; conta, permissões concedidas e estado; formulário (validação, mapeamento versionado, data de corte, histórico, sincronizar, pausar); pasta raiz; saúde da configuração (sem valores) | ver: `integracoes.visualizar`; agir: `integracoes.gerenciar` |
| Contratos → **Entradas** (`/contratos/entradas`) | respostas do Forms, campos faltantes, sugestões de cliente, vincular, abrir dossiê, ignorar, "completar ficha e gerar" | ver: `contratos.visualizar`; agir: `contratos.editar` |
| Contratos → **Pastas dos clientes** (`/contratos/pastas`) | vincular pasta existente, criar `CONTRATO <cliente>`, escolher entre homônimas, permissões da pasta, arquivo de teste e arquivamento (só com raiz de homologação) | idem |
| Contratos → **Acervo** (`/contratos/acervo`) | inventário retomável, tipo (Google Docs/DOCX/PDF), hash, sugestão de cliente, confirmação manual | idem |

## Permissões Google e justificativa

| Funcionalidade | Escopo | Classificação Google | Por quê |
|---|---|---|---|
| Conta conectada | `openid`, `email` | login | mostrar a conta; `sub` estável identifica a conta |
| Forms | `forms.body.readonly` | não publicada nas páginas consultadas; a fonte é o painel do projeto (provavelmente "sensível"; não está na lista de restritos) | ler perguntas e `questionId` |
| Forms | `forms.responses.readonly` | idem | ler respostas. Somente leitura: nada é alterado no formulário |
| Drive | `drive.file` | não sensível (documentação do Drive) | criar pastas e arquivos e ler os que o Finance criou ou que foram concedidos ao app pelo seletor |

- **Não pedimos** `drive`, `drive.readonly` nem `drive.metadata.readonly`, classificados como "restricted" pelo Google.
  - Restricted só exige **avaliação de segurança** (renovada a cada 12 meses) quando o app acessa esses dados por um servidor de terceiros.
  - Exceções do Google: uso pessoal (menos de 100 usuários), apps em desenvolvimento/teste, apps internos de um Workspace/Cloud Identity e apps marcados como confiáveis pelo administrador.
  - Como não pedimos nenhum desses escopos, isso não se aplica hoje.
- **Escopos sensíveis** (provavelmente os do Forms) pedem **verificação do app**, **salvo as mesmas exceções**.
  - Para uso interno da B2C, a configuração mais simples é app **Interno**, se a conta for de Workspace, ou **Externo em Teste**.
  - Fora disso, um app não verificado mostra o aviso de "app não verificado" e tem um teto de 100 novos usuários na vida do projeto.
- **Modo Teste:** autorizações de usuários de teste **vencem em 7 dias**, exceto quando o app pede só nome, e-mail e perfil. O Finance pede mais que isso, então em Teste a conexão precisa ser refeita semanalmente.
- A autorização é **incremental**: a tela pede só as funcionalidades marcadas (`include_granted_scopes=true`).
- O Google permite desmarcar escopos. O Finance lê o `scope` devolvido, mostra o que ficou de fora e bloqueia a funcionalidade antes de chamar o Google.

### Seletor oficial do Google (Picker) — implementado em 15/10/2026

A orientação foi ajustada: o access token necessário ao Picker pode existir no navegador, com estas regras.

- **Origem do token:** pedido no próprio navegador pelo Google Identity Services, só com `drive.file` e `include_granted_scopes: false`.
  - O padrão do Google é `true`, que traria Forms junto.
  - O componente confere o `scope` devolvido: se vier qualquer coisa além de `drive.file`, a seleção é interrompida, o token é descartado da memória e a pessoa recebe a explicação. **Não há revogação automática** (ver "Correção de 15/10/2026" abaixo).
  - O Google não documenta reduzir escopos na renovação, então o token do servidor (que tem Forms) **nunca** é entregue ao navegador.
- **Ciclo de vida:** o token fica só numa variável do componente (memória). Não vai para URL, localStorage, log ou analytics. Ao encerrar a seleção (escolheu, cancelou, fechou ou deu erro) ele é **descartado da memória, sem revogar**.
- **Correção de 15/10/2026 (Etapa 5):** a versão anterior revogava o token do Picker depois de cada escolha. Segundo a documentação do Google Identity Services, `google.accounts.oauth2.revoke` revoga **todas** as permissões que o usuário concedeu ao aplicativo, o que inclui as usadas pela conexão de servidor do Finance (Forms e Drive). Agora:
  - nenhuma revogação acontece como rotina de encerramento do Picker;
  - permissão inesperada interrompe o fluxo sem revogação silenciosa;
  - revogação só existe na ação explícita **Desconectar**, cuja confirmação explica o alcance (todas as permissões do Finance para aquela conta);
  - regressão em `tests/contratos-picker-drive.test.ts`: o GIS é simulado e o teste falha se `revoke` for chamado, e uma varredura do código garante que o endpoint de revogação só é usado por `disconnectGoogle`.
  - o ciclo de vida está em `src/lib/google/picker-token.ts` (puro e testável).
- **O que nunca sai do servidor:** refresh token, segredo OAuth e chave de criptografia.
- **Configuração pública:** o servidor entrega client id, chave pública do Picker e número do projeto, mais um **tíquete assinado** (usuário + dono + finalidade + prazo de 10 min).
- **Revalidação no servidor:** os IDs escolhidos voltam ao servidor com o tíquete e são revalidados com a conexão do Finance.
  - ID que o Finance não enxerga (escolhido com outra conta, forjado ou sem acesso) é recusado.
  - Depois valem as regras de sempre: raiz validada; pasta do cliente dentro da raiz, gravável e sem outro cliente.
- **Sem acesso recursivo:** a documentação do Google não diz que escolher uma pasta dá acesso ao conteúdo dela.
  - O inventário só lista o que o Finance consegue acessar.
  - A tela orienta a selecionar explicitamente os arquivos antigos que faltarem.
- **Homônimas:** pastas com o mesmo nome continuam exigindo escolha pelo ID.
- **Onde aparece:** raiz em Integrações → Google, pasta do cliente em Pastas dos clientes, e acervo com seleção múltipla de pastas, Google Docs, DOCX e PDF.

## Regras implementadas

**Conexão**
- state de 32 bytes:
  - o banco guarda só o hash;
  - uso único, por consumo atômico, válido por 10 minutos;
  - preso ao usuário e ao navegador que iniciou, por um nonce em cookie httpOnly com path restrito.
- PKCE S256. `GOOGLE_OAUTH_PKCE=0` desliga, porque a documentação do Google para cliente web não cita PKCE.
- Tokens cifrados com AES-256-GCM, com AAD por conexão e finalidade, em uma tabela que nenhuma tela lê.
- Recusa e erro:
  - nenhum token vai para resposta, log ou auditoria. O callback devolve só um código de resultado (`?google=ACTIVE`, `CONSENT_DENIED`…);
  - consentimento negado não altera nada;
  - outra conta Google exige desconectar antes.
- Renovação: 401 renova uma vez. Se o Google recusar o refresh (`invalid_grant`), a conexão fica `NEEDS_RECONNECT` e **nenhuma chamada tenta de novo** (critério C46). O tick conta `pausedConnections`.
- 403 de escopo → `INSUFFICIENT_SCOPE`, com a funcionalidade afetada.
- Desconectar revoga no Google e apaga os tokens locais mesmo se a revogação falhar (avisa). É a **única** revogação do Finance; a confirmação diz que ela vale para todas as permissões dadas ao Finance por aquela conta (servidor e seletor).

**Forms**
- **Identificação do formulário:** aceita só o `formId` da URL de edição. O link curto `forms.gle/o5zAJq5vuJX9jQVT6` é recusado com orientação, porque não é o `formId` da API.
- **Mapeamento:** por `questionId`, **versionado e imutável** (gatilho no banco).
  - Só aceita campos de empresa e representante, cada um uma vez. Nenhum campo comercial.
  - Cada revisão de resposta guarda a versão do mapeamento com que foi lida.
- **Mudança no formulário:** pergunta mapeada removida ou com tipo alterado → `NEEDS_MAPPING`, e a sincronização para.
- **Sincronização em janelas:** cada página é uma tarefa `forms_sync_page` da **fila da Etapa 2**, a mesma usada pelo n8n e pelo botão "executar agora".
  - Respostas, avanço da página e próxima página são gravados na mesma transação.
  - O cursor só avança quando **todas** as páginas foram gravadas, e passa a ser o **início** da janela.
  - A próxima janela volta 10 minutos (sobreposição); a deduplicação por `responseId` + hash absorve a repetição.
  - Uma varredura completa por dia cobre respostas editadas, porque a documentação não diz que data o filtro `timestamp` compara.
- **Resposta editada:** vira nova revisão e a anterior fica como `SUPERSEDED` (gatilho no banco). Se já há dossiê, as mudanças viram **evidências pendentes**; partes, termos e versões não mudam. Com contrato aprovado ou enviado, a nota diz isso explicitamente.
- **Data de corte:** explícita e obrigatória para ativar o incremental (CHECK no banco).
  - Antes do corte, ou sem corte, é histórico: só Entradas, sem dossiê nem fato para a automação.
  - A partir do corte (decisão de 29/10/2026): a resposta também fica **só nas Entradas**, sem dossiê, cliente, fonte, fato ou tarefa documental. O dossiê `INTAKE` (sem vincular cliente automaticamente — pode usar o vínculo escolhido pela pessoa antes de gerar —, sem modelo e sem condição comercial gerados automaticamente) e o fato `contract.intake_received` só nascem quando a pessoa clica em **"Gerar contrato"**; a ação é idempotente (duplo clique devolve o mesmo dossiê).
- **Cliente:** nunca vinculado sozinho. A tela **sugere** por documento ou nome.
  - O vínculo é explícito.
  - CNPJ de outro cliente, ou diferente do cadastro escolhido, exige confirmação.

**Drive**
- **Raiz:** validada (é pasta, fora da lixeira, aceita filhos), com as permissões efetivas lidas. Os e-mails aparecem reduzidos, como `d…@dominio`.
- **Pasta do cliente:** vínculo por `folderId`, validado dentro da raiz subindo os pais; pai inacessível = recusa. Também precisa ser gravável e não estar ligada a outro cliente.
- **Criar `CONTRATO <CLIENTE>`:**
  - exige confirmar que não há pasta antiga, porque com `drive.file` ela pode existir sem aparecer;
  - com homônimas na raiz não cria nada: fica `NEEDS_CHOICE` e a pessoa escolhe pelo ID ou confirma criar outra (duas "Ótica Diamante": nada é unido nem excluído);
  - a criação usa ID pré-alocado (`generateIds`) gravado antes, mais `appProperties` do Finance.
- **Timeout depois de criar ou enviar:** a tarefa volta para a fila e o adaptador **confere pelo ID** antes de qualquer escrita (C27). Esgotadas as tentativas, vai para conciliação humana.
- **Arquivamento por versão:** artefato a partir do DOCX da versão (`CONTRATO - CLIENTE - data - v001.docx`) ou arquivo de teste PDF, só com raiz de homologação.
  - A prévia mostra as permissões, inclusive as herdadas, e a confirmação guarda o hash delas.
  - O upload é binário, sem conversão.
  - Depois do upload, o md5 do Drive é conferido com o arquivo privado.
- **O que bloqueia o arquivamento:**
  - pasta com acesso "qualquer pessoa com o link";
  - permissão alterada desde a prévia;
  - análise interna: `INTERNAL_ANALYSIS` só pode ser `PRIVATE_ONLY` (CHECK no banco).
- **O que o código nunca faz:** mover, excluir, mandar para a lixeira ou alterar permissão. Não há função para isso.

**Acervo**
- Inventário retomável (fila de pastas + `pageToken`, até 2 níveis).
- Tipo pelo `mimeType`: Google Docs ≠ DOCX ≠ PDF.
- Hash: sha256 do conteúdo para binários; para Google Docs, sha256 da exportação DOCX, com formato e versão anotados.
- Sugestão de cliente pelo nome da pasta ou do arquivo; confirmação manual do cliente e da pasta.
- **Assinatura nunca inferida:** `signatureEvidence` só aceita `NOT_ASSESSED` (CHECK no banco).
- Não cria dossiê, tarefa, cobrança nem envio. O vínculo financeiro do legado é da Etapa 8.
- Não usa a fila, por ser interativo. Nenhum `kind` novo foi criado, o que preserva os workflows.

## Pendências da Etapa 2, agora fechadas

- **`CONTRACT_AUTOMATION_LEASE_SECRET`:**
  - **Em produção é obrigatório.** Sem ele, o claim responde 503 `automation_not_configured` antes de gravar qualquer coisa. Não há queda para `SESSION_SECRET`.
  - Fora de produção, cai para `SESSION_SECRET`.
  - Rotação: o segredo atual passa para `_PREVIOUS` e o novo assume. Reservas em andamento continuam válidas, porque o banco compara o hash do token. A repetição de um claim antigo tenta os dois segredos.
  - A tela mostra a origem do segredo, sem o valor.
- **Conciliação manual:**
  - Exige referência (≥ 3 caracteres) e justificativa (≥ 10), além de uma pessoa identificada na UI. A gravação registra quem decidiu, quando, a referência e a justificativa (CHECK no banco).
  - "Aconteceu" é recusado para `clicksign_*` (envio e assinatura só com evidência do provedor), para `drive_*` e `forms_sync_page` (o adaptador confere sozinho) e para renderização e vínculo financeiro (etapas futuras).
  - Nunca muda estado de documento, assinatura ou aprovação.
- **Drift antigo do schema:** continua fora (dois `DROP INDEX` em `User` e `DROP DEFAULT` em `ClientStatusHistory.updatedAt`). O `migrate diff` depois das três migrações mostra exatamente essas três linhas. Decidir à parte.

## Migração `20261015220000_contract_google_forms_drive`

- **Escopo:** aditiva, com 12 enums e 12 tabelas novas. Em `ContractProviderOperation` (Etapa 2, ainda não publicada) entram 6 colunas opcionais. Nenhuma tabela publicada muda.
- **Invariantes no banco:**
  - corte obrigatório para `ACTIVE`;
  - uma janela aberta por formulário (índice único parcial);
  - mapeamento e revisões imutáveis (gatilhos);
  - análise interna sempre privada;
  - assinatura do legado não avaliada;
  - conciliação com referência e justificativa.
- RLS ligado em todas as tabelas novas.
- **Antes de qualquer banco real:** backup e revisão do SQL. O `npm run build` da Vercel aplica migrações, e a trava `tests/vercel-build.test.ts` foi atualizada.

## Guia de configuração no Google Cloud

Faça isso com a conta Google que **tem acesso ao formulário e à pasta de teste**. Não envie nenhum valor pelo chat: as variáveis vão para o `.env` local ou para a Vercel.

1. **Projeto:** crie ou escolha um projeto em console.cloud.google.com, de preferência um projeto separado para homologação.
2. **APIs** (APIs e serviços → Biblioteca): ative a **Google Forms API**, a **Google Drive API** e a **Google Picker API** (exigida pelo seletor).
3. **Tela de consentimento** (Google Auth Platform):
   - **Branding:** nome "B2C Finance (homologação)" e e-mail de suporte.
   - **Público:**
     - **Interno**, se a conta for de um Google Workspace com organização: sem a tela de app não verificado e sem a expiração de 7 dias do modo Teste.
     - Caso contrário, **Externo** em modo **Teste**, adicionando a conta como usuário de teste (até 100).
     - Em Teste, a autorização **vence em 7 dias**, porque pedimos mais que nome, e-mail e perfil. O Finance mostra "Reconectar".
   - **Acesso a dados:** adicione `openid`, `.../auth/userinfo.email`, `.../auth/forms.body.readonly`, `.../auth/forms.responses.readonly` e `.../auth/drive.file`. Confira no painel a classificação que o Google mostra para os escopos do Forms.
4. **Cliente OAuth** (Clientes → Criar), tipo **Aplicativo da Web**.
   - Em **Origens JavaScript autorizadas** (o Picker pede o token no navegador): `http://localhost:3100` (local) e `https://<domínio de homologação>`.
   - Em **URIs de redirecionamento autorizados**:
   - local: `http://localhost:3100/api/integrations/google/callback`
   - homologação: `https://<domínio de homologação>/api/integrations/google/callback`
   - produção, só quando for publicar: `https://<domínio de produção>/api/integrations/google/callback`
5. **Variáveis** (modelo em `.env.example`):
   - `GOOGLE_OAUTH_CLIENT_ID` e `GOOGLE_OAUTH_CLIENT_SECRET`, do cliente criado;
   - `GOOGLE_OAUTH_REDIRECT_URI`, exatamente igual à URI cadastrada;
   - `CONTRACT_INTEGRATION_ENCRYPTION_KEY`: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`;
   - `CONTRACT_AUTOMATION_LEASE_SECRET`, se for testar a fila pelo n8n;
   - `GOOGLE_PICKER_API_KEY` e `GOOGLE_CLOUD_PROJECT_NUMBER` (próximo passo).
6. **Chave de API do Picker** (Credenciais → Criar → Chave de API), com as restrições indicadas pelo Google:
   - **Restrições de aplicativo → Sites:** `http://localhost:3100/*` (local), `https://<domínio de homologação>/*` e `https://docs.google.com/*`. O Picker roda num iframe do docs.google.com, e sem essa entrada o Google responde "API developer key is invalid".
   - **Restrições de API:** só **Google Picker API**.
   - Essa chave é pública por natureza e fica no navegador; a restrição é a proteção dela.
   - O **App ID** do Picker é o **número do projeto** (Painel do projeto → "Número do projeto") → `GOOGLE_CLOUD_PROJECT_NUMBER`.
7. Ao recriar ou rotacionar o cliente OAuth, a conexão precisa ser refeita. Existem no máximo 100 refresh tokens por conta e cliente; o mais antigo é invalidado.

## Roteiro de homologação real

Pré-requisitos:
- ambiente de homologação ou local com **banco que não é produção**;
- um **formulário exclusivo de teste**: uma cópia do formulário de referência, com respostas fictícias;
- uma **pasta exclusiva de teste**, nunca o acervo real.

Se o teste exigir o acervo, só leitura e só depois da decisão sobre o acesso.

| # | Passo | Resultado esperado | Critério |
|---|---|---|---|
| 1 | Configurações → Integrações → Google: conferir "Saúde" | cliente OAuth e chave "configurados" | — |
| 2 | Conectar com Forms e Drive marcados | conta e 3 funcionalidades ✓; `?google=ACTIVE` | — |
| 3 | Repetir desmarcando o Drive no Google | "Permissão faltando"; Drive ✗; ações de Drive bloqueadas | acesso insuficiente |
| 4 | Clicar em "Cancelar" no consentimento | "Consentimento negado"; conexão anterior intacta | — |
| 5 | Colar `https://forms.gle/…` | recusado com orientação | — |
| 6 | Colar a URL de **edição** do formulário de teste | título e perguntas com `questionId` | — |
| 7 | Mapear e salvar; mudar um campo e salvar de novo | v1 e depois v2 | mapeamento versionado |
| 8 | Ter 3 respostas antigas; clicar em "Importar histórico" | 3 entradas "histórico", sem dossiê | histórico só como importação |
| 9 | Definir data de corte = agora e ativar | estado "Incremental ativo" | data de corte explícita |
| 10 | Enviar 1 resposta nova; "Sincronizar agora" duas vezes | 1 entrada "nova" na lista, **sem dossiê**, sem cliente vinculado automaticamente; sem duplicata. Dossiê INTAKE só ao clicar "Gerar contrato" (uma vez, mesmo com duplo clique; usa o cliente se a pessoa o vinculou antes) | C01 |
| 11 | Editar essa resposta no Forms; sincronizar | revisão 2; sem dossiê: só a lista; com dossiê já gerado: evidência pendente, ficha intacta | resposta alterada |
| 12 | Vincular a um cliente existente com o mesmo CNPJ | só por clique; CNPJ divergente pede confirmação | sem união automática |
| 13 | Remover a pergunta mapeada no Forms; sincronizar | "Formulário mudou"; sincronização parada | mudança de mapeamento |
| 14 | Raiz = pasta de teste (homologação) | permissões listadas; "pode criar pastas" | — |
| 15 | Criar duas pastas "CONTRATO TESTE DIAMANTE" na raiz de teste pelo Finance; pedir criação para o cliente "Teste Diamante" | "Escolher entre homônimas", nada criado | C25 |
| 16 | Criar pasta para outro cliente de teste | 1 pasta `CONTRATO <CLIENTE>` com a marca do Finance | — |
| 17 | Vincular uma pasta de fora da raiz | recusado | fora da raiz |
| 18 | Gerar arquivo de teste → Arquivar → conferir permissões herdadas → confirmar | 1 PDF na pasta; nenhuma permissão nova; md5 conferido | — |
| 19 | Compartilhar a pasta de teste como "qualquer pessoa com o link" e tentar arquivar | bloqueado | C26 |
| 20 | Em myaccount.google.com/permissions, remover o acesso do app; sincronizar | "Reconectar"; nada tenta de novo; `pausedConnections` = 1 no tick | C46 |
| 21 | Abrir o seletor (Picker), escolher uma pasta e depois cancelar outro seletor; em seguida "Sincronizar agora" | conexão continua ACTIVE; Forms sincroniza; nada revogado em myaccount.google.com/permissions | Picker não revoga |
| 22 | Se possível, conta de teste com outra permissão já concedida ao app: abrir o seletor | se o Google devolver escopo além de `drive.file`, seleção interrompida com explicação; conexão continua ACTIVE | sem revogação silenciosa |
| 23 | Desconectar (ler a confirmação) | confirmação explica o alcance; tokens apagados; acesso revogado no Google; Forms/Drive param | revogação só explícita |

Os critérios C27 (timeout após upload) e "retomada sem duplicar" não são reproduzíveis com segurança no Google real. Eles estão cobertos pelos testes com o Google simulado.

## Validado com simulação × com Google real

- **Simulação** (`tests/contratos-google.test.ts`, 23 testes): estes passam com o Google simulado em `tests/support/fake-google.ts`, que imita OAuth, Forms (paginação, `pageToken` preso ao filtro, filtro `timestamp >=`) e Drive (regra do `drive.file`, IDs pré-alocados, `appProperties`, permissões herdadas, md5):
  - os cenários de OAuth, Forms, Drive e acervo descritos acima;
  - o isolamento entre donos;
  - a fila da Etapa 2 pela API do n8n;
  - a conciliação e o segredo do lease.
- **Google real: nada validado.** Faltam o cliente OAuth, o formulário de teste e a pasta de teste. Formatos e erros foram conferidos com a documentação oficial atual (15/10/2026); diferenças reais podem aparecer na homologação.

## Pendências para concluir a Etapa 3

1. Criar o cliente OAuth, a tela de consentimento e a chave do Picker (guia acima), e configurar as variáveis no ambiente de homologação.
2. Homologação real com formulário e pasta exclusivos de teste (roteiro acima, mais o seletor). Pontos a confirmar no Google real:
   - se o Google aceita PKCE neste cliente web;
   - se a edição de uma resposta mantém o `responseId`;
   - se o token do GIS com `include_granted_scopes: false` volta só com `drive.file`;
   - que fechar o seletor não afeta a conexão do servidor (passos 21 e 22);
   - o que o Google concede ao escolher uma pasta no Picker.
3. Definir a data de corte real do formulário de produção.
4. Ligar `contract_automation` só depois, junto com a conta de serviço "Operações" do n8n. Hoje a sincronização automática pelo tick depende disso; o "sincronizar agora" da tela funciona sem.
5. Seguem pendentes: drift do schema e calendário de feriados (Etapa 1).
