import PizZip from "pizzip";
import { paragraphs } from "./ooxml";

/**
 * EDIÇÃO DE TEXTO POR PARÁGRAFO (Etapa 6) — sobre o DOCX gerado do modelo.
 *
 * O DOCX nunca é reconstruído a partir de texto: troca-se só o conteúdo de
 * UM parágrafo do corpo, mantendo as propriedades do parágrafo (estilo,
 * alinhamento, numeração do Word). Desde 26/10/2026 a troca é MÍNIMA: só o
 * trecho que mudou (prefixo e sufixo comuns ficam como estão), dentro dos
 * próprios runs — negrito, itálico, fonte e cor dos trechos não alterados
 * são preservados; cada trecho alterado é aplicado à parte. Se não houver
 * como preservar (mudança atravessando tabulação/quebra), a edição é
 * RECUSADA com o motivo — nada de reconstruir o parágrafo.
 * Cada edição guarda o texto ANTERIOR exato; ao reaplicar numa nova geração,
 * o parágrafo precisa ter exatamente esse texto — se a ficha mudou o
 * parágrafo, a edição não é aplicada às cegas (bloqueia e pede para refazer).
 * Cabeçalho, rodapé, tabelas e campos não são editados por aqui.
 */

export type TextOverride = {
  /** Localização "corpo §N" (índice do parágrafo no document.xml). */
  location: string;
  clause: string | null;
  before: string;
  after: string;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function locationIndex(location: string): number | null {
  const m = /^corpo §(\d+)$/.exec(location);
  return m ? Number(m[1]) - 1 : null;
}

const dec = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");

/** Tokens de texto do parágrafo, na mesma ordem e regra de ooxml.paragraphs (tab/br contam como " "). */
const TOKEN_RE = /<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:t(?:\s[^>]*)?\/>|<w:tab\/>|<w:br\/>/g;
const ehTextoRun = (tag: string) => /^<w:t[\s>/]/.test(tag); // <w:t>, <w:t …>, <w:t/> — nunca <w:tab/>

/** Diferença por palavras (LCS) → trechos alterados sobre o texto ANTIGO: [início, fim) e o texto novo. */
function trechosAlterados(antigo: string, novo: string): { ini: number; fim: number; texto: string }[] {
  const tk = (s: string) => s.match(/\s+|[\p{L}\p{N}]+|[^\s\p{L}\p{N}]/gu) ?? [];
  const A = tk(antigo);
  const B = tk(novo);
  const n = A.length;
  const m = B.length;
  const L: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out: { ini: number; fim: number; texto: string }[] = [];
  let i = 0;
  let j = 0;
  let posA = 0;
  let atual: { ini: number; fim: number; texto: string } | null = null;
  const fecha = () => { if (atual) out.push(atual); atual = null; };
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { fecha(); posA += A[i].length; i++; j++; continue; }
    atual ??= { ini: posA, fim: posA, texto: "" };
    if (j < m && (i >= n || L[i][j + 1] >= L[i + 1][j])) { atual.texto += B[j]; j++; }
    else { posA += A[i].length; atual.fim = posA; i++; }
  }
  fecha();
  return out;
}

/**
 * Troca MÍNIMA dentro dos runs do parágrafo `p` (XML de <w:p> até antes de </w:p>): cada trecho alterado
 * (diferença por palavras) muda só nos runs que toca; cada run mantém o seu <w:rPr>; trechos intactos entre
 * duas mudanças continuam nos runs originais. null → não dá para preservar (mudança atravessa tabulação ou
 * quebra, ou a conferência não bate): quem chama RECUSA a edição — nunca reconstrói o parágrafo.
 */
