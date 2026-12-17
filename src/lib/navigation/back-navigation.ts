/** Histórico da navegação interna desta aba, em memória: não guarda dados em disco. */
export function internalLocation(value: string): string | null {
  if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  const u = new URL(value, "https://finance.invalid");
  if (u.origin !== "https://finance.invalid" || /^\/(api|login|f)(\/|$)/.test(u.pathname) || u.pathname.endsWith("/pdf")) return null;
  return u.pathname + u.search;
}
export function recordVisit(trail: string[], value: string): string[] {
  const here = internalLocation(value); if (!here) return [];
  const clean = trail.filter((x) => internalLocation(x) === x);
  const found = clean.lastIndexOf(here);
  return found >= 0 ? clean.slice(0, found + 1) : [...clean, here].slice(-40);
}
/** Entrada por link direto/recarregamento: voltar à área, sem sair do Finance. */
export function parentLocation(pathname: string): string {
  if (/^\/contratos\/respostas\//.test(pathname)) return "/contratos/respostas";
  if (/^\/contratos\/[^/]+\/gerar$/.test(pathname)) return pathname.replace(/\/gerar$/, "");
  if (pathname.startsWith("/contratos/")) return "/contratos";
  if (pathname.startsWith("/configuracoes/integracoes/")) return "/configuracoes/integracoes";
  if (pathname.startsWith("/configuracoes/")) return "/configuracoes";
  if (/^\/clientes\/[^/]+\//.test(pathname)) return pathname.split("/").slice(0, 3).join("/");
  const roots = ["clientes", "cobrancas", "receitas", "despesas", "relatorios", "usuarios", "servicos", "ofertas", "upsell", "renovacoes", "importacoes", "notificacoes", "pessoas", "rotina", "fechamento", "folha", "inadimplencia"];
  const root = pathname.split("/")[1];
  return roots.includes(root) && pathname !== `/${root}` ? `/${root}` : "/dashboard";
}
export function backTarget(trail: string[], here: string): string {
  const visits = recordVisit(trail, here);
  return visits.length > 1 ? visits[visits.length - 2] : parentLocation(here.split("?")[0]);
}
