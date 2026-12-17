import PizZip from "pizzip";

/**
 * LEITURA SEGURA E INVENTÁRIO DE DOCX (Etapa 4).
 *
 * 1. Limites ANTES de descompactar: o diretório central do ZIP é lido à mão
 *    (tamanho total, por entrada, quantidade, taxa de compressão, nomes) —
 *    zip bomb não chega a ser expandido.
 * 2. XML sem DTD/ENTITY (bloqueia XXE e "billion laughs").
 * 3. Conteúdo ativo ou externo é BLOQUEADOR: macros, ActiveX, objetos OLE,
 *    altChunk, relações externas (exceto hiperlink) e campos que buscam
 *    recursos (INCLUDEPICTURE, INCLUDETEXT, LINK, DDE).
 * 4. Inventário estrutural (cabeçalhos, rodapés, marca d'água, imagens,
 *    tabelas, numeração, seções, margens, fontes) para a tela e para
 *    conferir que nada se perdeu na geração. O DOCX nunca é reconstruído.
 *
 * Os mesmos limites são aplicados de novo no worker de renderização.
 */

export const DOCX_LIMITS = {
  maxFileBytes: 15 * 1024 * 1024,
  maxEntries: 2000,
  maxEntryBytes: 40 * 1024 * 1024,
  maxTotalBytes: 120 * 1024 * 1024,
  maxRatio: 150,
  maxXmlPartBytes: 25 * 1024 * 1024,
} as const;

export class DocxSafetyError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

type ZipEntry = { name: string; compressed: number; uncompressed: number };

