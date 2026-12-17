# Alertas antigos e navegação — 27/10/2026

O botão **Voltar** pertence à casca da plataforma e aparece no topo esquerdo das telas autenticadas, no computador e no celular. Mantém um histórico interno de até 40 locais nesta aba, incluindo filtros. A entrada por link direto ou recarregamento volta à área correspondente. Não leva a uma página externa nem a um endpoint de API. Login, formulário público e documentos de impressão mantêm suas interfaces próprias. Um ajuste direto ainda não salvo ou em gravação bloqueia esse botão até salvar ou cancelar.

## Atenção da automação

- A agenda encerra como `STALE`, com auditoria, tarefas de IA ainda não executadas ou em atenção de uma versão substituída. Preserva a entrada, o resultado e a falha original. Não encerra leases ativos nem concilia operações externas incertas.
- Repetir uma edição de versão substituída ou de contrato enviado/assinado é recusado. O contexto do editor também é recusado antes de chamar a IA. Perguntas no chat continuam possíveis; novo pedido de edição de contrato protegido é recusado antes de criar conversa/mensagem/tarefa.
- Acesso Google expirado direciona a reconectar a mesma conta. Não aumenta permissões ou limites de IA automaticamente. O formulário de teste pausado continua pausado.
- Uma falha de janela Forms continua visível até existir conexão ativa, cursor confirmado além da janela que falhou e outra janela **concluída do mesmo formulário** que cubra desde o começo do intervalo. Só então a tarefa antiga passa a `CANCELED`, com auditoria; a janela e seu erro continuam preservados. Mover o cursor isoladamente não prova recuperação.
- A retomada usa a sincronização normal, seu cursor, sobreposição e deduplicação. Não repete uma janela encerrada para produzir um falso sucesso.

O processamento de até cinco alertas por rodada usa transações locais de 15 s, sem alterar o prazo global. Não há migração, ajuste de configuração ou efeito externo no encerramento desses alertas.

## Validação

`navegacao-voltar-global.test.ts`: retorno entre áreas, filtros, entrada direta, duplo clique, destinos inválidos e ajuste não salvo.

`contratos-alertas-obsoletos.test.ts`: PostgreSQL local, concorrência e auditoria única, preservação do contrato assinado, leases/operações incertas intactos, recusas de edição/repetição e cobertura real de janela Forms.

O aceite humano, os convites iniciais pendentes e a assinatura não são executados por essas rotinas. Integração financeira de contratos e novo arquivamento automático no Drive continuam fora do escopo.
