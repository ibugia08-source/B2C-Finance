import { inflateRawSync } from "node:zlib";

/**
 * Guarda do DOCX no WORKER (mesmas regras do Finance, aplicadas de novo:
 * o worker não confia no chamador). Sem dependências: lê o diretório central
 * do ZIP, descompacta com limite de saída e confere XML/relações/campos.
 */

export const LIMITS = {
  maxFileBytes: Number(process.env.MAX_DOCX_BYTES ?? 15 * 1024 * 1024),
  maxEntries: 2000,
  maxEntryBytes: 40 * 1024 * 1024,
  maxTotalBytes: 120 * 1024 * 1024,
  maxRatio: 150,
};

export class GuardError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function entries(buf) {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new GuardError("ZIP_INVALID", "não é ZIP");
  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || cdOffset === 0xffffffff) throw new GuardError("ZIP64_UNSUPPORTED", "ZIP64");
  const out = [];
  let p = cdOffset;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new GuardError("ZIP_INVALID", "diretório corrompido");
    const method = buf.readUInt16LE(p + 10);
    const compressed = buf.readUInt32LE(p + 20);
    const uncompressed = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    out.push({ name, method, compressed, uncompressed, local });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function read(buf, e) {
  if (buf.readUInt32LE(e.local) !== 0x04034b50) throw new GuardError("ZIP_INVALID", "cabeçalho local");
  const start = e.local + 30 + buf.readUInt16LE(e.local + 26) + buf.readUInt16LE(e.local + 28);
  const data = buf.subarray(start, start + e.compressed);
  if (e.method === 0) return data;
  if (e.method === 8) return inflateRawSync(data, { maxOutputLength: LIMITS.maxEntryBytes });
  throw new GuardError("ZIP_METHOD", "compressão não suportada");
}

const FIELD_FETCH = /\b(INCLUDEPICTURE|INCLUDETEXT|LINK|DDE|DDEAUTO|IMPORT)\b/i;

/** Lança GuardError se o DOCX não puder ser renderizado com segurança. Devolve as fontes declaradas. */
export function guardDocx(buf) {
  if (buf.length > LIMITS.maxFileBytes) throw new GuardError("FILE_TOO_LARGE", "arquivo grande demais");
  const list = entries(buf);
  if (list.length > LIMITS.maxEntries) throw new GuardError("ZIP_TOO_MANY_ENTRIES", "partes demais");
  let total = 0;
  for (const e of list) {
    if (e.name.startsWith("/") || e.name.includes("..") || e.name.includes("\\")) throw new GuardError("ZIP_BAD_PATH", "caminho inválido");
    if (e.uncompressed > LIMITS.maxEntryBytes) throw new GuardError("ZIP_ENTRY_TOO_LARGE", "parte grande demais");
    if (e.compressed > 0 && e.uncompressed > 1_000_000 && e.uncompressed / e.compressed > LIMITS.maxRatio) throw new GuardError("ZIP_RATIO", "taxa de compressão suspeita");
    total += e.uncompressed;
  }
  if (total > LIMITS.maxTotalBytes) throw new GuardError("ZIP_TOO_LARGE", "expandido grande demais");
  if (!list.some((e) => e.name === "word/document.xml")) throw new GuardError("NOT_DOCX", "sem word/document.xml");
  if (list.some((e) => /vbaProject\.bin$|^word\/activeX\/|^word\/embeddings\//i.test(e.name))) throw new GuardError("ACTIVE_CONTENT", "macros, ActiveX ou OLE");
  const fonts = new Set();
  for (const e of list) {
    if (!/\.(xml|rels)$/i.test(e.name)) continue;
    const xml = read(buf, e).toString("utf8");
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new GuardError("XML_DTD", "DTD/ENTITY");
    if (e.name.endsWith(".rels")) {
      for (const m of xml.matchAll(/<Relationship\b[^>]*>/g)) {
        const type = /Type="([^"]+)"/.exec(m[0])?.[1] ?? "";
        if (/aFChunk$/i.test(type)) throw new GuardError("ALT_CHUNK", "altChunk");
        if (/TargetMode="External"/i.test(m[0]) && !/\/hyperlink$/i.test(type)) throw new GuardError("EXTERNAL_RESOURCE", "relação externa");
      }
    } else if (/^word\//.test(e.name)) {
      const instr = [...xml.matchAll(/<w:instrText[^>]*>([^<]*)<\/w:instrText>/g)].map((x) => x[1]).join(" ") + [...xml.matchAll(/w:instr="([^"]*)"/g)].map((x) => x[1]).join(" ");
      if (FIELD_FETCH.test(instr)) throw new GuardError("FIELD_FETCH", "campo que busca recurso externo");
      if (e.name === "word/fontTable.xml") for (const m of xml.matchAll(/<w:font w:name="([^"]+)"/g)) fonts.add(m[1]);
      for (const m of xml.matchAll(/<w:rFonts\b[^>]*w:ascii="([^"]+)"/g)) fonts.add(m[1]);
    }
  }
  return { fonts: [...fonts].sort() };
}
