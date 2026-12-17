# Implementar a jornada simplificada de contratos — somente local

Leia `FLUXO-ACORDADO.md` e `prototipo.html` nesta pasta. A especificação define a jornada; o HTML apenas ilustra a experiência, com dados fictícios e ações simuladas. Inspecione o checkout atual e suas instruções antes de editar. Não copie o mock como lógica de negócio.

## Objetivo

Formulário → entrada no Finance → **Dados e modelo** (página única, "Gerar e visualizar") → **Prévia e ajustes** (PDF integral e Chat com IA ABAIXO dele, que aplica pedidos expressos; "Aprovar contrato") → **Envio e assinatura** (signatários, testemunhas, mensagem, um "Enviar") → PDF e evidências no próprio Finance. Atualizado em 26/10/2026: modelos da biblioteca já foram revisados pelo usuário; sem revisão comercial/jurídica automática obrigatória (ver FLUXO-ACORDADO.md, "Prevalece"). Retirar o arquivamento automático no Drive da dependência deste fluxo. Integração financeira contratual continua fora do escopo.

## Limites desta execução

Implementar e testar localmente. Sem commit, push, deploy, migração compartilhada, mudança de configuração remota, chamada real de IA, envio, coleta ou upload no caso real. Usar banco descartável e provedores simulados. Não criar migração apenas para desabilitar Drive ou trocar rótulo. Se alguma mudança estrutural for indispensável, descreva separadamente antes de ampliar o escopo.

Preserve dados existentes e alterações locais de outras tarefas. Não faça reset, checkout destrutivo ou stash. Se o volume externo não estiver disponível, não crie uma pasta falsa em `/Volumes`.

## Implementação por entregas verificáveis

### A. Central e navegação

- Uma linha por contrato/dossiê, versão atual, estado real e próxima ação. Modelos são configuração, não a página inicial principal.
- Entradas de formulário devem abrir seus dados já preenchidos, com vínculo de cliente resolvido ou confirmação de conflito. Não confundir resposta Forms com cadastro Client.
- Consolidar o espaço do contrato em Dados e modelo, Prévia e ajustes e Envio e assinatura. Chat com IA ABAIXO do PDF na tela de Prévia e ajustes (26/10/2026), com a conversa preservada. Não criar aba separada obrigatória para o chat. Manter histórico e fontes acessíveis. Preservar links existentes com redirecionamento ou compatibilidade adequada.
- Retirar o controle manual de estado de assinatura do fluxo integrado, também no servidor. Preservar eventual fluxo legado externo com regras próprias, sem permitir adulterar o caso Clicksign.

### B. Modelo, documento e IA

- Reusar modelos publicados/versionados, variáveis, condições comerciais e geração. Preencher o que existe, agrupar faltas e evitar telas de confirmação redundantes.
- Orquestrar geração, PDF e verificações TÉCNICAS com progresso automático (26/10/2026: sem revisores de IA obrigatórios para modelos da biblioteca). Falha não pode parecer sucesso.
- Chat contextual com instruções B2C, permissões, fontes e limites de orçamento. Propostas de mudança rastreáveis, nova versão e revalidação de aprovação. Nenhuma assinatura ou envio decidido pela IA.
- Mostrar PDF integral e oferecer baixar antes do envio. Download não pode aprovar, marcar SENT/SIGNED ou invocar Clicksign. Identificar rascunho quando necessário.
- Aprovação documental e autorização de envio continuam decisões humanas distintas, apresentadas com clareza na mesma jornada.

### C. Assinatura e armazenamento privado sem Drive

