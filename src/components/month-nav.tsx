"use client";
import { useRouter, usePathname, useSearchParams } from "next/navigation";
import { MONTHS_PT } from "@/lib/format";
import { mesCivilAtual } from "@/lib/civil-date";
import { ChevronLeft, ChevronRight, CalendarDays } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Select } from "@/components/ui/select";

/**
 * Navegação MENSAL padrão do sistema (experiência de planilha):
 * ◀  [Mês ▾] [Ano ▾]  ▶ · atualiza ?mes=YYYY-MM preservando os demais filtros.
 * É o MESMO controle em todas as telas por competência (Gestão do Mês,
 * Clientes, Despesas, Folha, Receitas) — trocar de mês é trocar de "aba".
 */

export function MonthNav({ month, year }: { month: number; year: number }) {
  const router = useRouter();
  const pathname = usePathname();
  const sp = useSearchParams();

  function go(m: number, y: number) {
    // normaliza transbordo (mês 0 → dezembro do ano anterior etc.)
    const d = new Date(y, m - 1, 1);
    const params = new URLSearchParams(sp.toString());
    params.set(
      "mes",
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`
    );
    router.push(`${pathname}?${params.toString()}`);
  }

  // Ano do calendário da Bahia (igual no servidor UTC e no navegador) — com
  // `new Date()` local, a virada do ano entre 21h e 24h divergia na hidratação.
  const atual = mesCivilAtual();
  const anoAtual = atual.year;
  const years: number[] = [];
  for (let y = anoAtual - 3; y <= anoAtual + 1; y++) years.push(y);
  if (!years.includes(year)) years.unshift(year);

  return (
    <div className="inline-flex items-center gap-1.5">
      <Button
        variant="outline"
        size="icon"
        className="h-9 w-9"
        aria-label="Mês anterior"
        onClick={() => go(month - 1, year)}
      >
        <ChevronLeft className="h-4 w-4" />
      </Button>

      <div className="flex h-9 items-center gap-1 rounded-input border border-border bg-surface pl-2.5 pr-1 shadow-[0_1px_2px_hsl(215_40%_20%/0.04)]">
        <CalendarDays className="h-4 w-4 shrink-0 text-muted-foreground" />
        <Select
          aria-label="Mês"
          className="h-7 w-[112px] rounded-md border-0 bg-transparent px-1 text-body font-medium text-foreground shadow-none max-md:min-h-0 hover:border-0 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-0"
          value={String(month)}
          onChange={(e) => go(parseInt(e.target.value, 10), year)}
        >
          {MONTHS_PT.map((m, i) => (
            <option key={m} value={i + 1}>
              {m}
            </option>
          ))}
        </Select>
        <span className="text-muted-foreground">/</span>
        <Select
          aria-label="Ano"
          className="h-7 w-[72px] rounded-md border-0 bg-transparent px-1 text-body font-medium text-foreground shadow-none max-md:min-h-0 hover:border-0 focus-visible:ring-2 focus-visible:ring-ring/40 focus-visible:ring-offset-0"
          value={String(year)}
          onChange={(e) => go(month, parseInt(e.target.value, 10))}
        >
          {years.map((y) => (
            <option key={y} value={y}>
              {y}
            </option>
          ))}
        </Select>
      </div>

      <Button
        variant="outline"
        size="icon"
        className="h-9 w-9"
        aria-label="Próximo mês"
        onClick={() => go(month + 1, year)}
      >
        <ChevronRight className="h-4 w-4" />
      </Button>

      {(month !== atual.month || year !== atual.year) && (
        <Button
          variant="ghost"
          size="sm"
          className="h-9"
          onClick={() => go(atual.month, atual.year)}
        >
          Mês atual
        </Button>
      )}
    </div>
  );
}
