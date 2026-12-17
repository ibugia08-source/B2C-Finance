<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/09-N8N-HOMOLOGACAO-E-ENTREGA.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 9 — integração final e operação

Incorpore `n8n/workflows/`, `n8n/build_package.py` e validadores ao padrão `integrations/n8n/` existente, adaptando caminhos sem perder versionamento. Não substituir agentes atuais de Telegram/WhatsApp. Leia `n8n/OPERACAO.md` e `STATUS-DA-ENTREGA.md` para saber o que já foi criado no servidor.

Os workflows novos usam API contract-automation e OpenAI Responses; não precisam de acesso direto ao banco. Crie credenciais específicas somente quando autorizado no ambiente, nunca em JSON. Verifique scopes, host e protocolo. Atualize referências de credenciais na instância real sem exportar segredos. Habilite Configuração.enabled apenas no ambiente de teste após endpoints passarem. Publicação de produção é etapa separada, após aceite.

Valide estrutura contra a versão real do n8n, execute fixtures e testes end-to-end em sandbox: Forms de teste→dossiê→proposta→modelo→DOCX/PDF→agentes→chat→aprovação→Clicksign→assinatura→Storage/Drive→financeiro. Registrar IDs de teste, evidência visual e logs sanitizados. Validadores estáticos não substituem execução.

Simule interrupção em cada fronteira: lease, token, renderização, upload, ativação/notificação, webhook e parcelas. Confirmar retomada sem duplicar efeitos. Ativar alertas internos na UI; integrações de mensagem só quando destinatários forem configurados/autorizados. Nunca enviar dados pessoais em alertas de erro.

Entregue: checklist de homologação preenchido, custos/latência observados, runbook de incidente/reconciliação/rotação, plano de backup/rollback, migrações revisadas, feature flags e plano de piloto. Não declarar sistema pronto enquanto houver caminho simulado essencial ou credencial/conexão pendente. Não executar build com migração em produção sem revisar o comportamento atual do deploy Vercel.
