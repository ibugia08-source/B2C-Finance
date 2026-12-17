# Retomar a reformulação de Contratos — 25/10/2026

Continue a implementação do fluxo de contratos aprovado pelo usuário, usando exclusivamente a cópia local recuperada. O desenvolvimento permanece no VS Code; esta etapa foi preparada no Codex após auditoria somente de leitura do código de aplicação.

## 1. Pasta, base e autorização vigente

- Abra `/Users/macbook/Desktop/B2C-Finance-Local/B2C-Finance-Local.code-workspace`.
- Diretório dos comandos e código ativo: `/Users/macbook/Desktop/B2C-Finance-Local/projeto`.
- Origin privado: `https://github.com/b2cgestao-dot/B2C-Finance-backup.git`.
- Branch: `feat/contratos-etapa-1-dominio`. Não trocar para dev/main nem usar o HD externo.
- Leia `AGENTS.md` e `CLAUDE.md`. A base de código da retomada é `62d36a2e766a77c971ed3e05b7a6d12eb2d2a0d4`; commits posteriores a ela podem conter esta documentação. Inspecione status e HEAD atuais antes de editar e preserve alterações de outros trabalhos.
- Leia `FLUXO-ACORDADO.md`, `PROMPT-VSCODE.md` e `prototipo.html` nesta pasta. O HTML é referência visual e usa dados fictícios; não copiar suas simulações como lógica real.
- A autorização mais recente do usuário é salvar melhorias concluídas com commit/push e publicar automaticamente SOMENTE na homologação. O hook post-commit já faz push; o Git está ligado à Vercel. As frases históricas “sem commit/push/deploy” do prompt de 24/10 descrevem a preparação anterior e foram substituídas por essa autorização. Não publicar código incompleto ou com os novos testes falhando. Não alterar hooks/destinos para contornar falhas.
- Publicação: `b2c-finance-homolog`, projeto `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`, equipe `israel-bugia`. Produção e seu repositório público ficam fora deste trabalho.
- Push NÃO autoriza migrar banco compartilhado, bootstrap remoto, alterar configurações remotas ou realizar operações reais nas integrações. Não mudar B2C_SKIP_DB_STEPS; continua `20261022090000_contract_signer_correction`.

## 2. Preparar ambiente LOCAL antes da implementação

A pasta ativa tem node_modules instalado pelo lockfile e Prisma gerado, mas NÃO tem `.env` com valores nem banco local ativo. A documentação antiga `docs/AMBIENTE_DEV.md` descreve caminhos e branch anteriores: não copie sua orientação de voltar à produção ou seu `.env` de exemplo com Supabase.

O runtime PostgreSQL 17.6 e o driver pg já estão em `/Users/macbook/Desktop/B2C-Finance-Local/.devdb/node_modules`, copiados do pacote npm recuperado. Nenhum cluster antigo foi reaproveitado. O script independente está pronto:

```bash
bash /Users/macbook/Desktop/B2C-Finance-Local/.devdb/iniciar.sh
```

Ele cria um cluster NOVO em `.devdb/data-local-20261025`, escuta SOMENTE `127.0.0.1:55432` e não interrompe serviços existentes. Esta sessão Codex tentou iniciá-lo em 25/10: a abertura de porta passou depois da permissão, mas initdb foi bloqueado por `shmget: Operation not permitted`; o próprio initdb removeu o diretório parcial. Não afirmar que o banco está pronto. Execute no terminal do VS Code. Se houver bloqueio semelhante, reporte o erro e o comando exato antes de tentar outro ambiente; não recorrer a banco remoto.

