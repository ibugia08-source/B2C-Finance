import type PizZip from "pizzip";
import { isValidCnpj, isValidCpf, onlyDigits } from "@/lib/contracts/documents";
import { partTexts } from "./ooxml";

/**
 * CONFERÊNCIAS DO DOCUMENTO GERADO (Etapa 4).
 *
 *  · VARIÁVEL NÃO PREENCHIDA — marcas {{ }} (ou { } soltas) que sobraram em
 *    QUALQUER parte: corpo, tabelas, caixas de texto, cabeçalhos, rodapés e
 *    notas. Os runs de cada parágrafo são juntados, então um token dividido
 *    entre runs do Word é encontrado inteiro. Bloqueia a geração definitiva.
 *  · DADOS RESIDUAIS — nomes, documentos e e-mails de OUTROS clientes já
 *    cadastrados (e de outras partes de dossiês) que aparecem no texto, mais
 *    CPF/CNPJ válidos que não pertencem a esta contratação nem aos dados fixos
 *    reconhecidos do modelo (ex.: CNPJ da B2C). São ACHADOS PARA REVISÃO,
 *    não bloqueio: a heurística não garante encontrar todo dado residual.
 *  · RECONHECIMENTO (dado fixo do modelo marcado por uma pessoa, ex.: CNPJ da
 *    B2C) só deixa de ser "documento desconhecido". NUNCA suprime
 *    OTHER_CLIENT_DATA (26/10/2026): se o número/nome for de outro cliente ou
 *    parte cadastrada, o achado aparece mesmo marcado — inclusive em versões
 *    com reconhecimentos antigos. Publicar não exige reconhecimento.
 *  · MODELO APROVADO (26/10/2026, contract-review/policy): quem chama passa o
 *    texto FIXO do modelo (`templateLiteralText`, fora de {{ }}). Não é lista
 *    de liberação: um valor só deixa de ser achado se o documento gerado não
 *    tem MAIS ocorrências dele do que o texto fixo do modelo — cópia extra
 *    (vinda de variável ou edição) continua achado. Limite: literal apagado por
 *    edição e o mesmo valor inserido por variável empatam a contagem.
 */

export type UnfilledFinding = { part: string; snippet: string };

