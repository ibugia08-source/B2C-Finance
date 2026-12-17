import { afterEach, describe, expect, it } from "vitest";
import {
  citacaoConfere,
  contarChamadasDeBusca,
  decodificarTexto,
  descreverFetchStatus,
  fetchOfficial,
  resumoDiagnostico,
  setLegalResearchHttpForTests,
  textoDoPdf,
} from "@/lib/contract-review/legal-research";

/**
 * PESQUISA JURÍDICA — recuperação e conferência das fontes oficiais (21/10/2026).
 *
 * Ensaio real na homologação: pesquisa NOT_VERIFIED com
 *  · Planalto (LGPD) → FETCH_FAILED. Diagnóstico: TCP e TLS concluem e o host
 *    derruba a requisição de clientes não-navegador (Node: ECONNRESET 6/6;
 *    curl: sem resposta; Chrome: 200). A página também é Windows-1252 sem
 *    charset no cabeçalho — decodificada como UTF-8, nenhum trecho acentuado
 *    conferiria mesmo quando ela chegasse;
 *  · ANPD (guia) → UNSUPPORTED_TYPE: 200, application/pdf, PDF com texto.
 * Aqui a rede é simulada; os PDFs são gerados no teste.
 */

afterEach(() => setLegalResearchHttpForTests(null));

const LEI = "https://www.planalto.gov.br/ccivil_03/_ato2015-2018/2018/lei/l13709.htm";
const GUIA = "https://www.gov.br/anpd/pt-br/guia.pdf/@@display-file/file";
const ART46 = "Art. 46. Os agentes de tratamento devem adotar medidas de segurança, técnicas e administrativas aptas a proteger os dados pessoais";

function resp(corpo: Buffer | string, init: { status?: number; tipo?: string; headers?: Record<string, string> } = {}) {
  const h = new Headers({ ...(init.tipo ? { "content-type": init.tipo } : {}), ...(init.headers ?? {}) });
  return new Response(init.status && init.status >= 300 && init.status < 400 ? null : typeof corpo === "string" ? corpo : new Uint8Array(corpo), { status: init.status ?? 200, headers: h });
}
function rede(mapa: Record<string, () => Response | Promise<Response>>) {
  const pedidas: string[] = [];
  setLegalResearchHttpForTests(async (u) => {
    pedidas.push(u);
    const f = mapa[u];
    if (!f) throw new Error(`URL inesperada no teste: ${u}`);
    return f();
  });
  return pedidas;
}
const erroDeRede = (code: string) => Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error(code), { code }) });

