import PizZip from "pizzip";
import { readFileSync } from "fs";
import { join } from "path";

/**
 * FIXTURES DOCX DA ETAPA 4 — sintéticas, sem dados pessoais reais.
 * Um modelo "B2C (fictícia)" com o que os modelos reais costumam ter:
 * logo no cabeçalho, marca d'água "MINUTA", rodapé com nº de página,
 * margens próprias, fonte Liberation, lista numerada do Word, tabelas,
 * quebra de página (várias páginas), variável dividida entre runs e
 * blocos de cláusula com numeração e remissões.
 * CNPJ da contratada: 98.765.432/0001-98 — FICTÍCIO (dígitos válidos).
 */

export const CNPJ_CONTRATADA_FICTICIA = "98765432000198";
const LOGO = readFileSync(join(process.cwd(), "tests/fixtures/contratos/logo-teste.png"));

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w10="urn:schemas-microsoft-com:office:word"';

type Para = string | { xml: string };
const run = (t: string, rpr = "") => `<w:r>${rpr ? `<w:rPr>${rpr}</w:rPr>` : ""}<w:t xml:space="preserve">${esc(t)}</w:t></w:r>`;
const p = (text: string, opts: { style?: string; bold?: boolean; center?: boolean; num?: boolean; justify?: boolean } = {}) => {
  const ppr = [opts.style ? `<w:pStyle w:val="${opts.style}"/>` : "", opts.num ? '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>' : "", opts.center ? '<w:jc w:val="center"/>' : opts.justify ? '<w:jc w:val="both"/>' : ""].join("");
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ""}${run(text, opts.bold ? "<w:b/>" : "")}</w:p>`;
};
const pageBreak = '<w:p><w:r><w:br w:type="page"/></w:r></w:p>';

function table(rows: string[][]) {
  const cell = (t: string, head: boolean) => `<w:tc><w:tcPr><w:tcW w:w="3000" w:type="dxa"/></w:tcPr>${p(t, { bold: head })}</w:tc>`;
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="9000" w:type="dxa"/><w:tblBorders><w:top w:val="single" w:sz="4"/><w:left w:val="single" w:sz="4"/><w:bottom w:val="single" w:sz="4"/><w:right w:val="single" w:sz="4"/><w:insideH w:val="single" w:sz="4"/><w:insideV w:val="single" w:sz="4"/></w:tblBorders></w:tblPr><w:tblGrid><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/><w:gridCol w:w="3000"/></w:tblGrid>${rows.map((r, i) => `<w:tr>${r.map((c) => cell(c, i === 0)).join("")}</w:tr>`).join("")}</w:tbl>`;
}

export type FixtureOptions = {
  /** Parágrafos extras (ex.: dado residual, marca malformada no rodapé). */
  extraBody?: string[];
  footerText?: string;
  /** Remissão para a cláusula de renovação (quebra quando ela sai). */
  refToRenewal?: boolean;
};

