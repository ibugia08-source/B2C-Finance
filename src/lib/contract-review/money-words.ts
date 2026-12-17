/**
 * VALOR POR EXTENSO (Etapa 5) — leitura do extenso escrito no contrato para
 * CONFERIR contra o número ao lado. Lê em vez de gerar: o modelo pode escrever
 * "mil e trezentos reais" ou "um mil e trezentos reais" e as duas formas valem
 * R$ 1.300,00. Texto que não dá para ler devolve null (vira "não verificado",
 * nunca "confere").
 */

const UNIDADES: Record<string, number> = {
  zero: 0, um: 1, uma: 1, dois: 2, duas: 2, tres: 3, quatro: 4, cinco: 5, seis: 6, sete: 7, oito: 8, nove: 9,
  dez: 10, onze: 11, doze: 12, treze: 13, quatorze: 14, catorze: 14, quinze: 15, dezesseis: 16, dezessete: 17,
  dezoito: 18, dezenove: 19, vinte: 20, trinta: 30, quarenta: 40, cinquenta: 50, sessenta: 60, setenta: 70,
  oitenta: 80, noventa: 90, cem: 100, cento: 100, duzentos: 200, duzentas: 200, trezentos: 300, trezentas: 300,
  quatrocentos: 400, quatrocentas: 400, quinhentos: 500, quinhentas: 500, seiscentos: 600, seiscentas: 600,
  setecentos: 700, setecentas: 700, oitocentos: 800, oitocentas: 800, novecentos: 900, novecentas: 900,
};

const sem = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();

/** "três mil e novecentos" → 3900. Palavra desconhecida → null. */
export function parseNumberWords(text: string): number | null {
  const tokens = sem(text).replace(/[^a-z\s-]/g, " ").split(/[\s-]+/).filter(Boolean);
  let total = 0;
  let grupo = 0;
  let viu = false;
  for (const t of tokens) {
    if (t === "e" || t === "de") continue;
    if (t in UNIDADES) {
      grupo += UNIDADES[t];
      viu = true;
    } else if (t === "mil") {
      total += (grupo || 1) * 1000;
      grupo = 0;
      viu = true;
    } else if (t === "milhao" || t === "milhoes") {
      total += (grupo || 1) * 1_000_000;
      grupo = 0;
      viu = true;
    } else return null;
  }
  return viu ? total + grupo : null;
}

/** "três mil e novecentos reais e cinquenta centavos" → 390050 (centavos). */
export function parseMoneyWords(text: string): number | null {
  const t = sem(text).replace(/\s+/g, " ").trim();
  const m = t.match(/^(.*?)\s*\b(reais|real)\b\s*(?:e\s+(.*?)\s*\bcentavos?\b)?\s*$/);
  if (m) {
    const reais = m[1] ? parseNumberWords(m[1]) : 0;
    const cent = m[3] ? parseNumberWords(m[3]) : 0;
    if (reais === null || cent === null || cent > 99) return null;
    return reais * 100 + cent;
  }
  const so = t.match(/^(.*?)\s*\bcentavos?\b$/);
  if (so) {
    const c = parseNumberWords(so[1]);
    return c !== null && c <= 99 ? c : null;
  }
  return null;
}

/** "1.300,00" | "1300" → centavos. */
export function parseBrlNumber(s: string): number | null {
  const m = s.trim().match(/^(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{2}))?$/);
  if (!m) return null;
  return Number(m[1].replace(/\./g, "")) * 100 + Number(m[2] ?? 0);
}
