import { readFileSync, writeFileSync } from "node:fs";
import { guardDocx } from "./guard.mjs";
import { convertDocx, engineInfo, pageCount } from "./convert.mjs";

/**
 * Renderiza UM arquivo local (homologação visual):
 *   SOFFICE_PATH=... node src/cli.mjs entrada.docx saida.pdf
 * Mesma guarda, mesmo sandbox e mesmo motor do worker.
 */
const [, , entrada, saida] = process.argv;
if (!entrada || !saida) {
  console.error("uso: node src/cli.mjs entrada.docx saida.pdf");
  process.exit(2);
}
const docx = readFileSync(entrada);
const { fonts } = guardDocx(docx);
const r = await convertDocx(docx, fonts);
writeFileSync(saida, r.pdf);
r.previews.forEach((p) => writeFileSync(saida.replace(/\.pdf$/, `-p${p.page}.png`), p.png));
console.log(JSON.stringify({ engine: engineInfo(), pages: pageCount(r.pdf), declaredFonts: fonts, fonts: r.fonts, previewMode: r.previewMode, limitations: r.limitations }));
