import Link from "next/link";
import { Button } from "@/components/ui/button";

/**
 * Navegação da área de Contratos (26/10/2026): três áreas explícitas — Respostas do formulário, Contratos e
 * Modelos de contrato — e "Novo modelo" para quem pode editar contratos (`contratos.editar`). A jornada
 * continua começando pelas respostas; modelos deixam de ficar escondidos atrás de "configuração".
 */
export type ContractsArea = "respostas" | "contratos" | "modelos";

const AREAS: { key: ContractsArea; label: string; href: string }[] = [
  { key: "respostas", label: "Respostas do formulário", href: "/contratos/respostas" },
  { key: "contratos", label: "Contratos", href: "/contratos" },
  { key: "modelos", label: "Modelos de contrato", href: "/contratos/modelos" },
];

export function ContractsNav({ current, canEditTemplates }: { current: ContractsArea; canEditTemplates: boolean }) {
  return (
    <nav aria-label="Áreas de contratos" className="flex flex-wrap items-center gap-2" data-testid="contratos-nav">
      {AREAS.map((a) => (
        <Button key={a.key} size="sm" variant={a.key === current ? "default" : "outline"} asChild>
          <Link href={a.href} aria-current={a.key === current ? "page" : undefined}>{a.label}</Link>
        </Button>
      ))}
      {canEditTemplates && current !== "modelos" && (
        <Button size="sm" variant="ghost" asChild>
          <Link href="/contratos/modelos?novo=1">+ Novo modelo</Link>
        </Button>
      )}
    </nav>
  );
}
