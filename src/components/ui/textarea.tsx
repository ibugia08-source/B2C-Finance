import * as React from "react";
import { cn } from "@/lib/utils";

export interface TextareaProps extends React.TextareaHTMLAttributes<HTMLTextAreaElement> {}

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(({ className, ...props }, ref) => {
  return (
    <textarea
      className={cn(
        // text-base (16px) no mobile evita o zoom automático do iOS ao focar; sm:text-sm mantém o visual do desktop
        // rounded-lg + hover/erro em linha com Input/Select (mesma família visual)
        "flex min-h-[80px] w-full rounded-input px-3 py-2 text-base md:text-body border border-input bg-surface text-foreground shadow-[0_1px_2px_hsl(215_40%_20%/0.04)] ring-offset-background transition-[border-color,box-shadow] duration-fast hover:border-muted-foreground/60 focus-visible:outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/25 focus-visible:ring-offset-0 disabled:cursor-not-allowed disabled:bg-muted disabled:opacity-60 aria-[invalid=true]:border-destructive aria-[invalid=true]:ring-destructive/25 placeholder:text-muted-foreground",
        className
      )}
      ref={ref}
      {...props}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
