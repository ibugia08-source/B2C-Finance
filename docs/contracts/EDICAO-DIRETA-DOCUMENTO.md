# Edição direta no documento — 27/10/2026

No fluxo de modelo pré-aprovado, a prévia de um contrato atual ainda não enviado recebe alvos de edição sobre as páginas privadas já renderizadas do PDF. Clique no texto, ajuste o parágrafo e use **Salvar ajuste**. O contrato gera uma nova versão DOCX e a conversão existente prepara o PDF; a mesma tela acompanha a nova versão. Não há chamada à IA para esse ajuste. O chat continua abaixo da prévia.

A imagem da página conserva a aparência do PDF; o texto alterado é aplicado ao DOCX de origem, com o motor de substituição mínima de runs. O modelo publicado não muda. A origem de banco usa o estado existente `PROPOSAL`; `reason` identifica `DIRECT_EDIT:<requestId>:<hash>` e a auditoria existente guarda autor, data e versões.

## Limites da edição

- Parágrafos comuns do corpo com correspondência literal única entre PDF e DOCX são clicáveis. Duplicatas, tabelas, caixas de texto, campos especiais, elementos gráficos e correspondências inconclusivas continuam só para leitura. Não há associação por semelhança.
- A caixa de edição abre sobre a própria página. Permite texto do parágrafo, sem criar quebras, variáveis ou apagar todo o trecho. A aplicação recusa mudanças cuja estrutura não consegue conservar.
- Alterar apenas um valor vinculado reconhecido (nome, data de início, dia de vencimento ou valor suportado) atualiza também a ficha e suas ocorrências; vencimentos preservam regra de dia útil e calendário. Mudanças simultâneas de dado e prosa pedem um ajuste por vez. Condições estruturais não suportadas continuam em Dados e modelo.
- Um texto maior pode mudar a distribuição de linhas e páginas. A nova prévia continua sendo necessária: isto não elimina a conversão do DOCX para PDF nem garante paginação igual depois de aumentar o texto.
- Uma alteração em versão aprovada revoga a aprovação anterior e exige nova conferência humana do novo PDF. Contratos enviados/assinados permanecem bloqueados. A aprovação e o avanço ao envio ficam indisponíveis enquanto há edição aberta.
- Falha conserva o texto digitado na caixa. Repetir a mesma tentativa após perda de resposta consulta o mesmo resultado. Duplo clique/concorrrência não cria duas versões. Outro pedido/versão concorrente recebe conflito.

## Execução e isolamento

`GET/POST /api/contratos/documentos/[versionId]/edicao`: sessão humana UI, permissões editar e baixar, escopo de dono, origem no POST, limites de payload e hashes congelados. A versão, os hashes e o início de assinatura são revalidados sob a trava do dossiê; a conversão acontece pela fila existente. Leitura do PDF usa PDF.js já presente no projeto; não há dependência nova.

Não há migração, configuração nova, revisor automático obrigatório, aprovação automática, envio Clicksign, cobrança nem novo arquivamento Drive. Documentos anteriores e o modelo original ficam preservados. Se a preparação da edição estiver indisponível, o PDF convencional continua acessível.

## Confirmação humana na prévia — 27/10/2026

Depois de salvar um ajuste e preparar o PDF atual, a própria prévia apresenta **Contrato revisado e aprovado**, logo abaixo do documento e antes do chat. O clique humano registra a aprovação da versão/PDF exibidos e abre diretamente **Envio e assinatura**. Não exige observação, justificativa nem segunda tela de aprovação. Não dispara convite nem autoriza o envio.

Pendências reais e falhas do registro aparecem no mesmo local. A confirmação aguarda o PDF e as verificações técnicas; o acompanhamento considera a elegibilidade, inclusive quando ela fica pronta depois da conversão. Versão anterior, falta de permissão, edição não salva, hash alterado e assinatura iniciada continuam protegidos. Duplo clique não repete o pedido.

Abrir detalhes técnicos é opcional. A navegação principal deixa esse modo; um link técnico antigo, no fluxo de modelo pré-aprovado ainda não enviado, também usa a confirmação simplificada. O acervo/edição externa conserva o fluxo legado. Histórico e documentos já assinados ficam intactos.
