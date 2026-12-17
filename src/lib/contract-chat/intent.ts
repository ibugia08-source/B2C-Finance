/**
 * CLASSIFICAÇÃO DO PEDIDO NO CHAT (Etapa 6) — determinística, sem IA.
 *
 *  · QUESTION — pergunta/opinião ("Essa cláusula está rigorosa?"): resposta
 *    consultiva progressiva, NADA é alterado;
 *  · EDIT — pedido de edição ("Reduza a cláusula 3.4", "Somente Meta Ads",
 *    "O total dos três meses é R$ 3.000"): vira tarefa do editor na fila; a
 *    alteração completa e validada gera nova versão. Ambiguidade material é
 *    tratada depois, pelo editor e pelas travas de decisão ausente do Finance
 *    (perguntas objetivas, nada aplicado).
 * Na dúvida entre os dois, é PERGUNTA: nunca se altera um contrato por um
 * palpite de intenção.
 *
 * Chat natural (26/10/2026): "Pode alterar o vencimento para dia 10?" é PEDIDO (a interrogação é só
 * cortesia) — frase interrogativa que pede uma AÇÃO a quem lê ("pode/poderia/consegue + verbo de edição")
 * ou imperativo com "?". Continuam PERGUNTA: possibilidade ("É possível…?", "Dá para…?", "Seria
 * possível…?"), permissão própria ("Posso…?"), opinião ("Você acha…?"), explicação ("Pode me explicar…?")
 * e "não altere o documento".
 */

export type ChatIntent = "QUESTION" | "EDIT";

const sem = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();

const IMPERATIVOS =
  /^(por favor,?\s+)?(reduza|reduzir|encurte|simplifique|reescreva|retire|remova|tire|exclua|inclua|acrescente|adicione|altere|mude|troque|substitua|deixe|ajuste|corrija|coloque|ponha|defina|atualize|padronize|limite|restrinja|elimine|apague|considere|use|passe|transforme|torne)\b/;
const DECLARACOES =
  /^(o|a|os|as)?\s*(total|valor|preco|prazo|vigencia|termino|inicio|contrato|comunicacao|comunicacoes|materiais|material|escopo|plataforma|plataformas|pagamento|parcela|parcelas|renovacao|aviso)\b|^(somente|apenas|so)\b|^sem\b/;
/** Avaliação ("está rigorosa", "faz sentido") é opinião, mesmo sem "?". */
const AVALIACAO = /\b(rigoros\w*|abusiv\w*|justa?o?|equilibrad\w*|arriscad\w*|adequad\w*|razoave\w*|bo[am]|ruim|exagerad\w*|faz sentido|acha|opiniao|recomenda\w*|sugere|sugestao)\b/;
const PERGUNTA = /^(o que|qual|quais|como|por que|porque|quando|quanto|onde|sera que|voce acha|acha que|faz sentido|e possivel|tem como|essa|esse|esta|este|isso|ha|existe|pode|posso|devo|vale)\b/;

/**
 * Pedido EXPLÍCITO de não alterar o documento (21/10/2026). Caso real: "Sem
 * alterar este documento fictício…, responda…: qual é o valor total…? Cite os
 * trechos." caía em `^sem` (declaração) e virou tarefa do editor. Só conta
 * quando o objeto é o documento inteiro ("o documento", "o contrato", "nada")
 * — "não mude o PRAZO" dentro de um pedido de edição é restrição da edição.
 */
const NAO_ALTERAR =
  /\b(sem|nao)\s+(alterar|alteracoes|alteracao|modificar|modificacoes|mudar|mudancas|editar|edicao|mexer|altere|alterem|modifique|mude|edite|mexa)\b(\s+(em|no|na|nos|nas))?(\s+(o|a|os|as|este|esse|esta|essa|neste|nesse|nesta|nessa|meu|nosso))?\s*(documento|contrato|texto|minuta|arquivo|versao|nada|dele|nele)\b|\bsem\s+(fazer|aplicar|criar)\s+(nenhuma\s+)?(alteracao|alteracoes|mudanca|mudancas|edicao|nova versao)\b/;
/** Frase que pede explicação/resposta (consulta), não mudança. */
const CONSULTA = /^(por favor,?\s+)?((apenas|somente|so)\s+)?(me\s+)?(explique|explica|informe|responda|diga|mostre|cite|indique|confirme|liste|resuma|compare|esclareca|aponte|verifique|confira|analise|avalie|descreva)\b/;
/** Negação que PEDE mudança ("Não inclua multa"), diferente de "não altere o documento". */
const NEGACAO_DE_EDICAO = /^nao\s+(inclua|incluir|incluam|havera|haja|cobre|cobrar|renove|renovar|preveja|prever|aplique|aplicar)\b/;