- Localize todos os pontos de enfileiramento, execução, retomada e recálculo relacionados ao Drive. A inspeção da exportação publicada encontrou `src/lib/clicksign/steps.ts`, `src/lib/clicksign/archive-state.ts`, `src/lib/contract-integrations/drive.ts` e `src/lib/contract-automation/engine.ts`; confirme no checkout atual.
- Política central para arquivamento automático de contratos no Drive, desligada por padrão. Proteger caminhos de servidor e worker, não apenas esconder botões.
- Manter coleta privada de PDF assinado, ZIP de evidências e log, com retomada por etapa e integridade. Drive não é pré-requisito de assinatura, coleta nem conclusão.
- Não converter “Drive desabilitado” em `DRIVE_SYNCED`. Derivar conclusão a partir dos artefatos privados realmente presentes; separar assinatura concluída de preparação de arquivos. PDF/ZIP ausente ou referência errada continua uma pendência real.
- Tarefas antigas não devem fazer upload nem entrar em repetição automática quando a política estiver desligada. Preservar registros e auditoria; tratar efeitos em andamento/incertos sem criar duplicatas. Documentar o comportamento escolhido com os estados existentes.
- Preservar antigos arquivos e referências Drive. Não revogar Google inteiro ou alterar escopos sem analisar Forms e importação de modelos. Remover pasta/Picker/Drive dos requisitos da jornada principal.
- Visualização/download com autorização por usuário/workspace/contrato e armazenamento privado. Não expor log técnico por padrão.

## Proteções obrigatórias

Preservar aprovação e hashes, planos autorizados, signatários, consentimentos, isolamento sandbox/produção, autorização humana, idempotência, leases, checkpoints, conciliação de resultado incerto, processamento durável de webhook, ordem/repetição de eventos, auditoria atômica e limites locais de transação. Não reintroduzir trabalho com `setTimeout` depois da resposta na Vercel. Não aumentar timeout global.

Preservar financeiro adiado e todos os recursos financeiros fora da integração contratual. Não apagar tabelas ou registros. Valores, MRR/TCV, vencimentos e parcelas continuam na ficha comercial e no contrato.

O caso real assinado não é uma fixture: envelope `e8dbefb5-bc45-4a8a-8b2a-8d489a23905b`, documento `ab2b599a-9d26-49ad-9ac3-97dd811448ad`, versão 5 e sua aprovação, correção de nome, consentimentos e artefatos devem permanecer intocados.

## Validação e entrega

Implemente testes de comportamento para os critérios de aceite de `FLUXO-ACORDADO.md`: deduplicação de entrada, variáveis/lacunas, versões e chat, download sem envio, aprovação e autorização, idempotência, coleta parcial e retomada, conclusão sem Drive, execução bloqueada de tarefas antigas, autorização de arquivos e financeiro adiado. Teste concorrência e rollback no PostgreSQL local quando pertinentes.

Rode regressões de assinatura, convite inicial, correção de signatário, robustez de eventos/coleta, aprovação, Forms, financeiro adiado e financeiro geral. Rode typecheck, lint, tokens e verificação de segredos aplicáveis. Faça build isolado no disco interno com lockfile e ambiente sintético, sem banco remoto, após os testes; não disputar o disco externo com tarefas pesadas simultâneas.

Entregue diagnóstico das dependências, diff, resumo de comportamento, testes com códigos de saída, build e limitações. Diferencie o que foi implementado do que foi apenas proposto. Não publique. A homologação funcional será outro passo, com um contrato fictício novo, após revisão do patch.


## Seleção explícita da resposta do Google Forms

Na central de Contratos, incluir “Respostas do formulário”, com busca por cliente/e-mail, formulário de origem, data da resposta e situação. Abrir uma resposta exibe todas as perguntas e respostas originais, inclusive campos não mapeados, com acesso conforme permissões. A ação “Gerar contrato com estes dados” leva à escolha do modelo com a resposta selecionada como fonte, sem redigitação. Cadastro Client e resposta Forms continuam distintos.

Quando já houver dossiê/contrato ligado à resposta, oferecer “Continuar contrato vinculado”, preservando a idempotência. Um novo contrato intencional para o mesmo cliente não deve ser confundido com reimportação ou duplo clique; deve ter uma ação explícita separada e rastreável. Preservar ID e revisão da resposta usada; uma edição posterior no Forms não altera silenciosamente o documento. Mostrar última sincronização e falhas reais na implementação, sem afirmar que a lista está atualizada quando a integração estiver pausada.
