"use client";
import { useMemo, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { Receipt } from "lucide-react";
import { formatBRL } from "@/lib/format";
import { previewMonthlyBillings, runMonthlyBillings } from "@/lib/actions/contracts";
import type { PreviaGeracao, ItemGeracao } from "@/lib/services/billing-generation";

const compLabel = (c: string) => `${c.slice(5, 7)}/${c.slice(0, 4)}`;

/**
 * "Gerar cobranças do mês" com PRÉVIA e confirmação (plano 4.3): mostra quem
 * vai receber, os meses anteriores sem cobrança (só se marcados) e quem fica
 * de fora, com o motivo. A execução usa a mesma lista da prévia.
 * `clientIds` = escopo por cliente (ficha, linha de /cobrancas).
 */
export function GenerateAllButton({
  clientIds, label, size,
}: { clientIds?: string[]; label?: string; size?: "sm" | "default" } = {}) {
  const [open, setOpen] = useState(false);
  const [loading, startLoad] = useTransition();
  const [running, startRun] = useTransition();
  const [preview, setPreview] = useState<PreviaGeracao | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [clientes, setClientes] = useState<Set<string>>(new Set());
  const [passados, setPassados] = useState<Set<string>>(new Set());

  function abrir() {
    setOpen(true);
    setError(null);
    setPreview(null);
    startLoad(async () => {
      const r = await previewMonthlyBillings(clientIds);
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setPreview(r.preview);
      setClientes(new Set(r.preview.atuais.map((i) => i.clientId)));
      setPassados(new Set());
    });
  }

  // Agrupa os itens da competência atual por cliente (uma caixa por cliente).
  const porCliente = useMemo(() => {
    const m = new Map<string, { name: string; itens: ItemGeracao[] }>();
    for (const i of preview?.atuais ?? []) {
      const g = m.get(i.clientId) ?? { name: i.clientName, itens: [] };
      g.itens.push(i);
      m.set(i.clientId, g);
    }
    return [...m.entries()];
  }, [preview]);

  const selecionados = [
    ...(preview?.atuais ?? []).filter((i) => clientes.has(i.clientId)),
    ...(preview?.passados ?? []).filter((i) => passados.has(i.chave)),
  ];
  const total = selecionados.reduce((s, i) => s + i.amount, 0);

  const alternar = (set: Set<string>, k: string, apply: (s: Set<string>) => void) => {
    const next = new Set(set);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    apply(next);
  };

  function confirmar() {
    if (!preview) return;
    startRun(async () => {
      const r = await runMonthlyBillings({
        escopo: clientIds,
        clientIds: [...clientes],
        mesesPassados: [...passados],
      });
      if (!r.ok) {
        setError(r.error);
        return;
      }
      setOpen(false);
      setMsg(`${r.created} cobrança(s) gerada(s), total ${formatBRL(r.total)}.`);
    });
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant="outline" size={size} disabled={loading} onClick={abrir}>
        <Receipt className={size === "sm" ? "h-3.5 w-3.5 mr-1" : "h-4 w-4 mr-1"} />
        {label ?? "Gerar cobranças do mês"}
      </Button>
      {msg && <p className="text-xs text-muted-foreground">{msg}</p>}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>
              Gerar cobranças{preview ? ` · ${compLabel(preview.competencia)}` : ""}
            </DialogTitle>
          </DialogHeader>

          {loading && <p className="text-sm text-muted-foreground">Montando a prévia…</p>}
          {error && <p className="text-sm text-destructive">{error}</p>}

          {preview && (
            <div className="space-y-4 text-sm">
              <section>
                <h3 className="font-medium mb-1">Vão receber cobrança ({porCliente.length})</h3>
                {porCliente.length === 0 ? (
                  <p className="text-muted-foreground">Nenhuma cobrança nova para a competência atual.</p>
                ) : (
                  <ul className="space-y-1">
                    {porCliente.map(([id, g]) => (
                      <li key={id} className="flex items-start gap-2">
                        <Checkbox
                          aria-label={`Gerar para ${g.name}`}
                          checked={clientes.has(id)}
                          onChange={() => alternar(clientes, id, setClientes)}
                        />
                        <span className="flex-1">
                          {g.name}
                          <span className="text-muted-foreground">
                            {" "}· {g.itens.map((i) => `${i.revenueType} ${compLabel(i.competence)}`).join(", ")}
                          </span>
                        </span>
                        <span className="tabular-nums">
                          {formatBRL(g.itens.reduce((s, i) => s + i.amount, 0))}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {preview.passados.length > 0 && (
                <section>
                  <h3 className="font-medium mb-1">
                    Meses anteriores sem cobrança ({preview.passados.length})
                  </h3>
                  <p className="text-xs text-muted-foreground mb-1">
                    Só são criados se marcados. Nascem vencidos.
                  </p>
                  <ul className="space-y-1">
                    {preview.passados.map((i) => (
                      <li key={i.chave} className="flex items-start gap-2">
                        <Checkbox
                          aria-label={`Gerar ${i.clientName} ${compLabel(i.competence)}`}
                          checked={passados.has(i.chave)}
                          onChange={() => alternar(passados, i.chave, setPassados)}
                        />
                        <span className="flex-1">
                          {i.clientName}
                          <span className="text-muted-foreground">
                            {" "}· {i.revenueType} {compLabel(i.competence)}
                          </span>
                        </span>
                        <span className="tabular-nums">{formatBRL(i.amount)}</span>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {preview.ignorados.length > 0 && (
                <section>
                  <h3 className="font-medium mb-1">Ficam de fora ({preview.ignorados.length})</h3>
                  <ul className="space-y-0.5 text-muted-foreground">
                    {preview.ignorados.map((g) => (
                      <li key={`${g.contractId}-${g.codigo}-${g.motivo}`}>
                        {g.clientName} — {g.motivo}
                        {g.competencias.length > 0 && (
                          <span> ({g.competencias.map(compLabel).join(", ")})</span>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          )}

          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button
              type="button"
              disabled={!preview || running || selecionados.length === 0}
              onClick={confirmar}
            >
              {running
                ? "Gerando…"
                : `Gerar ${selecionados.length} cobrança(s), total ${formatBRL(total)}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
