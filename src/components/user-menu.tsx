"use client";
import { useTransition } from "react";
import { Button } from "@/components/ui/button";
import { clearAllPendingChats } from "@/lib/privacy/pending-chat";
import { logoutAction } from "@/lib/actions/auth";
import { LogOut, Sparkles } from "lucide-react";
import { abrirTourNovidades } from "./tour-novidades";
import { ROLE_LABEL, type Role } from "@/lib/permissions";

export function UserMenu({
  user,
  compact = false,
}: {
  user: { name: string; email: string; role: string };
  /** Sidebar recolhida (80px): só avatar + botão sair, empilhados. */
  compact?: boolean;
}) {
  const [pending, start] = useTransition();
  const initials = user.name
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();

  if (compact) {
    // Na BARRA SUPERIOR (40px de altura): avatar e sair lado a lado. O
    // empilhado antigo era da sidebar recolhida, que não existe mais — na
    // barra ele cortava o avatar e jogava o sair para fora da linha.
    return (
      <div className="flex items-center gap-1.5">
        <div
          title={`${user.name} · ${user.email}`}
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-brand-subtle text-caption font-semibold text-accent-foreground"
        >
          {initials || "U"}
        </div>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0 max-md:min-h-0 max-md:min-w-0"
          title="Ver novidades"
          aria-label="Ver novidades"
          onClick={abrirTourNovidades}
        >
          <Sparkles className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0 max-md:min-h-0 max-md:min-w-0"
          title="Sair"
          aria-label="Sair"
          disabled={pending}
          onClick={() => { clearAllPendingChats(); start(() => logoutAction()); }}
        >
          <LogOut className="h-4 w-4" />
        </Button>
      </div>
    );
  }

  return (
    <div className="flex items-center gap-3 px-3 py-3 border-t bg-card/40">
      <div className="h-9 w-9 rounded-full bg-primary text-primary-foreground flex items-center justify-center text-xs font-bold">
        {initials || "U"}
      </div>
      <div className="flex-1 min-w-0">
        <p className="text-sm font-medium truncate">{user.name}</p>
        <p className="text-[11px] text-muted-foreground truncate">
          {ROLE_LABEL[user.role as Role] ?? "Usuário"} · {user.email}
        </p>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="icon"
        title="Sair"
        disabled={pending}
        onClick={() => { clearAllPendingChats(); start(() => logoutAction()); }}
      >
        <LogOut className="h-4 w-4" />
      </Button>
    </div>
  );
}