Após iniciar:
1. Confirme por conexão que é o PostgreSQL local esperado; sem dumps/restauração de clientes reais.
2. `npm run db:test:setup` usa pg de `../.devdb`, cria `b2c_finance_test`, roles anon/authenticated e aplica as migrações existentes/estrutura somente nesse banco descartável. Leia o script antes; ele executa bootstrap LOCAL de testes. Rode com ambiente controlado, APP_ENV=local e sem variáveis remotas herdadas.
3. Para navegar no desenvolvimento, crie separadamente `b2c_finance_dev` vazio nessa mesma instância. Configure `.env` ignorado e com permissão 600: APP_ENV=local, ambas as URLs `postgres://b2cdev:b2cdev@127.0.0.1:55432/b2c_finance_dev`, SESSION_SECRET aleatório, admin local com senha aleatória. Não imprimir senha/segredo no relatório; indicar onde o usuário pode consultar localmente. Não colocar chaves reais do Google/OpenAI/Clicksign/conversor nesse arquivo.
4. Crie anon/authenticated se faltarem, aplique somente migrações existentes com `prisma migrate deploy` ao DEV local, e use `db:seed:dev` apenas após confirmar que está vazio. Não usar reset/db push.
5. Banco de testes e banco de navegação devem permanecer distintos. Vitest fixa `b2c_finance_test`; não desabilitar a guarda. Ative mocks/fixtures só em testes; a interface real deve declarar integrações indisponíveis, nunca fingir sucesso.
6. `npm run dev` serve localhost:3100; validar telas com dados sintéticos. Não use a versão 5 real como fixture.

## 3. Resultado de produto a entregar

Fluxo: **resposta do formulário → seleção dessa resposta → modelo publicado → preencher e revisar com IA → PDF e chat lado a lado → baixar ou aprovar → autorizar envio → cliente e B2C assinam → arquivos privados no Finance**.

Uma central e um espaço por contrato, com somente três etapas principais:
- **Dados e modelo**: dados da resposta selecionada, origem e revisão preservadas, vínculo do cliente confirmado quando necessário, modelo publicado e condições comerciais.
- **Revisão**: PDF integral à esquerda e Chat IA à direita na MESMA tela; rolagens independentes, empilhados no celular. Verificações e pendências em resumo recolhível, aprovação e download acessíveis. Histórico, fontes e versões em opções secundárias.
- **Assinatura**: plano, destinatários, consentimento humano de envio, acompanhamento e acesso aos arquivos privados.

Modelos e integrações ficam na configuração administrativa, não como ponto de partida obrigatório. Novo contrato manual é alternativa secundária.

### Respostas do formulário

A central deve ter “Respostas do formulário”, com busca por cliente/e-mail, origem, data e situação real. Abrir uma resposta deve mostrar TODAS as perguntas e respostas recebidas, inclusive as não mapeadas. Não chamar perguntas atuais de “originais” se o schema antigo não preservou o texto histórico: mostrar essa limitação e conservar os IDs/valores, sem inventar rótulos. Uma mudança indispensável de schema exige proposta separada antes de criar migração.

“Gerar contrato com estes dados” usa ID/revisão da resposta, sem redigitar cadastro. Se já houver dossiê vinculado, “Continuar contrato vinculado”; duplo clique/reimportação não criam duplicatas. A lista deve permitir consultar respostas já processadas e histórico por revisão com filtros/paginação; a seleção não deve considerar apenas as primeiras 100 pendentes como se fossem todas. Uma resposta posterior não substitui silenciosamente o documento.

Dados do formulário não podem redefinir preço/serviços/vencimentos unilateralmente. MRR/TCV, vigência, parcelas, vencimentos, serviços e entregáveis comerciais continuam preservados e confirmados pela equipe. Resposta Forms e Client não são a mesma entidade; similaridade de nome só sugere vínculo.

### Documento e IA

Reutilize modelos publicados/versionados, variáveis, geração, conversor, revisores e chat existentes. Uma ação principal “Preencher modelo e revisar com IA” deve coordenar as etapas com progresso durável, sem exigir cliques separados por agente. Não executar trabalho depois da resposta HTTP nem chamar todos os provedores numa transação longa. Use filas/checkpoints e retomada existentes.

