<!-- Cópia de /Volumes/Bugia/cop-b2c-alt/contratos-b2c/prompts-vscode/04-MODELOS-E-DOCUMENTOS.md, pacote "contratos-b2c" de 15/10/2026. Fonte original preservada; atualize lá e recopie, ou registre aqui a divergência. -->

# Etapa 4 — biblioteca, geração e renderização

Evolua ContractTemplate para biblioteca versionada com variáveis tipadas e blocos de cláusulas identificados por ID. Preservar DOCX original, logo, marca d’água, fontes, margens, parágrafos, numeração e tabelas. Não reconstruir layout a partir de texto puro. Manter extração de variáveis atual compatível, migrando modelos gradualmente.

Gerador usa snapshot canônico de dados/cláusulas. Inserção/remoção de blocos atualiza remissões e numeração. Detectar placeholders restantes em body/header/footer/tabelas, campos quebrados entre runs e termos de outro cliente. Não declarar layout preservado sem renderizar.

Criar contrato de worker privado de renderização DOCX→PDF fora da função Vercel. Job assíncrono, callback autenticado, fontes fixas, limites ZIP/XML/tamanho/tempo, recursos externos bloqueados. Versão do motor registrada. Guardar DOCX/PDF/hash e thumbnails/preview autenticado. Nenhum PDF gerado é aprovado automaticamente.

Importar cópia para Google Docs quando desejado e verificar conversão visual. Alteração externa gera nova versão candidata; jamais sobrescreve assinado. Permitir baixar DOCX/PDF e abrir pasta/documento Drive pela UI.

Aceite: modelos de1 mês e3 meses, múltiplas páginas, nomes/endereço longos, tabelas e marca d’água. Verificar que o PDF enviado futuramente será o mesmo hash aprovado. Entregue fixtures sem dados pessoais reais e instruções de homologação visual.
