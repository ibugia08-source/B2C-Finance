<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/07-CLICKSIGN.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 7 — Clicksign sandbox e assinatura

Implemente adaptador Clicksign API v3 a partir da documentação oficial atual e do contrato deste pacote. Sandbox primeiro. Confirme recursos do plano; não presumir ClickFlow/ClickForm contratados. Não precisa migrar modelos para Clicksign: enviar PDF final já aprovado no Finance.

Segredos no backend, produção/sandbox separados; Authorization token sem Bearer para v3, JSON:API. Operações checkpoint: envelope→documento→signatários→requisitos→ativação→notificação. Persistir cada ID antes de avançar. Não reutilizar API v1 por engano. Conferir status exato no endpoint de ativação/sandbox.

Exigir autorização humana com versão/hash PDF/termos/plano/mensagem em todos os passos. Clique duplo/retry não cria outro envelope ou notificação. Timeout ambíguo entra em NEEDS_RECONCILIATION; não pressupor que header de idempotência local funciona no provedor.

Webhook no Finance: corpo bruto e HMAC conforme referência/sandbox, inbox persistente, deduplicação, ACK após commit, processamento assíncrono, eventos fora de ordem. Não aceitar ownerId do payload. Confirmar assinaturas de todos os signatários obrigatórios. document_closed/closed não significa automaticamente completo; tratar finalização parcial. Política inicial de deadline parcial canceled, apresentada ao usuário.

Baixar artefato assinado/evidências por URL de origem validada e limites de tamanho, guardar Storage+hash, depois Drive. Não manter apenas URL temporária. Recusa, expiração e cancelamento aparecem na UI. Sem polling periódico não autorizado. Recuperação segue documentação do provedor.

Testes: envio sandbox completo, assinaturas parciais, rejeição HMAC, evento duplicado/fora de ordem, notificação timeout, token expirado, documento alterado após aprovação, assinatura PDF diferente e arquivo indisponível. Não enviar para clientes reais nem publicar produção nesta etapa.
