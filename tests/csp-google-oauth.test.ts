import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { GOOGLE_ENDPOINTS } from "@/lib/google/config";

/**
 * REGRESSÃO — "Conectar conta Google" parado na mesma tela (homologação, 19/10/2026).
 *
 * O formulário faz POST para /api/integrations/google/connect, que responde
 * 303 para accounts.google.com. A CSP do vercel.json tinha `form-action 'self'`,
 * e o navegador aplica form-action também ao REDIRECIONAMENTO depois do envio:
 * o Chrome cancelava a navegação ("Sending form data to … violates … form-action
 * 'self'") sem nenhum aviso na tela. Estes testes leem a CSP que de fato vai
 * para o navegador e conferem que o destino do OAuth é permitido — e só ele.
 */

const RAIZ = process.cwd();
const SELF = "https://b2c-finance-homolog.vercel.app";

function cspDoVercel(): string {
  const cfg = JSON.parse(readFileSync(join(RAIZ, "vercel.json"), "utf8"));
  const regra = cfg.headers.find((h: { source: string }) => h.source === "/(.*)");
  return regra.headers.find((h: { key: string }) => h.key.toLowerCase() === "content-security-policy").value;
}

function fontes(csp: string, diretiva: string): string[] | null {
  const d = csp.split(";").map((x) => x.trim()).find((x) => x.split(/\s+/)[0] === diretiva);
  return d ? d.split(/\s+/).slice(1) : null;
}

/** Avaliação simplificada de form-action (fontes 'self' e origens exatas). */
function permite(csp: string, url: string): boolean {
  const lista = fontes(csp, "form-action");
  if (!lista) return true;
  const alvo = new URL(url).origin;
  return lista.some((f) => (f === "'self'" && alvo === SELF) || f === alvo || f === `${alvo}/`);
}

describe("CSP x início do OAuth Google", () => {
  it("form-action permite a própria origem e o endereço de autorização do Google", () => {
    const csp = cspDoVercel();
    expect(permite(csp, `${SELF}/api/integrations/google/connect`)).toBe(true);
    expect(permite(csp, GOOGLE_ENDPOINTS.authorize)).toBe(true);
  });

  it("continua restrito: nenhuma outra origem, curinga ou esquema genérico", () => {
    const csp = cspDoVercel();
    expect(fontes(csp, "form-action")).toEqual(["'self'", new URL(GOOGLE_ENDPOINTS.authorize).origin]);
    for (const outro of ["https://evil.example/x", "https://accounts.google.com.evil.example/", "http://accounts.google.com/o/oauth2/v2/auth"]) {
      expect(permite(csp, outro), outro).toBe(false);
    }
    // As demais proteções da página seguem iguais.
    expect(fontes(csp, "default-src")).toEqual(["'self'"]);
    expect(fontes(csp, "object-src")).toEqual(["'none'"]);
    expect(fontes(csp, "frame-ancestors")).toEqual(["'self'"]);
    expect(fontes(csp, "base-uri")).toEqual(["'self'"]);
  });

  it("nenhuma segunda CSP (next.config.mjs) restringe form-action — dois cabeçalhos valem ao mesmo tempo", () => {
    const next = readFileSync(join(RAIZ, "next.config.mjs"), "utf8");
    expect(next).not.toMatch(/form-action/);
  });

  it("o formulário do painel aponta para a rota que inicia o OAuth", () => {
    const painel = readFileSync(join(RAIZ, "src/app/configuracoes/integracoes/google/google-panel.tsx"), "utf8");
    expect(painel).toContain('const CONNECT_ACTION = "/api/integrations/google/connect"');
    expect(painel).toMatch(/action=\{CONNECT_ACTION\}/);
    expect(existsSync(join(RAIZ, "src/app/api/integrations/google/connect/route.ts"))).toBe(true);
    // Aviso visível quando o navegador bloqueia (antes a tela ficava muda).
    expect(painel).toContain("securitypolicyviolation");
    expect(painel).toContain("CSP_FORM_ACTION");
  });
});

