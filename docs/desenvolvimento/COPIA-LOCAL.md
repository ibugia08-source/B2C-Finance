# Cópia local e publicação

Abra `/Users/macbook/Desktop/B2C-Finance-Local/B2C-Finance-Local.code-workspace` no VS Code. Código ativo: `projeto/`. As pastas irmãs `materiais/` e `recuperacao/` não são repositórios para publicar.

Origin privado: `b2cgestao-dot/B2C-Finance-backup`. Branch: `feat/contratos-etapa-1-dominio`. A recuperação do conteúdo homologado a9703c9 foi gravada em accfa95, sobre o histórico disponível no remoto. A recuperação não comprova arquivos que só existiam no disco externo inacessível.

O agente faz revisão/testes e commit ao finalizar uma melhoria conforme AGENTS.md. Com `git config core.hooksPath .githooks`, cada commit nesta branch faz push. Verifique o resultado do push: sem rede, o commit fica apenas local. Para trabalho manual, use Source Control do VS Code para revisar os arquivos e criar o commit. Não há commit automático de cada salvamento.

Cada push nessa branch dispara publicação no projeto Vercel **b2c-finance-homolog**, ID `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`, equipe `israel-bugia`. A configuração chamada Production pertence a esse projeto de HOMOLOGAÇÃO. O projeto b2c-finance de produção permanece ligado ao repositório público anterior e à main.

O build `node scripts/homologacao-build-seguro.mjs` valida staging, projeto, branch e B2C_SKIP_DB_STEPS antes de executar tokens, scanner n8n e build:ci. Não executa migrações/bootstrap. Uma migração nova bloqueia o build até ser tratada pelo procedimento separado, com autorização específica. Testes pertinentes devem passar antes de commit; este build não substitui a suíte funcional completa.

`node_modules` e o Prisma foram preparados. Não há `.env` de aplicação configurado nesta cópia. Desenvolvimento funcional precisa de banco local isolado e variáveis locais; nunca copie credenciais de homologação/produção automaticamente.

Proposta mais recente de UX: `docs/ux/contratos-fluxo-2026-10-24/`. Ainda deve ser implementada. O fluxo real já assinado não deve ser repetido para testar a configuração de Git.
