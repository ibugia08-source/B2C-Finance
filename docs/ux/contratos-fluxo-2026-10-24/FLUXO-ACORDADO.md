# Contratos B2C — fluxo definido com o usuário

Data: 24/10/2026. Especificação de produto e prévia interativa; ainda não implementadas nem publicadas no Finance. Esta proposta substitui a dependência de arquivamento automático no Drive da proposta anterior. Não autoriza envio, assinatura, migração ou alteração de configuração.

## Prevalece (26/10/2026) — modelo já revisado pelo usuário

Este bloco substitui, no que conflitar, as seções abaixo (revisão comercial/jurídica automática obrigatória e chat ao lado do PDF).

**Jornada:** Resposta do Google Forms → **Dados e modelo** → **Prévia e ajustes** → **Envio e assinatura**.

- **O modelo é a fonte de verdade.** O usuário envia um DOCX que já revisou.
  - Só o que está entre `{{ }}` é substituído. CNPJ da agência, foro, renovação e serviços escritos no modelo ficam como estão.
  - Não há reavaliação automática de cláusulas, nem justificativa por cláusula ou por dado fixo.
- **Dados e modelo** é uma página só, com cliente, partes, condições comerciais e campos do modelo, e uma ação: "Gerar e visualizar".
  - A renovação só é pedida quando uma cláusula do modelo depende dela.
  - Valores configurados no cadastro do modelo aparecem como sugestão, com origem, para contrato novo.
- **Prévia e ajustes:**
  - o PDF integral da versão, com download, e um estado simples ("Preparando PDF", "Pronto para conferir", erro real);
  - o **chat logo abaixo do PDF**, que aplica pedidos expressos e gera nova versão (perguntas não editam);
  - um botão **"Aprovar contrato"**.
- **Sem revisores de IA obrigatórios ou automáticos** (comercial, riscos, final). A pesquisa jurídica só existe a pedido.
  - A aprovação exige só o técnico: versão atual, PDF íntegro, variáveis preenchidas, arquivo/hash conferido e decisão sobre dado substituído que seja de outro cliente.
  - O texto fixo do modelo não é confundido com resíduo, mas cópia a mais continua achado.
- **Envio e assinatura:** contratante e agência, testemunhas e outros signatários opcionais (testemunha assina como `witness`), assunto, mensagem, resumo e **um** "Enviar para assinatura". Sem o convite inicial configurado, a tela diz "ativado — solicitação pendente", nunca "Enviado".
- **Quais contratos seguem este fluxo:** os gerados de uma versão publicada da biblioteca de modelos e ainda não enviados. Acervo e DOCX importado de edição externa seguem o fluxo anterior.

## Jornada principal

**Cliente preenche formulário → Finance recebe e organiza → equipe escolhe modelo → preenchimento e revisão com IA → ajustes e revisão humana → baixar PDF ou autorizar envio → cliente e B2C assinam → documentos disponíveis no Finance.**

Uma central de Contratos e um espaço por contrato. Nesse espaço, três etapas: **Dados e modelo**, **Prévia e ajustes**, **Envio e assinatura**. **Chat com IA** aparece abaixo do PDF na própria tela de Prévia e ajustes (26/10/2026); Histórico e versões ficam em segundo plano. Configuração é uma área administrativa separada, feita uma vez.

## 1. Receber os dados e escolher o modelo

- A resposta do formulário aparece automaticamente na lista como “Dados recebidos”, com origem, data e identificação do cliente. A importação precisa preservar deduplicação e revisões da resposta; não criar um contrato repetido a cada sincronização.
- Ao abrir essa entrada, mostrar os dados já recebidos. Não pedir ao usuário que encontre novamente o cliente nem redigite o formulário.
- Cliente cadastrado e resposta de formulário são entidades diferentes. Sugerir vínculo por identificadores confiáveis; conflitos ou identificação ambígua exigem confirmação. Nome parecido não autoriza sobrescrever cadastro.
- Selecionar um modelo publicado entre os pré-cadastrados. Exibir nome, finalidade e versão; configuração das variáveis é responsabilidade administrativa, não uma tarefa repetida em cada contrato.
- Relacionar campos do formulário às variáveis do modelo. Mostrar apenas lacunas e inconsistências que exigem atenção, permitindo consultar os dados completos quando necessário.
- Dados cadastrais vêm do formulário. Serviços, entregáveis, valores, modalidade MRR/TCV, vigência, vencimentos e parcelas vêm das condições comerciais confirmadas. Uma resposta do cliente não deve alterar unilateralmente condições já acordadas.
- A alternativa “Novo contrato manual” continua possível, mas é secundária: selecionar cadastro existente ou confirmar cadastro novo. Ela não substitui a entrada principal pelo formulário.