Falha, falta de credencial, orçamento excedido ou revisão parcial devem aparecer como pendência. IA não inventa dados, não aprova, não autoriza envio nem assina. Propostas aceitas criam versão rastreável e invalidam/reexecutam o que já exigia revalidação. Contrato enviado/assinado não é substituído silenciosamente.

Baixar PDF não envia, não aprova e não muda para SENT/SIGNED. Aprovação documental e autorização do plano continuam decisões humanas distintas, apresentadas com clareza. Preservar links antigos com compatibilidade; quem abre `aba=chat`, `documento` ou `aprovacao` deve encontrar o conteúdo na jornada nova.

### Assinatura e arquivos sem Drive obrigatório

Remover a dependência do Drive no servidor e na interface, usando uma política central desligada por padrão. Cobrir enfileiramento, ações manuais, worker, retomada e agenda. Tarefas financeiras contratuais continuam bloqueadas como hoje; o financeiro geral permanece intacto.

Tarefas Drive antigas não devem executar novos uploads nem entrar em repetição automática quando desligado. Preserve registros/auditoria, arquivos e vínculos históricos. Operação já em andamento/resultado incerto exige conciliação, não cancelamento cego nem repetição. Não revogar Google inteiro: Forms e importação de modelos podem compartilhar conexão.

Concluir depende do PDF assinado, ZIP e evidências privadas realmente disponíveis; ZIP ausente/coleta parcial/registro inválido não pode virar “concluído”. Drive desligado não é DRIVE_SYNCED. Use estados existentes quando suficiente; não criar migração só para um rótulo. O caso histórico que já estava DRIVE_SYNCED deve continuar fiel ao que aconteceu.

Acesso autorizado por usuário/workspace/contrato para visualizar PDF e baixar artefatos. Não publicar bucket ou URL permanente, nem mostrar o JSON técnico como documento do cliente. Assinatura Clicksign não recebe mudança manual para “assinado”.

## 4. Achados confirmados na leitura do checkout

- `src/app/contratos/page.tsx`: central atual começa nos modelos e mostra atalhos Drive/entradas; lista contratos gerados recentes, mas não organiza todos os dossiês por próxima ação.
- `src/app/contratos/entradas/entries-panel.tsx`: painel exige várias ações e não entrega a consulta integral das respostas.
- `src/lib/contract-integrations/forms.ts`, `listFormEntries`: retorna só PENDING_REVIEW/CASE_OPENED/UPDATE_PENDING, até 100; não entrega answers/questions para o painel. Preserve openCaseFromEntry/linkEntryToClient, deduplicação, mapeamento por versão e origem. As respostas estão por questionId; `ContractFormConnection.questions` é estrutura atual, não necessariamente rótulo histórico.
- `src/app/contratos/dossies/[caseId]/page.tsx`: resumo/fontes/documento/revisao/versoes/chat/aprovacao/assinatura/arquivos são abas distintas. Mensagens só carregam em aba=chat; o PDF fica em documento e aprovação em outra aba. Não basta inserir um chat vazio ao lado do iframe.
- `src/lib/services/contract-generation.ts`: já gera snapshots/versões e enfileira renderização; evite geração paralela nova.
- `src/lib/actions/contract-review.ts` e `src/lib/contract-automation/*`: revisores e fila já existem. Reuse a orquestração sem retirar checagens.
- `src/lib/clicksign/steps.ts`: coleta privada e enfileiramento Drive; preserve retomada por parte e hash.
- `src/lib/clicksign/archive-state.ts`: estado consolidado deriva de PDF/ZIP no Drive; precisa distinguir conclusão privada e histórico de Drive, mantendo transição/auditoria atômicas.
- `src/lib/contract-integrations/drive.ts`, `src/lib/contract-automation/engine.ts`, actions e painéis de arquivo/assinatura: há caminhos de upload/reexecução, que devem obedecer à mesma política.
- `src/lib/contract-finance/config.ts`: integração financeira já está centralmente desabilitada; preserve essa política e os testes.
- Os downloads atuais da versão ficam em `/api/contratos/documentos/[versionId]/arquivo`. Verifique também as rotas existentes dos artefatos assinados antes de criar endpoint novo.