/** PDF mínimo válido (Helvetica, WinAnsi). `linhas` por página; sem linhas = página só com desenho. */
function gerarPdf(paginas: string[][]): Buffer {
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

describe("HTML oficial", () => {
  it("REGRESSÃO Planalto: Windows-1252 sem charset no cabeçalho — trecho acentuado confere (antes: lido como UTF-8, acentos corrompidos)", async () => {
    const html = Buffer.from(`<html><body><p>${ART46} de acessos não autorizados</p></body></html>`, "latin1");
    expect(() => new TextDecoder("utf-8", { fatal: true }).decode(html)).toThrow(); // não é UTF-8, como a página real
    rede({ [LEI]: () => resp(html, { tipo: "text/html" }) });
    const p = await fetchOfficial(LEI);
    expect(p).toMatchObject({ status: "OK", formato: "html" });
    expect(citacaoConfere("medidas de segurança, técnicas e administrativas aptas a proteger", p)).toBe(true);
    // A leitura antiga (UTF-8 fixo) perdia os acentos:
    expect(html.toString("utf8")).not.toContain("segurança");
  });

  it("charset do cabeçalho e do <meta> são respeitados; UTF-8 válido sem charset também", () => {
    const utf8 = Buffer.from("<p>proteção de dados</p>", "utf8");
    expect(decodificarTexto(utf8, "text/html")).toContain("proteção");
    const latin = Buffer.from('<meta charset="iso-8859-1"><p>proteção de dados</p>', "latin1");
    expect(decodificarTexto(latin, "text/html")).toContain("proteção");
    expect(decodificarTexto(Buffer.from("<p>proteção</p>", "latin1"), "text/html; charset=windows-1252")).toContain("proteção");
  });

  it("entidades HTML (nomeadas, decimais, hexadecimais) e aspas tipográficas não impedem a conferência literal", async () => {
    rede({ [LEI]: () => resp(`<p>Art. 46 &ndash; medidas de seguran&ccedil;a, t&#233;cnicas e administrativas &#x201C;aptas&#x201D; a proteger os dados</p>`, { tipo: "text/html; charset=utf-8" }) });
    const p = await fetchOfficial(LEI);
    expect(citacaoConfere('medidas de segurança, técnicas e administrativas "aptas" a proteger', p)).toBe(true);
  });

  it("citação ausente, curta demais, ou só 'parecida' NÃO confere", async () => {
    rede({ [LEI]: () => resp(`<p>${ART46}</p>`, { tipo: "text/html; charset=utf-8" }) });
    const p = await fetchOfficial(LEI);
    expect(citacaoConfere("os agentes de tratamento podem dispensar medidas de segurança", p)).toBe(false);
    expect(citacaoConfere("Art. 46.", p)).toBe(false); // < 20 caracteres
    expect(citacaoConfere("medidas de seguranca tecnicas e administrativas aptas", p)).toBe(false); // sem a vírgula do original
  });
});

describe("PDF oficial (guia da ANPD)", () => {
  const guia = gerarPdf([
    ["Guia Orientativo para Definições dos Agentes de Tratamento", "O operador é a pessoa que realiza o tratamento de"],
    ["dados pessoais em nome do controlador, conforme as instru-", "ções fornecidas pelo controlador e a legislação."],
  ]);

  it("REGRESSÃO: application/pdf com texto agora é lido (antes: UNSUPPORTED_TYPE)", async () => {
    rede({ [GUIA]: () => resp(guia, { tipo: "application/pdf" }) });
    const p = await fetchOfficial(GUIA);
    expect(p).toMatchObject({ status: "OK", formato: "pdf" });
    expect(p.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(citacaoConfere("O operador é a pessoa que realiza o tratamento de dados pessoais em nome do controlador", p)).toBe(true);
  });

  it("palavra quebrada com hífen no fim da linha confere; trecho que não está no PDF não confere", async () => {
    rede({ [GUIA]: () => resp(guia, { tipo: "application/pdf" }) });
    const p = await fetchOfficial(GUIA);
    expect(citacaoConfere("conforme as instruções fornecidas pelo controlador", p)).toBe(true);
    expect(citacaoConfere("conforme as orientações fornecidas pelo encarregado", p)).toBe(false);
  });

  it("octet-stream que é PDF (assinatura %PDF-) é tratado como PDF; outro binário é UNSUPPORTED_TYPE", async () => {
    rede({ [GUIA]: () => resp(guia, { tipo: "application/octet-stream" }) });
    expect(await fetchOfficial(GUIA)).toMatchObject({ status: "OK", formato: "pdf" });
    rede({ [GUIA]: () => resp(Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), { tipo: "image/png" }) });
    expect((await fetchOfficial(GUIA)).status).toBe("UNSUPPORTED_TYPE");
  });

  it("PDF sem camada de texto → PDF_WITHOUT_TEXT (sem OCR); PDF inválido → PDF_INVALID; nada confere", async () => {
    rede({ [GUIA]: () => resp(gerarPdf([[]]), { tipo: "application/pdf" }) });
    const vazio = await fetchOfficial(GUIA);
    expect(vazio.status).toBe("PDF_WITHOUT_TEXT");
    expect(citacaoConfere("qualquer trecho com mais de vinte caracteres", vazio)).toBe(false);
    rede({ [GUIA]: () => resp(Buffer.from("%PDF-1.7\nisto não é um PDF de verdade", "latin1"), { tipo: "application/pdf" }) });
    expect((await fetchOfficial(GUIA)).status).toBe("PDF_INVALID");
    expect((await textoDoPdf(Buffer.from("<html>não é pdf</html>"))).status).toBe("PDF_INVALID");
  });
});

describe("rede, HTTP e redirecionamentos — diagnóstico em vez de FETCH_FAILED", () => {
  it("REGRESSÃO Planalto: conexão encerrada após o TLS → FETCH_CONNECTION_RESET, com explicação", async () => {
    rede({ [LEI]: () => Promise.reject(erroDeRede("ECONNRESET")) });
    const p = await fetchOfficial(LEI);
    expect(p.status).toBe("FETCH_CONNECTION_RESET");
    expect(descreverFetchStatus(p.status)).toMatch(/encerrou a conexão/);
    expect(citacaoConfere(ART46, p)).toBe(false);
  });

  it("timeout, DNS, TLS e recusa têm códigos próprios", async () => {
    const casos: [unknown, string][] = [
      [Object.assign(new Error("x"), { name: "TimeoutError" }), "FETCH_TIMEOUT"],
      [erroDeRede("ENOTFOUND"), "FETCH_DNS_ERROR"],
      [erroDeRede("UNABLE_TO_VERIFY_LEAF_SIGNATURE"), "FETCH_TLS_ERROR"],
      [erroDeRede("ECONNREFUSED"), "FETCH_CONNECTION_REFUSED"],
      [erroDeRede("UND_ERR_HEADERS_TIMEOUT"), "FETCH_TIMEOUT"],
      [new TypeError("fetch failed"), "FETCH_NETWORK_ERROR"],
    ];
    for (const [erro, codigo] of casos) {
      rede({ [LEI]: () => Promise.reject(erro) });
      expect((await fetchOfficial(LEI)).status, codigo).toBe(codigo);
    }
  });

  it("erro HTTP vira HTTP_<status>", async () => {
    for (const st of [403, 404, 500]) {
      rede({ [LEI]: () => resp("negado", { status: st, tipo: "text/html" }) });
      expect((await fetchOfficial(LEI)).status).toBe(`HTTP_${st}`);
    }
  });

  it("redirecionamento: dentro do domínio oficial é seguido; para fora NÃO; sem destino e em excesso têm código", async () => {
    const outra = "https://www.gov.br/anpd/pt-br/nova";
    const pedidas = rede({
      [LEI]: () => resp("", { status: 301, headers: { location: outra } }),
      [outra]: () => resp(`<p>${ART46}</p>`, { tipo: "text/html; charset=utf-8" }),
    });
    expect((await fetchOfficial(LEI)).status).toBe("OK");
    expect(pedidas).toEqual([LEI, outra]);

    const espelho = rede({ [LEI]: () => resp("", { status: 302, headers: { location: "https://espelho-nao-oficial.example.com/lgpd" } }) });
    expect((await fetchOfficial(LEI)).status).toBe("REDIRECT_NOT_ALLOWED");
    expect(espelho).toEqual([LEI]); // nunca busca o espelho

    rede({ [LEI]: () => resp("", { status: 302 }) });
    expect((await fetchOfficial(LEI)).status).toBe("REDIRECT_WITHOUT_LOCATION");

    rede({ [LEI]: () => resp("", { status: 302, headers: { location: LEI } }) });
    expect((await fetchOfficial(LEI)).status).toBe("TOO_MANY_REDIRECTS");
  });

  it("host fora da lista oficial nem é buscado; http (sem TLS) também não", async () => {
    const pedidas = rede({});
    expect((await fetchOfficial("https://www.jusbrasil.com.br/legislacao/lgpd")).status).toBe("HOST_NOT_ALLOWED");
    expect((await fetchOfficial("http://www.planalto.gov.br/lei.htm")).status).toBe("HOST_NOT_ALLOWED");
    expect(pedidas).toEqual([]);
  });

  it("limite de tamanho: pelo cabeçalho e durante a leitura", async () => {
    rede({ [LEI]: () => resp("x", { tipo: "text/html", headers: { "content-length": String(10 * 1024 * 1024) } }) });
    expect((await fetchOfficial(LEI)).status).toBe("TOO_LARGE");
    rede({ [LEI]: () => resp(Buffer.alloc(4 * 1024 * 1024, 0x61), { tipo: "text/html" }) });
    expect((await fetchOfficial(LEI)).status).toBe("TOO_LARGE");
  });
});

describe("registro da pesquisa", () => {
  it("limitação resume, por host, por que cada fonte não foi conferida (sem URL completa)", () => {
    const r = resumoDiagnostico([
      { host: "www.planalto.gov.br", fetchStatus: "FETCH_CONNECTION_RESET", quoteFound: false },
      { host: "www.planalto.gov.br", fetchStatus: "FETCH_CONNECTION_RESET", quoteFound: false },
      { host: "www.gov.br", fetchStatus: "OK", quoteFound: false },
      { host: "www.gov.br", fetchStatus: "OK", quoteFound: true },
    ])!;
    expect(r).toContain("www.planalto.gov.br: FETCH_CONNECTION_RESET");
    expect(r).toContain("www.gov.br: QUOTE_NOT_FOUND");
    expect(r.match(/planalto/g)).toHaveLength(1);
    expect(r).not.toContain("l13709");
    expect(resumoDiagnostico([{ host: "www.gov.br", fetchStatus: "OK", quoteFound: true }])).toBeNull();
  });

  it("chamadas da ferramenta de busca são contadas à parte (tarifa fora da estimativa de tokens)", () => {
    expect(contarChamadasDeBusca({ output: [{ type: "web_search_call" }, { type: "web_search_call" }, { type: "message" }] })).toBe(2);
    expect(contarChamadasDeBusca(null)).toBe(0);
  });
});
