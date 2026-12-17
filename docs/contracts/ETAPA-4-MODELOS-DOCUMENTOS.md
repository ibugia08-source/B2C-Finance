# Etapa 4 — Modelos e documentos (15/10/2026)

Continua na branch local `feat/contratos-etapa-1-dominio`. Nada foi publicado, e a migração foi aplicada só no banco de testes local. Nenhum workflow foi ativado e nenhum contrato foi enviado. Também não houve revisão por IA, chat ou Clicksign.

## Situação

| Parte | Estado |
|---|---|
| Biblioteca versionada, cláusulas, geração | pronta e testada |
| Worker de renderização | pronto e testado com o **LibreOffice real** (macOS, sandbox sem rede), ponta a ponta pelo Finance |
| Imagem Docker do worker | escrita (reproduzível, conversor sem rede), **não construída**: não há Docker nesta máquina |
| Documento no Drive (arquivar, cópia Docs, alteração externa) | pronto, testado com Google **simulado**; Google real pendente (Etapa 3) |
| Modelos reais da B2C | **não usados**: estão no storage de produção. Fixtures sintéticas no lugar |

## Biblioteca versionada (evolução de `ContractTemplate`)

- **Versões.** Cada envio de DOCX cria uma `ContractTemplateVersion` em rascunho. Os estados são **rascunho**, **publicada** e **arquivada**.
  - Só uma versão fica publicada por modelo; ao publicar, a anterior é arquivada.
  - Arquivo e hash da versão nunca mudam (gatilho no banco).
  - A versão publicada não muda variáveis, blocos nem dados fixos reconhecidos.
- **Compatibilidade.** Os campos de arquivo e de variáveis de `ContractTemplate` espelham a versão publicada. Com isso, wizard, formulário público e pré-preenchimento seguem iguais.
  - Modelos antigos ganham a **v1** por backfill na migração. Ela é idempotente e reaproveita o mesmo arquivo.
  - Modelos criados depois ganham a v1 sob demanda.
  - Editar o mapeamento de variáveis passou a gravar num **rascunho**, que vale depois de publicado.
- **Variáveis tipadas:** texto, texto longo, data, moeda, número, percentual, documento (CPF, CNPJ ou qualquer um), e-mail, telefone, CEP e escolha (lista).
  - Valor livre inválido bloqueia a geração definitiva.
  - Variáveis mapeadas continuam saindo da ficha (Etapa 1).
- **Cláusulas com ID estável**, marcadas no próprio Word:
  - `{{#bloco:id}} … {{/bloco:id}}` marca um trecho condicional. As marcas ficam em parágrafos próprios e o trecho sai inteiro, incluindo tabelas e quebras.
  - `{{n:id}}` ou `{{n:id:extenso}}` dá a numeração da cláusula ("5" ou "QUINTA").
  - `{{ref:id}}` ou `{{ref:id:extenso}}` faz a remissão, que acompanha a renumeração.
- **Condição explícita por bloco.** Cada bloco tem uma condição, confirmada por uma pessoa antes de publicar:
  - **Sempre.**
  - **Pela ficha:** renovação automática ou expressa, sem renovação, aviso prévio, à vista, parcelado, MRR ou TCV.
  - **Manual por contrato.** A escolha fica no plano daquela versão do documento e **nunca** no modelo, para que exceção de cliente não vire regra geral.
- **Renovação e aviso prévio só pela ficha.** Blocos de renovação e aviso prévio só podem depender da ficha; a publicação recusa "manual". Assim o contrato não ganha renovação automática ou aviso que a ficha não prevê.
- **Análise de cada versão:**
  - inventário: cabeçalhos, rodapés, marca d'água, imagens, tabelas, listas, quebras, margens e fontes;
  - remissões escritas à mão (alerta);
  - conteúdo bloqueado: macros, ActiveX, OLE, altChunk, recurso externo e campos INCLUDE/LINK/DDE;
  - CPF/CNPJ no texto fixo. Para publicar, a pessoa confirma que o número é dado fixo (ex.: **CNPJ da B2C, que fica como está no modelo**) ou corrige o modelo.

## Geração

- **Base do documento:**
  - usa o **snapshot canônico** de partes, ficha e plano de cláusulas, sobre o **DOCX original** da versão publicada, cujo hash é conferido;
  - o docxtemplater só troca as marcas e remove os parágrafos dos blocos excluídos. O documento nunca é reconstruído a partir de texto.
