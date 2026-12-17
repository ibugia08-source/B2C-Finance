<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/06-CHAT-E-TELA-DE-REVISAO.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 6 — chat, editor e aprovação

Implemente dossiê com ficha, fontes, preview integral, achados, versões, chat, assinatura e arquivos. Use componentes/design do Finance. Chat em português com streaming para respostas simples e jobs para revisões longas. Mensagens por dossiê/usuário, clientMessageId para retry e contexto de versão.

Pedidos claros de edição geram versão reversível e diff, sem pedir aprovação a cada ajuste pequeno. Opiniões geram sugestões. Ambiguidade material gera pergunta objetiva. Mostrar alterações em preço/prazo/escopo/responsabilidade. Não aplicar patch em versão diferente; conflito409 e recarregar contexto.

Implementar comparação antes/depois por cláusula e por campo, aceitar/rejeitar propostas, restaurar como nova versão e invalidar aprovação ao mudar. A tela de aprovação exige PDF/hash atual, revisão concluída e achados resolvidos ou aceitos com motivo conforme severidade. Falta de identidade/dado essencial não pode ser ocultada por alerta genérico.

“Aprovar e enviar” mostra destinatários, papéis, prazo do convite, mensagem e documento. Backend é autoridade das permissões; serviço n8n não tem approve. Chat não dispara assinatura automaticamente. Permitir download DOCX, abrir Google Doc e importar edição externa como versão nova.

Aceite com comandos: total trimestralR$ 3.000;1 mês sem renovação; qualquer canal de comunicação; reduzir3.4; somente Meta; retirar CRM; materiais apenas anúncios. Verificar alterações derivadas em todo contrato e ausência de mudanças não solicitadas. Testar edição concorrente, navegador recarregado, mensagens duplicadas e revisão obsoleta.