/** Corpo do modelo de prestação de serviços (fictício). */
export function bodyParas(o: FixtureOptions): Para[] {
  const lorem =
    "A CONTRATADA executará os serviços com diligência, observando as boas práticas de mercado, as políticas das plataformas de anúncios e as orientações registradas pela CONTRATANTE nos canais oficiais de atendimento.";
  return [
    p("CONTRATO DE PRESTAÇÃO DE SERVIÇOS DE MARKETING DIGITAL", { style: "Title", center: true }),
    p(`CONTRATADA: B2C AGÊNCIA FICTÍCIA DE TESTES LTDA, CNPJ 98.765.432/0001-98, com sede na Rua dos Testes, 100, Salvador/BA.`, { justify: true }),
    // Variável DIVIDIDA entre runs (como o Word costuma gravar).
    { xml: `<w:p><w:pPr><w:jc w:val="both"/></w:pPr>${run("CONTRATANTE: {{Raz")}${run("ão social}}", "<w:b/>")}${run(", inscrita no CNPJ sob o nº {{CNPJ}}, com endereço em {{Endereço}}, neste ato representada por {{Representante legal}}, CPF {{CPF}}.")}</w:p>` },
    p("CLÁUSULA {{n:objeto:extenso}} — DO OBJETO", { style: "Heading1" }),
    p("Constitui objeto deste contrato a prestação dos serviços listados abaixo:", { justify: true }),
    p("Gestão de tráfego pago nas plataformas contratadas.", { num: true }),
    p("Relatórios mensais de desempenho.", { num: true }),
    p("Reuniões de alinhamento conforme agenda combinada.", { num: true }),
    { xml: table([["Serviço", "Plataforma", "Valor"], ["Tráfego pago", "Meta Ads", "R$ {{Valor total}}"], ["Relatórios", "Painel", "incluso"]]) },
    p("CLÁUSULA {{n:prazo:extenso}} — DO PRAZO", { style: "Heading1" }),
    p("O contrato vigora de {{Data de início}} a {{Data de término}}, pelo prazo de {{Prazo}} mês(es).", { justify: true }),
    p("{{#bloco:renovacao_automatica}}"),
    p("CLÁUSULA {{n:renovacao_automatica:extenso}} — DA RENOVAÇÃO AUTOMÁTICA", { style: "Heading1" }),
    p("Findo o prazo, o contrato renova-se automaticamente por igual período, salvo manifestação contrária.", { justify: true }),
    p("{{#bloco:aviso_previo}}"),
    p("A parte que não desejar a renovação deverá avisar a outra com a antecedência prevista na ficha comercial.", { justify: true }),
    p("{{/bloco:aviso_previo}}"),
    p("{{/bloco:renovacao_automatica}}"),
    pageBreak,
    p("CLÁUSULA {{n:pagamento:extenso}} — DO PREÇO E DO PAGAMENTO", { style: "Heading1" }),
    p("Pelos serviços, a CONTRATANTE pagará o valor total de R$ {{Valor total}}.", { justify: true }),
    p("{{#bloco:parcelamento}}"),
    p("O valor será pago em {{Quantidade de parcelas}} parcelas mensais.", { justify: true }),
    p("{{/bloco:parcelamento}}"),
    p("{{#bloco:pagamento_antecipado}}"),
    p("O valor será pago integralmente, à vista, antes do início dos serviços.", { justify: true }),
    p("{{/bloco:pagamento_antecipado}}"),
    { xml: table([["Item", "Condição", "Observação"], ["Verba de mídia", "Paga pela CONTRATANTE", "Não integra os honorários"], ["Honorários", "R$ {{Valor total}}", "Conforme cláusula {{ref:pagamento}}"]]) },
    p("{{#bloco:confidencialidade_reforcada}}"),
    p("CLÁUSULA {{n:confidencialidade_reforcada:extenso}} — DA CONFIDENCIALIDADE REFORÇADA", { style: "Heading1" }),
    p("As partes manterão sigilo reforçado sobre dados de campanhas, por 5 anos.", { justify: true }),
    p("{{/bloco:confidencialidade_reforcada}}"),
    p("CLÁUSULA {{n:rescisao:extenso}} — DA RESCISÃO", { style: "Heading1" }),
    p(o.refToRenewal
      ? "A rescisão observará o disposto na cláusula {{ref:renovacao_automatica:extenso}}."
      : "A rescisão antecipada observará o disposto na cláusula {{ref:prazo:extenso}} e na cláusula {{ref:pagamento:extenso}}.", { justify: true }),
    ...Array.from({ length: 14 }, () => p(lorem, { justify: true })),
    pageBreak,
    p("CLÁUSULA {{n:foro:extenso}} — DO FORO", { style: "Heading1" }),
    p("Fica eleito o foro da comarca de {{Foro}}.", { justify: true }),
    ...(o.extraBody ?? []).map((t) => p(t, { justify: true })),
    p("{{Cidade da assinatura}}, {{Data de assinatura}}.", { center: true }),
    p("______________________________          ______________________________", { center: true }),
    p("CONTRATADA                                          {{Razão social}}", { center: true }),
  ];
}