## 5. Proteções e caso que deve ficar intacto

Preservar permissões, isolamentos, aprovação/hash/fingerprint, autorização humana, plano, signatários, consentimentos, correção de nome, limite de IA, idempotência, lease/checkpoint, eventos repetidos/fora de ordem, rollback e auditoria. Não aumentar timeout global. Não recolher/enviar/arquivar nada real para reproduzir.

Caso real fora das fixtures:
- envelope `e8dbefb5-bc45-4a8a-8b2a-8d489a23905b`;
- documento `ab2b599a-9d26-49ad-9ac3-97dd811448ad`;
- versão 5, sua aprovação, nomes/consentimentos, arquivos privados e históricos do Drive.

Nenhum SQL manual nesse caso, nem chamadas reais de escrita Google/Clicksign/OpenAI/conversor. Não acessar banco remoto nesta implementação. Não apagar tabelas/registros.

## 6. Validação e conclusão

Implemente de ponta a ponta e entregue etapas coerentes, sem publicar partes que deixem a jornada quebrada. Primeiro prepare o banco local e estabeleça a linha de base; depois central/seleção/modelo, revisão com chat e automação, assinatura/arquivos sem Drive; finalize com integração entre essas etapas. Não reduza a entrega a um mock visual.

Testes devem provar: seleção de respostas/mapeamento/origem, consulta completa e permissões, filtros/paginação, reimportação e duplo clique sem duplicar, nova revisão preservada, modelo publicado e lacunas reais, download sem envio, revisão/chat com nova versão e revalidação, aprovação/consentimento, concorrência de envio/eventos, coleta parcial/ZIP ausente/retomada, conclusão privada sem Drive, bloqueio de tarefas antigas e integridade histórica, financeiro adiado e ausência de regressão no financeiro geral.

Reutilize as suítes pertinentes já existentes: contratos-google, forms-incremental-sync, run-now-budget, contratos-dossie, contratos-chat-aprovacao, contratos-aprovacao-registro, contratos-clicksign, contratos-clicksign-convite, contratos-clicksign-correcao, contratos-clicksign-robustez, contratos-picker-drive, contratos-financeiro-adiado, contratos-financeiro, contratos-automacao, contratos-automacao-workflows, ambiente-homologacao e vercel-build. Não chamar testes de Drive “regressão” sem distinguir modo explicitamente ligado e novo padrão desligado; atualizar fixtures intencionais sem relaxar proteção.

Faça typecheck, lint, tokens e verificador de segredos; build:ci isolado no disco interno, com lockfile, sem `.env` real e banco sintético numa porta fechada. Não rodar testes e build pesado em paralelo. Valide no navegador local com fixtures, desktop/celular, PDF+chat juntos, cancelar/reabrir, mensagens recuperáveis e links antigos. Não inventar verificação visual se não houver navegador.

A suíte completa tem histórico de duas falhas externas a esta mudança (prompt Telegram e teste com substring “700” que pode casar com ID aleatório). Confirme a linha de base e separe falhas preexistentes das novas; não afirmar que tudo passou se houver falha e não ignorar teste novo.

Ao terminar uma melhoria publicável: revisar diff/segredos, commit descritivo na branch correta; o hook fará push e a Vercel disparará o build só de código. Confira saída do hook, SHA remoto e resultado do deploy. Se não estiver pronto/testado, preserve o trabalho local e relate o impedimento; não fazer commit só para publicar um estado incompleto. Não repetir build/deploy sem examinar a falha.

Entregue: comportamento implementado, arquivos/diff, comandos e resultados dos testes, build, imagens da validação local, limitações reais, SHA/push/deploy quando concluídos. A homologação funcional com um contrato fictício NOVO será executada depois; não iniciar operações reais nesta execução.