- **Registro na versão do documento:** fixa `templateVersionId`, plano de cláusulas (incluídas, excluídas com motivo, numeração e escolhas manuais) e achados.
  - Cada geração é uma **nova versão**; a anterior fica substituída e o arquivo dela continua guardado.
  - Esses campos entram na trava de imutabilidade.
- **Bloqueia a geração definitiva:**
  - variável `{{ }}` sobrando em corpo, tabelas, caixas de texto, cabeçalhos, rodapés ou notas. Os runs são juntados por parágrafo, então tokens divididos pelo Word são encontrados;
  - marca malformada;
  - remissão para cláusula excluída ou inexistente;
  - cláusula da ficha forçada à mão;
  - campo obrigatório vazio e valor tipado inválido;
  - alteração de cabeçalho, rodapé, marca d'água, imagem do cabeçalho, seções ou margens em relação ao modelo.
- **Achados para revisão (não bloqueiam):**
  - nome, documento ou e-mail de **outro cliente** cadastrado ou de outro dossiê;
  - CPF/CNPJ válido que não é das partes nem dado fixo reconhecido;
  - texto entre chaves simples.

  **Isso é heurística: não garante achar todo dado residual.**
- **Prazo, pagamento e renovação** continuam campos e regras separados.

## Renderização DOCX → PDF (worker privado)

O código fica em `workers/document-renderer`; veja o README dele.

- **Fila da Etapa 2:**
  - a versão nova gera a tarefa `document_render_submit` quando o worker está configurado;
  - o worker responde ao callback com HMAC, e o Finance **busca** o resultado e confere jobId, hash do DOCX e hash do PDF;
  - sem callback, o tick cria `document_render_collect`;
  - timeout no envio é reenviado com o **mesmo jobId**, e o worker é idempotente.
- **Armazenamento:** PDF e previews vão para o **storage privado**, com sha256, como `ContractArtifact`.
- **PDF congelado:**
  - `pdfHash`, `pdfPath` e o renderizador da versão são gravados **uma vez** (gatilho);
  - resultado de versão substituída vira `STALE` e não toca a versão atual;
  - resultado adulterado (hash não confere) é recusado.
- **Nada é aprovado automaticamente.**
- **Limites:** DOCX até 15 MB, ZIP e XML limitados, conversão até 90 s, PDF até 25 MB e até 20 previews. A rede fica bloqueada durante a conversão.

### Garantia para o envio futuro (Etapa 7)

`frozenPdf(versionId, hashAprovado)` devolve os **bytes exatos** guardados:
- confere o hash dos bytes contra o registrado;
- confere o registrado contra o hash aprovado.

O envio para assinatura deve usar só essa função, sem renderizar de novo. Os testes cobrem arquivo trocado no storage, hash aprovado diferente e tentativa de trocar o hash no banco.

## Interface

| Onde | O que |
|---|---|
| Contratos → modelo → **Versões do modelo** | enviar nova versão; análise estrutural; condição e confirmação de cada cláusula; reconhecer dados fixos (CNPJ B2C); tipos das variáveis; publicar e arquivar |
| Gerar contrato → **Revisão** | cláusulas da versão publicada: manuais com caixa por contrato, as da ficha com "entra/não entra" e o motivo |
| **Documento da versão** (`/contratos/documentos/{id}`) | modelo e versão usados, data, estado, hashes (DOCX, PDF e modelo), motor e fontes substituídas, cláusulas, achados |
| | PDF autenticado na tela, prévias e download de DOCX/PDF |
| | link da pasta do cliente no Drive, **arquivar DOCX/PDF** (prévia de permissões herdadas) e **cópia Google Docs** |
| | conferência visual da cópia e verificação de alteração externa, que vira **nova versão candidata** |
| Biblioteca | "vN" leva ao documento; indica se já há PDF |

Os arquivos saem por `/api/contratos/documentos/{id}/arquivo`:
- exige sessão e `contratos.baixar_contrato` e é escopado pelo dono;
- confere o hash antes de servir;
- envia `Cache-Control: private, no-store`.

**Cópia Google Docs:** é uma conversão do Google, identificada como tal e marcada "conferência visual pendente". O layout pode mudar, e o PDF congelado continua sendo a referência.