export function buildTemplateDocx(o: FixtureOptions = {}): Buffer {
  const zip = new PizZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/fontTable.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.fontTable+xml"/><Override PartName="/word/header1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/fontTable" Target="fontTable.xml"/><Relationship Id="rId4" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/header" Target="header1.xml"/><Relationship Id="rId5" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`);
  zip.file("word/_rels/header1.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdLogo" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/logo.png"/></Relationships>`);
  zip.file("word/media/logo.png", LOGO);
  zip.file("word/styles.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Liberation Sans" w:hAnsi="Liberation Sans" w:cs="Liberation Sans"/><w:sz w:val="21"/><w:lang w:val="pt-BR"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:spacing w:after="360"/></w:pPr><w:rPr><w:b/><w:sz w:val="30"/><w:color w:val="1F3A5F"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:pPr><w:keepNext/><w:spacing w:before="240" w:after="120"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/><w:color w:val="1F3A5F"/></w:rPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style></w:styles>`);
  zip.file("word/numbering.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%1)"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`);
  zip.file("word/fontTable.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:fonts ${W}><w:font w:name="Liberation Sans"/><w:font w:name="Liberation Serif"/></w:fonts>`);
  // Cabeçalho: logo + marca d'água de texto (VML, como o Word grava).
  zip.file("word/header1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:hdr ${W}><w:p><w:pPr><w:jc w:val="right"/></w:pPr><w:r><w:drawing><wp:inline><wp:extent cx="1440000" cy="360000"/><wp:docPr id="1" name="Logo"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="1" name="logo.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rIdLogo"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="1440000" cy="360000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p><w:p><w:r><w:pict><v:shapetype id="_x0000_t136" coordsize="21600,21600" o:spt="136" adj="10800" path="m@7,l@8,m@5,21600l@6,21600e"><v:formulas><v:f eqn="sum #0 0 10800"/><v:f eqn="prod #0 2 1"/><v:f eqn="sum 21600 0 @1"/><v:f eqn="sum 0 0 @2"/><v:f eqn="sum 21600 0 @3"/><v:f eqn="if @0 @3 0"/><v:f eqn="if @0 21600 @1"/><v:f eqn="if @0 0 @2"/><v:f eqn="if @0 @4 21600"/><v:f eqn="mid @5 @6"/><v:f eqn="mid @8 @5"/><v:f eqn="mid @7 @8"/><v:f eqn="mid @6 @7"/><v:f eqn="sum @6 0 @5"/></v:formulas><v:path textpathok="t" o:connecttype="custom" o:connectlocs="@9,0;@10,10800;@11,21600;@12,10800" o:connectangles="270,180,90,0"/><v:textpath on="t" fitshape="t"/><v:handles><v:h position="#0,bottomRight" xrange="6629,14971"/></v:handles><o:lock v:ext="edit" text="t" shapetype="t"/></v:shapetype><v:shape id="PowerPlusWaterMarkObject1" type="#_x0000_t136" style="position:absolute;margin-left:0;margin-top:0;width:460pt;height:115pt;rotation:315;z-index:-251657216;mso-position-horizontal:center;mso-position-horizontal-relative:margin;mso-position-vertical:center;mso-position-vertical-relative:margin" fillcolor="#d9d9d9" stroked="f"><v:fill opacity=".5"/><v:textpath style="font-family:&quot;Liberation Sans&quot;;font-size:1pt" string="MINUTA"/><w10:wrap anchorx="margin" anchory="margin"/></v:shape></w:pict></w:r></w:p><w:p>${run("Contrato — {{Nome da empresa}}", '<w:sz w:val="16"/><w:color w:val="666666"/>')}</w:p></w:hdr>`);
  zip.file("word/footer1.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:ftr ${W}><w:p><w:pPr><w:jc w:val="center"/></w:pPr>${run(o.footerText ?? "Página ", '<w:sz w:val="16"/>')}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> PAGE </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>${run(" de ", '<w:sz w:val="16"/>')}<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve"> NUMPAGES </w:instrText></w:r><w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:rPr><w:sz w:val="16"/></w:rPr><w:t>1</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>${run(" · CNPJ contratante {{CNPJ}}", '<w:sz w:val="16"/>')}</w:p></w:ftr>`);
  const body = bodyParas(o).map((x) => (typeof x === "string" ? x : x.xml)).join("");
  const sect = `<w:sectPr><w:headerReference w:type="default" r:id="rId4"/><w:footerReference w:type="default" r:id="rId5"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1701" w:right="1134" w:bottom="1417" w:left="1701" w:header="709" w:footer="709" w:gutter="0"/></w:sectPr>`;
  zip.file("word/document.xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${body}${sect}</w:body></w:document>`);
  return zip.generate({ type: "nodebuffer", compression: "DEFLATE" }) as Buffer;
}
