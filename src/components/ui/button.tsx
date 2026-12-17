import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "@/lib/utils";

/**
 * BOTÃO — refino dez/2026.
 *
 * Geometria de sistema: raio de controle (8px, o mesmo de campo e select),
 * peso 500, alturas 36px (default) · 32px (sm) · 40px (lg), com alvo mínimo de
 * 40px no celular. Uma ação primária por grupo (default); o resto é `outline`
 * (secundária) ou `ghost` (terciária). Foco: anel de marca de 2px com
 * respiro, visível em claro e escuro.
 */
const buttonVariants = cva(
  "inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-input text-body font-medium ring-offset-background transition-[background-color,border-color,color,box-shadow,transform] duration-fast ease-standard focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 active:translate-y-px [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground shadow-[0_1px_2px_hsl(var(--brand-active)/0.25)] hover:bg-brand-hover active:bg-primary-active",
        destructive:
          "bg-destructive text-destructive-foreground shadow-sm hover:bg-destructive/90",
        outline:
          "border border-border bg-surface text-foreground shadow-[0_1px_2px_hsl(215_40%_20%/0.04)] hover:border-input/60 hover:bg-surface-soft",
        secondary:
          "bg-muted text-secondary-foreground hover:bg-surface-strong",
        ghost: "text-muted-foreground hover:bg-accent hover:text-foreground",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        // Altura única por tamanho (quem passa h-* sobrescreve sem brigar com
        // variante responsiva). No celular, alvo de toque mínimo de 40px.
        default: "h-9 px-3.5 max-md:min-h-touch-sm",
        sm: "h-8 px-2.5 text-dense max-md:min-h-touch-sm",
        lg: "h-10 px-5 text-emphasis max-md:min-h-touch",
        icon: "h-9 w-9 max-md:min-h-touch-sm max-md:min-w-touch-sm",
      },
    },
    defaultVariants: { variant: "default", size: "default" },
  }
);

export interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot : "button";
    return <Comp className={cn(buttonVariants({ variant, size, className }))} ref={ref} {...props} />;
  }
);
Button.displayName = "Button";

export { Button, buttonVariants };
