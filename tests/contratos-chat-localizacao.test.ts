import { describe, expect, it } from "vitest";
import { classifyIntent } from "@/lib/contract-chat/intent";

describe("pedido do chat com localização antes da ação", () => {
  it.each([
    'Na cláusula 1.1, substitua somente a expressão “orientação comercial” por “acompanhamento comercial”. Mantenha todo o restante do texto, dados, valores, datas e formatação.',
    'No parágrafo 3, corrija o nome para Cliente Sintético.',
    'No item 2.1 altere o vencimento para dia 10.',
    'Na cláusula primeira, reduza o texto sem mudar os valores.',
    'Por favor, na seção IV, poderia substituir o nome pelo nome da ficha?',
    'No documento, troque o vencimento para dia 10.',
  ])("executa a instrução explícita: %s", (text) => expect(classifyIntent(text)).toBe("EDIT"));

  it.each([
    'Na cláusula 1.1, explique o que significa orientação comercial.',
    'No parágrafo 3, é possível mudar o nome?',
    'Na cláusula primeira, a multa é abusiva?',
    'No documento, não altere nada; apenas descreva a cláusula 1.1.',
    'Na cláusula 1.1, substitua o nome. Faz sentido?',
    'Se eu disser na cláusula 1.1, substitua o nome, o que acontece?',
    'O texto diz “na cláusula 1.1, substitua o nome”.',
    'Na cláusula 1.1, posso substituir o nome?',
    'Na cláusula 1.1, não mude o prazo.',
  ])("preserva consulta, citação ou ambiguidade: %s", (text) => expect(classifyIntent(text)).toBe("QUESTION"));
});