export function findUnfilledPlaceholders(zip: PizZip): UnfilledFinding[] {
  const out: UnfilledFinding[] = [];
  for (const { part, paragraphs } of partTexts(zip)) {
    for (const p of paragraphs) {
      if (/\{\{|\}\}/.test(p) || /\{\s*[A-Za-zÀ-ÿ_][^{}]{0,60}\}/.test(p)) {
        const i = Math.max(0, p.search(/\{/) - 30);
        out.push({ part: part.replace(/^word\//, ""), snippet: p.slice(i, i + 90) });
      }
    }
  }
  return out;
}

export type KnownIdentity = { label: string; kind: "name" | "document" | "email"; value: string; source: string };

export type ResidualFinding = {
  code: "OTHER_CLIENT_DATA" | "UNKNOWN_DOCUMENT_NUMBER";
  severity: "WARNING";
  part: string;
  match: string;
  source: string | null;
  message: string;
};

const norm = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9@.]+/g, " ").trim();

/** Nomes curtos ou genéricos geram falso positivo demais. */
function nomeUtil(n: string): boolean {
  const t = norm(n).replace(/\b(ltda|me|eireli|epp|s a|sa)\b/g, "").trim();
  return t.length >= 8 || (t.split(" ").length >= 2 && t.length >= 6);
}

const DOC_RE = /\b\d{2}\.?\d{3}\.?\d{3}\/?\d{4}-?\d{2}\b|\b\d{3}\.?\d{3}\.?\d{3}-?\d{2}\b/g;

export function findResidualData(
  zip: PizZip,
  ctx: {
    /** Identidades de OUTROS clientes/partes do mesmo dono. */
    others: KnownIdentity[];
    /** Valores desta contratação (partes atuais) — nunca são achado. */
    current: string[];
    /** Dados fixos do modelo reconhecidos por uma pessoa (ex.: CNPJ da B2C): só silenciam "documento desconhecido". */
    acknowledged: string[];
    /** Fluxo "modelo aprovado": texto fixo do modelo (fora de {{ }}) — o que está nele não é achado. */
    templateLiteralText?: string;
  }
): ResidualFinding[] {
  const atuaisDocs = new Set(ctx.current.map(onlyDigits).filter((d) => d.length >= 11));
  const atuaisNomes = new Set(ctx.current.map(norm).filter(Boolean));
  const reconhecidos = new Set([...ctx.acknowledged.map(onlyDigits).filter((d) => d.length >= 11), ...ctx.acknowledged.map(norm)]);
  const outros = ctx.others.filter((o) => {
    // Reconhecimento NÃO entra aqui: dado de outro cliente é sempre conferido.
    if (o.kind === "document") return onlyDigits(o.value).length >= 11 && !atuaisDocs.has(onlyDigits(o.value));
    if (o.kind === "email") return o.value.includes("@") && !atuaisNomes.has(norm(o.value));
    return nomeUtil(o.value) && !atuaisNomes.has(norm(o.value));
  });
  // Texto aprovado do modelo: só dispensa quando as ocorrências no documento não passam das do modelo.
  const literal = ctx.templateLiteralText ?? null;
  const gerado = literal !== null ? partTexts(zip).map(({ paragraphs }) => paragraphs.join("\n")).join("\n") : "";
  const doModelo = (v: string) => literal !== null && !excedeLiteral(v, gerado, literal);
  const out: ResidualFinding[] = [];
  const visto = new Set<string>();
  for (const { part, paragraphs } of partTexts(zip)) {
    const texto = paragraphs.join("\n");
    // Ponto final colado ao nome ("… LTDA.") não pode esconder o dado residual.
    const tn = ` ${norm(texto).replace(/\.+(?=\s|$)/g, "")} `;
    const digitos = [...texto.matchAll(DOC_RE)].map((m) => ({ raw: m[0], d: onlyDigits(m[0]) }));
    const p = part.replace(/^word\//, "");
    for (const o of outros) {
      let achou = false;
      if (o.kind === "document") achou = digitos.some((x) => x.d === onlyDigits(o.value));
      else achou = tn.includes(` ${norm(o.value)} `);
      const k = `${o.kind}:${norm(o.value)}`;
      if (achou && !visto.has(k) && !doModelo(o.value)) {
        visto.add(k);
        out.push({ code: "OTHER_CLIENT_DATA", severity: "WARNING", part: p, match: o.value, source: o.source, message: `"${o.value}" (${o.label}) é de ${o.source} — confira se não é resto de outro contrato.` });
      }
    }
    for (const x of digitos) {
      const valido = x.d.length === 14 ? isValidCnpj(x.d) : x.d.length === 11 ? isValidCpf(x.d) : false;
      if (!valido || atuaisDocs.has(x.d) || reconhecidos.has(x.d) || doModelo(x.d) || visto.has(`document:${x.d}`)) continue;
      visto.add(`document:${x.d}`);
      out.push({ code: "UNKNOWN_DOCUMENT_NUMBER", severity: "WARNING", part: p, match: x.raw, source: null, message: `Documento ${x.raw} não é das partes deste contrato nem um dado fixo reconhecido do modelo.` });
    }
  }
  return out;
}

/**
 * Documentos fiscais válidos no TEXTO FIXO do modelo — só FORA de {{ }} (o conteúdo de um token, mesmo
 * numérico, é variável pela sintaxe). Informação para a tela e para a
 * conferência de resíduos; NÃO bloqueia publicar — o texto fixo do DOCX permanece como está.
 */
export function staticDocumentNumbers(zip: PizZip): string[] {
  const out = new Set<string>();
  for (const { paragraphs } of partTexts(zip)) {
    // Só o que está FORA de {{ }} é fixo: o conteúdo dos tokens (ex.: {{12345678000195}}) é variável.
    const fixo = paragraphs.map((p) => p.replace(/\{\{[^{}]*\}\}/g, " ")).join("\n");
    for (const m of fixo.matchAll(DOC_RE)) {
      const d = onlyDigits(m[0]);
      if ((d.length === 14 && isValidCnpj(d)) || (d.length === 11 && isValidCpf(d))) out.add(d);
    }
  }
  return [...out];
}

/** Texto FIXO do modelo (fora de {{ }}), todas as partes — para não confundir texto aprovado com resíduo. */
export function templateLiteralText(zip: PizZip): string {
  return partTexts(zip).map(({ paragraphs }) => paragraphs.map((p) => p.replace(/\{\{[^{}]*\}\}/g, " ")).join("\n")).join("\n");
}

/**
 * Valor de um achado de resíduo JÁ GRAVADO (para reavaliar registros antigos sob a política nova, sem
 * apagá-los). Lê as mensagens geradas acima por findResidualData — mantenha os dois em sincronia.
 */
export function residualMatchOf(code: string, description: string): string | null {
  if (code === "OTHER_CLIENT_DATA") return /^"(.+?)" \(/.exec(description)?.[1] ?? null;
  if (code === "UNKNOWN_DOCUMENT_NUMBER") return /^Documento (\S+) não é /.exec(description)?.[1] ?? null;
  return null;
}

/** Ocorrências de um valor (documento pelos dígitos; nome normalizado, palavra inteira) num texto. */
export function countOccurrences(value: string, text: string): number {
  const d = onlyDigits(value);
  if ((d.length === 11 || d.length === 14) && /^[\d.\/\s-]+$/.test(value.trim())) return [...text.matchAll(DOC_RE)].filter((m) => onlyDigits(m[0]) === d).length;
  const alvo = ` ${norm(value)} `;
  const t = ` ${norm(text).replace(/\.+(?=\s|$)/g, "")} `;
  let n = 0;
  for (let i = t.indexOf(alvo); i >= 0; i = t.indexOf(alvo, i + alvo.length - 1)) n++;
  return n;
}

/** O documento gerado tem MAIS ocorrências do valor do que o texto fixo do modelo? (cópia substituída) */
export function excedeLiteral(value: string, generatedText: string, literalText: string): boolean {
  return countOccurrences(value, generatedText) > countOccurrences(value, literalText);
}
