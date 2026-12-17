import { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * CABEÇALHO DE PÁGINA — refino dez/2026.
 *
 * Título + descrição à esquerda; ações à direita, alinhadas pelo topo e
 * quebrando para a ESQUERDA da coluna de ações (nunca espalhadas sob o
 * título). Convenção: uma ação primária (Button default, sempre a última)
 * e as demais `outline`/`ghost`. No celular tudo empilha e as ações ocupam
 * a largura, em linhas organizadas.
 */
export function PageHeader({
  title,
  description,
  actions,
  className,
}: {
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "mb-5 flex flex-col gap-3 md:mb-6 md:flex-row md:items-start md:justify-between md:gap-6",
        className
      )}
    >
      <div className="min-w-0 space-y-1">
        <h1 className="t-page text-foreground">{title}</h1>
        {description && (
          <p className="max-w-3xl text-body text-muted-foreground">{description}</p>
        )}
      </div>
      {actions && (
        <div className="page-header-actions flex min-w-0 flex-wrap items-center gap-2 md:max-w-[62%] md:shrink-0 md:justify-end md:pt-0.5 md:[&>div]:justify-end">
          {actions}
        </div>
      )}
    </div>
  );
}
