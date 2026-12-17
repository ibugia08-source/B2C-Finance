# Localização do Finance (GitHub e Vercel) — levantado em 15/12/2026 (horário da Bahia)

## GitHub
- Repositórios com "finance" na conta ibugia08-source:
  - **B2C-Finance** (repositório principal do sistema Finance da B2C): https://github.com/ibugia08-source/B2C-Finance
  - bugia-Finance (outro sistema: finanças pessoais/multiusuário com importação de faturas; último commit em 06/07/2026; produção em bugia-finance.vercel.app)
- Branch principal: `main`
- Último commit: `13a2dbe` em 08/10/2026 às 01:44, autor ibugia08-source (merge do PR #1), "Permitir remover cobrança mensal não paga com confirmação no bot"
- Outras branches (dev, relatorios-v2, simplificacao-financeiro, refactor/auditoria, feat/historico-retroativo) estão 0 commits à frente da main, ou seja, já foram incorporadas. A main é a versão consolidada.
- Últimos 10 commits da main (de 28/09 a 08/10/2026, quase todos do autor "macbook"):
  1. 13a2dbe: remover cobrança mensal não paga com confirmação no bot (#1)
  2. 502b284: o relatório diário passa a usar a data civil do pagamento confirmado
  3. b58dc31: correção da confirmação de Rotacionar/Revogar integração
  4. 98e8636: correção da consulta de inadimplência no Telegram
  5. 9e1863e: Fase 16, bloco 3 (hardening do Telegram, testes de segurança, guia de implantação)
  6. b2e5a63: Fase 16, bloco 2 (escrita pelo Telegram com botões, relatórios por pessoa)
  7. 76c1c87: Fase 16, bloco 1 (Telegram como canal principal, agente somente leitura)
  8. 236a100: auditoria final da API, do n8n e do agente
  9. f51c47f: camada de conhecimento do agente (RAG) e prompt de sistema
  10. f9d3a44: agente do WhatsApp com escrita controlada (prévia e confirmação "SIM <código>")

## Vercel
- Deploy atual de produção (segundo o registro de deployments do GitHub): `13a2dbe`, status **success**, em 08/10/2026 às 01:46. URL do deploy: https://b2c-finance-3araqankx-israel-bugia.vercel.app. Site informado no repositório: https://b2-c-finance.vercel.app
- Esse projeto está no time/conta Vercel **israel-bugia**, ao qual a conta b2cgestao-dot NÃO tem acesso (ela só enxerga o time b2c-gestaos-projects).
- No time b2c-gestaos-projects existe um projeto antigo, `b2c-finance` (https://b2c-finance.vercel.app). A última produção dele é de 17/07/2026 (b2c-finance-9q8gf0ncg), e a última preview, de cerca de 103 dias atrás, terminou em erro. Está desatualizado e não é o deploy vigente.

## Divergência GitHub e Vercel
- **Não há divergência no deploy vigente:** o último commit da main (13a2dbe) é exatamente o que está em produção no time israel-bugia.
- **Há divergência na cópia antiga** b2c-finance do time b2c-gestaos-projects, que está meses atrás da main. É candidata a arquivamento, mas só com ok do Israel.

Nada foi alterado e nenhum deploy foi feito.
