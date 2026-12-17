import * as React from "react";
import { cn } from "@/lib/utils";

/**
 * TABELA — refino dez/2026: cabeçalho discreto (12px, peso 500, sem caixa
 * alta gritada), linhas de ~44px (py-3), hover suave, dígitos tabulares em toda
 * célula (globals.css) e divisórias leves. Colunas de valor usam
 * `text-right` no TableHead/TableCell — o alinhamento tabular faz o resto.
 */
const Table = React.forwardRef<
  HTMLTableElement,
  React.HTMLAttributes<HTMLTableElement> & { containerClassName?: string }
>(({ className, containerClassName, ...props }, ref) => (
  // O wrapper é o ÚNICO scroll container da tabela — cabeçalhos sticky só
  // funcionam se a rolagem vertical acontecer aqui (não num div externo).
  // containerClassName permite limitar a altura (ex.: max-h) por página.
  <div className={cn("relative w-full overflow-auto overscroll-x-contain", containerClassName)}>
    <table ref={ref} className={cn("w-full caption-bottom text-body", className)} {...props} />
  </div>
));
Table.displayName = "Table";

const TableHeader = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <thead ref={ref} className={cn("[&_tr]:border-b [&_tr]:border-border [&_tr:hover]:bg-transparent", className)} {...props} />
  )
);
TableHeader.displayName = "TableHeader";

const TableBody = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => (
    <tbody ref={ref} className={cn("[&_tr:last-child]:border-0", className)} {...props} />
  )
);
TableBody.displayName = "TableBody";

const TableRow = React.forwardRef<HTMLTableRowElement, React.HTMLAttributes<HTMLTableRowElement>>(
  ({ className, ...props }, ref) => (
    <tr
      ref={ref}
      className={cn(
        "border-b border-border-soft transition-colors duration-fast hover:bg-surface-soft data-[state=selected]:bg-brand-subtle",
        className
      )}
      {...props}
    />
  )
);
TableRow.displayName = "TableRow";

const TableHead = React.forwardRef<HTMLTableCellElement, React.ThHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <th
      ref={ref}
      className={cn(
        "h-10 whitespace-nowrap bg-surface-soft px-4 text-left align-middle text-caption font-medium text-muted-foreground",
        className
      )}
      {...props}
    />
  )
);
TableHead.displayName = "TableHead";

const TableCell = React.forwardRef<HTMLTableCellElement, React.TdHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <td ref={ref} className={cn("px-4 py-3 align-middle", className)} {...props} />
  )
);
TableCell.displayName = "TableCell";

export { Table, TableHeader, TableBody, TableRow, TableHead, TableCell };