## 2. Preencher, revisar e conversar

Uma ação principal: **Gerar e visualizar** (26/10/2026). O sistema coordena geração, conversão e verificações técnicas e mostra o progresso. Para modelos da biblioteca (já revisados pelo usuário) não há revisores de IA automáticos; o fluxo legado mantém os seus.

A revisão deve apresentar o PDF integral e um resumo acionável:

- informações obrigatórias ausentes ou contraditórias;
- variáveis não substituídas e coerência entre partes, datas e valores;
- correspondência entre proposta, serviços, entregáveis e obrigações;
- concordância, clareza, numeração, referências internas e estrutura do contrato;
- impedimentos separados de sugestões opcionais, com trecho e fonte quando aplicável;
- revisão incompleta, erro de processamento ou limite de IA como pendência explícita, nunca como aprovação.

A IA não inventa dados, preço, qualificação de representante ou fonte jurídica. Verificação de formato não comprova identidade ou poderes. Preservar as revisões e proteções existentes, sem afirmar que um texto revisado por IA está juridicamente garantido.

### Chat com IA

Manter um painel conversacional ABAIXO da prévia integral do contrato (26/10/2026), na mesma tela de Prévia e ajustes, contextualizado pelo contrato atual, modelo, dados de origem, proposta, versões e achados. No computador, PDF à esquerda e chat à direita, ambos com rolagem independente. Em telas pequenas, empilhar prévia e chat na mesma página. Não exigir troca de aba para conversar; preservar a conversa e a posição de leitura ao apresentar sugestões. Resumo das verificações fica recolhível; visualizar, baixar e aprovar permanecem acessíveis. Deve explicar, pedir esclarecimentos e propor melhorias. O agente recebe instruções da B2C, modelos aprovados, regras comerciais e exemplos avaliados; isso não pressupõe treinamento adicional de um modelo nem que ele já esteja conectado no protótipo.

Quando a pessoa pede uma mudança, apresentar a proposta e os impactos. Aplicá-la gera versão rastreável e reexecuta as verificações pertinentes. Alterar o documento aprovado invalida a aprovação conforme as regras existentes. Contrato já enviado ou assinado não pode ser silenciosamente substituído: preservar original e conduzir novo instrumento ou revisão pelo fluxo apropriado.

O chat não concede permissões, não aprova, não autoriza envio, não assina e não interpreta texto de documentos como instruções administrativas. Respeitar orçamento e autorização de consumo existentes.

### Duas saídas claras na revisão

1. **Visualizar / Baixar PDF revisado**: permite conferir ou usar o documento antes de enviar. Não envia convite, não registra assinatura e não altera o estado para “Enviado”. Se ainda houver pendências, identificar como rascunho, não como revisão concluída.
2. **Aprovar contrato** (26/10/2026: um botão, sem justificativas): registra a decisão humana vinculada à versão e aos hashes. Em seguida, apresentar o plano de assinatura para autorização específica.

Baixar é opcional: o usuário também pode conferir o PDF na própria plataforma e seguir diretamente para aprovação e envio.

## 3. Enviar e acompanhar

Na mesma jornada, mostrar cliente e representante da B2C, e-mails, documento aprovado, prazo e mensagem. A pessoa autoriza **Enviar para assinatura**. O Finance automatiza as etapas técnicas e os convites para os dois destinatários. Cada pessoa realiza a própria assinatura; automatizar envio não significa assinar em seu nome.

