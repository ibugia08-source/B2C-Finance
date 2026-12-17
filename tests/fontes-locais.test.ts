import { describe, expect, it } from "vitest";
import { createHash } from "crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "fs";
import { join } from "path";
import ts from "typescript";
import { config as configMiddleware } from "@/middleware";
import baseline from "./fixtures/fontes-baseline.json";

/**
 * Fontes AUTO-HOSPEDADAS (29/10/2026). O build limpo falhava às vezes porque o next/font/google baixa o
 * CSS do Google Fonts a cada build e o serviço alterna respostas com URLs sem extensão. Agora as regras
 * ficam em src/app/fonts.css e os arquivos em public/static/fonts. A linha de base é o CSS que o
 * next/font/google gerava (arquivos idênticos aos servidos em produção, SHA-256 conferido): as regras
 * locais precisam ser SEMANTICAMENTE as mesmas — família, peso, estilo, display, unicode-range, métricas
 * de fallback e o arquivo exato por SHA-256 —, não só a mesma quantidade.
 */
const RAIZ = join(__dirname, "..");
const PUBLICO = join(RAIZ, "public");
const css = readFileSync(join(RAIZ, "src/app/fonts.css"), "utf8");
const sha = (p: string) => createHash("sha256").update(readFileSync(p)).digest("hex");

type Regra = {
  family: string; style: string | null; weight: string | null; display: string | null; unicodeRange: string | null;
  fileSha256: string | null; preload: boolean; local: string | null; ascent: string | null; descent: string | null;
  lineGap: string | null; sizeAdjust: string | null;
};
const regrasBase = baseline.regras as Regra[];
function regrasLocais(): (Regra & { url: string | null })[] {
  const prop = (f: string, k: string) => (f.match(new RegExp(`(?:^|[{;])${k}:([^;}]+)`)) ?? [])[1]?.trim() ?? null;
  return (css.match(/@font-face\{[^}]*\}/g) ?? []).map((f) => {
    const url = (f.match(/url\(([^)]+)\)/) ?? [])[1] ?? null;
    return {
      family: prop(f, "font-family")!.replace(/^"|"$/g, ""),
      style: prop(f, "font-style"),
      weight: prop(f, "font-weight"),
      display: prop(f, "font-display"),
      unicodeRange: prop(f, "unicode-range"),
      fileSha256: url && existsSync(join(PUBLICO, url)) ? sha(join(PUBLICO, url)) : null,
      preload: false,
      local: (f.match(/local\("([^"]+)"\)/) ?? [])[1] ?? null,
      ascent: prop(f, "ascent-override"),
      descent: prop(f, "descent-override"),
      lineGap: prop(f, "line-gap-override"),
      sizeAdjust: prop(f, "size-adjust"),
      url,
    };
  });
}

function arquivosDoCodigo(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? arquivosDoCodigo(p) : /\.(tsx?|mjs|cjs|js|css)$/.test(n) ? [p] : [];
  });
}

