import { describe, expect, it } from "vitest";
import PizZip from "pizzip";
import { createHmac } from "crypto";
import { boundedTextBody } from "@/lib/api/bounded-body";
import { getDocxText } from "@/lib/docx/template";
import { activeContent, openDocx } from "@/lib/docx/ooxml";

function request(chunks: Uint8Array[], cancel = () => {}) {
  return new Request("http://local/webhook", { method: "POST", body: new ReadableStream({ pull(c) { const part = chunks.shift(); if (part) c.enqueue(part); else c.close(); }, cancel }), duplex: "half" } as RequestInit);
}
function docx(xml: string, rels?: string) {
  const zip = new PizZip();
  zip.file("word/document.xml", xml);
  if (rels) zip.file("word/_rels/document.xml.rels", rels);
  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" });
}
describe("limites antes de carregar ou expandir entradas", () => {
  it("cancela um webhook sem Content-Length ao ultrapassar o limite real", async () => {
    let canceled = false;
    const r = request([new Uint8Array(8), new Uint8Array(8), new Uint8Array(8)], () => { canceled = true; });
    expect(await boundedTextBody(r, 10)).toBeNull();
    expect(canceled).toBe(true);
  });
  it("preserva bytes UTF-8 e HMAC mesmo com caracteres divididos entre chunks", async () => {
    const original = '{"nome":"Agência São João"}';
    const b = Buffer.from(original);
    const text = await boundedTextBody(request([...b].map((x) => Uint8Array.of(x))), b.length);
    expect(text).toBe(original);
    const hash = (v: string) => createHmac("sha256", "secret").update(v).digest("hex");
    expect(hash(text!)).toBe(hash(original));
  });
  it("recusa tamanho declarado excessivo sem ler o stream", async () => {
    const r = new Request("http://local", { method: "POST", body: "x", headers: { "content-length": "999" } });
    expect(await boundedTextBody(r, 20)).toBeNull();
    expect(r.bodyUsed).toBe(false);
  });
  it("extração de metadados rejeita DOCX altamente comprimido antes de expandir", () => {
    expect(() => getDocxText(docx(`<w:document><w:t>${"a".repeat(2_000_000)}</w:t></w:document>`))).toThrow(/compressão/);
    expect(getDocxText(docx('<w:document><w:p><w:r><w:t>Contrato {{Nome}}</w:t></w:r></w:p></w:document>'))).toContain("Contrato {{Nome}}");
  });
  it("recusa relações externas com aspas simples, namespace e entidades numéricas", () => {
    const z = openDocx(docx('<w:document/>', "<r:Relationships><r:Relationship Id='r1' Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/image' TargetMode = 'Ext&#101;rnal' Target='https://example.invalid/image'/></r:Relationships>"));
    expect(activeContent(z).map((x) => x.code)).toContain("EXTERNAL_RESOURCE");
  });
  it("recusa campos externos com prefixo alternativo e mantém hiperlinks comuns", () => {
    const z = openDocx(docx("<d:document><d:fldSimple d:instr = 'INCLUDE&#84;EXT https://example.invalid'/><d:instrText>INCLUDEPICTURE https://example.invalid</d:instrText></d:document>", "<Relationships><Relationship Type='http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink' TargetMode='External' Target='https://example.com'/></Relationships>"));
    expect(activeContent(z).map((x) => x.code)).toEqual(["FIELD_FETCH"]);
  });
});