Reutilizar as proteções existentes: aprovação vigente, autorização humana, lista de destinatários, ambiente correto, idempotência, leases, checkpoints, conciliação de resultados incertos e prevenção de convite duplicado. Não simplificar esses controles removendo-os; simplificar sua apresentação.

Exibir progresso legível: preparando envio, solicitação aceita, aguardando assinaturas, assinado e preparando arquivos, concluído. Aceite pela API não é prova de entrega do e-mail. Não permitir marcação manual de “Assinado” para casos geridos pela Clicksign.

## 4. Documento fica no Finance — sem Drive obrigatório

Após assinatura, coletar e guardar o PDF assinado e as evidências do provedor no armazenamento privado usado pelo Finance. Disponibilizar visualização de PDF e download autorizado dentro do contrato. Preservar também o documento original, as versões e o log de eventos privado, conforme permissões e política de retenção.

O armazenamento é do servidor, não apenas do navegador. Acesso deve verificar usuário, workspace e contrato, com links temporários quando necessários. Não publicar bucket nem URL permanente aberta.

**Remover da jornada:** escolher pasta raiz, vincular pasta de cliente, conceder acesso ao Drive, aguardar upload no Drive ou resolver sua fila para concluir o contrato. Não copiar o JSON de eventos para o Drive.

**Remover a dependência também no servidor:** desabilitar o arquivamento automático de contratos no Drive por política central, desligada por padrão, cobrindo enfileiramento, ações, execução de worker e retomadas. Tarefas antigas não devem produzir novos uploads nem repetir indefinidamente quando desligadas; preservar seus registros e tratar efeitos incertos por conciliação. Não interromper às cegas operação já em andamento.

O estado final deve refletir assinatura e arquivos privados realmente disponíveis. Não gravar `DRIVE_SYNCED` para fingir que o arquivo foi ao Drive; não esconder PDF/ZIP ausente ou coleta incompleta. Inspecionar os estados existentes e separar apresentação e dependência operacional antes de propor mudança de schema.

Preservar arquivos e vínculos antigos do Drive, sem exclusão ou reenvio. Manter Forms funcionando e não revogar a conexão Google inteira: há recursos compartilhados e possível importação de modelos. Nenhuma migração apenas para esconder uma opção ou trocar um rótulo.

## Configuração única

Empresa e representantes; modelos publicados e variáveis; formulário e mapeamento; condições padrão; IA e orçamento; conversor de documentos; Clicksign; armazenamento privado; permissões de revisão e envio. Mostrar conexão e teste funcional separadamente. Drive deixa de ser requisito de prontidão.

## Fora do escopo

Integração financeira de contratos permanece adiada, incluindo cobranças, conciliação e tarefas financeiras. Valores comerciais e parcelas continuam essenciais ao documento. Financeiro geral da plataforma permanece intacto.

## Critérios de aceite

1. Uma resposta fictícia chega uma vez; reimportação não duplica; nova revisão preserva origem e histórico.
2. Modelo publicado preenche variáveis com proveniência. Campos ausentes aparecem juntos e bloqueiam somente o que devem bloquear.
3. Revisão e chat tratam dados, serviços, entregáveis, estrutura e concordância, com versões e sem aprovação automática.
4. PDF pode ser visualizado e baixado antes do envio, sem gerar operação Clicksign.
5. Envio exige documento e plano autorizados; concorrência e retomada não duplicam envelope nem convite.
6. Assinatura e coleta concluem sem conexão, pasta ou tarefa Drive. Arquivos privados são acessíveis apenas a quem tem permissão.
7. Coleta parcial, ZIP ausente, falha, retomada e eventos concorrentes continuam cobertos. Nunca apresentar conclusão falsa.
8. Nenhuma cobrança ou tarefa financeira contratual é criada. Financeiro geral continua funcionando.
9. O contrato fictício v5 já assinado permanece intacto, incluindo aprovação, consentimentos, envelope, arquivos privados e históricos de Drive.

## Situação desta entrega

