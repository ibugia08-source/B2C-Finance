"use client";
import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { Bell, ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { MonthNav } from "./month-nav";
import { ScopeSelector } from "./scope-selector";
import { visibleAreas, areaOfPath, type UserLike } from "./nav-items";
import { mesAtual, parseMes, rotaTemMes } from "@/lib/month-param";
import type { ScopeOptions } from "@/lib/services/org-scope";

/**
 * BARRA GLOBAL (F1.14 · ref. 02 §2).
 *
 * "Barra superior global: MonthNav + seletor de escopo (Todas |
 * EntidadeLegal | Agência) + Busca global + atalho da paleta."
 *
 * Três faixas:
 *  1. (desktop) contexto da página: espaço › página · escopo · mês ·
 *     notificações. Marca, espaços, busca, tema e usuário moram na
 *     sidebar lateral desde o refino de dez/2026 (AppSidebar).
 *  2. subnav do espaço ativo, preservando ?mes= — trocar de visão não é
 *     trocar de mês
 *  3. barra de CONTEXTO (MonthNav + escopo), só nas telas por
 *     competência. O MonthNav saiu das seis páginas que o desenhavam por
 *     conta própria: ele mudava de lugar conforme a tela, e agora fica
 *     sempre no mesmo canto.
 */
export function SiteHeader({
  user,
  scopeOptions,
  naoLidas = 0,
}: {
  user: UserLike;
  scopeOptions: ScopeOptions;
  naoLidas?: number;
}) {
  const pathname = usePathname() ?? "";
  const sp = useSearchParams();
  const mes = sp.get("mes");

  const areas = visibleAreas(user);
  const active = areaOfPath(areas, pathname);

  const withMes = (href: string) => (mes ? `${href}?mes=${mes}` : href);
  const comMes = rotaTemMes(pathname);
  const mesSel = parseMes(mes) ?? mesAtual();

  const pageAtual = active?.pages.find(
    (p) => pathname === p.href || pathname.startsWith(p.href + "/")
  );

  const sino = (
    <Link
      href="/notificacoes"
      title="Notificações"
      aria-label={
        naoLidas > 0
          ? `Notificações — ${naoLidas} não ${naoLidas === 1 ? "lida" : "lidas"}`
          : "Notificações"
      }
      className={cn(
        "relative flex h-9 w-9 items-center justify-center rounded-input transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
        pathname.startsWith("/notificacoes")
          ? "bg-brand-subtle text-accent-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground"
      )}
    >
      <Bell className="h-[18px] w-[18px]" aria-hidden />
      {naoLidas > 0 && (
        <span
          aria-hidden
          className="absolute right-1 top-1 flex h-4 min-w-4 items-center justify-center rounded-pill bg-destructive px-1 text-[10px] font-semibold leading-none text-destructive-foreground ring-2 ring-surface"
        >
          {naoLidas > 9 ? "9+" : naoLidas}
        </span>
      )}
    </Link>
  );

  return (
    <>
      {/* Faixa 1 — desktop (lg+). Refino dez/2026: os espaços de trabalho
          foram para a sidebar lateral (AppSidebar). Aqui fica a barra de
          CONTEXTO da página: onde estou (espaço › página) à esquerda; mês,
          escopo e notificações à direita — sempre no mesmo canto. */}
      <div className="hidden lg:block">
        <div className="mx-auto flex h-14 w-full max-w-content items-center gap-4 px-6">
          <nav aria-label="Você está em" className="flex min-w-0 flex-1 items-center gap-1.5 text-dense">
            {active ? (
              <>
                <Link
                  href={withMes(active.href)}
                  className="truncate font-medium text-muted-foreground transition-colors hover:text-foreground"
                >
                  {active.label}
                </Link>
                {pageAtual && pageAtual.label !== active.label && (
                  <>
                    <ChevronRight className="h-3.5 w-3.5 shrink-0 text-faint" aria-hidden />
                    <span className="truncate font-medium text-foreground" aria-current="page">
                      {pageAtual.label}
                    </span>
                  </>
                )}
              </>
            ) : null}
          </nav>
          <div className="flex shrink-0 items-center gap-2">
            {comMes && (
              <>
                <ScopeSelector options={scopeOptions} />
                <MonthNav month={mesSel.month} year={mesSel.year} />
                <span className="mx-1 h-5 w-px bg-border" aria-hidden />
              </>
            )}
            {sino}
          </div>
        </div>
      </div>

      {/* Faixa 2 — subnav do espaço ativo */}
      {active && active.pages.length > 1 && (
        <div
          className="overflow-x-auto lg:hidden"
          style={{
            WebkitMaskImage:
              "linear-gradient(to right, black calc(100% - 28px), transparent)",
            maskImage: "linear-gradient(to right, black calc(100% - 28px), transparent)",
          }}
        >
          <nav
            className="mx-auto flex w-full max-w-content items-stretch gap-1 px-3"
            aria-label={`Páginas de ${active.label}`}
          >
            {active.pages.map((p) => {
              const pageActive = pathname === p.href || pathname.startsWith(p.href + "/");
              return (
                <Link
                  key={p.href}
                  href={withMes(p.href)}
                  className={cn(
                    "whitespace-nowrap border-b-2 px-3 pb-2 pt-2 text-dense font-medium transition-colors duration-fast focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    pageActive
                      ? "border-primary text-foreground"
                      : "border-transparent text-muted-foreground hover:border-border hover:text-foreground"
                  )}
                >
                  {p.label}
                </Link>
              );
            })}
          </nav>
        </div>
      )}

      {/* Faixa 3 — contexto: mês e escopo (só nas telas por competência) */}
      {comMes && (
        <div className="border-t border-border-soft bg-surface-soft/60 lg:hidden">
          <div className="mx-auto flex w-full max-w-content flex-wrap items-center justify-end gap-2 px-3 py-2">
            <ScopeSelector options={scopeOptions} />
            <MonthNav month={mesSel.month} year={mesSel.year} />
          </div>
        </div>
      )}
    </>
  );
}