export function minimalRunEdit(p: string, novoTexto: string): string | null {
  const toks: { ini: number; fim: number; kind: "t" | "x"; text: string; pos: number }[] = [];
  let pos = 0;
  for (const m of p.matchAll(TOKEN_RE)) {
    const kind = ehTextoRun(m[0]) ? "t" : "x";
    const text = kind === "t" ? dec(m[1] ?? "") : " ";
    toks.push({ ini: m.index!, fim: m.index! + m[0].length, kind, text, pos });
    pos += text.length;
  }
  const antigo = toks.map((t) => t.text).join("");
  if (antigo === novoTexto) return p;
  if (!toks.some((t) => t.kind === "t")) return null;
  const trechos = trechosAlterados(antigo, novoTexto);
  // Por run de texto: remoções (faixas) e inserções (posição local) a aplicar.
  const plano = new Map<number, { del: [number, number][]; ins: { at: number; texto: string }[] }>();
  const doRun = (t: (typeof toks)[number]) => {
    if (!plano.has(t.ini)) plano.set(t.ini, { del: [], ins: [] });
    return plano.get(t.ini)!;
  };
  for (const h of trechos) {
    // Tabulação/quebra dentro do trecho apagado: não há como preservar a estrutura.
    if (toks.some((t) => t.kind === "x" && t.pos >= h.ini && t.pos < h.fim)) return null;
    const tocados = toks.filter((t) => t.kind === "t" && t.pos < h.fim && t.pos + t.text.length > h.ini);
    for (const t of tocados) doRun(t).del.push([Math.max(0, h.ini - t.pos), Math.min(t.text.length, h.fim - t.pos)]);
    if (h.texto) {
      // A inserção vai no run onde o trecho começa (ou onde o texto anterior termina).
      const ancora = tocados[0] ?? [...toks].reverse().find((t) => t.kind === "t" && t.pos < h.ini && t.pos + t.text.length >= h.ini) ?? toks.find((t) => t.kind === "t" && t.pos >= h.ini);
      if (!ancora) return null;
      // Inserção exatamente onde há tabulação/quebra entre runs: o run-âncora precisa conter a posição.
      if (ancora.pos > h.ini || ancora.pos + ancora.text.length < h.ini) return null;
      doRun(ancora).ins.push({ at: h.ini - ancora.pos, texto: h.texto });
    }
  }
  let out = "";
  let cursor = 0;
  for (const t of toks) {
    const pl = plano.get(t.ini);
    if (!pl) continue;
    let novo = "";
    for (let c = 0; c <= t.text.length; c++) {
      for (const x of pl.ins) if (x.at === c) novo += x.texto;
      if (c < t.text.length && !pl.del.some(([d0, d1]) => c >= d0 && c < d1)) novo += t.text[c];
    }
    out += p.slice(cursor, t.ini) + `<w:t xml:space="preserve">${esc(novo)}</w:t>`;
    cursor = t.fim;
  }
  out += p.slice(cursor);
  // Conferência: o texto resultante tem de ser exatamente o pedido; senão, recusa.
  const conf = [...out.matchAll(TOKEN_RE)].map((m) => (ehTextoRun(m[0]) ? dec(m[1] ?? "") : " ")).join("");
  return conf === novoTexto ? out : null;
}

/** Troca o texto do parágrafo `index` (mesma contagem de ooxml.paragraphs). */
export function replaceParagraphText(xml: string, index: number, text: string): string | null {
  const segs = xml.split("</w:p>");
  if (index < 0 || index >= segs.length - 1) return null;
  const seg = segs[index];
  const ini = Math.max(seg.lastIndexOf("<w:p>"), seg.lastIndexOf("<w:p "));
  if (ini < 0) return null;
  const p = seg.slice(ini);
  // Parágrafo com campo, desenho, quebra de página ou conteúdo aninhado não é editado aqui.
  if (/<w:fldChar|<w:instrText|<w:drawing|<w:pict|<w:br w:type="page"|<w:txbxContent|<w:object/.test(p)) return null;
  // Troca mínima (preserva a formatação dos runs não alterados). Sem como preservar → recusa (null).
  // Só apagar o parágrafo inteiro usa o modo antigo (não sobra formatação a perder).
  if (text) {
    const minimo = minimalRunEdit(p, text);
    if (minimo === null) return null;
    segs[index] = seg.slice(0, ini) + minimo;
    return segs.join("</w:p>");
  }
  const abre = p.match(/^<w:p(?:\s[^>]*)?>/)![0];
  const pPr = p.match(/<w:pPr>[\s\S]*?<\/w:pPr>|<w:pPr\/>/)?.[0] ?? "";
  const rPr = p.match(/<w:r(?:\s[^>]*)?>\s*(<w:rPr>[\s\S]*?<\/w:rPr>)/)?.[1] ?? "";
  const novo = `${abre}${pPr}${text ? `<w:r>${rPr}<w:t xml:space="preserve">${esc(text)}</w:t></w:r>` : ""}`;
  segs[index] = seg.slice(0, ini) + novo;
  return segs.join("</w:p>");
}