/**
 * REGRESSÃO — "Escolher no Google Drive…" termina em "Falha ao carregar o Google"
 * (homologação, 20/10/2026). No Chrome, com a CSP publicada: script-src-elem
 * bloqueou https://accounts.google.com/gsi/client e https://apis.google.com/js/api.js;
 * com só o script-src ampliado, frame-src bloqueou o iframe https://docs.google.com/picker.
 * Origens do GIS conforme a documentação oficial do Google Identity Services
 * (script gsi/client, frame/connect gsi/, style gsi/style).
 */
function casaFonte(fonte: string, url: string): boolean {
  if (fonte === "'self'") return new URL(url).origin === SELF;
  if (!/^https:\/\//.test(fonte)) return false;
  const f = new URL(fonte), u = new URL(url);
  if (f.origin !== u.origin) return false;
  if (f.pathname === "/" ) return true;
  return f.pathname.endsWith("/") ? u.pathname.startsWith(f.pathname) : u.pathname === f.pathname;
}
const permiteEm = (csp: string, diretiva: string, url: string) => (fontes(csp, diretiva) ?? fontes(csp, "default-src") ?? []).some((f) => casaFonte(f, url));

describe("CSP x seletor do Google (GIS + Picker)", () => {
  const csp = cspDoVercel();
  const componente = readFileSync(join(RAIZ, "src/components/google-picker-button.tsx"), "utf8");
  const srcs = [...componente.matchAll(/const (?:GIS|GAPI)_SRC = "([^"]+)"/g)].map((m) => m[1]);

  it("os scripts que o botão carrega são permitidos (antes: bloqueados)", () => {
    expect(srcs).toEqual(["https://accounts.google.com/gsi/client", "https://apis.google.com/js/api.js"]);
    for (const u of srcs) expect(permiteEm(csp, "script-src", u), u).toBe(true);
    // scripts internos que o gapi carrega depois (mesma origem apis.google.com)
    expect(permiteEm(csp, "script-src", "https://apis.google.com/_/scs/abc-static/_/js/k=gapi.lb.pt_BR/m=picker")).toBe(true);
  });

  it("o iframe do Picker (docs.google.com) é permitido; iframes próprios continuam", () => {
    expect(permiteEm(csp, "frame-src", "https://docs.google.com/picker?protocol=gadgets")).toBe(true);
    expect(permiteEm(csp, "frame-src", `${SELF}/api/contratos/documentos/x/arquivo?tipo=pdf`)).toBe(true);
    expect(permiteEm(csp, "frame-src", "https://accounts.google.com/gsi/iframe/select")).toBe(true);
  });

  it("origens exatas e justificadas; sem curinga, unsafe-eval ou esquema genérico", () => {
    expect(fontes(csp, "script-src")).toEqual(["'self'", "'unsafe-inline'", "https://accounts.google.com/gsi/client", "https://apis.google.com"]);
    expect(fontes(csp, "frame-src")).toEqual(["'self'", "https://accounts.google.com/gsi/", "https://docs.google.com"]);
    expect(fontes(csp, "connect-src")).toEqual(["'self'", "https://accounts.google.com/gsi/"]);
    expect(fontes(csp, "style-src")).toEqual(["'self'", "'unsafe-inline'", "https://accounts.google.com/gsi/style"]);
    expect(fontes(csp, "form-action")).toEqual(["'self'", "https://accounts.google.com"]);
    expect(csp).not.toMatch(/unsafe-eval|\*|\bhttps:(?!\/\/)|\bdata:\s*;?\s*(script|frame)/);
    // O que NÃO foi liberado continua bloqueado.
    for (const u of ["https://accounts.google.com/o/oauth2/v2/auth", "https://www.googleapis.com/drive/v3/files", "https://evil.example/x.js"]) {
      expect(permiteEm(csp, "script-src", u), u).toBe(false);
    }
    expect(permiteEm(csp, "connect-src", "https://www.googleapis.com/drive/v3/files")).toBe(false);
    expect(permiteEm(csp, "frame-src", "https://evil.example/")).toBe(false);
  });
});