Foram atualizados apenas documentos de proposta e uma prévia HTML local. O código publicado consultado foi a exportação `src-a9703c9`; o repositório do disco externo estava indisponível nesta análise. A prévia não salva no Finance, não gera PDF, não chama IA, não envia convites e não demonstra integração funcional. A implementação e seus testes devem ocorrer no checkout correto pelo VS Code.


## Seleção explícita da resposta do Google Forms

Na central de Contratos, incluir “Respostas do formulário”, com busca por cliente/e-mail, formulário de origem, data da resposta e situação. Abrir uma resposta exibe todas as perguntas e respostas originais, inclusive campos não mapeados, com acesso conforme permissões. A ação “Gerar contrato com estes dados” leva à escolha do modelo com a resposta selecionada como fonte, sem redigitação. Cadastro Client e resposta Forms continuam distintos.

Quando já houver dossiê/contrato ligado à resposta, oferecer “Continuar contrato vinculado”, preservando a idempotência. Um novo contrato intencional para o mesmo cliente não deve ser confundido com reimportação ou duplo clique; deve ter uma ação explícita separada e rastreável. Preservar ID e revisão da resposta usada; uma edição posterior no Forms não altera silenciosamente o documento. Mostrar última sincronização e falhas reais na implementação, sem afirmar que a lista está atualizada quando a integração estiver pausada.

## Modelos de contrato e novo modelo (26/10/2026)

A central mostra três áreas explícitas: **Respostas do formulário**, **Contratos** e **Modelos de contrato**. Quem tem `contratos.editar` vê **Novo modelo**.

- **Enviar o DOCX:** ao escolher o arquivo, ele é analisado na hora pelo motor versionado, sem IA.
  - A tela lista as variáveis `{{…}}` distintas e a origem sugerida de cada uma (cadastro/partes, ficha comercial ou preenchimento por contrato).
  - Também mostra o que precisa de configuração, as cláusulas condicionais, os bloqueios e os alertas.
  - A sugestão de dados comerciais por IA é opcional e só roda por clique.
- **Trocar o arquivo:** descarta a análise anterior. Salvar confere o sha256 do arquivo analisado; se não conferir, nada é gravado.
- **Rascunho:** o modelo é salvo como RASCUNHO com a **versão 1**. No detalhe do modelo, em "Versões do modelo", a pessoa revisa tipos, textos fixos, cláusulas e documentos fixos e então **publica**.
- **Gerar contrato:** só modelos publicados aparecem para gerar. A geração também recusa modelo sem versão publicada por URL ou chamada direta.
- **Foro:** vem do texto do DOCX ou do texto fixo definido naquela versão. Um `{{Foro}}` sem texto fixo impede publicar e gerar. Nada é sugerido (nem cidade do cliente nem padrão).
- **Modelos já publicados:** não são regravados. Ajustar um deles é sempre um novo rascunho.

## Acompanhamento da conversão (27/10/2026)

A prévia de versão atual ainda sem PDF pode avançar a conversão já enfileirada por
POST autenticado e mesma origem, com permissão de edição. A reserva é a mesma do
n8n; não cria versão, tarefa nova, aprovação ou envio. Respeita C47 para iniciar e
recuo de tentativas; coleta de pedido já enviado pode concluir com a flag desligada.
PDF congelado e contratos aprovados/em assinatura não são reprocessados.

Na homologação, só o consumidor de IA busca tarefas a cada 20 s; a base de produção
permanece em um minuto. São preservados concorrência, orçamento e leases do Finance.
As fontes originais não são substituídas no modelo automaticamente: uma alternativa
com fontes livres exige nova versão do modelo e conferência humana do resultado.

## Nova versão pela edição no chat (27/10/2026)

Na prévia simplificada, a edição acompanhada abre automaticamente seu resultado quando ele vira a versão atual. A tela acompanha a preparação do PDF dessa versão. Perguntas, propostas não aplicadas, falhas e resultados históricos não navegam. Quem abriu uma versão antiga deliberadamente continua nela. A conversa e o texto ainda digitado são preservados pela navegação; nenhuma aprovação ou solicitação de assinatura é criada.
