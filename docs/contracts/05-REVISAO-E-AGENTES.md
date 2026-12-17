<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/05-REVISAO-E-AGENTES.md, pacote "contratos-b2c" de 15/10/2026. -->

# Etapa 5 — validação e agentes de revisão

Implemente validadores determinísticos e pipeline de agentes conforme `agentes/`. Copie prompts/schema para diretório versionado no projeto. Não fazer fine-tuning agora. Responses API; gpt-6.1-sol padrão e gpt-6-astra para casos complexos, configuráveis e sujeitos à disponibilidade/avaliação. Não presumir compatibilidade de temperatura/max_tokens legados.

Implemente preparação de contexto por versão: instrução confiável separada de documentos, fontes com IDs/páginas/trechos, dados minimizados, políticas e cláusulas aplicáveis ao contrato. Contexto sem trechos de outros clientes. Não usar índice global de contratos sem owner e case filters obrigatórios.

Cada perfil tem permissões de saída próprias. Extractor extrai; drafter/editor propõem patches; revisores só achados. Schema estrito, validação semântica, citações literais verificáveis, caminhos de campo permitidos e beforeValue/baseVersion. Recusa/incomplete/timeout não vira sucesso. Resultado obsoleto não se aplica. Limitar reanálises e custo.

Regras incluem documentos/partes, campos vazios, soma/extenso, datas/ciclos, escopo/plataformas, cláusulas redundantes/contraditórias, renovação/aviso, rescisão/retenção, confidencialidade, propriedade e dependências. Fonte ausente fica não verificada; checksum válido não comprova titularidade.

Pesquisa jurídica separada com fontes oficiais e evidências persistidas; sem fonte, não inventar precedente ou afirmar conclusão definitiva. Integre achados com UI por cláusula, antes/depois, impacto para ambas as partes e decisão humana registrada.

Aceite: schema inválido, prompt injection em PDF, valor residual, cláusula removida ainda citada, Meta-only, ausência de preview, citações falsas, dados de outro owner e inexistência de autorização de envio pelo agente. Criar conjunto de avaliação com casos deste histórico anonimizados.
