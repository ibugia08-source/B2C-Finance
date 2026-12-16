"use client";
import { useEffect, useRef, useState } from "react";
import { CircleHelp } from "lucide-react";

/**
 * Ícone de ajuda discreto (?) para explicar uma métrica.
 * Desktop: abre no hover. Mobile: abre no toque/clique. Fecha ao sair/clicar fora.
 * Acessível: botão com aria-label; caixa com role="tooltip".
 */
export function MetricHelp({ title, text }: { title: string; text: string }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    function onDocClick(e: MouseEvent) {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    }
    document.addEventListener("click", onDocClick);
    return () => document.removeEventListener("click", onDocClick);
  }, [open]);

  return (
    <span
      ref={ref}
      className="relative inline-flex"
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        aria-label={`O que é ${title}`}
        className="inline-flex h-6 w-6 items-center justify-center rounded-full text-faint transition-colors duration-fast hover:bg-surface-soft hover:text-foreground focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((v) => !v);
        }}
      >
        <CircleHelp className="h-3.5 w-3.5" />
      </button>
      {open && (
        <span
          role="tooltip"
          className="absolute right-0 top-7 z-30 w-60 max-w-[calc(100vw-2rem)] rounded-card border bg-popover p-3 text-left elev-3"
          onClick={(e) => e.stopPropagation()}
        >
          <span className="block text-xs font-semibold text-foreground mb-1">{title}</span>
          <span className="block text-xs leading-relaxed text-muted-foreground">{text}</span>
        </span>
      )}
    </span>
  );
}
