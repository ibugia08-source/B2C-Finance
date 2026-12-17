# Desenvolvimento local recuperado

## Fonte e destinos
- Trabalhe nesta pasta `projeto`, no disco interno. Não use checkouts do HD externo ou pastas `recuperacao` como código ativo.
- Origin: https://github.com/b2cgestao-dot/B2C-Finance-backup.git (privado).
- Branch de trabalho: `feat/contratos-etapa-1-dominio`. Não mover para `dev` ou `main` automaticamente.
- Vercel autorizado: somente `b2c-finance-homolog`, projeto `prj_zl2SU4OrsNrAlxbw81f06PGZmWl6`, equipe `israel-bugia`.
- Produção e o repositório público `ibugia08-source/B2C-Finance` ficam fora das atualizações automáticas.

## Ao concluir cada melhoria
O usuário autorizou commit e push de cada atualização concluída. Revise o diff, rode testes pertinentes e verificações estáticas, confira segredos e adicione somente os arquivos intencionais. Faça commit com mensagem descritiva. O hook local `post-commit` envia para a branch privada. Confira que HEAD e origin coincidem; se o push falhar, informe explicitamente e retome sem force/reset. Não prometa backup de alterações ainda sem commit.

Não faça commit de credenciais, `.env` com valores, dumps, arquivos privados de clientes, relatórios de bancos reais ou toda a pasta de recuperação. Nunca faça `git add` na pasta pai. Preserve alterações de outros trabalhos. Uma atualização não deve deixar testes novos falhando; registre separadamente falhas preexistentes.

## Publicação e banco
O build da homologação usa `scripts/homologacao-build-seguro.mjs`: exige staging e B2C_SKIP_DB_STEPS correspondente à migração mais recente já aplicada, então executa verificações e build:ci, sem migrações ou bootstrap. Não avance essa variável automaticamente para contornar um erro. Migrações compartilhadas, configuração de integrações e operações reais de contratos exigem escopo próprio; push não autoriza essas operações.

## Produto
Leia `docs/ux/contratos-fluxo-2026-10-24/FLUXO-ACORDADO.md` e `PROMPT-VSCODE.md` para a próxima reformulação. O HTML é protótipo, não funcionalidade implementada. Manter aprovação humana e consentimento de envio, Finance como armazenamento privado, financeiro contratual adiado e dados históricos preservados. Não reenviar convites ou tocar no envelope de teste concluído para validar infraestrutura.