/** Aplica as edições num DOCX já preenchido. Texto anterior diferente → bloqueio explícito. */
export function applyTextOverrides(docx: Buffer, overrides: TextOverride[]): { ok: true; docx: Buffer } | { ok: false; blocking: string[] } {
  if (!overrides.length) return { ok: true, docx };
  const zip = new PizZip(docx);
  let xml = zip.file("word/document.xml")!.asText();
  const blocking: string[] = [];
  for (const o of overrides) {
    const atuais = paragraphs(xml);
    let i = locationIndex(o.location);
    if (i === null || atuais[i] !== o.before) {
      // O parágrafo pode ter mudado de posição (bloco incluído/excluído): só vale se for ÚNICO com o mesmo texto.
      const iguais = atuais.map((t, k) => (t === o.before ? k : -1)).filter((k) => k >= 0);
      i = iguais.length === 1 ? iguais[0] : null;
    }
    if (i === null) {
      blocking.push(`A edição de texto em ${o.location}${o.clause ? ` (${o.clause})` : ""} não se aplica mais: o parágrafo mudou. Refaça a edição sobre o texto atual.`);
      continue;
    }
    const novo = replaceParagraphText(xml, i, o.after);
    if (novo === null) {
      blocking.push(`A edição em ${o.location} não foi aplicada: o parágrafo tem campo, imagem, quebra ou tabulação no trecho alterado e a formatação não seria preservada. Nada foi gerado — ajuste o pedido para o texto sem atravessar essa estrutura.`);
      continue;
    }
    xml = novo;
  }
  if (blocking.length) return { ok: false, blocking };
  zip.file("word/document.xml", xml);
  return { ok: true, docx: zip.generate({ type: "nodebuffer", compression: "DEFLATE" }) as Buffer };
}

// ---------------------------------------------------------------------------
// Travas da edição de texto proposta por agente
// ---------------------------------------------------------------------------

const NUMEROS = /R\$\s*[\d.,]+|\d{1,3}(?:\.\d{3})+(?:,\d+)?|\d+(?:,\d+)?\s*%|\d{1,2}\/\d{1,2}\/\d{2,4}|\d+/g;
const norm = (s: string) => s.replace(/\s+/g, "");
/**
 * Números ESTRUTURAIS (numeração e remissões: "3.4 …", "cláusula 3.4",
 * "item 2", "§ 1º", "inciso II") não são condição comercial: podem aparecer
 * no texto novo (a remissão é conferida depois pelas regras). Números
 * COMERCIAIS (valor, data, percentual, quantidade, prazo) só mudam pela ficha.
 */
const ESTRUTURAIS = /^\s*(?:\d+(?:\.\d+)*\.?|[a-z]\)|[IVXLC]+\s*[-–.)])\s|\b(?:cl[áa]usulas?|ite(?:m|ns)|subite(?:m|ns)|incisos?|par[áa]grafos?|al[íi]neas?|anexos?|§)\s*(?:n[ºo°]\s*)?\d+(?:\.\d+)*[ºo°]?/gi;
export function commercialNumbers(text: string): string[] {
  return (text.replace(ESTRUTURAIS, " ").match(NUMEROS) ?? []).map(norm);
}

/**
 * Texto novo não pode trazer número, valor, data ou percentual que não estava
 * no texto anterior: preço, prazo e quantidades mudam pela FICHA (campos), não
 * por redação. Também não cria marcação de variável nem delimitador.
 */
