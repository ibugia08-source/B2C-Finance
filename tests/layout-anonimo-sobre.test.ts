import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Layout raiz REAL em tela anônima: sem usuário não há consulta (escopo, notificações) nem opção de
 * entidade/agência nas props da casca; autenticado continua como antes. /sobre fica sem casca só no
 * caminho exato. O Prisma é substituído por um registro de chamadas — qualquer acesso aparece em `chamadas`.
 */

const h = vi.hoisted(() => ({ cookie: undefined as string | undefined, path: "/sobre", chamadas: [] as string[], falharEscopo: false }));

vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, {
    get: (_o, modelo: string) => new Proxy({}, {
      get: (_m, metodo: string) => async () => {
        h.chamadas.push(`${modelo}.${metodo}`);
        if (modelo === "user") return { id: "u1", name: "Pessoa Teste", email: "teste@exemplo.invalid", role: "ADMIN", active: true, permissions: [], workspaceOwnerId: null };
        if (modelo === "legalEntity") { if (h.falharEscopo) throw new Error("banco fora"); return [{ id: "e1", legalName: "Entidade Sintética", tradeName: null }]; }
        if (modelo === "agency") return [{ id: "a1", name: "Agência Sintética", color: null, legalEntityId: "e1" }];
        if (modelo === "notification") return 3;
        throw new Error(`consulta inesperada ${modelo}.${metodo}`);
      },
    }),
  }),
}));
// Refino visual (Geist via next/font/local): fora do compilador do Next a função não existe.
vi.mock("next/font/local", () => ({ default: () => ({ className: "fonte-teste", variable: "fonte-teste-var", style: {} }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (n === "b2c_session" && h.cookie ? { value: h.cookie } : undefined) }) }));
vi.mock("next/navigation", () => ({
  usePathname: () => h.path,
  useSearchParams: () => new URLSearchParams(),
  useRouter: () => ({ push() {}, replace() {}, refresh() {}, back() {}, prefetch() {} }),
}));

const { default: RootLayout } = await import("@/app/layout");
const { AppShell } = await import("@/components/app-shell");
const { createSessionToken } = await import("@/lib/auth/session");

function acharCasca(n: ReactNode): ReactElement<any> | null {
  if (Array.isArray(n)) { for (const c of n) { const r = acharCasca(c); if (r) return r; } return null; }
  if (!isValidElement(n)) return null;
  if (n.type === AppShell) return n as ReactElement<any>;
  return acharCasca((n.props as any).children);
}

const conteudo = createElement("p", { id: "conteudo" }, "conteúdo");

beforeEach(() => { h.cookie = undefined; h.path = "/sobre"; h.chamadas = []; h.falharEscopo = false; });

describe("layout raiz sem sessão", () => {
  it.each([["sem cookie", undefined], ["cookie com assinatura inválida", "eyJ1aWQiOiJ1MSJ9.assinatura-falsa"]])("%s: zero chamadas a dados e escopo vazio na casca", async (_n, cookie) => {
    h.cookie = cookie;
    const arvore = await RootLayout({ children: conteudo });
    expect(h.chamadas).toEqual([]);
    const casca = acharCasca(arvore)!;
    expect(casca.props.user).toBeNull();
    expect(casca.props.scopeOptions).toEqual({ entities: [], agencies: [], multiple: false });
    expect(casca.props.naoLidas).toBe(0);
    const html = renderToStaticMarkup(arvore);
    expect(html).toContain('id="conteudo"');
    expect(html).not.toMatch(/Sintétic|app-shell|Buscar/);
  });
});

describe("layout raiz autenticado (comportamento preservado)", () => {
  it("consulta usuário, escopo e notificações e entrega à casca", async () => {
    h.cookie = createSessionToken({ uid: "u1", role: "ADMIN" });
    h.path = "/dashboard";
    const casca = acharCasca(await RootLayout({ children: conteudo }))!;
    // Reestruturação (fase 2): + workspace.findFirst = leitura dos módulos ocultos (estadoDosModulos), só autenticado.
    expect(h.chamadas).toEqual(["user.findUnique", "legalEntity.findMany", "agency.findMany", "workspace.findFirst", "notification.count"]);
    expect(casca.props.user).toMatchObject({ name: "Pessoa Teste", role: "ADMIN" });
    expect(casca.props.scopeOptions.entities).toEqual([expect.objectContaining({ id: "e1", label: "Entidade Sintética" })]);
    expect(casca.props.naoLidas).toBe(3);
  });
  it("falha do escopo continua suave (casca sem opções, página não cai)", async () => {
    h.cookie = createSessionToken({ uid: "u1", role: "ADMIN" });
    h.falharEscopo = true;
    const casca = acharCasca(await RootLayout({ children: conteudo }))!;
    expect(casca.props.scopeOptions).toEqual({ entities: [], agencies: [], multiple: false });
    expect(casca.props.naoLidas).toBe(3);
  });
});

describe("casca: /sobre sem navegação interna só no caminho exato", () => {
  const user = { name: "Pessoa Teste", email: "teste@exemplo.invalid", role: "ADMIN", permissions: [] as string[] };
  const escopo = { entities: [], agencies: [], multiple: false };
  const render = (path: string) => { h.path = path; return renderToStaticMarkup(AppShell({ user: user as any, scopeOptions: escopo, children: conteudo })); };

  it.each(["/sobre", "/privacidade", "/login"])("%s renderiza só o conteúdo", (p) => {
    expect(render(p)).toBe(renderToStaticMarkup(conteudo));
  });
  it.each(["/dashboard", "/sobre/x", "/sobres"])("%s mantém a casca interna", (p) => {
    const html = render(p);
    expect(html).toContain("app-shell");
    expect(html).toContain('id="conteudo"');
  });
});
