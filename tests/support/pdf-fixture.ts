/** PDF sintético, sem dados externos. */
export function gerarPdf(paginas: string[][]): Buffer {
  const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
  const objs: Buffer[] = [];
  const n = paginas.length;
  const fonte = 3 + 2 * n;
  objs.push(Buffer.from("<< /Type /Catalog /Pages 2 0 R >>", "latin1"));
  objs.push(Buffer.from(`<< /Type /Pages /Kids [${paginas.map((_, i) => `${3 + 2 * i} 0 R`).join(" ")}] /Count ${n} >>`, "latin1"));
  paginas.forEach((linhas, i) => {
    const conteudo = linhas.length
      ? Buffer.from(`BT /F1 12 Tf 14 TL 50 750 Td ${linhas.map((l) => `(${esc(l)}) Tj T*`).join(" ")} ET`, "latin1")
      : Buffer.from("0.2 w 50 50 m 300 300 l S", "latin1");
    objs.push(Buffer.from(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fonte} 0 R >> >> /Contents ${4 + 2 * i} 0 R >>`, "latin1"));
    objs.push(Buffer.concat([Buffer.from(`<< /Length ${conteudo.length} >>\nstream\n`, "latin1"), conteudo, Buffer.from("\nendstream", "latin1")]));
  });
  objs.push(Buffer.from("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>", "latin1"));
  const partes: Buffer[] = [Buffer.from("%PDF-1.4\n", "latin1")];
  const offsets: number[] = [];
  let pos = partes[0].length;
  objs.forEach((o, i) => {
    const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`, "latin1"), o, Buffer.from("\nendobj\n", "latin1")]);
    offsets.push(pos);
    pos += b.length;
    partes.push(b);
  });
  const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  partes.push(Buffer.from(`${xref}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${pos}\n%%EOF\n`, "latin1"));
  return Buffer.concat(partes);
}
