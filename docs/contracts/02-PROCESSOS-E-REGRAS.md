<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/02-PROCESSOS-E-REGRAS.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Processos e regras operacionais

## Caminho principal

| Etapa | Entrada | Ação | Saída / responsável |
|---|---|---|---|
| 1. Recepção | resposta Forms | sincronizar, deduplicar, preservar original | entrada no Finance; sistema |
| 2. Identificação | empresa e representante | sugerir cliente por documento; resolver duplicidades | cliente vinculado; usuário resolve ambiguidades |
| 3. Condições comerciais | proposta aceita, reunião e decisões | extrair valores/escopo e registrar conflitos | ficha comercial conferida; usuário |
| 4. Modelo | biblioteca aprovada | selecionar modalidade/prazo e cláusulas aplicáveis | versão do modelo congelada |
| 5. Elaboração | ficha + modelo | preencher campos e aplicar exceções explícitas | rascunho DOCX + PDF |
| 6. Revisão | rascunho e fontes | regras determinísticas + revisão comercial + riscos | achados por cláusula e pendências |
| 7. Ajustes | pedido no chat/editor | produzir/aplicar patch em nova versão | diferenças, revisão atualizada |
| 8. Aprovação | PDF, achados, signatários e mensagem | aprovar versão/hash/plano de assinatura | autorização humana específica |
| 9. Envio | autorização válida | Clicksign: envelope/documento/pessoas/requisitos/ativação/notificação | IDs e estado de assinatura |
| 10. Acompanhamento | webhooks verificados | atualizar assinaturas por pessoa | pendente/parcial/completo/recusado/expirado |
| 11. Arquivo | documento final e evidências | salvar Storage e pasta Drive vinculada | links e integridade confirmados |
| 12. Financeiro | cronograma aprovado | vincular acordo existente ou criar conforme política | parcelas sem duplicidade; nenhum recebimento fictício |

## Fontes e precedência

- Instrução explícita recente do usuário para aquele contrato pode substituir proposta/modelo; registrar campo, valor anterior, novo valor e origem.
- Proposta aceita determina condições comerciais até negociação posterior registrada.
- Forms fornece cadastro; não deve redefinir preço, prazo ou escopo aprovado.
- Reunião explica entregáveis e dependências; divergências materiais com proposta precisam aparecer na revisão.
- Modelo aprovado fornece redação e estrutura, não os valores finais do cliente.
- Documento legado de outro cliente serve como exemplo, nunca como fonte de dados cadastrais ou exceções comerciais.
- Não resolver conflitos de identidade por “último texto vence” sem mostrar a divergência. Não inventar informação ausente.

## Ficha mínima antes da aprovação

**Partes:** razão social/nome, nome fantasia quando pertinente, documento fiscal, endereço completo/CEP, representante e CPF separado, qualidade/poder de representação, e-mail de assinatura, telefone, dados da B2C congelados em versão própria.

**Comercial:** proposta aceita e sua versão, modalidade MRR/TCV, preço total, mensalidade quando aplicável, moeda BRL, quantidade e valores de parcelas, datas de vencimento, meios de pagamento, início/fim, unidade de duração, renovação, encerramento, escopo, plataformas, entregáveis, dependências e exclusões necessárias.

**Assinatura:** nome e contato de cada signatário, papel, requisitos de autenticação, ordem se exigida, prazo do convite, mensagem e versão do PDF. Testemunhas não são adicionadas automaticamente sem política/documento aplicável.

**Documentos:** modelo ativo, nenhum campo variável restante, referências e numeração corretas, arquivos DOCX/PDF conferidos, logo/marca d’água e assinaturas visíveis.

## Regras extraídas do histórico — aplicação correta