/** Diretório central do ZIP, sem descompactar nada. */
export function zipEntries(buf: Buffer): ZipEntry[] {
  const min = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new DocxSafetyError("ZIP_INVALID", "Arquivo não é um DOCX (ZIP) válido.");
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new DocxSafetyError("ZIP64_UNSUPPORTED", "DOCX em ZIP64 não é aceito.");
  if (cdOffset + cdSize > buf.length) throw new DocxSafetyError("ZIP_INVALID", "Diretório do ZIP corrompido.");
  const out: ZipEntry[] = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new DocxSafetyError("ZIP_INVALID", "Diretório do ZIP corrompido.");
    const compressed = buf.readUInt32LE(p + 20);
    const uncompressed = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    out.push({ name, compressed, uncompressed });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

export function assertZipWithinLimits(buf: Buffer, limits = DOCX_LIMITS): ZipEntry[] {
  if (buf.length > limits.maxFileBytes) throw new DocxSafetyError("FILE_TOO_LARGE", `Arquivo acima de ${Math.round(limits.maxFileBytes / 1048576)} MB.`);
  const entries = zipEntries(buf);
  if (entries.length > limits.maxEntries) throw new DocxSafetyError("ZIP_TOO_MANY_ENTRIES", "DOCX com partes demais.");
  let total = 0;
  for (const e of entries) {
    if (e.name.startsWith("/") || e.name.includes("..") || e.name.includes("\\")) throw new DocxSafetyError("ZIP_BAD_PATH", "Caminho inválido dentro do DOCX.");
    if (e.uncompressed > limits.maxEntryBytes) throw new DocxSafetyError("ZIP_ENTRY_TOO_LARGE", "Parte do DOCX grande demais.");
    if (e.compressed > 0 && e.uncompressed > 1_000_000 && e.uncompressed / e.compressed > limits.maxRatio) {
      throw new DocxSafetyError("ZIP_RATIO", "Taxa de compressão suspeita (possível zip bomb).");
    }
    total += e.uncompressed;
  }
  if (total > limits.maxTotalBytes) throw new DocxSafetyError("ZIP_TOO_LARGE", "DOCX expandido grande demais.");
  if (!entries.some((e) => e.name === "word/document.xml")) throw new DocxSafetyError("NOT_DOCX", "O arquivo não é um documento do Word (.docx).");
  return entries;
}

/** Abre o DOCX com todos os limites e a checagem de XML. */
export function openDocx(buf: Buffer, limits = DOCX_LIMITS): PizZip {
  assertZipWithinLimits(buf, limits);
  const zip = new PizZip(buf);
  for (const name of Object.keys(zip.files)) {
    if (!/\.(xml|rels)$/i.test(name) || zip.files[name].dir) continue;
    const xml = zip.file(name)!.asText();
    if (xml.length > limits.maxXmlPartBytes) throw new DocxSafetyError("XML_TOO_LARGE", "Parte XML grande demais.");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new DocxSafetyError("XML_DTD", "DOCX com DTD/entidades XML não é aceito.");
  }
  return zip;
}

// ---------------------------------------------------------------------------
// Conteúdo ativo / externo
// ---------------------------------------------------------------------------

export type DocxBlocker = { code: string; detail: string };

function xmlAttribute(tag: string, name: string): string {
  const attributes = /(?:[\w.-]+:)?([\w.-]+)\s*=\s*(["'])(.*?)\2/gs;
  for (const match of tag.matchAll(attributes)) if (match[1] === name) return decodeXml(match[3]);
  return "";
}

const FIELD_FETCH_RE = /\b(INCLUDEPICTURE|INCLUDETEXT|LINK|DDE|DDEAUTO|IMPORT)\b/i;

export function activeContent(zip: PizZip): DocxBlocker[] {
  const out: DocxBlocker[] = [];
  const names = Object.keys(zip.files);
  if (names.some((n) => /vbaProject\.bin$|vbaData\.xml$/i.test(n))) out.push({ code: "MACROS", detail: "O documento contém macros (VBA)." });
  if (names.some((n) => /^word\/activeX\//i.test(n))) out.push({ code: "ACTIVEX", detail: "O documento contém controles ActiveX." });
  if (names.some((n) => /^word\/embeddings\//i.test(n))) out.push({ code: "OLE_OBJECT", detail: "O documento contém objetos incorporados (OLE)." });
  for (const n of names.filter((x) => x.endsWith(".rels"))) {
    const xml = zip.file(n)!.asText();
    for (const m of xml.matchAll(/<(?:[\w.-]+:)?Relationship\b[^>]*>/g)) {
      const tag = m[0];
      const type = xmlAttribute(tag, "Type");
      if (/aFChunk$/i.test(type)) out.push({ code: "ALT_CHUNK", detail: "O documento importa outro arquivo (altChunk)." });
      if (/^External$/i.test(xmlAttribute(tag, "TargetMode")) && !/^https?:\/\/(?:schemas.openxmlformats.org\/officeDocument\/2006|purl.oclc.org\/ooxml\/officeDocument)\/relationships\/hyperlink$/.test(type)) {
        out.push({ code: "EXTERNAL_RESOURCE", detail: `Relação externa (${type.split("/").pop()}) em ${n}.` });
      }
    }
  }
  for (const n of names.filter((x) => /^word\/.*\.xml$/.test(x))) {
    const xml = zip.file(n)!.asText();
    const instr = [...xml.matchAll(/<(?:[\w.-]+:)?instrText\b[^>]*>([^<]*)<\/(?:[\w.-]+:)?instrText>/g)].map((m) => decodeXml(m[1])).join(" ") + " " + [...xml.matchAll(/<(?:[\w.-]+:)?fldSimple\b[^>]*>/g)].map((m) => xmlAttribute(m[0], "instr")).join(" ");
    const f = FIELD_FETCH_RE.exec(instr);
    if (f) out.push({ code: "FIELD_FETCH", detail: `Campo ${f[1].toUpperCase()} em ${n} buscaria recurso externo.` });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Texto por parágrafo (corpo, tabelas, caixas de texto, cabeçalho, rodapé)
// ---------------------------------------------------------------------------

export const TEXT_PARTS_RE = /^word\/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$/;

export function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&amp;/g, "&");
}

/** Parágrafos de um XML do Word: os runs (<w:t>) de cada parágrafo são juntados — um token dividido entre runs aparece inteiro. */
export function paragraphs(xml: string): string[] {
  return xml.split("</w:p>").map((seg) => {
    const out: string[] = [];
    for (const m of seg.matchAll(/<w:t(?:\s[^>]*)?>([^<]*)<\/w:t>|<w:tab\/>|<w:br\/>/g)) out.push(m[1] !== undefined ? decodeXml(m[1]) : " ");
    return out.join("");
  });
}

export function partTexts(zip: PizZip): { part: string; paragraphs: string[] }[] {
  return Object.keys(zip.files)
    .filter((n) => TEXT_PARTS_RE.test(n))
    .sort((a, b) => (a === "word/document.xml" ? -1 : b === "word/document.xml" ? 1 : a.localeCompare(b)))
    .map((part) => ({ part, paragraphs: paragraphs(zip.file(part)!.asText()) }));
}

// ---------------------------------------------------------------------------
// Inventário estrutural
// ---------------------------------------------------------------------------

export type DocxStructure = {
  headers: number;
  footers: number;
  watermark: "none" | "text" | "image";
  headerImages: number;
  images: number;
  tables: number;
  numberedParagraphs: number;
  hasNumberingDefinitions: boolean;
  sections: number;
  pageBreaks: number;
  textBoxes: number;
  pageFields: boolean;
  /** Margens da 1ª seção em cm. */
  margins: { top: number; bottom: number; left: number; right: number } | null;
  pageSize: { widthCm: number; heightCm: number } | null;
  fonts: string[];
  paragraphCount: number;
  /** Remissões escritas à mão ("cláusula quinta") — não se atualizam sozinhas. */
  manualReferences: string[];
};

const cm = (twips: string | undefined) => (twips ? Math.round((Number(twips) / 1440) * 2.54 * 100) / 100 : 0);

export function docxStructure(zip: PizZip): DocxStructure {
  const names = Object.keys(zip.files);
  const doc = zip.file("word/document.xml")!.asText();
  const headers = names.filter((n) => /^word\/header\d*\.xml$/.test(n));
  const footers = names.filter((n) => /^word\/footer\d*\.xml$/.test(n));
  const headerXml = headers.map((h) => zip.file(h)!.asText()).join("\n");
  const allXml = [doc, headerXml, ...footers.map((f) => zip.file(f)!.asText())].join("\n");
  const watermark: DocxStructure["watermark"] =
    /PowerPlusWaterMarkObject|<v:textpath\b/i.test(headerXml) ? "text" : /behindDoc="1"[\s\S]*?<a:blip\b|<v:imagedata\b/.test(headerXml) ? "image" : "none";
  const fonts = new Set<string>();
  const ft = zip.file("word/fontTable.xml")?.asText() ?? "";
  for (const m of ft.matchAll(/<w:font w:name="([^"]+)"/g)) fonts.add(decodeXml(m[1]));
  for (const m of allXml.matchAll(/<w:rFonts\b[^>]*w:ascii="([^"]+)"/g)) fonts.add(decodeXml(m[1]));
  const sect = /<w:sectPr\b[\s\S]*?<\/w:sectPr>/.exec(doc)?.[0] ?? "";
  const mar = /<w:pgMar\b([^>]*)\/>/.exec(sect)?.[1] ?? "";
  const sz = /<w:pgSz\b([^>]*)\/>/.exec(sect)?.[1] ?? "";
  const attr = (s: string, a: string) => new RegExp(`w:${a}="(-?\\d+)"`).exec(s)?.[1];
  const texto = paragraphs(doc).join("\n");
  const manual = [...texto.matchAll(/\b(cl[áa]usula|item|par[áa]grafo)\s+(\d+(?:\.\d+)*|primeira|segunda|terceira|quarta|quinta|sexta|s[ée]tima|oitava|nona|d[ée]cima[\wçã ]{0,20})/gi)]
    .map((m) => m[0].slice(0, 60));
  return {
    headers: headers.length,
    footers: footers.length,
    watermark,
    headerImages: (headerXml.match(/<a:blip\b|<v:imagedata\b/g) ?? []).length,
    images: names.filter((n) => /^word\/media\//.test(n)).length,
    tables: (allXml.match(/<w:tbl>/g) ?? []).length,
    numberedParagraphs: (doc.match(/<w:numPr>/g) ?? []).length,
    hasNumberingDefinitions: names.includes("word/numbering.xml"),
    sections: Math.max(1, (doc.match(/<w:sectPr\b/g) ?? []).length),
    pageBreaks: (doc.match(/<w:br w:type="page"\/>|<w:pageBreakBefore\/>/g) ?? []).length,
    textBoxes: (allXml.match(/<w:txbxContent>/g) ?? []).length,
    pageFields: /\bPAGE\b|NUMPAGES/.test(allXml),
    margins: mar ? { top: cm(attr(mar, "top")), bottom: cm(attr(mar, "bottom")), left: cm(attr(mar, "left")), right: cm(attr(mar, "right")) } : null,
    pageSize: sz ? { widthCm: cm(attr(sz, "w")), heightCm: cm(attr(sz, "h")) } : null,
    fonts: [...fonts].sort(),
    paragraphCount: (doc.match(/<\/w:p>/g) ?? []).length,
    manualReferences: [...new Set(manual)].slice(0, 20),
  };
}

/** Elementos que a geração precisa preservar (comparados antes × depois). */
export function preservationSignature(s: DocxStructure) {
  return {
    headers: s.headers,
    footers: s.footers,
    watermark: s.watermark,
    headerImages: s.headerImages,
    images: s.images,
    sections: s.sections,
    margins: s.margins,
    pageSize: s.pageSize,
    hasNumberingDefinitions: s.hasNumberingDefinitions,
  };
}
