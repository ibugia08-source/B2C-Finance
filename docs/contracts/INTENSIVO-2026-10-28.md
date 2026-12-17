# Auditoria e correções — 28/10/2026

Escopo: contratos, navegação compartilhada e dependências; integração financeira contratual e arquivamento novo no Drive continuam desligados. Aprovação e autorização de envio são humanas. O histórico assinado não é um caso de teste de escrita.

## Correções

- Central distingue solicitação inicial pendente, parcial, incerta e aceita. Rascunhos arquivados aparecem como histórico, inclusive nos filtros, sem mudar versões ou arquivos.
- Cancelamento usa o documento do mesmo envelope Clicksign, com conferência remota, reserva durável e confirmação por leitura. Falha ambígua não repete o PATCH. Não cancela um documento concluído nem supõe que ID ausente significa ausência no provedor.
- Lembrete exige convite aceito, aprovação/autorização vigentes e conexão correspondente. Reserva sob trava impede duplo clique. Resposta 503/ilegível/parcial é incerta, bloqueando repetição. Nenhum teste automatizado envia lembrete real.
- Mesma reserva de tarefa não executa duas chamadas concorrentes. Efeito já gravado encerra a operação; recuperação de lease permanece na agenda.
- Evento atrasado atualiza seu envelope histórico, mas só o envelope mais recente pode atualizar o resumo da assinatura no dossiê. Ordem das travas: dossiê antes do envelope.
- Webhooks Clicksign/renderização leem corpo com limite efetivo de bytes antes de acumular a entrada, inclusive sem Content-Length, preservando o conteúdo usado no HMAC.
- Extração de texto/metadados DOCX passa pelos limites de expansão do ZIP. Detecção de conteúdo externo cobre aspas simples, prefixos XML alternativos e entidades numéricas.
- Storage ausente na homologação/produção/Vercel falha explicitamente; não grava arquivos no disco efêmero.
- Notificações internas respeitam dono e equipe ativa. Fixtures de workspace/outbox foram isoladas e a expectativa de registros de teste passou a verificar valores, sem procurar dígitos em IDs aleatórios.

## Reteste real da prévia

A edição direta gerou a versão seguinte e atualizou o PDF automaticamente. A tela, porém, anunciava conclusão ao receber READY da conversão, antes de terminar a verificação da versão. O acompanhamento agora consulta a elegibilidade após o PDF ficar pronto e só anuncia conclusão quando essa leitura permite encerrar. Não repete a conversão nem aprova o documento. O teste montado reproduziu a falha anterior e passou após a correção; 30 testes relacionados passaram.

No reteste do chat, “Na cláusula 1.1, substitua…” foi classificado como pergunta porque o verbo não iniciava a frase. O classificador agora aceita um prefixo explícito de localização (cláusula/item/parágrafo/seção identificados ou documento/contrato) antes das mesmas regras de intenção. Perguntas, citações, condicionais, negação de alteração e pedidos mistos continuam consultivos. Seis casos falharam antes; 90 testes de intenção, edição versionada, aprovação e atualização automática passaram depois.

O reteste real do chat criou a v3 e abriu automaticamente o PDF com aprovação disponível. Durante o refresh do servidor, a mensagem de conclusão informa que o documento ainda está sendo atualizado na tela, evitando confundir o resultado pronto com o retrato anterior ainda visível.

## Dependências

Next 15.5.28 e React 19.3.1; adaptação de params/searchParams/cookies/headers assíncronos. Atualização de bibliotecas vulneráveis, lockfile e ferramentas. Nenhuma migração de banco. A auditoria npm local indicou zero vulnerabilidades conhecidas; isso não é garantia de ausência de falhas no sistema.

## Publicação

Somente projeto b2c-finance-homolog / prj_zl2SU4OrsNrAlxbw81f06PGZmWl6, equipe israel-bugia. Build seguro, sem bootstrap/migrações; preservar B2C_SKIP_DB_STEPS=20261022090000_contract_signer_correction. Commit privado só após validação, exportação limpa e comparação dos snapshots do contrato histórico.

## Aceite e produção

Medir o tempo de preparação até o plano pronto para envio em caso fictício, sem clicar em aprovação ou enviar pelo usuário. A meta de dez minutos exclui o tempo de resposta/assinatura dos destinatários. Conferir visualmente PDF, edição salva, atualização automática, orientação de etapas e retorno global.

A assinatura em produção continua bloqueada deliberadamente. Exige conta/conexão real, decisão de habilitação, convite inicial verificado, destinatários conferidos e aprovação de publicação. Conferir no Google Cloud o estado de publicação OAuth; conexão ativa hoje não prova renovação permanente. Não declarar prontidão geral antes de resolver essas dependências.

Evidências e resultados finais ficam nos entregáveis do intensivo, fora do repositório: logs, relatório da auditoria anterior às correções, snapshots, manifesto do build/exportação, deploy e capturas de tela. A auditoria de segurança foi focal: 41 arquivos críticos revisados, não uma análise exaustiva de toda a plataforma.
