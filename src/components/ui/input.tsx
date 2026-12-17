import * as React from "react";
import { cn } from "@/lib/utils";

export interface InputProps extends React.InputHTMLAttributes<HTMLInputElement> {}

const Input = React.forwardRef<HTMLInputElement, InputProps>(({ className, type, ...props }, ref) => {
  return (
    <input
      type={type}
      className={cn(
        // text-base (16px) no mobile evita zoom automático iOS; sm:text-sm para desktop.
        // Refino dez/2026: 36px (alvo mínimo de 40px no celular), raio de controle
        // (8px), foco = borda de marca + halo suave (visível nos dois temas).
        // py-1 (não py-3): padding vertical fixo cortava o texto em inputs
        // menores (h-8/h-9 dos filtros) — a altura centraliza o conteúdo.
        "flex h-9 w-full rounded-input px-3 py-1 text-base max-md:min-h-touch-sm md:text-body border border-input bg-surface text-foreground shadow-[0_1px_2px_hsl(215_40%_20%/0.04)] ring-offset-background transition-[border-color,box-shadow] duration-fast hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/25 file:border-0 file:bg-transparent file:text-sm file:font-medium placeholder:text-muted-foreground",
        className
      )}
      ref={ref}
      {...props}
    />
  );
});
Input.displayName = "Input";

export { Input };
