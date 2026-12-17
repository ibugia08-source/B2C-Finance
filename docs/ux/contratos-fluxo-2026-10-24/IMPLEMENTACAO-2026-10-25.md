# Jornada de contratos — implementação de 25/10/2026

Implementado nesta cópia local (branch `feat/contratos-etapa-1-dominio`) a partir de `FLUXO-ACORDADO.md`. Sem migração: só estados e campos existentes.

## Central e respostas do formulário
- `/contratos`: respostas aguardando contrato (com situação da sincronização e falhas reais) e uma linha por contrato com versão atual, situação real e próxima ação (`src/lib/contracts/central.ts`, `journey.ts`). Modelos foram para `/contratos/modelos` (configuração); "Novo contrato manual" em `/contratos/novo`.
- `/contratos/respostas`: todas as situações (inclusive processadas, editadas, revisões anteriores e ignoradas), busca no conteúdo/e-mail/ID, formulário, período e paginação de 25 (`form-responses.ts`). `/contratos/entradas` redireciona para cá.
- `/contratos/respostas/[id]`: todas as perguntas e respostas recebidas, inclusive não mapeadas. Rótulo: título gravado no mapeamento da época quando mapeada; senão o título ATUAL do formulário, dito na tela; senão só o ID.
- "Gerar contrato com estes dados" (`startContractFromEntry`) é idempotente: dossiê já ligado à resposta (qualquer revisão) é devolvido; corrida de dois cliques resolve para o mesmo dossiê; revisão substituída e resposta ignorada não abrem contrato. Novo contrato para o mesmo cliente é ação separada (fluxo manual).

## Espaço do contrato: três etapas
`/contratos/dossies/[id]?etapa=dados|revisao|assinatura`. Links antigos `?aba=` continuam: resumo/fontes/financeiro → Dados; documento/revisao/chat/aprovacao/versoes → Revisão; assinatura/arquivos → Assinatura (`stageFromLegacy`).
- **Dados e modelo**: origem (ID e revisão da resposta), partes, condições comerciais confirmadas, modelo publicado e lacunas reais (`templateGaps`). Sem documento, lista os modelos publicados com "Preencher modelo e revisar com IA" (abre o preenchimento já ligado ao dossiê).
- **Revisão**: PDF integral à esquerda e chat à direita na mesma tela (empilhados no celular), baixar PDF (rascunho identificado no nome), aprovar; progresso da revisão automática (`review-progress.ts`) lido da fila durável existente — conversor ausente, automação desligada, orçamento ou falha aparecem como pendência. Verificações, versões e documento técnico ficam recolhíveis.
- **Assinatura**: painel Clicksign existente, arquivos privados com estado real e acesso autorizado.
- Documento ligado a dossiê não é marcado "Enviado/Assinado" à mão (servidor e tela: `integratedStatusBlock`).

## Drive fora da dependência
Política central `CONTRACT_DRIVE_ARCHIVE_ENABLED` (`drive-policy.ts`), desligada por padrão.
- Nada novo é enfileirado: coleta (`queueAutoArchive`), arquivamento manual de artefato/versão, cópia Google Docs e criação de pasta de cliente recusam sem gravar.
- `claimTask` não entrega `drive_archive_artifact`/`drive_ensure_folder` ao n8n (adormecidas). Tarefa antiga executada pela tela: sem operação iniciada (ou FAILED) → `CANCELED`/`DRIVE_ARCHIVE_DISABLED` e o artefato volta a `NOT_REQUESTED`, numa transação; operação `IN_FLIGHT`/`UNKNOWN` → `NEEDS_RECONCILIATION`/`DRIVE_ARCHIVE_DISABLED_UNCERTAIN`; `SUCCEEDED` → só fecha. Reserva vencida segue a mesma regra.
- Rótulo do envelope com Drive desligado: `DRIVE_SYNCED` só se os arquivos já estavam no Drive (histórico preservado); resultado incerto continua `DRIVE_PENDING`; o resto `STORED_PRIVATE`. Nunca `DRIVE_SYNCED` por estar desligado.
- Conclusão vem dos arquivos privados (`derivePrivateFiles`): PDF assinado, pacote ZIP e log de eventos presentes e coerentes com o envelope (dossiê, versão, papel, formato, hash, caminho). ZIP ausente, coleta parcial ou registro trocado = pendência.
- `/api/contratos/artefatos/[id]`: sessão, `contratos.baixar_contrato`, escopo do dono, só artefatos de envelope do dossiê, hash conferido, `private, no-store`; log técnico só com `tecnico=1`.
- Conexão Google, Forms, importação de modelos e registros/vínculos antigos do Drive não mudam.

## Limitações conhecidas
- O preenchimento continua sendo o assistente existente (cadastro, variáveis e condições comerciais); ao gerar, vai direto para a Revisão.
- Busca de respostas usa `ILIKE`: caixa de letras acentuadas depende do locale do banco (o cluster local de testes usa `C`).
- Sem conversor, credenciais de IA ou n8n no ambiente local, o progresso mostra essas pendências — validação funcional com provedores fica para a homologação com contrato fictício novo.
- Tarefa de Drive cancelada pela política não é refeita automaticamente se a política for religada: o artefato volta a "não pedido" e precisa de novo pedido.

## Correções da revisão independente (25/10/2026, patch local)
- Reserva vencida de tarefa do Drive desligado segue o estado real da operação, lido travado na transação: sem operação/NEW/FAILED → encerra sem efeito (artefato volta a "não pedido"); IN_FLIGHT/UNKNOWN → conciliação (artefato intacto); SUCCEEDED → só conclui. Nenhum adaptador é chamado.
- Filtro por etapa da central varre todos os contratos em lotes (chave `updatedAt`, `id`), sem recorte de 400.
- Busca de respostas: contagem e página em duas consultas com o mesmo predicado, sobre o conjunto completo (sem recorte de 2000), ordem estável por data, revisão e id.
- Progresso da revisão: APPROVED mantém a etapa humana alcançada; revisor só conta com execução vigente, concluída e integral — ou parcial com todas as lacunas conferidas por uma pessoa (dito como parcial).