export function paragraphEditProblems(before: string, after: string): string[] {
  const out: string[] = [];
  if (/\{\{|\}\}|<<<|>>>/.test(after)) out.push("TEXT_EDIT_MARKUP");
  if (after.length > 4000) out.push("TEXT_EDIT_TOO_LONG");
  if (/^\s*CL[ÁA]USULA\s/i.test(before)) out.push("TEXT_EDIT_HEADING");
  // Só número COMERCIAL novo é recusado; numeração/remissão de cláusula é estrutural.
  const antes = new Set(commercialNumbers(before));
  if (commercialNumbers(after).some((n) => !antes.has(n))) out.push("TEXT_EDIT_NEW_NUMBER");
  // Dado pessoal mascarado só pode ser mantido ou retirado — nunca criado nem duplicado.
  const conta = (s: string) => (s.match(/\[(CPF|CNPJ|EMAIL)\]/g) ?? []).reduce((m, x) => m.set(x, (m.get(x) ?? 0) + 1), new Map<string, number>());
  const ca = conta(before);
  for (const [m, n] of conta(after)) if (n > (ca.get(m) ?? 0)) out.push("TEXT_EDIT_PERSONAL_DATA");
  return out;
}

/** Devolve os dados pessoais mascarados ([CPF]…) aos valores originais, na ordem. */
export function unmaskLike(original: string, maskedAfter: string, mask: (s: string) => string): string | null {
  const re = /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b|\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
  const valores = original.match(re) ?? [];
  const marcas = [...maskedAfter.matchAll(/\[(CPF|CNPJ|EMAIL)\]/g)];
  if (marcas.length > valores.length) return null;
  let k = 0;
  const out = maskedAfter.replace(/\[(CPF|CNPJ|EMAIL)\]/g, (m) => {
    // Cada marcador volta ao valor do mesmo tipo na mesma ordem do original.
    while (k < valores.length && mask(valores[k]) !== m) k++;
    return k < valores.length ? valores[k++] : m;
  });
  return /\[(CPF|CNPJ|EMAIL)\]/.test(out) ? null : out;
}

// ---------------------------------------------------------------------------
// Limitações por parágrafo (Etapa 7, correção da 6)
// ---------------------------------------------------------------------------

export type ParagraphTraits = { inTable: boolean; inTextbox: boolean; hasField: boolean; hasDrawing: boolean; autoNumbered: boolean };

/**
 * Marca, para cada parágrafo do document.xml (mesma contagem de
 * ooxml.paragraphs), o que impede a edição de texto pelo Finance:
 *  · tabela e caixa de texto — a estrutura em volta não é refeita aqui;
 *  · campo (PAGE, REF…) e desenho/imagem — trocar o texto apagaria o objeto;
 *  · numeração automática do Word — a edição é possível, mas o número que o
 *    leitor vê ("3.4") não está no texto: a referência tem de ser conferida.
 */
export function paragraphTraits(xml: string): ParagraphTraits[] {
  const segs = xml.split("</w:p>");
  const out: ParagraphTraits[] = [];
  let tabela = 0;
  let caixa = 0;
  for (let i = 0; i < segs.length - 1; i++) {
    const seg = segs[i];
    const ini = Math.max(seg.lastIndexOf("<w:p>"), seg.lastIndexOf("<w:p "));
    const antes = ini >= 0 ? seg.slice(0, ini) : seg;
    tabela += (antes.match(/<w:tbl[ >]/g) ?? []).length - (antes.match(/<\/w:tbl>/g) ?? []).length;
    caixa += (antes.match(/<w:txbxContent[ >]/g) ?? []).length - (antes.match(/<\/w:txbxContent>/g) ?? []).length;
    const p = ini >= 0 ? seg.slice(ini) : "";
    out.push({
      inTable: tabela > 0,
      inTextbox: caixa > 0 || /<w:txbxContent/.test(p),
      hasField: /<w:fldChar|<w:instrText|<w:fldSimple/.test(p),
      hasDrawing: /<w:drawing|<w:pict|<w:object/.test(p),
      autoNumbered: /<w:numPr>/.test(p),
    });
  }
  return out;
}

/** Motivo (em português) para NÃO editar o texto do parágrafo, ou null se pode. */
export function nonEditableReason(t: ParagraphTraits | undefined): string | null {
  if (!t) return null;
  if (t.inTable) return "parágrafo dentro de tabela";
  if (t.inTextbox) return "parágrafo dentro de caixa de texto";
  if (t.hasField) return "parágrafo com campo do Word (número de página, referência)";
  if (t.hasDrawing) return "parágrafo com imagem ou objeto";
  return null;
}
