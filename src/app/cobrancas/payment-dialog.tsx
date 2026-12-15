"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { registerBillingPayment } from "@/lib/actions/billings";
import { getBillingClientStatus } from "@/lib/actions/clients";
import { changeClientStatusAction } from "@/lib/actions/client-status";
import { formatDateInputLocal } from "@/lib/format";
import { showUndoToast } from "@/components/undo-toast";
import { PAYMENT_METHOD_LABEL } from "./_meta";

/** Valor só da tela: vira OTHER + nota "forma não informada" no envio. */
const NAO_INFORMADO = "__NAO_INFORMADO__";

/**
 * BAIXA EM UM PASSO (plano 6.4; relato §5, pedido 1): data, valor (parcial
 * permitido) e forma — obrigatória, sem Pix presumido (plano 4.8).
 * Registra pagamento total (valor pré-preenchido) ou parcial (edite o valor).
 * Pode ser aberto por um gatilho (`trigger`) ou controlado de fora
 * (`open`/`onOpenChange`), como faz o status "Pago" da lista do mês.
 */
export function PaymentDialog({
  billing,
  accounts,
  trigger,
  open: openProp,
  onOpenChange,
}: {
  billing: { id: string; openAmount: number; description: string };
  accounts: { id: string; name: string }[];
  trigger?: React.ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [openLocal, setOpenLocal] = useState(false);
  const open = openProp ?? openLocal;
  const setOpen = (o: boolean) => {
    setOpenLocal(o);
    onOpenChange?.(o);
  };
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  // Pagamento registrado de cliente em Prospecção: oferta de ativação.
  const [ativar, setAtivar] = useState<{ clientId: string; from: string } | null>(null);

  const dataBR = (d: string) => (/^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d.slice(8, 10)}/${d.slice(5, 7)}` : d);

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          setError(null);
          setAtivar(null);
        }
      }}
    >
      {trigger ? <DialogTrigger asChild>{trigger}</DialogTrigger> : null}
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Registrar pagamento</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground -mt-2">{billing.description}</p>
        {ativar && (
          <div className="space-y-3 text-sm">
            <p>Pagamento registrado.</p>
            <p className="rounded-lg border border-warning/50 bg-warning-soft px-3 py-2">
              Este cliente está em Prospecção. Ativar a partir de {dataBR(ativar.from)}?
            </p>
            {error && <p className="text-destructive">{error}</p>}
            <DialogFooter>
              <Button type="button" variant="outline" onClick={() => setOpen(false)}>
                Agora não
              </Button>
              <Button
                type="button"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    setError(null);
                    const r = await changeClientStatusAction({
                      clientId: ativar.clientId,
                      status: "ACTIVE",
                      effectiveFrom: ativar.from,
                      reason: "Primeiro pagamento registrado",
                    });
                    if (r.ok) setOpen(false);
                    else setError(r.error);
                  })
                }
              >
                {pending ? "Ativando…" : `Ativar a partir de ${dataBR(ativar.from)}`}
              </Button>
            </DialogFooter>
          </div>
        )}
        <form
          action={(fd) =>
            start(async () => {
              setError(null);
              if (fd.get("method") === NAO_INFORMADO) {
                fd.set("method", "OTHER");
                const nota = String(fd.get("notes") ?? "").trim();
                fd.set("notes", nota ? `${nota} (forma não informada)` : "forma não informada");
              }
              const res = await registerBillingPayment(fd);
              if (res.ok) {
                // Pagamento acima do saldo: o servidor diz quanto foi abatido
                // de outras cobranças e quanto ficou de crédito.
                if (res.warning) showUndoToast({ message: String(res.warning) });
                // Cliente em Prospecção pagando (plano 4.2): pergunta se ativa
                // a partir da data do pagamento. Nada muda sem o clique.
                const cli = await getBillingClientStatus(billing.id);
                if (cli && (cli.status === "PROSPECT" || cli.status === "LEAD")) {
                  setAtivar({ clientId: cli.clientId, from: String(fd.get("paidAt") ?? "") });
                } else setOpen(false);
              } else setError(res.error);
            })
          }
          className={`grid grid-cols-1 gap-3 sm:grid-cols-2${ativar ? " hidden" : ""}`}
        >
          <input type="hidden" name="billingId" value={billing.id} />
          <div>
            <Label>Valor (R$)</Label>
            <Input
              name="amount"
              inputMode="decimal"
              defaultValue={billing.openAmount.toFixed(2).replace(".", ",")}
              required
            />
            <p className="text-xs text-muted-foreground mt-1">
              Menor que o saldo → pagamento parcial. Maior → o excedente abate as
              próximas cobranças em aberto do cliente; o que sobrar fica de crédito.
            </p>
          </div>
          <div>
            <Label>Data</Label>
            <Input type="date" name="paidAt" defaultValue={formatDateInputLocal(new Date())} required />
          </div>
          <div>
            <Label>Forma</Label>
            {/* Sem Pix presumido (plano 4.8): o usuário escolhe. "Não
                informado" grava OTHER com a nota "forma não informada". */}
            <Select name="method" defaultValue="" required>
              <option value="" disabled>Escolha…</option>
              {Object.entries(PAYMENT_METHOD_LABEL).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
              <option value={NAO_INFORMADO}>Não informado</option>
            </Select>
          </div>
          {accounts.length > 0 ? (
            <div>
              <Label>Conta de destino</Label>
              <Select name="accountId" defaultValue="">
                <option value="">—</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </Select>
            </div>
          ) : null}
          <div className="sm:col-span-2">
            <Label>Observação</Label>
            <Input name="notes" placeholder="opcional" />
          </div>
          {error && <p className="sm:col-span-2 text-sm text-destructive">{error}</p>}
          <DialogFooter className="sm:col-span-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Registrando…" : "Registrar pagamento"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
