"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Menu } from "lucide-react";
import { cn } from "@/lib/utils";
import { visibleAreas, areaOfPath, type UserLike } from "./nav-items";
import { MobileMenu } from "./mobile-menu";

export function MobileNav({ user }: { user: UserLike }) {
  const path = usePathname() ?? "";
  // Barra inferior: as ÁREAS principais (Início · Mês · Clientes · Pagar)
  // + "Mais" — tudo respeitando as permissões do usuário.
  const areas = visibleAreas(user);
  const primary = areas.filter((a) => a.primary);
  const active = areaOfPath(areas, path);

  const itemClasses = (isActive: boolean) =>
    cn(
      "group flex flex-1 flex-col items-center justify-center gap-1 min-h-[54px] rounded-input text-[11px] font-medium leading-none transition-colors",
      "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
      isActive ? "text-accent-foreground" : "text-muted-foreground hover:text-foreground"
    );

  return (
    <nav
      data-tour="menu-mobile"
      className="md:hidden fixed bottom-0 inset-x-0 z-40 flex items-stretch justify-around border-t border-border bg-surface/95 px-1.5 pt-1 backdrop-blur supports-[backdrop-filter]:bg-surface/85"
      style={{ paddingBottom: "max(0.25rem, env(safe-area-inset-bottom))" }}
    >
      {primary.map((area) => {
        const Icon = area.icon;
        const ativa = active?.key === area.key;
        return (
          <Link
            key={area.key}
            href={area.href}
            data-tour={`mobile-${area.key}`}
            aria-current={ativa ? "page" : undefined}
            className={itemClasses(ativa)}
          >
            {/* Item ativo: pílula de marca suave atrás do ícone. */}
            <span
              className={cn(
                "flex h-7 w-12 items-center justify-center rounded-pill transition-colors",
                ativa ? "bg-brand-subtle" : "group-hover:bg-accent"
              )}
            >
              <Icon className="h-5 w-5" aria-hidden />
            </span>
            {area.short ?? area.label}
          </Link>
        );
      })}
      <MobileMenu
        user={user}
        trigger={
          <button type="button" aria-label="Mais opções" data-tour="mobile-mais" className={itemClasses(false)}>
            <span className="flex h-7 w-12 items-center justify-center rounded-pill transition-colors group-hover:bg-accent">
              <Menu className="h-5 w-5" aria-hidden />
            </span>
            Mais
          </button>
        }
      />
    </nav>
  );
}
