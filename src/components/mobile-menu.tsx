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
import { clearAllPendingChats } from "@/lib/privacy/pending-chat";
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
        <Dialog.Overlay className="fixed inset-0 z-50 bg-navy-deep/50 backdrop-blur-[2px] data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0" />
        <Dialog.Content
          className="fixed inset-y-0 right-0 z-50 flex w-[86%] max-w-sm flex-col border-l border-border bg-surface elev-3 duration-300 data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right data-[state=open]:slide-in-from-right"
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
              <Dialog.Description className="t-overline">
                Menu
              </Dialog.Description>
            </div>
            <Dialog.Close className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-input text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
              <X className="h-5 w-5" />
              <span className="sr-only">Fechar menu</span>
            </Dialog.Close>
          </div>

          {/* Navegação (rolável) — agrupada por ÁREA, como a sidebar */}
          <nav className="flex-1 space-y-4 overflow-y-auto overscroll-contain px-3 py-3">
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
                    <summary className="t-overline flex cursor-pointer items-center gap-2 px-3 pb-1.5">
                      {titulo}
                    </summary>
                  ) : (
                    <p className="t-overline flex items-center gap-2 px-3 pb-1.5">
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
                            "relative flex min-h-[44px] items-center rounded-input px-3 text-[15px] font-medium transition-colors",
                            active
                              ? "bg-brand-subtle text-accent-foreground before:absolute before:inset-y-2.5 before:left-0 before:w-[3px] before:rounded-r-full before:bg-brand"
                              : "text-foreground hover:bg-accent"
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
              className="flex min-h-[44px] w-full items-center gap-2 px-4 text-[15px] font-medium text-foreground hover:bg-accent"
            >
              <Sparkles className="h-4 w-4 text-primary" aria-hidden />
              Ver novidades
            </button>
            <div className="flex items-center justify-between border-t px-4 py-3">
              <span className="text-dense text-muted-foreground">Tema</span>
              <ThemeToggle />
            </div>
            {user && (
              <div className="flex items-center gap-3 border-t px-4 py-3">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-subtle text-caption font-semibold text-accent-foreground">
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
                  onClick={() => { clearAllPendingChats(); start(() => logoutAction()); }}
                  className="inline-flex h-10 w-10 shrink-0 items-center justify-center rounded-input text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"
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
