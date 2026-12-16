"use client";
import * as React from "react";
import { cn } from "@/lib/utils";

export interface SelectProps extends React.SelectHTMLAttributes<HTMLSelectElement> {}

const Select = React.forwardRef<HTMLSelectElement, SelectProps>(({ className, children, ...props }, ref) => {
  return (
    <select
      ref={ref}
      className={cn(
        // text-base (16px) no mobile evita zoom iOS; sm:text-sm para desktop.
        // Refino dez/2026: mesma família visual do Input (altura, raio, foco).
        // NÃO usar `flex`: em <select> nativo com w-auto o flex colapsa a
        // largura e o valor selecionado some. inline-block é o correto.
        // SEM padding vertical (py-0): o navegador centraliza o texto pela
        // altura — py fixo cortava o texto em selects menores (h-7/h-8/h-9).
        "inline-block h-9 w-full rounded-input px-3 py-0 text-base leading-normal max-md:min-h-touch-sm md:text-body cursor-pointer border border-input bg-surface text-foreground shadow-[0_1px_2px_hsl(215_40%_20%/0.04)] ring-offset-background transition-[border-color,box-shadow] duration-fast hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/25",
        className
      )}
      {...props}
    >
      {children}
    </select>
  );
});
Select.displayName = "Select";

export { Select };
