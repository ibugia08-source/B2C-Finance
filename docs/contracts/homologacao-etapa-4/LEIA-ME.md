# Evidências de renderização — Etapa 4 (15/10/2026)

São fixtures **sintéticas**, sem dados pessoais reais. A "B2C" é fictícia
(CNPJ 98.765.432/0001-98) e a contratante "Padaria Exemplo Fictícia"
também. Foram geradas por `tests/support/docx-fixtures.ts` e renderizadas pelo
worker privado (`workers/document-renderer`, executor local).

| Item | Valor |
|---|---|
| Motor | LibreOffice 26.2.6.3 (TDF, macOS aarch64, sha256 do instalador conferido com o metalink oficial) |
| Rede durante a conversão | bloqueada (`sandbox-exec`, negando tráfego IP) |
| Fontes declaradas | Liberation Sans, Liberation Serif. Presentes no motor: nenhuma ausente na conferência aproximada do macOS |
| Rasterização para inspeção | PDFKit (macOS), escala 0,55 |

| Arquivo | Ficha | O que conferir |
|---|---|---|
| `1-mes-sem-renovacao` | MRR, 1 mês, 1 parcela, sem renovação | não há cláusula de renovação nem de aviso prévio; QUINTA = foro |
| `3-meses-3-parcelas` | MRR, 3 meses, 3 × R$ 1.300 | parcelamento entra; cláusula manual de confidencialidade marcada; remissões SEGUNDA/TERCEIRA |
| `tcv-antecipado` | TCV, 6 meses, à vista | "à vista" entra, parcelamento não; rescisão = QUARTA |
| `1-mes-com-renovacao-automatica` | renovação automática, aviso de 30 dias | renovação = TERCEIRA e o resto renumerado; aviso prévio dentro do bloco |

## Inspeção visual (feita nesta data)

**Conferido nas páginas:**
- logo no cabeçalho, alinhado à direita;
- marca d'água "MINUTA" diagonal em todas as páginas;
- rodapé "Página X de 4" com o CNPJ preenchido;
- margens de 3/2/2,5/3 cm;
- texto justificado e títulos no estilo do modelo;
- lista a)/b)/c) do Word;
- tabelas com bordas e variáveis nas células;
- quebras de página do modelo;
- variável dividida entre runs preenchida;
- nomes e endereços longos quebrando dentro da margem.

**Limitações encontradas:**
1. **Marca d'água VML:** sem a definição `v:shapetype` gravada pelo Word, o LibreOffice não desenha a marca. Isso aconteceu numa primeira versão da fixture e foi corrigido nela. Num modelo real gerado pelo Word a definição existe, mas confira.
2. **Linha de assinatura com espaços:** a linha alinhada com espaços quebra mal com razão social longa (página 4). Nos modelos reais, prefira uma tabela sem bordas para as assinaturas.
3. **Números de página:** saem num tamanho maior que o texto do rodapé, porque o resultado do campo na fixture não tinha formatação. O Word grava essa formatação, mas confira nos modelos reais.
4. **Fontes:** a conferência no macOS é aproximada, feita pelos nomes de arquivo. No Docker, `fc-list` é exato. As fontes da identidade B2C precisam estar em `workers/document-renderer/fonts/` se forem usadas nos modelos.

**Ainda não feito:** comparação com o PDF do Word e verificação nos modelos
reais da B2C. Os modelos reais estão só no storage de produção e não foram usados.
