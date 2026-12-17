# Correção do cadastro de signatário no mesmo envelope (22/10/2026)

Estado: implementado e testado **só localmente** (inclui a revisão independente de 22/10/2026: listagem inconclusiva e nome aplicado na tela) (PostgreSQL de testes descartável, Clicksign SIMULADA). Nada foi publicado, migrado em banco compartilhado ou enviado à Clicksign real.

## 1. Causa e evidência

- **O que a Clicksign recusou:** o cadastro do SEGUNDO signatário (`POST /api/v3/envelopes/{id}/signers`), com `CLICKSIGN_VALIDATION:name não está em um formato válido`.
  - Nome autorizado: “Representante fictício da B2C”.
  - A documentação do endpoint diz: “Necessário enviar ao menos duas palavras.” e “Não permite o envio de números.”. O “2” de “B2C” viola a segunda regra.
- **Por que passou:** o Finance só conferia nome vazio ou longo demais. O plano inválido foi autorizado e o envio parou no meio.
- **Estado na homologação (leitura somente):**
  - existem o envelope externo (`draft`), o documento e o 1º signatário com 2 requisitos;
  - o 2º signatário não existe no provedor; a tarefa dele está em `NEEDS_ATTENTION/DATA`;
  - não houve ativação nem convite registrado.
- **Agravante de tela:** os requisitos do 1º signatário concluíram depois da falha do 2º. A função de retomada limpou o alerta do envelope e o deixou em `PREPARING/ADD_REQUIREMENTS`, mesmo com o passo parado.
- **Fora de alcance:** não há stack trace do POST original nos logs consultados. Nada aqui é atribuído a latência ou timeout.

## 2. Correções

| Frente | O que mudou |
|---|---|
| Validação antes de escrever | `lib/clicksign/signer-name.ts` (compartilhado por servidor e tela): ao menos duas palavras, sem números. Aceita letras com acento, espaço simples, hífen, apóstrofo e ponto de abreviação. Nada é removido nem convertido. Aplicado em `validatePlan`, que recusa antes de gravar autorização, envelope ou tarefa e antes de chamar a Clicksign, com erro por signatário (`signerErrors`). Também em `saveSignatureSettings` e nos formulários. |
| Configuração legada | Um nome inválido já gravado aparece como pendência em Integrações → Clicksign. Nenhum envio novo sai com ele. A configuração não é reescrita. |
| Passo “cadastrar signatário” | Nome fora das regras vira falha de DADOS **sem chamada** (`SIGNER_NAME_INVALID`), sem repetir o mesmo 422. Antes de criar, procura pelo e-mail. Encontrou um com o mesmo nome: reutiliza. Encontrou outro nome ou vários: para (`SIGNER_EXISTS_WITH_OTHER_NAME` / `SIGNER_DUPLICATED_IN_PROVIDER`). |
| Estado agregado | `retomar` não limpa o alerta nem volta para `PREPARING` enquanto houver passo do envio em `NEEDS_ATTENTION` ou `NEEDS_RECONCILIATION`. |
| Listagem de signatários (revisão) | Só uma listagem **íntegra e completa** prova que o e-mail não tem cadastro (`findSigners` → `{ ok: true }`). Fica inconclusiva (`{ ok: false, reason }`) e não vale como lista vazia quando: <br>• o 200 vem com corpo ilegível ou com `errors`; <br>• `data` está ausente, é nulo ou é objeto; <br>• falta id, e-mail ou nome numa entrada, ou o tipo é outro, ou há id repetido; <br>• o `meta.record_count` diverge do lido ou muda entre páginas; <br>• o `links.next` aponta para outro recurso, entra em laço ou passa de 20 páginas. <br>Com resposta inconclusiva: <br>• **autorizar correção** → 503 `PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE`, nada gravado; <br>• **passo** → `FAILED/TRANSIENT SIGNER_LOOKUP_INCONCLUSIVE:<motivo>`, sem POST, tenta de novo e, esgotado, pede atenção. <br>O `csRequest` marca `unreadable` no 2xx ilegível (aditivo: os outros consumidores não mudam). |
| Tela | Mostra o signatário e o campo recusados e a ação “Corrigir cadastro”. “Retomar” explica que não resolve erro de dados. Falhas das actions viram mensagem, sem dizer que nada foi criado. Com correção vigente, a tabela mostra: <br>• o nome **aplicado**; <br>• o nome do plano autorizado, riscado; <br>• quem consentiu e quando; <br>• se a correção já foi aplicada e com qual cadastro. <br>O histórico de correções, inclusive as revogadas, fica visível depois da retomada e da assinatura. |
| Recuperação | Correção autorizada no **mesmo envelope** (§3). |

## 3. Modelo de recuperação

As garantias existentes **continuam como estão**. Os gatilhos `b2c_send_authorization_guard`, `b2c_envelope_ids_guard` e `b2c_signer_ids_guard` não mudam. O plano e o seu hash, a autorização, o vínculo do envelope e a linha do signatário (com o nome originalmente autorizado) permanecem imutáveis e servem de histórico do consentimento original.

