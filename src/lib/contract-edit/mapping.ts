/** Associação literal PDF → DOCX. Sem IA, aproximação ou escolha pela semelhança. */
export type EditTarget = { location: string; text: string; label: string };
export type PdfTextBox = { text: string; x: number; y: number; width: number; height: number };
export type EditBox = PdfTextBox & { location: string };
export type EditPage = { page: number; width: number; height: number; boxes: EditBox[] };
export function normalized(s: string): string {
  return s.normalize("NFKC").replace(/\u00ad/g, "").replace(/[“”]/g, '"').replace(/[‘’]/g, "'").replace(/[–—]/g, "-").replace(/\s/g, "");
}
/** Duplicatas são excluídas globalmente: o clique nunca escolhe um parágrafo arbitrário. */
export function mapPages(pages: { page: number; width: number; height: number; items: PdfTextBox[] }[], targets: EditTarget[], furniture: string[] = []): EditPage[] {
  const excluded = new Set(furniture.map(normalized).filter((s) => s.length > 10));
  const items = pages.flatMap((p) => p.items.map((b) => ({ ...b, page: p.page })));
  let stream = "";
  const ranges = items.map((b) => { const start = stream.length; stream += excluded.has(normalized(b.text)) ? "" : normalized(b.text); return { ...b, start, end: stream.length }; });
  const candidates: { start: number; end: number; location: string }[] = [];
  const counts = new Map<string, number>();
  for (const t of targets) counts.set(normalized(t.text), (counts.get(normalized(t.text)) ?? 0) + 1);
  for (const t of targets) {
    const text = normalized(t.text);
    if (text.length < 3 || counts.get(text) !== 1) continue;
    const start = stream.indexOf(text);
    if (start < 0 || stream.indexOf(text, start + 1) >= 0) continue;
    candidates.push({ start, end: start + text.length, location: t.location });
  }
  return pages.map((p) => ({ page: p.page, width: p.width, height: p.height, boxes: ranges.filter((b) => b.page === p.page && b.end > b.start).flatMap((b) => {
    // A caixa inteira precisa pertencer a um único parágrafo. Linhas misturadas não são clicáveis.
    const hit = candidates.filter((c) => b.start >= c.start && b.end <= c.end);
    return hit.length === 1 && b.width > 0 && b.height > 0 ? [{ text: b.text, x: b.x, y: b.y, width: b.width, height: b.height, location: hit[0].location }] : [];
  }) }));
}
