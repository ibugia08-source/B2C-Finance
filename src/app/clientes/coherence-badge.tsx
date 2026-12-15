import { AlertTriangle } from "lucide-react";

/**
 * Selo de INCOERÊNCIA status × cobrança (services/coherence-alerts). Só
 * sinaliza: nada é corrigido sozinho. O detalhe aparece no título (lista) ou
 * no aviso da ficha.
 */
export type CoherenceAlert = { codigo: string; nivel: "alto" | "medio"; mensagem: string };

export function CoherenceBadge({ alerts }: { alerts?: CoherenceAlert[] | null }) {
  if (!alerts || alerts.length === 0) return null;
  const alto = alerts.some((a) => a.nivel === "alto");
  return (
    <span
      className={`ml-1.5 inline-flex items-center gap-0.5 rounded-full border px-1.5 py-0.5 text-[10px] font-medium align-middle ${
        alto ? "border-destructive/40 text-destructive" : "border-warning/50 text-foreground"
      }`}
      title={alerts.map((a) => a.mensagem).join("\n")}
      aria-label={`Incoerência: ${alerts.map((a) => a.mensagem).join(" ")}`}
    >
      <AlertTriangle className="h-3 w-3" />
      {alerts.length === 1 ? "incoerente" : `${alerts.length} alertas`}
    </span>
  );
}

/** Aviso da ficha do cliente: lista as incoerências. */
export function CoherencePanel({ alerts }: { alerts?: CoherenceAlert[] | null }) {
  if (!alerts || alerts.length === 0) return null;
  return (
    <div className="mb-3 rounded-xl border border-warning/50 bg-warning-soft px-4 py-2.5 text-sm">
      <p className="flex items-center gap-1.5 font-medium">
        <AlertTriangle className="h-4 w-4" /> Status e cobrança incoerentes
      </p>
      <ul className="mt-1 list-disc pl-5 space-y-0.5">
        {alerts.map((a) => (
          <li key={a.codigo + a.mensagem}>{a.mensagem}</li>
        ))}
      </ul>
    </div>
  );
}
