# Robustez de eventos, coleta e rótulo do arquivamento — ensaio de 24/10/2026

Estado: corrigido e testado **só localmente** (PostgreSQL de testes com proxy de latência, Clicksign e Drive SIMULADOS). Nada foi publicado, migrado ou escrito na homologação.

## 1. Evidência e correlação (UTC, ensaio do envelope `e8dbefb5-…`)

| Horário | Fato |
|---|---|
| 00:08:07 / 00:08:24 / 00:08:38 | Webhooks `sign` (2º), `auto_close` e `document_closed` |
| 00:08:38 | Log no webhook: transação expirada em `contractProviderOperation.findFirst`, **10.843 ms** (início ≈ 00:08:27, logo depois do ACK do `auto_close`) |
| 00:09:06–00:09:07 | Cargas de página (dashboard etc.) na mesma instância |
| 00:10:00 | Logs no `tick` **e** no `claim`: a MESMA transação expirada (`contractSignatureEnvelope.update`, **53.679 ms**, início ≈ 00:09:06) |
| 00:10:10,5 | Coleta começa (origem JOB = encadeada pelo processamento do webhook) |
| 00:10:21–23 / 00:11:06 | Coleta grava os 3 artefatos e enfileira o Drive (`STORED_PRIVATE → DRIVE_QUEUED`) |
| 00:12:02 | Coleta registrada como `ADAPTER_EXCEPTION` → nova tentativa |
| 00:14:17 | 2ª tentativa conclui (sem duplicar nada) |
| 00:08:09 → 00:17:19 | 2º `sign`: tarefa reservada e parada até o lease vencer; processado 9 min depois |

**Causa dos timeouts:**
- A rota do webhook disparava o processamento com `setTimeout(…, 0)` **depois** de responder.
- Na Vercel a função pode ser congelada após a resposta: o trabalho em segundo plano, inclusive transações abertas, só continuava quando outra requisição descongelava a instância.
- Os erros apareceram exatamente nas requisições que chegaram em seguida (webhook de 00:08:38, tick e claim de 00:10:00).
- O mesmo mecanismo explica o lease vencido do 2º `sign`.

**Coleta:**
- Começou depois dos três timeouts logados, então nenhum deles é a exceção dela.
- Ela também foi executada pelo laço em segundo plano. Os saltos de tempo coincidem com os crons de 00:11 e 00:12.
- O código específico **não pode ser afirmado**: o executor gravava só `ADAPTER_EXCEPTION`, e os logs obtidos terminam às 00:11:00.

**Achado adicional (reproduzido):**
- O processamento decidia a transição com o estado lido **antes** de qualquer trava.
- Com `sign`/`auto_close`/`document_closed` concorrentes, a conclusão podia acontecer duas vezes.
- O código publicado gerou 4 avisos de conclusão em vez de 2 numa das duas rodadas do mesmo cenário (150 ms por ida).

## 2. Correções

- **Webhook:** processa o evento **antes** de responder, só ele, sem encadear a coleta (que fica com a fila). Falhou → 2xx assim mesmo (o evento está na inbox; a fila retoma). Nenhum trabalho depois da resposta.
- **Decisão sob trava:** `runProcessEvent` trava a linha do envelope, relê envelope e signatários e decide uma vez.
  - Só preenche campos ainda vazios, de modo que a repetição não sobrescreve.
  - Faz uma escrita no envelope em vez de duas.
  - A conclusão (versão SIGNED, avisos, coleta, autorização consumida) acontece uma vez.
- **Prazos locais justificados** (latência medida de ~0,41–0,46 s por ida na homologação): transação de checkpoint do executor, evento, coleta e enfileiramento do Drive = 15 s. O padrão global (5 s) não muda.
- **Instrumentação segura:** exceção no adaptador → `ADAPTER_EXCEPTION:<código>`.
  - O código é o do Prisma (`P####`), o do provedor ou o nome da classe, nunca a mensagem.
  - Vai para a operação, para a tarefa e para o log `[operacao] … code=…`.
  - O webhook registra o mesmo código quando o processamento inline falha.