O conserto é um **novo consentimento humano, específico**, gravado na tabela aditiva `ContractSignerCorrection`: “neste envelope, cadastre este signatário com este nome”.

- **Quem pode registrar:** só uma pessoa com “Autorizar envio para assinatura”, na tela, marcando a confirmação. API, n8n, chat e agentes não chegam a essa função.
- **Fora da transação** (leituras e HTTP; qualquer incerteza → nada é gravado):
  - nome novo válido e só o nome muda;
  - tarefa do cadastro parada por erro de **nome**;
  - autorização, aprovação, versão, PDF, plano e signatários conferidos (`checkAuthorization`);
  - automação ligada (C47), sandbox e destinatário de teste;
  - conferência na Clicksign: envelope `draft`, documento presente, **nenhum** cadastro com o e-mail. Um, vários ou falha na consulta → recusa explícita, nada gravado.
- **Dentro da transação:**
  - trava do dossiê e, **depois**, a revalidação numa consulta separada (em READ COMMITTED a instrução que espera a trava não relê as outras tabelas). A revalidação confere aprovação vigente, autorização original vigente com o mesmo hash, envelope não ativado, cancelado ou encerrado, IDs externos iguais, signatário ainda sem ID, nenhuma correção vigente, tarefa ainda parada e C47;
  - grava a correção, com hash canônico do conteúdo;
  - audita e devolve à fila **só** a tarefa bloqueada.
- **Gatilho da nova tabela** (`b2c_signer_correction_guard`):
  - no INSERT confere de novo o vínculo: signatário do envelope e sem ID externo, nome anterior igual, envelope não ativado, autorização e aprovação vigentes, mesmo plano e mesmos IDs externos;
  - depois disso o conteúdo é imutável; a aplicação é gravada uma vez; a revogação só vale antes de aplicar;
  - um índice único parcial garante uma correção vigente por signatário.
- **Uso no passo:** antes de usar o nome corrigido, o passo confere que a correção está vigente e presa à mesma autorização, aprovação, plano, envelope e documento, que o nome anterior é o gravado e que o hash confere. Qualquer divergência → falha de dados, nada é enviado. O passo procura pelo e-mail antes de criar, e a aplicação (`appliedAt`, `appliedExternalSignerId`) é gravada na mesma transação do ID do signatário.
- **O que a correção não toca:** envelope e documento externos, o 1º signatário e seus requisitos, prazo, lembretes (`null`), assunto, mensagem, ambiente, versão, PDF e a aprovação documental.

## 4. Testes (locais, com simulador)

- `tests/clicksign-nome-signatario.test.ts`: regras do nome e plano do incidente.
- `tests/contratos-clicksign-correcao.test.ts`: incidente reproduzido (1 envelope, 1 PDF, 1 signatário + 2 requisitos; 2º em `NEEDS_ATTENTION/DATA`); recusas (sem consentimento, permissão, API/n8n, outro dono, aprovação revogada, versão substituída, C47, envelope ativo, cadastro existente ou inconclusivo); consentimento (plano, aprovação e auditoria preservados; dois cliques; revogação concorrente durante a espera da trava); retomada (mesmos IDs; 1 envelope, 1 documento, 2 signatários, 4 requisitos; nenhum `POST /envelopes`; modo de convite não verificado sem notificação separada); queda depois de criar o 2º signatário; ativação incerta; conferência da correção.
- `tests/clicksign-autorizacao-tela.test.ts`: actions de retomar e corrigir.
- `tests/clicksign-lista-signatarios.test.ts` (sem banco): cada motivo de listagem inconclusiva; paginação completa, incompleta, em laço ou longa demais; lista íntegra vazia; vários cadastros do mesmo e-mail.
- `tests/contratos-clicksign-correcao.test.ts`, bloco “listagem inconclusiva”:
  - autorizar sob 200 ilegível, `{}`, `data:null`, `data` objeto, entrada sem id ou e-mail, total maior que o lido e paginação incompleta → nada gravado;
  - retomada de correção já autorizada sem POST nessas condições;
  - 2º signatário criado com resposta perdida: a consulta inconclusiva não cria outro, e a consulta válida (paginada) reutiliza o mesmo ID;
  - lista válida e vazia → um único POST;
  - nome incompatível ou cadastros duplicados → recusa.
- Tela: `tests/clicksign-painel-correcao.test.ts` renderiza o `EnvelopeCard` com `react-dom/server` depois que o signatário sai de `blocked`. Casos: correção aplicada, não aplicada, revogada, depois da assinatura e sem correção. O teste de banco também renderiza a célula e o histórico com os dados reais de `signerCorrectionPreview` depois da retomada.
- O simulador aplica **só** as duas regras documentadas do nome; não reproduz outras validações da Clicksign real.

## 5. Plano de atualização da homologação (não executado; exige autorização própria)

A ordem importa: **o código novo depende da tabela `ContractSignerCorrection`**. Publicar antes de migrar quebra a aba Assinatura (`signerCorrectionPreview`) e o passo de cadastro.

