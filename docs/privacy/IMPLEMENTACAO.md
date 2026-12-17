# Política de Privacidade — implantação controlada

Definições aprovadas pelo responsável; revisão de política 28/10/2026, implementação local 29/10/2026. **Sem publicação e sem exclusão de dados reais.**

## Controles preparados

- `src/lib/privacy/policy.ts`: prazos centrais e avaliação em modo `REVIEW_ONLY`. Nenhum resultado permite apagar. Assinatura, aprovação, envelope ou preservação jurídica impedem classificação para descarte; inventário incompleto e data não confiável ficam pendentes. Não existe executor, cron ou endpoint de exclusão.
- `scripts/privacidade-simular-retencao.ts`: lê somente um inventário JSON local de metadados e devolve contagens por resultado. Não importa Prisma, não conecta a banco e não imprime documentos/identificadores. Entradas fora do esquema são recusadas.
- Preferências: persistência opcional desligada por padrão, escolha em Configurações → Aparência, validade máxima de 180 dias, sem renovação pela leitura. Valores antigos sem evidência de escolha não são adotados automaticamente. Sem persistência, a preferência vale na navegação corrente em memória.
- Limpar/revogar na interface afeta somente as cinco preferências conhecidas. Não usa `localStorage.clear()`, não remove autenticação e não toca em clientes/contratos. A ação de limpar será executada apenas quando uma pessoa a solicitar na versão futuramente publicada.
- Mensagens pendentes: separadas por usuário e dossiê, validade de 24 horas e mesma chave idempotente na retomada; logout/troca de usuário limpam somente a cópia temporária da aba. A mensagem registrada no servidor permanece intacta. A validade não é prolongada pelo reenvio.
- O limite de validade impede reutilização de valores expirados. **Não há varredura destrutiva de navegadores ou bancos nesta entrega.** Preferências expiradas podem continuar fisicamente no armazenamento até limpeza explícita; mensagens até limpeza/logout/encerramento da sessão. A política pública não deve afirmar eliminação física automática em 180 dias/24 horas enquanto isso não for implementado e autorizado.
- `scripts/privacidade-verificar-backup.mjs`: confere hashes SHA256, tamanhos e completude do inventário de banco e objetos. Recusa falta de arquivos, conteúdo alterado, links simbólicos, caminhos fora da cópia e data fora da janela. Não restaura nem cria backup real.

## Prazos aprovados e limites

Formulários sem contratação: 6 meses da última interação humana; rascunhos encerrados e conteúdo auxiliar: 90 dias; dossiê probatório essencial: vigência mais referência de 10 anos, com necessidade avaliada; logs operacionais: 30 dias; registros de acesso aplicáveis: 6 meses; diagnóstico: 7 dias; temporários: conclusão/até 24 horas de resíduos; janela de backups: 30 dias; testes encerrados: 30 dias.

Não usar `updatedAt` ou o último tick como interação humana. Não inferir fim das obrigações apenas da data do PDF ou assinatura. Não excluir respostas importadas/IDs de eventos sem plano para impedir reimportação e repetição de efeitos. Não aplicar a tabela de contratos às obrigações fiscais das outras áreas financeiras. Os registros assinados históricos continuam protegidos.

## Simulação de retenção

Executar somente com inventário mínimo e autorizado:

```sh
node --import tsx scripts/privacidade-simular-retencao.ts /caminho/inventario.json
```

Formato de uma entrada (lista JSON):

```json
[{"category":"DRAFT","startsAt":"2026-01-01T00:00:00Z","signed":false,"hasApproval":false,"hasEnvelope":false,"legalHold":false,"relationshipsVerified":true}]
```

Sem nomes, CPFs, e-mails ou textos contratuais. Mesmo o resultado `HUMAN_REVIEW_DUE` mantém `canDelete: false`. Não fornece autorização de descarte. As informações de vínculos precisam vir de conferência confiável; esta ferramenta não descobre relações no banco.

## Backups

O Supabase Pro observado apresenta 7 cópias diárias do banco. **Isso não atende, sozinho, à meta de 30 dias nem cobre objetos do Storage.** A meta depende de destino criptografado, credencial de escopo mínimo, rotação, testes de restauração e processo de reaplicação de exclusões. Não criar um backup permanente no mesmo servidor como única cópia.

Formato para a verificação offline, sem credenciais:

```json
{
  "schemaVersion": 1,
  "environment": "local-test",
  "projectRef": "fixture",
  "createdAt": "2026-10-29T00:00:00Z",
  "database": {"path": "database.dump", "bytes": 123, "sha256": "HASH_SHA256_REAL_DE_64_CARACTERES"},
  "expectedObjects": ["bucket/arquivo.pdf"],
  "objects": [{"objectKey": "bucket/arquivo.pdf", "path": "objects/arquivo.pdf", "bytes": 456, "sha256": "HASH_SHA256_REAL_DE_64_CARACTERES"}]
}
```

Os hashes acima são marcadores didáticos, não passam na validação. `expectedObjects` deve vir de um inventário independente da origem; gerar a lista apenas dos arquivos baixados pode esconder perdas. Manifesto e cópias privadas devem ter acesso restrito e ficar fora do Git.

```sh
node scripts/privacidade-verificar-backup.mjs /caminho/manifest.json
```

Um resultado de integridade não comprova que o dump é restaurável, que a origem está completa ou que o backup está criptografado. O resultado sempre informa `restoreTested: false` e `productionReady: false`.

## Fornecedores e liberação

HAD Cloud foi identificada pelo responsável como hospedeira do n8n/conversor. Identificação pública: HAD — Soluções em Tecnologia e Hospedagem, CNPJ 32.444.586/0001-70; confirmar entidade contratada, região do servidor e condições específicas. Fontes: https://hadcloud.com.br/quem-somos/ e https://hadcloud.com.br/politicas-de-privacidade/ . Uma oferta pública de servidores no Brasil não prova a localização do servidor contratado.

A leitura do painel Vercel mostrou o projeto `b2c-finance` vinculado ao recurso Supabase `B2C-FINANCE`, plano Pro. O painel desse recurso mostra São Paulo (`sa-east-1`). Homologação está em `us-west-2`. Conferir o destino efetivo das variáveis do deploy antes da liberação; vínculo na integração não exclui overrides. Não abrir/revelar segredos em relatórios.

Ainda não liberados: contratos/DPAs e mecanismos internacionais específicos, retenção do provedor de IA, configuração efetiva de logs n8n/Vercel, destino de backup de 30 dias e ensaio de restauração, política fiscal das demais áreas, descarte coordenado das cópias e atendimento de titulares. Não habilitar pruning de logs ou rotação que apague backups existentes nesta execução.

## Publicação

Não realizar commit/push nesta execução: o hook `post-commit` da branch faz push automático e pode disparar deploy. A autorização atual permite somente ajustes/verificações locais. Preservar exportação e diff local para revisão. Sem migrações, sem cron novo e sem alterações de configuração nos serviços.
