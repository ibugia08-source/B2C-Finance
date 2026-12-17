import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/**
 * O tailwind-merge não conhece a escala tipográfica e os raios próprios do
 * design system (tailwind.config.ts). Sem este registro, `text-caption`
 * era lido como COR e sumia quando vinha junto de `text-muted-foreground`
 * (o último vencia) — o texto caía no tamanho herdado sem ninguém notar.
 */
const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [
        {
          text: [
            "micro",
            "caption",
            "label",
            "dense",
            "body",
            "emphasis",
            "section",
            "page",
            "kpi",
            "value",
            "value-lg",
          ],
        },
      ],
      rounded: [{ rounded: ["pill", "cell", "input", "card", "modal", "panel"] }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