1. Revisão do diff e da migração `20261022090000_contract_signer_correction`. Ela é aditiva: 1 tabela, 2 índices, 1 índice único parcial, 2 CHECKs, 1 gatilho novo e RLS. Nenhum objeto existente muda. Build final com código 0 deste mesmo commit.
2. Commit local e exportação limpa (worktree da homologação), sem push e sem vínculo com a Vercel de produção.
3. Conferir o destino: Supabase `njhgeytzbobirubzpaaa` e Vercel `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`.
4. Backup do banco da homologação (RUNBOOK §2), conferido. Antes de seguir, tirar um snapshot de leitura de:
   - v5, aprovação `cmvix336u0002gt3yerz9jmt0`, autorização e envelope `B2C-S1CYG6FO7C`;
   - documento, 1º signatário e seus 2 requisitos;
   - tarefa do 2º signatário.
5. **Migração: decisão explícita sobre o bootstrap.** Depois do passo 3 do `--executar`, `scripts/homologacao-implantar-banco.ts` roda `prisma/bootstrap.ts`. Esse bootstrap é create-only: só cria o administrador se não houver nenhum ADMIN. A homologação já tem administrador, então a rotina recomendada é a nova opção **`--sem-bootstrap`**, que faz só `migrate status` → `migrate deploy` → diff vazio:
   ```
   npx tsx --env-file=<arquivo local da homologação> scripts/homologacao-implantar-banco.ts --projeto=njhgeytzbobirubzpaaa                                  # conferência
   npx tsx --env-file=<arquivo> scripts/homologacao-implantar-banco.ts --projeto=njhgeytzbobirubzpaaa --executar --sem-bootstrap --backup=<arquivo.dump>
   ```
   Rodar sem `--sem-bootstrap` exige autorização explícita para o bootstrap.

   **Trava do pré-voo:** ele exige `B2C_SKIP_DB_STEPS` igual à migração mais nova do repositório. No **arquivo local** usado pelo script, o valor passa a ser `20261022090000_contract_signer_correction`. Isso só destrava o script, que aplica a migração em seguida; não declara a migração aplicada.

   Conferir também: 107 migrações aplicadas e “empty migration” no diff. Se `migrate deploy` falhar, não repetir às cegas (RUNBOOK §5).
6. **Só depois do passo 5 concluído e conferido**, atualizar `B2C_SKIP_DB_STEPS=20261022090000_contract_signer_correction` no projeto Vercel da homologação. Sem a migração aplicada, essa variável **não** é atualizada: o build recusa o commit com migração nova, e é essa recusa que protege contra publicar código sem a tabela.
7. Publicar só o código (GUIA §4.6), conferir que o build não rodou migrações nem bootstrap, e fazer os smoke tests. Snapshot posterior: tudo do passo 4 inalterado.
8. **Recuperação do caso, por uma pessoa, em outra janela autorizada:**
   1. abrir o dossiê → aba Assinatura;
   2. no envelope `B2C-S1CYG6FO7C`, “Corrigir cadastro…” no signatário `ibugia08@gmail.com`;
   3. novo nome: **Representante Fictício da Agência** (fictício, só para o teste);
   4. conferir o antes e depois e o envelope `e8dbefb5-bc45-4a8a-8b2a-8d489a23905b` reutilizado, marcar a confirmação e “Autorizar correção e retomar”.

   Não é preciso aprovar a v5 de novo. Ao ativar, a Clicksign sandbox pode enviar os convites.
9. Conferir:
   - 1 envelope, 1 documento, 2 signatários e 4 requisitos; nenhum envelope novo;
   - aprovação vigente; correção “aplicada” com o ID do cadastro;
   - a tela mostra o nome corrigido e o original;
   - convites: conferência humana nas duas caixas de sandbox.

## 6. Limitações

- A Clicksign real não foi chamada. O formato exato dos retornos (status `draft`, nome devolvido na listagem de signatários) segue a documentação e o comportamento observado nos GETs do diagnóstico.
- Caracteres além de letras, espaço, hífen, apóstrofo e ponto não estão na documentação. O Finance recusa outros caracteres; o provedor pode ter regras não descritas.
- **Paginação real da Clicksign:** a documentação consultada não descreve a paginação da listagem de signatários. O Finance segue `links.next` e confere `meta.record_count` quando existem. Se o provedor truncar a lista **sem** nenhum desses sinais, o truncamento não é detectável pela resposta. Um envelope de contrato tem poucos signatários; o risco residual está registrado.
- O status do envelope e a lista de documentos, na conferência da correção, continuam lidos de forma tolerante. O erro nesses casos só leva a **recusar** (status vazio → “não está em rascunho”; documento não achado → `PROVIDER_DOCUMENT_MISSING`), nunca a gravar ou criar.
- Só o campo **nome** é corrigível, e só para signatário ainda **não criado** no provedor. Signatário já criado, envelope ativado ou outro campo (e-mail, papel, autenticação) exigem cancelar e fazer novo envio.
- Envelopes criados antes da correção do agregado podem estar em `PREPARING` sem alerta. A tela deriva o bloqueio das tarefas e mostra a ação mesmo assim.