| Tema | Regra proposta | Escopo |
|---|---|---|
| Identidade visual | preservar modelo, organização, justificação, marca d’água e logo | geral |
| TCV | valor do período pago integralmente no ato, se confirmado na ficha | modalidade B2C |
| MRR | mensalidade e vencimentos explícitos; duração independente | modalidade B2C |
| Um mês | término determinado; sem renovação automática nos casos assim negociados | escolha contratual, não inferir só pelo valor mensal |
| Renovação | expressa / automática / nenhuma, com regras próprias | por contrato |
| Aviso de encerramento | distinguir não renovar no fim de rescindir antes do prazo | geral |
| Comunicação | qualquer um dos canais escritos previstos é suficiente | padrão preferido pelo usuário |
| Resultados | empenho estratégico e metodologia; sem promessa numérica específica | padrão preferido |
| Meta | analisar e adequar anúncios às políticas; sem garantir aprovação nem contornar bloqueios | se Meta estiver no escopo |
| Verba | separar honorários de mídia; não inserir sugestão de investimento sem acordo | padrão preferido |
| R$40/dia | só incluir quando negociado expressamente | exceção histórica |
| Retenção de 50% | não reutilizar como regra automática; revisar proporcionalidade, execução/custos e negociação | exceção histórica |
| Campanhas ilimitadas | não inventar limite após acordo de ausência de mínimo/máximo | cliente específico |
| Criativos | apenas anúncios quando esse for o combinado; quantidades só se pactuadas | por proposta |
| CRM | não incluir serviço removido ou não contratado | por proposta |
| Link Bio | registrar propriedade/hospedagem/entrega; pendência não é licença para inventar solução | por proposta |
| CNPJ B2C | preservar dado solicitado; eventual validação divergente deve ser registrada, não substituída automaticamente | decisão explícita do usuário |

## Revisão em quatro camadas

1. **Dados e números:** documentos fiscais, endereço/CEP, identidade, datas, calendário, parcelas, valores numéricos/por extenso, correspondência com proposta e signatários.
2. **Escopo e operação:** plataforma, entregáveis, prazos, aprovações, acesso às contas, materiais, verba, comunicação/relatórios, dependências do cliente e responsabilidade por ativos.
3. **Redação e risco:** obrigações contraditórias, promessa de resultado, renovação/aviso, rescisão/reembolso, proporcionalidade de retenções, responsabilidade, confidencialidade, dados pessoais, propriedade intelectual e foro conforme contexto. Não inserir todas as cláusulas por padrão; avaliar necessidade e redundância.
4. **Documento final:** numeração, referências, campos, layout, tabelas, rodapés, marca d’água, corte de texto, área de assinatura, PDF idêntico ao aprovado.

Cada achado informa trecho, fonte, efeito para a B2C/cliente, sugestão de redação e pendência. “Não encontrei problema” só pode se referir à verificação realizada; fonte ausente deve ser declarada como não verificada.

## Regras de mudanças e concorrência

- Atualizar R$5.700 para R$ 3.000 altera dados canônicos, todas as ocorrências, extenso, cronograma e resumo. Não reinterpretar R$ 3.000 total como mensalidade.
- “Apenas Meta Ads” remove referências incoerentes a Google/TikTok no escopo e anexos; exclusões sucintas se necessárias.
- “Um mês, início 01/10, fim 05/10” é conflito; não corrigir silenciosamente para 31/10 ou 05/11.
- Pedido “reduza a cláusula” preserva objetivo e obrigações; mostrar antes/depois e testar referências.
- Retirar cláusula exige revisar numeração, remissões, anexos e dependências.
- Alterar regra de modelo não altera contratos já enviados/assinados. O usuário escolhe atualizar biblioteca ou somente o contrato atual.
- Edição depois da aprovação revoga autorização; edição depois do envio cria pendência e exige decidir cancelar/reemitir o envelope anterior.

## Arquivo legado

Importar inventário com nome, ID, tipo, pasta, hash e candidato a cliente. Não declarar “assinado” porque há essa palavra no nome. Permitir carregar PDF assinado externo com origem e evidência próprias. Nunca reemitir convites para contratos históricos importados.

## Mensagem de assinatura padrão

Assunto: Assinatura do contrato — B2C Gestão e {{cliente.nomeFantasia}}

Olá, {{signatario.primeiroNome}}!

Seja bem-vindo(a) à B2C Gestão! Encaminhamos seu contrato de prestação de serviços para assinatura digital. Por favor, confira o documento e siga as orientações deste e-mail para concluir a assinatura.

Se tiver alguma dúvida ou precisar de um ajuste, fale conosco antes de assinar.

Atenciosamente,
Equipe B2C Gestão

Mensagem editável e congelada no plano de envio. Usar a notificação do Clicksign, sem disparar outro e-mail paralelo que duplique o convite.
