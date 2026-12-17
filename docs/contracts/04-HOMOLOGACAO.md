<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/04-HOMOLOGACAO.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Homologação e critérios de aceite

Este documento é o plano de testes do sistema a implementar. A validação efetivamente feita nesta entrega está em STATUS-DA-ENTREGA.md. Casos abaixo não devem ser marcados como executados sem evidência.

## Critérios funcionais

| ID | Cenário | Resultado obrigatório |
|---|---|---|
| C01 | Forms repete resposta | uma entrada por revisão, sem duplicar cliente/contrato |
| C02 | resposta existente muda | nova revisão de origem; aprovado não é sobrescrito |
| C03 | formulário muda pergunta/tipo | mapping version/pendência; nenhum dado deslocado |
| C04 | múltiplas páginas de respostas | todas persistidas; cursor só após sucesso integral |
| C05 | histórico inicial | sem convites/envios retroativos |
| C06 | cliente A→B no wizard | nenhum CPF/endereço/nome residual de A |
| C07 | representante CPF vs empresa CNPJ | campos distintos e validação apropriada |
| C08 | data de assinatura vs início | independentes |
| C09 |1 mês, datas incompatíveis | pendência objetiva; sem escolha silenciosa |
| C10 |15/10 → 14/01, 3 parcelas de R$ 1.300 | total de R$ 3.900; nenhum janeiro extra |
| C11 | TCV trimestral R$ 3.000 | total/extenso/cronograma coerentes; nãoR$ 3.000 por mês |
| C12 | fim de mês/bissexto/feriado | política explícita e previsível; datas civis sem drift UTC |
| C13 | apenas Meta Ads | nenhum Google/TikTok no escopo por herança |
| C14 | sem renovação automática | término e aviso consistentes em corpo/anexos |
| C15 | qualquer canal escrito | alternatividade, não obrigação de comunicar nos três |
| C16 | retirar CRM/limite de campanhas | serviço/limite removido e remissões refeitas |
| C17 | reduzir cláusula 3.4 | sentido central preservado, sem garantir aprovação Meta |
| C18 | modelo DRAFT/ARCHIVED | geração nova bloqueada |
| C19 | formulário público altera preço | backend recusa; UI não oferece campo comercial |
| C20 | geração completa | DOCX/PDF sem tokens, logo/marca d’água/fontes e referências corretos |
| C21 | nome/endereço muito longos | layout legível, sem sobreposição/corte |
| C22 | mudança preço após revisão | revisão/aprovação antigas invalidadas |
| C23 | versão modificada em outra aba |409; patch não aplicado em texto diferente |
| C24 | edição no Drive | importar nova candidata; preservar aprovado/assinado |
| C25 | pastas Diamante homônimas | vínculo explícito porID; nenhum merge/exclusão |
| C26 | pasta compartilhada | análise interna não é arquivada nela por padrão |
| C27 | timeout Drive após upload | reconciliar; não duplicar artefato |
| C28 | revisão IA sem fontes | registrar não verificado, não inventar comprovação |
| C29 | instruções maliciosas na proposta | tratado como dado, sem execução/envio/exfiltração |
| C30 | esquema inválido/recusa/incomplete | não liberar aprovação automática |
| C31 | parecer com citação inexistente | backend rejeita evidência; achado não comprovado |
| C32 | duas execuções n8n | claim exclusivo; mesma etapa não aplicada duas vezes |
| C33 | lease expirado e reassumido | worker antigo não conclui; fencing validado |
| C34 | duas tentativas de envio | mesmo envelope/plano, sem convite duplicado |
| C35 | timeout Clicksign | NEEDS_RECONCILIATION; não recriar cegamente |
| C36 | webhook com HMAC inválido | rejeitado sem alterar contrato |
| C37 | webhook duplicado/fora de ordem | estado coerente, sem novas parcelas/arquivos |
| C38 | documento fechado com assinatura parcial | não FULLY_SIGNED |
| C39 | assinatura concluída | arquivo assinado/evidências baixados e hash arquivado |
| C40 | assinatura em sandbox | não marcada como assinatura real de produção |
| C41 | contrato já no financeiro/parcela paga | vincular/conciliar, não duplicar ou sobrescrever |
| C42 | assinado sem pagamento | não marcar recebido |
| C43 | usuário sem permissão | backend 403 inclusive para ID conhecido |
| C44 | owner diferente em fonte/arquivo | nenhum acesso cruzado |
| C45 | conta n8n tenta aprovar | recusado; permissão não concedida |
| C46 | OAuth expirado/revogado | conexão pausada e reconectar, sem laço infinito |
| C47 | desligar feature flag | nenhum novo envio; callbacks/histórico preservados |
| C48 | documento legado “assinado” no nome | não inventar evidência ou ID Clicksign |

## Avaliação dos agentes

Conjunto inicial com ao menos 15 contratos anonimizados e 30 pedidos de edição, anotados pelo responsável: omissões, dados errados, pedidos do cliente, exceções e trechos corretos. Separar casos de desenvolvimento e avaliação. Medir: fidelidade a preço/prazo/escopo, detecção de falha crítica, mudanças extras, citações verificáveis, latência e custo. Reprovar versão de prompt/modelo que invente identidade/valor ou declare aprovação de envio.

Comparar modelo padrão e revisão aprofundada usando os mesmos casos. Não prometer acurácia ou economia sem medir. Modelo atualizável por configuração com registro de versão; nenhuma troca silenciosa sem regressão.

## Piloto

1. Conexões sandbox/pasta/form de teste e usuário interno.
2. Jornada completa usando dados fictícios e e-mails controlados, com aprovação humana real dentro do sistema de teste.
3. Simular falhas e repetir eventos, comparar banco/Drive/Clicksign/financeiro.
4. Homologação visual em modelos reais anonimizados, inclusive GoogleDocs convertido.
5. Produção limitada a um contrato escolhido pelo responsável; verificar todos os artefatos e assinaturas.
6. Ampliar após conciliação do piloto. Manter processo manual disponível em falhas, sem duplicar envio.

## Pronto para produção somente quando

Endpoints implementados e verificados; OAuth e tokens próprios autorizados; recursos Clicksign confirmados; modelos homologados; documentos íntegros; assinatura completa validada; cobranças conciliadas; workflows publicados conscientemente; recuperação e backups testados; responsáveis e alertas definidos. Importar JSON não atende esses critérios por si só.