/**
 * Pedido de AÇÃO em forma de pergunta: "pode/poderia/podes/consegue/conseguiria (você) (por favor) (me)
 * <verbo de edição no infinitivo>". Não inclui "posso" (permissão própria), "é possível", "dá para",
 * "seria possível" (possibilidade) nem verbos de explicação.
 */
const PEDIDO_CORTES =
  /^(por favor,?\s+)?((voce|vc|o senhor|a senhora)\s+)?(pode|poderia|podes|consegue|conseguiria)\s+((por favor|por gentileza)\s+)?(me\s+)?(reduzir|encurtar|simplificar|reescrever|retirar|remover|tirar|excluir|incluir|acrescentar|adicionar|alterar|mudar|trocar|substituir|deixar|ajustar|corrigir|colocar|por|definir|atualizar|padronizar|limitar|restringir|eliminar|apagar|passar|transformar|tornar)\b/;

/** Localização explícita antes do verbo, como "Na cláusula 1.1, substitua…".
 * Remove apenas esse prefixo gramatical; não procura imperativos em citações ou frases condicionais.
 * As mesmas regras de consulta, negação e ambiguidade continuam valendo para o restante da frase.
 */
const LOCALIZACAO = /^(?:(?:por favor|por gentileza),?\s+)?(?:na|no)\s+(?:(?:clausula|paragrafo|item|secao)\s+(?:\d+(?:\.\d+)*|[ivxlcdm]+|(?:primeir|segund|terceir|quart|quint|sext|setim|oitav|non|decim)[oa])|documento|contrato)(?:\s*,\s*|\s+)/;

/** Frases (pontuação de fim de frase, ";" e ":"; o ponto de "3.4" não divide), com "?" marcado. */
function frasesComPergunta(t: string): { f: string; pergunta: boolean }[] {
  const out: { f: string; pergunta: boolean }[] = [];
  for (const m of t.matchAll(/([^!?;:\n.]|(?<=\d)\.(?=\d))+([!?;:\n.]|$)/g)) {
    const bruto = m[0];
    const f = bruto.replace(/[!?;:\n.]$/, "").trim().replace(/^[,\s-]+/, "");
    if (f) out.push({ f, pergunta: bruto.endsWith("?") });
  }
  return out;
}

/**
 * `answeringPendingEdit`: a mensagem anterior da conversa é um pedido de
 * edição esperando decisão (NEEDS_INPUT). Uma resposta afirmativa (sem "?")
 * continua aquele pedido — não é uma pergunta nova.
 *
 * Por frase: edição (imperativo, declaração de condição, negação que pede
 * mudança) × consulta (pergunta, pedido de explicação, avaliação). Pedido
 * explícito de não alterar o documento → PERGUNTA. Edição misturada com
 * consulta é ambígua → PERGUNTA (responde sem mudar nada; a pessoa reenvia
 * o pedido de edição se for o caso).
 */
export function classifyIntent(text: string, answeringPendingEdit = false): ChatIntent {
  const t = sem(text);
  if (!t) return "QUESTION";
  if (NAO_ALTERAR.test(t)) return "QUESTION";
  const temPergunta = t.includes("?");
  if (answeringPendingEdit && !temPergunta) return "EDIT";
  const partes = frasesComPergunta(t).map(({ f, pergunta }) => ({ f: f.replace(LOCALIZACAO, ""), pergunta }));
  // Cortesia ("Pode/Você poderia alterar…") é pedido com ou sem "?": não depende da pontuação.
  const ehEdicao = (f: string) => !CONSULTA.test(f) && (IMPERATIVOS.test(f) || NEGACAO_DE_EDICAO.test(f) || (PEDIDO_CORTES.test(f) && !AVALIACAO.test(f)) || (DECLARACOES.test(f) && !AVALIACAO.test(f)));
  // Interrogação de cortesia: pedido de ação a quem lê, ou imperativo — nunca opinião/avaliação.
  const pedidoEmPergunta = (f: string) => !AVALIACAO.test(f) && (PEDIDO_CORTES.test(f) || IMPERATIVOS.test(f));
  const edicao = partes.some(({ f, pergunta }) => (pergunta ? pedidoEmPergunta(f) : ehEdicao(f)));
  const consulta = partes.some(({ f, pergunta }) =>
    pergunta ? !pedidoEmPergunta(f) : !ehEdicao(f) && (CONSULTA.test(f) || PERGUNTA.test(f) || AVALIACAO.test(f))
  );
  if (edicao && !consulta) return "EDIT";
  return "QUESTION";
}
