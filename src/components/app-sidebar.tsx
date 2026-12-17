"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useTransition } from "react";
import { ChevronRight, LogOut, Search, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { BrandLogo } from "./brand";
import { ThemeToggle } from "./theme-toggle";
import { Kbd, openPalette } from "./command-palette";
import { abrirTourNovidades } from "./tour-novidades";
import { visibleAreas, areaOfPath, type UserLike, type VisibleArea } from "./nav-items";
import { logoutAction } from "@/lib/actions/auth";
import { clearAllPendingChats } from "@/lib/privacy/pending-chat";
import { ROLE_LABEL, type Role } from "@/lib/permissions";

/**
 * SIDEBAR DO DESKTOP (lg+) — refino visual dez/2026.
 *
 * Substitui a faixa horizontal de espaços, que estourava em 1440px (o
 * "Avançado" saía cortado). Mesma fonte de dados (nav-items.ts): mesmos
 * itens, permissões, módulos ocultos e a mesma ordem. Âncoras do tour
 * preservadas: `menu` (a lista), `area-<chave>` (cada espaço) e `sistema`.
 *
 * Item ativo discreto: fundo de marca suave + barra de marca à esquerda e
 * ícone na cor da marca. Espaços com várias páginas mostram as páginas
 * logo abaixo quando ativos (preservando ?mes=, como a antiga subnav).
 * "Avançado" continua recolhido e abre sozinho quando a página atual está
 * nele.
 */
export function AppSidebar({ user }: { user: UserLike }) {
  const pathname = usePathname() ?? "";
  const sp = useSearchParams();
  const mes = sp.get("mes");
  const withMes = (href: string) => (mes ? `${href}?mes=${mes}` : href);

  const areas = visibleAreas(user);
  const active = areaOfPath(areas, pathname);
  const workspaces = areas.filter((a) => a.key !== "sistema");
  const sistema = areas.find((a) => a.key === "sistema");

  return (
    <aside
      aria-label="Navegação principal"
      className="fixed inset-y-0 left-0 z-40 hidden w-sidebar flex-col border-r border-border bg-surface print:hidden lg:flex"
    >
      {/* Marca */}
      <div className="flex h-16 shrink-0 items-center px-5">
        <Link
          href="/dashboard"
          aria-label="B2C Finance — ir para o Início"
          className="flex items-center rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        >
          <BrandLogo height={28} loading="eager" />
        </Link>
      </div>

      {/* Busca (⌘K) */}
      <div className="px-3 pb-3">
        <button
          type="button"
          onClick={() => openPalette("search")}
          aria-label="Buscar (⌘K)"
          title="Buscar (⌘K)"
          className="flex h-9 w-full items-center gap-2 rounded-input border border-border bg-surface-soft px-2.5 text-body text-muted-foreground transition-colors duration-fast hover:border-input/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Search className="h-4 w-4 shrink-0" aria-hidden />
          <span className="flex-1 text-left">Buscar…</span>
          <Kbd>⌘K</Kbd>
        </button>
      </div>

      {/* Espaços de trabalho */}
      <nav
        data-tour="menu"
        aria-label="Espaços de trabalho"
        className="flex-1 space-y-0.5 overflow-y-auto overscroll-contain px-3 pb-4"
      >
        {workspaces.map((area) => (
          <SidebarArea
            key={area.key}
            area={area}
            ativa={active?.key === area.key}
            pathname={pathname}
            withMes={withMes}
          />
        ))}

        {sistema && (
          <div className="mt-3 border-t border-border-soft pt-3">
            <SidebarArea
              area={sistema}
              ativa={active?.key === "sistema"}
              pathname={pathname}
              withMes={withMes}
              tour="sistema"
            />
          </div>
        )}
      </nav>

      {user && <SidebarFooter user={user} />}
    </aside>
  );
}

const itemBase =
  "group relative flex h-9 w-full items-center gap-2.5 rounded-input px-2.5 text-body font-medium transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";
const itemInativo = "text-muted-foreground hover:bg-accent hover:text-foreground";
const itemAtivo =
  "bg-brand-subtle text-foreground before:absolute before:inset-y-2 before:-left-3 before:w-[3px] before:rounded-r-full before:bg-brand";

function SidebarArea({
  area,
  ativa,
  pathname,
  withMes,
  tour,
}: {
  area: VisibleArea;
  ativa: boolean;
  pathname: string;
  withMes: (href: string) => string;
  tour?: string;
}) {
  const Icon = area.icon;
  const icone = (
    <Icon
      className={cn(
        "h-4 w-4 shrink-0 transition-colors",
        ativa ? "text-brand" : "text-faint group-hover:text-muted-foreground"
      )}
      aria-hidden
    />
  );

  const paginas = area.pages.length > 1 && (
    <ul className="mb-1 ml-[19px] mt-0.5 space-y-0.5 border-l border-border pl-2.5">
      {area.pages.map((p) => {
        const pageActive = pathname === p.href || pathname.startsWith(p.href + "/");
        return (
          <li key={p.href}>
            <Link
              href={withMes(p.href)}
              aria-current={pageActive ? "page" : undefined}
              className={cn(
                "flex min-h-8 items-center rounded-cell px-2 py-1.5 text-dense transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                pageActive
                  ? "font-medium text-accent-foreground"
                  : "text-muted-foreground hover:bg-accent hover:text-foreground"
              )}
            >
              {p.label}
            </Link>
          </li>
        );
      })}
    </ul>
  );

  // Grupo recolhido ("Avançado"): fechado por padrão, aberto quando a
  // página atual está nele.
  if (area.collapsed) {
    return (
      <details className="group/det" open={ativa || undefined}>
        <summary
          data-tour={tour ?? `area-${area.key}`}
          className={cn(itemBase, ativa ? itemAtivo : itemInativo, "cursor-pointer list-none [&::-webkit-details-marker]:hidden")}
        >
          {icone}
          <span className="flex-1 truncate">{area.label}</span>
          <ChevronRight
            className="h-3.5 w-3.5 shrink-0 text-faint transition-transform duration-fast group-open/det:rotate-90"
            aria-hidden
          />
        </summary>
        {paginas}
      </details>
    );
  }

  return (
    <div>
      <Link
        href={area.href}
        data-tour={tour ?? `area-${area.key}`}
        aria-current={ativa && area.pages.length === 1 ? "page" : undefined}
        className={cn(itemBase, ativa ? itemAtivo : itemInativo)}
      >
        {icone}
        <span className="flex-1 truncate">{area.label}</span>
      </Link>
      {ativa && paginas}
    </div>
  );
}

function SidebarFooter({ user }: { user: NonNullable<UserLike> }) {
  const [pending, start] = useTransition();
  const initials =
    user.name
      .split(/\s+/)
      .map((p) => p[0])
      .join("")
      .slice(0, 2)
      .toUpperCase() || "U";

  return (
    <div className="shrink-0 space-y-2 border-t border-border p-3">
      <div className="flex items-center justify-between gap-2 px-1">
        <span className="text-caption text-muted-foreground">Tema</span>
        <ThemeToggle />
      </div>
      <div className="flex items-center gap-2.5 rounded-input px-1 py-1">
        <div
          aria-hidden
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-subtle text-caption font-semibold text-accent-foreground"
        >
          {initials}
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate text-dense font-medium text-foreground" title={user.email}>
            {user.name}
          </p>
          <p className="truncate text-caption text-muted-foreground">
            {ROLE_LABEL[user.role as Role] ?? "Usuário"}
          </p>
        </div>
        <button
          type="button"
          title="Ver novidades"
          aria-label="Ver novidades"
          onClick={abrirTourNovidades}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-input text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Sparkles className="h-4 w-4" aria-hidden />
        </button>
        <button
          type="button"
          title="Sair"
          aria-label="Sair"
          disabled={pending}
          onClick={() => { clearAllPendingChats(); start(() => logoutAction()); }}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-input text-muted-foreground transition-colors hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
        >
          <LogOut className="h-4 w-4" aria-hidden />
        </button>
      </div>
    </div>
  );
}
