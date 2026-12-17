<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/01-DOMINIO-E-CORRECOES.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 1 — domínio, dados e correções prévias

Use o contexto mestre. Implemente as correções obrigatórias da seção 3 da arquitetura e o núcleo de dossiê/termos/cronograma/versionamento.

Inspecione `src/lib/docx/{template,prefill}.ts`, `src/lib/actions/{contract-templates,public-contract-form}.ts`, `src/lib/services/{contract-generation,contract-service,contract-metrics}.ts`, `src/app/contratos/[id]/gerar/generate-wizard.tsx` e o schema Prisma.

Corrija troca de cliente conservando dados, CPF/CNPJ mapeados incorretamente, assinatura derivada do início, metadados de preço desconectados do texto, geração por modelo inativo e formulário público que permite alterar comerciais. Substitua datas/parcelas inferidas por plano explícito para novos contratos, sem reescrever silenciosamente dados históricos.

Crie modelos aditivos ContractCase, termos comerciais, snapshot das partes, sources/evidences, payment schedule, document versions e vínculo opcional a GeneratedContract/Contract. Defina estado/documento/assinatura/prestação separadamente. Todos com owner isolation e constraints relevantes. Guarde valores em formato monetário exato; datas civis sem timezone.

Caso de regressão obrigatório: prestação 15/10/2026–14/01/2027, três parcelas de 130000 centavos, total de 390000 centavos, vencimentos originais 25/10, 25/11, 25/12; não gerar parcela janeiro. Regra de dia útil separada e configurável. Testar TCV antecipado, início dia31, ano bissexto, 1 mês versus30 dias e preço total alterado.

Entregue migração revisável, serviços compartilhados e testes de domínio. Não publicar/migrar produção. Explique estratégia de convivência com contratos legados e cobranças pagas.