**Alteração externa:**
- Google Docs ou DOCX alterado no Drive vira uma nova versão **candidata**, com as mesmas partes e termos, `origin = EXTERNAL_EDIT`, as conferências de geração e uma nova renderização.
- Contrato assinado ou já enviado nunca é alterado por esse caminho.
- PDF no Drive não é tratado como editável: vale o hash do Finance.

## Picker (complemento da Etapa 3)

Ver ETAPA-3-GOOGLE.md. Em resumo:
- token só com `drive.file`, pedido no navegador com `include_granted_scopes: false`, conferido, mantido só em memória e descartado ao fechar o seletor — **sem revogar** (correção da Etapa 5: revogar no Google desfaz todas as permissões do app, inclusive a conexão de servidor);
- tíquete assinado para a seleção e IDs revalidados no servidor;
- nenhuma presunção de acesso recursivo.

## Migração `20261016090000_contract_template_versions_render`

**Escopo:** é aditiva, com 2 enums e 2 tabelas (`ContractTemplateVersion` e `ContractRenderJob`). Também acrescenta colunas opcionais em `ContractDocumentVersion` e `ContractArtifact`, ambas das Etapas 1 e 3 e ainda não publicadas.

**Backfill:** cria a v1 de cada modelo com dono, com o mesmo arquivo. Documentos já gerados apontam para a v1 quando o hash do modelo bate, exceto versões assinadas, que não são tocadas.

**Invariantes:**
- uma versão publicada por modelo;
- versão publicada imutável e arquivada sem volta;
- formatos de artefato e origem da versão conferidos;
- trava da versão de documento ampliada: versão do modelo, plano, achados e origem imutáveis, e PDF gravado uma vez.

RLS está ligado nas tabelas novas. O drift antigo (User/ClientStatusHistory) continua fora.

## Testes

- **`tests/contratos-modelos.test.ts` (22 testes):**
  - leitura segura e inventário;
  - recusa de macro, recurso externo, campo, DTD e zip bomb;
  - cenários de 1 mês sem renovação, 3 meses em 3 parcelas, TCV e renovação com renumeração;
  - cláusula manual e cláusula da ficha forçada;
  - remissão quebrada;
  - variáveis no corpo, tabela, cabeçalho e rodapé, incluindo runs divididos;
  - elementos preservados, marca malformada e dados residuais;
  - versões, publicação e imutabilidade;
  - documento fixado na versão do modelo e tipo inválido;
  - worker real por HTTP (motor fake) com callback, repetição, assinatura inválida, versão obsoleta, adulteração, integridade e isolamento;
  - **LibreOffice real** pelo CLI e **ponta a ponta** pelo Finance.
- **`tests/contratos-picker-drive.test.ts` (8 testes):**
  - token do Picker restrito, configuração sem segredos e tíquete;
  - revalidação de IDs, outra conta e acervo sem recursão;
  - arquivamento por versão, cópia Docs com timeout e alteração externa → candidata;
  - versão assinada protegida.
- **Evidências visuais:** `docs/contracts/homologacao-etapa-4/` traz as 4 fixtures, com DOCX, PDF e páginas, e uma lista do que foi conferido e das limitações.

## Como executar o worker

Veja `workers/document-renderer/README.md`.
- No Finance, configure `CONTRACT_RENDER_URL`, `CONTRACT_RENDER_TOKEN`, `CONTRACT_RENDER_CALLBACK_SECRET` e `CONTRACT_RENDER_CALLBACK_ID`.
- O callback é `https://<finance>/api/webhooks/document-render/<CONTRACT_RENDER_CALLBACK_ID>`.
- Sem essas variáveis, a tela mostra "worker não configurado" e nada é enviado a lugar nenhum.

## Pendências

1. Construir e publicar a imagem Docker do worker num host privado com TLS, e definir as variáveis.
2. Pôr as fontes da identidade B2C em `fonts/`, se a licença permitir.
3. Migrar os modelos reais da B2C (rascunho → marcar blocos → confirmar → publicar):
   - fazer a homologação visual com PDF do Word × PDF do worker;
   - trocar as linhas de assinatura feitas com espaços por tabela;
   - trocar remissões escritas à mão por `{{ref:id}}`.
4. Homologação Google real (Etapa 3): Picker, arquivamento, cópia Docs e alteração externa.
5. Aprovação humana da versão, do hash e do plano, e envio usando `frozenPdf`: Etapa 7.