- **Rótulo do arquivamento** (`lib/clicksign/archive-state.ts`): derivado do PDF assinado e do ZIP. O JSON de eventos é `PRIVATE_ONLY` e nunca entra.
  - todos `SYNCED` → `DRIVE_SYNCED`;
  - falha (`ERROR`, `BLOCKED` ou tarefa parada) → `DRIVE_PENDING` com o motivo e o que já está no Drive;
  - na fila → `DRIVE_QUEUED`.
  - Recalculado quando a tarefa do Drive termina, no enfileiramento e pela agenda (`tick`), que corrige rótulos antigos sem criar tarefa nem reenviar.
  - Sem migração: o campo é texto.

## 2.1 Revisão independente (24/10/2026) — três achados corrigidos

1. **Retomada depois do Storage.** Ter os três IDs privados não prova que a etapa do Drive aconteceu.
   - A coleta é retomável por etapa. Quando o Storage já foi feito e o envelope continua `STORED_PRIVATE`, a retomada faz só o enfileiramento do Drive: idempotente, só arquivo `NOT_REQUESTED`/`ERROR`, uma tarefa por artefato.
   - Quando falta só parte (por exemplo, o ZIP chegou depois), baixa e grava só o que falta, sem baixar de novo o PDF.
   - O enfileiramento continua numa transação: uma falha no meio desfaz tudo.
   - Sem conexão ou pasta, a pendência continua explícita (`DRIVE_PENDING`).
   - `queueAutoArchive` não rebaixa um envelope já `DRIVE_SYNCED`.
2. **ZIP ausente.** PDF e ZIP são os esperados.
   - ZIP sem ID (não disponibilizado) é *ausente*, e ID sem registro elegível (inexistente, ou o JSON privado no lugar) é *não encontrado*.
   - Em nenhum dos dois casos o rótulo vira `DRIVE_SYNCED`: fica `DRIVE_PENDING` com "Já no Drive: PDF assinado. Ausente: pacote Clicksign (ZIP) — …".
   - Quando o ZIP chega e sincroniza, o rótulo vira `DRIVE_SYNCED`.
   - O JSON nunca vai ao Drive.
3. **Auditoria atômica.** Leitura, troca (compare-and-set no estado lido) e auditoria na mesma transação, com prazo local de 15 s (~5 idas). Se quem chama já está numa transação, o mesmo cliente é usado.
   - Uma falha na auditoria desfaz a troca, e a próxima chamada troca e audita.
   - Em concorrência há uma troca e uma trilha.
   - Na agenda, a falha de um envelope não interrompe os outros.

## 3. Testes (`tests/contratos-clicksign-robustez.test.ts`, 20)

Revisão: falha antes de enfileirar; falha parcial no enfileiramento; duas coletas concorrentes; sem conexão/pasta; ZIP ausente e chegada posterior; referência não encontrada; derivação pura com ausentes; falha na auditoria com rollback e retomada (chamada direta e agenda); concorrência com uma auditoria. Contra a revisão anterior do patch, 9 dos 20 falham; com a correção, 20/20.


- Concorrência com 150 ms por ida: uma conclusão, 2 avisos de conclusão, uma coleta, uma auditoria `COMPLETED`, sem tarefa financeira, sem convite novo.
- Fora de ordem e repetição.
- Webhook: evento já PROCESSADO quando a resposta volta; coleta só na fila.
- Lease de processo congelado: recuperado pela agenda, reprocessado uma vez; o processo atrasado é recusado.
- Exceção depois de a coleta guardar os arquivos: código `P2028` no log e na tarefa, mensagem fora do log; a nova tentativa reconhece o efeito (sem download, artefato ou convite novo).
- Rótulo: derivação pura; os dois arquivos; parcial → fila; falha → pendência com motivo; retomada só do que faltou; correção pela agenda do caso do ensaio.

## 4. Depois da publicação (exige autorização própria)

- O caso do ensaio continua `DRIVE_QUEUED` no banco até a agenda rodar com o código novo. O `tick` recalcula pelos arquivos (`SYNCED`, `SYNCED`) e grava `DRIVE_SYNCED` com auditoria, sem criar tarefa nem enviar arquivo. Nada de SQL manual.
- Conferir nos logs: nenhum `Transaction already closed` nos webhooks seguintes; códigos `ADAPTER_EXCEPTION:<código>` se algo falhar.
