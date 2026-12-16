import { Card, CardContent } from "@/components/ui/card";

/**
 * Skeleton genérico exibido pelos loading.tsx enquanto as páginas dinâmicas
 * consultam o banco — melhora muito a percepção de velocidade na navegação.
 * Refino dez/2026: brilho suave (.skeleton) no lugar do pulso, nas mesmas
 * medidas do PageHeader e do MetricCard para o conteúdo não "pular".
 */
export function PageSkeleton({
  cards = 4,
  rows = 6,
}: {
  cards?: number;
  rows?: number;
}) {
  return (
    <div aria-busy="true" aria-label="Carregando">
      <div className="mb-5 space-y-2 md:mb-6">
        <div className="skeleton h-7 w-56 sm:h-8" />
        <div className="skeleton h-4 w-96 max-w-full opacity-70" />
      </div>

      {cards > 0 && (
        <div className="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {Array.from({ length: cards }).map((_, i) => (
            <Card key={`skeleton-card-${i}`}>
              <CardContent className="space-y-3 p-4 md:p-5">
                <div className="skeleton h-3.5 w-24" />
                <div className="skeleton h-7 w-36" />
                <div className="skeleton h-3 w-20 opacity-70" />
              </CardContent>
            </Card>
          ))}
        </div>
      )}

      <Card className="overflow-hidden">
        <div className="h-10 border-b border-border bg-surface-soft" />
        <CardContent className="space-y-0 p-0 md:p-0">
          {Array.from({ length: rows }).map((_, i) => (
            <div key={`skeleton-row-${i}`} className="flex items-center gap-4 border-b border-border-soft px-4 py-3 last:border-0">
              <div className="skeleton h-4 flex-1" />
              <div className="skeleton h-4 w-24" />
              <div className="skeleton h-4 w-16" />
            </div>
          ))}
        </CardContent>
      </Card>
    </div>
  );
}
