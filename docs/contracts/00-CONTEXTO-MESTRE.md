<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/00-CONTEXTO-MESTRE.md, pacote "contratos-b2c" de 15/10/2026. -->

# Prompt inicial para o VS Code

Você está trabalhando no repositório EXISTENTE B2C Finance, em `/Volumes/Bugia/B2C-FINANCE/bugia-Finance`. Sua tarefa é evoluir o módulo de contratos conforme este pacote, sem criar um aplicativo paralelo nem substituir fluxos financeiros/Telegram já usados.

Leia primeiro os documentos `01-ARQUITETURA.md`, `02-PROCESSOS-E-REGRAS.md`, `03-CONTRATO-DE-INTEGRACAO.md` e `04-HOMOLOGACAO.md` deste pacote. Eles estão originalmente em `/Users/macbook/Documents/Codex/2026-09-11/aqui-na-ag-ncia-b2c-eu/entregaveis/contratos-b2c`. Copie a documentação relevante para `docs/contracts/` no projeto como parte da implementação, mantendo referência de origem e data.

Antes de editar, leia AGENTS.md aplicável, git status e o código atual. A análise que originou o pacote usou o commit c42d88150ed163ccde8b9d18097a655e31db12b4; confira mudanças posteriores. Preserve trabalho local. Não executar migração em produção, deploy, envio de assinatura, alteração de permissões Google ou mudança em workflows publicados sem autorização específica para essa operação. Desenvolva e teste localmente com fixtures e ambiente isolado.

Stack existente: Next.js 14/React/TypeScript, Prisma/PostgreSQL, Supabase, docxtemplater/pizzip. Há owner scope, RBAC, API de contas de serviço, idempotência e auditoria. Reutilize-os. O módulo documental `/contratos` e o financeiro `/acordos` hoje são separados; não tratar GeneratedContract como Contract financeiro.

Objetivo: Forms → dossiê com proposta/dados → modelo B2C → DOCX/PDF → revisão determinística e IA → chat de ajustes → aprovação humana da versão/hash/signatários/mensagem → Clicksign → acompanhamento por webhooks → arquivo Drive → vínculo financeiro sem duplicidade.

Invariantes obrigatórios:
- Dados canônicos alimentam texto, metadados e financeiro.
- Prazo, calendário de parcelas, recorrência e renovação são independentes.
- Nomes de empresa/representante e CNPJ/CPF são campos distintos.
- Exceções de um cliente não se tornam padrão global.
- Edição cria nova versão e invalida aprovação; documento assinado é imutável.
- Token de automação nunca aprova contrato. Envio exige autorização humana específica ainda válida.
- Modelo nunca chama banco/shell/envia contrato diretamente.
- Campos públicos não alteram preço/escopo/prazo.
- Entrega externa tem checkpoints, deduplicação persistente e estado desconhecido após timeout ambíguo.
- Nenhum segredo/CPF real em fixtures, logs, prompts versionados ou commits.

Execute somente a etapa numerada que eu fornecer. Para ela: apresente brevemente impacto, implemente ponta a ponta, rode verificações relevantes e relate arquivos, testes, riscos e dependências. Não declare concluída integração sem testar o contrato correspondente; mocks não equivalem a homologação de provedor. Se uma decisão externa faltar, use configuração explícita e deixe o caminho indisponível com mensagem clara, sem inventar credenciais ou políticas comerciais.

Faça pequenas mudanças revisáveis. Migrações aditivas e backfill retomável. Não alterar dados financeiros existentes por consequência de uma migração de documentos. Consulte documentação oficial atual antes de implementar payloads dos provedores; não copiar trechos genéricos desatualizados.
