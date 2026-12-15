"use client";
import * as React from "react";
import * as Dialog from "@radix-ui/react-dialog";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useTransition } from "react";
import { X, LogOut, Sparkles } from "lucide-react";
import { abrirTourNovidades } from "./tour-novidades";
import { cn } from "@/lib/utils";
import { visibleAreas, type UserLike } from "./nav-items";
import { BrandLogo } from "./brand";
import { ThemeToggle } from "./theme-toggle";
import { logoutAction } from "@/lib/actions/auth";
import { ROLE_LABEL, type Role } from "@/lib/permissions";

/**
 * Gaveta "Mais" do mobile: dá acesso a TODAS as seções (inclusive as que não cabem
 * na barra inferior), além de perfil, troca de tema e logout — antes só disponíveis
 * na sidebar do desktop.
 */
export function MobileMenu({
  user,
  trigger,
}: {
  user: UserLike;
  trigger: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const [pending, start] = useTransition();
  const path = usePathname();
  const areas = visibleAreas(user);

  // Fecha a gaveta automaticamente ao trocar de rota.
  React.useEffect(() => {
    setOpen(false);
  }, [path]);

  const initials = (user?.name ?? "")
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  return (
    <Dialog.Root open={open} onOpenChange={setOpen}>
      <Dialog.Trigger asChild>{trigger}</Dialog.Trigger>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-50 flex w-[86%] max-w-sm flex-col border-l bg-background shadow-2xl duration-300 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right"
          style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
        >
          {/* Cabeçalho */}
          <div className="flex items-center justify-between gap-3 border-b px-4 py-3.5">
            {/* No menu mobile o manual pede a logo COMPLETA (160 × 40).
                O título do diálogo continua existindo para o leitor de
                tela — a imagem sozinha não nomeia o painel. */}
            <div className="flex min-w-0 flex-col gap-1">
              <BrandLogo height={30} />
              <Dialog.Title className="sr-only">B2C Finance</Dialog.Title>
              <Dialog.Description className="text-[10px] uppercase tracking-[0.18em] text-muted-foreground">
                Menu
              </Dialog.Description>
            </div>
            <Dialog.Close className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground">
              <X className="h-5 w-5" />
              <span className="sr-only">Fechar menu</span>
            </Dialog.Close>
          </div>

          {/* Navegação (rolável) — agrupada por ÁREA, como a sidebar */}
          <nav className="flex-1 overflow-y-auto px-2 py-3 space-y-4">
            {areas.map((area) => {
              const Icon = area.icon;
              const titulo = (
                <>
                  <Icon className="h-3.5 w-3.5" />
                  {area.label}
                </>
              );
              const temAtiva = area.pages.some(
                (p) => path === p.href || path?.startsWith(p.href + "/")
              );
              // Grupo recolhido (ex.: "Avançado"): fechado por padrão, abre
              // sozinho quando a página atual está nele.
              const Wrapper = area.collapsed ? "details" : "div";
              return (
                <Wrapper
                  key={area.key}
                  {...(area.collapsed ? { open: temAtiva || undefined } : {})}
                >
                  {area.collapsed ? (
                    <summary className="flex cursor-pointer items-center gap-2 px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground/80">
                      {titulo}
                    </summary>
                  ) : (
                    <p className="flex items-center gap-2 px-3 pb-1 text-[10px] font-semibold uppercase tracking-[0.16em] text-muted-foreground/80">
                      {titulo}
                    </p>
                  )}
                  <div className="space-y-0.5">
                    {area.pages.map((p) => {
                      const active = path === p.href || path?.startsWith(p.href + "/");
                      return (
                        <Link
                          key={p.href}
                          href={p.href}
                          onClick={() => setOpen(false)}
                          className={cn(
                            "flex items-center rounded-lg px-3 min-h-[44px] text-[15px] font-medium transition-colors",
                            active
                              ? "bg-primary text-primary-foreground shadow-sm shadow-primary/20"
                              : "text-foreground/90 hover:bg-accent hover:text-accent-foreground"
                          )}
                        >
                          {p.label}
                        </Link>
                      );
                    })}
                  </div>
                </Wrapper>
              );
            })}
          </nav>

          {/* Rodapé: novidades + tema + perfil + sair */}
          <div className="border-t">
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                // Espera a gaveta fechar para o tour medir a tela sem ela.
                window.setTimeout(abrirTourNovidades, 250);
              }}
              className="flex w-full items-center gap-2 px-4 min-h-[44px] text-[15px] font-medium text-foreground/90 hover:bg-accent hover:text-accent-foreground"
            >
              <Sparkles className="h-4 w-4 text-primary" aria-hidden />
              Ver novidades
            </button>
            <div className="flex items-center justify-between border-t px-4 py-3">
              <span className="text-[11px] uppercase tracking-[0.14em] text-muted-foreground">
                Tema
              </span>
              <ThemeToggle />
            </div>
            {user && (
              <div className="flex items-center gap-3 border-t px-4 py-3 bg-card/40">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-primary text-primary-foreground text-xs font-bold">
                  {initials || "U"}
                </div>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{user.name}</p>
                  <p className="truncate text-[11px] text-muted-foreground">
                    {ROLE_LABEL[user.role as Role] ?? "Usuário"} · {user.email}
                  </p>
                </div>
                <button
                  type="button"
                  title="Sair"
                  aria-label="Sair"
                  disabled={pending}
                  onClick={() => start(() => logoutAction())}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-50"
                >
                  <LogOut className="h-5 w-5" />
                </button>
              </div>
            )}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