describe("fontes auto-hospedadas", () => {
  it("cada @font-face local é idêntico à linha de base (família, peso, estilo, display, unicode-range, métricas e o MESMO arquivo por SHA-256)", () => {
    const sem = ({ url: _u, preload: _p, ...r }: Regra & { url?: string | null }) => r;
    const ordenar = (xs: object[]) => xs.map((x) => JSON.stringify(x)).sort();
    expect(ordenar(regrasLocais().map(sem))).toEqual(ordenar(regrasBase.map(sem)));
  });

  it("todas as URLs são do próprio site (/static/fonts), existem, e o nome traz o prefixo do SHA-256 do conteúdo", () => {
    const urls = regrasLocais().map((r) => r.url).filter((u): u is string => !!u);
    expect(urls.length).toBeGreaterThan(0);
    for (const u of new Set(urls)) {
      expect(u).toMatch(/^\/static\/fonts\/[a-z-]+\.[0-9a-f]{12}\.woff2$/);
      const arquivo = join(PUBLICO, u);
      expect(existsSync(arquivo)).toBe(true);
      expect(sha(arquivo).slice(0, 12)).toBe(u.match(/\.([0-9a-f]{12})\.woff2$/)![1]);
    }
    expect(css).not.toMatch(/fonts\.(googleapis|gstatic)\.com|https?:\/\//);
  });

  it("nenhum arquivo foi deixado de fora nem sobrou: os .woff2 publicados são exatamente os referenciados", () => {
    const referenciados = new Set(regrasLocais().map((r) => r.url?.split("/").pop()).filter(Boolean));
    const publicados = readdirSync(join(PUBLICO, "static/fonts")).filter((n) => n.endsWith(".woff2"));
    expect(new Set(publicados)).toEqual(referenciados);
  });

  it("variáveis CSS iguais às que o next/font gerava (Tailwind e globals.css usam --font-sans/--font-mono)", () => {
    for (const [k, v] of Object.entries(baseline.variaveis)) expect(css).toContain(`${k}:${v}`);
  });

  it("preload: os MESMOS dois arquivos que o next/font pré-carregava (subset latin de cada família), e nada mais", () => {
    const layout = readFileSync(join(RAIZ, "src/app/layout.tsx"), "utf8");
    const preloads = [...(layout.match(/PRELOAD_FONTES = \[([^\]]+)\]/)?.[1].matchAll(/"([^"]+)"/g) ?? [])].map((m) => m[1]);
    const esperados = regrasBase.filter((r) => r.preload).map((r) => r.fileSha256);
    expect(preloads.map((p) => sha(join(PUBLICO, p))).sort()).toEqual([...new Set(esperados)].sort());
    expect(layout).toMatch(/rel="preload"[^>]*as="font"[^>]*type="font\/woff2"[^>]*crossOrigin="anonymous"/);
    expect(layout).toContain('import "./fonts.css"');
  });

  it("o código não busca fontes na rede: nenhum import/require de next/font/google (AST) nem URL do Google Fonts fora de comentários", () => {
    const GOOGLE = /fonts\.googleapis\.com|fonts\.gstatic\.com/;
    const achados: string[] = [];
    for (const p of arquivosDoCodigo(join(RAIZ, "src"))) {
      const texto = readFileSync(p, "utf8");
      if (p.endsWith(".css")) {
        // CSS: só o que o navegador executa — comentários fora.
        if (GOOGLE.test(texto.replace(/\/\*[\s\S]*?\*\//g, ""))) achados.push(`${p}: URL do Google Fonts`);
        continue;
      }
      // TS/JS: árvore sintática — comentários e textos de documentação não contam.
      const sf = ts.createSourceFile(p, texto, ts.ScriptTarget.Latest, true, p.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
      const visitar = (n: ts.Node): void => {
        const modulo =
          (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)
            ? n.moduleSpecifier.text
            : ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])
              ? n.arguments[0].text
              : null;
        if (modulo?.startsWith("next/font/google")) achados.push(`${p}: importa ${modulo}`);
        if ((ts.isStringLiteralLike(n) || ts.isTemplateLiteral(n)) && GOOGLE.test(n.getText(sf))) achados.push(`${p}: URL do Google Fonts em código`);
        ts.forEachChild(n, visitar);
      };
      visitar(sf);
    }
    expect(achados).toEqual([]);
  });

  it("o scanner acusa um import real e ignora o mesmo texto em comentário (controle do próprio teste)", () => {
    const conta = (codigo: string) => {
      const sf = ts.createSourceFile("x.tsx", codigo, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      let n = 0;
      const v = (x: ts.Node): void => {
        if (ts.isImportDeclaration(x) && ts.isStringLiteral(x.moduleSpecifier) && x.moduleSpecifier.text === "next/font/google") n++;
        ts.forEachChild(x, v);
      };
      v(sf);
      return n;
    };
    expect(conta('import { Inter } from "next/font/google";')).toBe(1);
    expect(conta('// antes: import { Inter } from "next/font/google";\nconst a = 1;')).toBe(0);
  });

  it("middleware: os arquivos de /static/fonts ficam FORA da proteção (senão viram redirecionamento ao login), o resto continua dentro", () => {
    const [padrao] = configMiddleware.matcher;
    const protegido = (p: string) => new RegExp(`^${padrao}$`).test(p);
    for (const u of new Set(regrasLocais().map((r) => r.url).filter((u): u is string => !!u))) expect(protegido(u)).toBe(false);
    expect(protegido("/static/fonts/OFL-Inter.txt")).toBe(false);
    for (const p of ["/contratos", "/login", "/privacidade", "/api/v1/health", "/static/outra-coisa.txt", "/staticfonts/x.woff2", "/configuracoes/integracoes/google"]) expect(protegido(p)).toBe(true);
  });

  it("licenças OFL 1.1 oficiais (google/fonts) acompanham os arquivos, com o copyright de cada projeto", () => {
    const inter = readFileSync(join(PUBLICO, "static/fonts/OFL-Inter.txt"), "utf8");
    const mono = readFileSync(join(PUBLICO, "static/fonts/OFL-JetBrainsMono.txt"), "utf8");
    expect(inter).toMatch(/^Copyright 2020 The Inter Project Authors/);
    expect(mono).toMatch(/^Copyright 2020 The JetBrains Mono Project Authors/);
    for (const t of [inter, mono]) expect(t).toContain("SIL OPEN FONT LICENSE Version 1.1");
  });
});
