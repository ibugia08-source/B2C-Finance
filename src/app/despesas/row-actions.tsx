"use client";
import { showUndoToast } from "@/components/undo-toast";
import { confirmAction } from "@/components/ui/confirm-dialog";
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
import { ExpenseDialog, FORMAS } from "./expense-dialog";
import { Pencil, Trash2, CheckCircle2, CircleOff } from "lucide-react";
import { deleteExpense, endRecurrence, payExpense } from "@/lib/actions/expenses";
import { formatDateInputLocal, formatDecimalInput as fmt } from "@/lib/format";
import { useState, useTransition } from "react";

type CardOpt = { id: string; name: string };
type CategoryOpt = { id: string; name: string };

const num = (v: unknown) => {
  const x = Number(typeof v === "object" && v !== null ? String(v) : v);
  return Number.isFinite(x) ? x : 0;
};

/**
 * Pagar despesa: data do pagamento (padrão hoje), valor pago (padrão o
 * saldo; menor = parcial — a despesa continua pendente e o saldo aparece na
 * lista) e forma de pagamento (padrão: a já gravada).
 */
function PayExpenseDialog({ expense }: { expense: any }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const valor = num(expense.amount);
  const jaPago = num(expense.paidAmount);
  const saldo = Math.max(0, Math.round((valor - jaPago) * 100) / 100);

  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" title="Registrar pagamento">
          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Registrar pagamento</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          {expense.description} · valor {fmt(valor)}
          {jaPago > 0 ? ` · já pago ${fmt(jaPago)} · falta ${fmt(saldo)}` : ""}
        </p>
        <form
          action={(fd) =>
            start(async () => {
              setError(null);
              const res = await payExpense(fd);
              if (!res.ok) {
                setError(res.error);
                return;
              }
              setOpen(false);
              if (res.quitada === false) {
                showUndoToast({ message: `Pagamento parcial registrado. Falta ${fmt(res.saldo ?? 0)}.` });
              }
            })
          }
          className="grid grid-cols-1 sm:grid-cols-2 gap-3"
        >
          <input type="hidden" name="id" value={expense.id} />
          <div>
            <Label>Data do pagamento</Label>
            <Input type="date" name="paidAt" defaultValue={formatDateInputLocal(new Date())} required />
          </div>
          <div>
            <Label>Valor pago (R$)</Label>
            <Input name="paidAmount" inputMode="decimal" defaultValue={fmt(saldo)} required />
            <p className="text-[11px] text-muted-foreground mt-1">
              Menor que o saldo = pagamento parcial (a despesa continua pendente).
            </p>
          </div>
          <div className="col-span-full">
            <Label>Forma de pagamento</Label>
            <Select name="method" defaultValue={expense.origin ?? ""}>
              <option value="">Manter a atual</option>
              {FORMAS.map(([v, l]) => (
                <option key={v} value={v}>
                  {l}
                </option>
              ))}
            </Select>
          </div>
          {error && <p className="col-span-full text-sm text-destructive">{error}</p>}
          <DialogFooter className="col-span-full">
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

export function ExpenseActions({
  expense,
  cards = [],
  categories = [],
}: {
  expense: any;
  cards?: CardOpt[];
  categories?: CategoryOpt[];
}) {
  const [pending, start] = useTransition();
  const isRecurring = Boolean(expense.recurrenceGroupId);
  const cancelada = expense.status === "cancelado";

  return (
    <div className="flex justify-end gap-1">
      {expense.status !== "pago" && !cancelada && <PayExpenseDialog expense={expense} />}
      <ExpenseDialog
        initial={expense}
        cards={cards}
        categories={categories}
        trigger={
          <Button variant="ghost" size="icon" title="Editar">
            <Pencil className="h-4 w-4" />
          </Button>
        }
      />
      {isRecurring && (
        <Button
          variant="ghost"
          size="icon"
          title="Encerrar recorrência (cancela as futuras não pagas)"
          disabled={pending}
          onClick={async () => {
            if (
              !(await confirmAction({
                title: "Encerrar a recorrência?",
                description:
                  "As ocorrências futuras não pagas ficam como Canceladas (nada é apagado). As vencidas não pagas continuam devidas.",
                destructive: true,
              }))
            )
              return;
            start(async () => {
              const res = await endRecurrence(expense.recurrenceGroupId);
              if (!res.ok) showUndoToast({ message: String(res.error) });
            });
          }}
        >
          <CircleOff className="h-4 w-4 text-amber-600" />
        </Button>
      )}
      {!cancelada && (
        <Button
          variant="ghost"
          size="icon"
          title="Cancelar despesa"
          disabled={pending}
          onClick={async () => {
            if (isRecurring) {
              // O confirm nativo só tinha OK/Cancelar, então a pergunta virava
              // um enigma ("OK = tudo, Cancelar = só esta"). Com rótulos de
              // verdade, cada botão diz o que faz.
              const all = await confirmAction({
                title: "Cancelar toda a recorrência?",
                description:
                  "Esta despesa se repete. Você pode cancelar todas as ocorrências não pagas que ainda vão vencer, ou somente esta. Nada é apagado (ficam em “Cancelada”), e as vencidas não pagas continuam devidas.",
                confirmLabel: "Cancelar as próximas",
                cancelLabel: "Só esta",
                destructive: true,
              });
              if (all) {
                start(async () => {
                  const res = await deleteExpense(expense.id, "group");
                  if (!res.ok) showUndoToast({ message: String(res.error) });
                });
                return;
              }
              if (!(await confirmAction({ title: "Cancelar somente esta ocorrência?", description: "Ela fica em “Cancelada” (nada é apagado).", destructive: true }))) return;
              start(async () => {
                const res = await deleteExpense(expense.id, "one");
                if (!res.ok) showUndoToast({ message: String(res.error) });
              });
              return;
            }
            if (!(await confirmAction({ title: "Cancelar esta despesa?", description: "Ela fica em “Cancelada” e sai dos totais (nada é apagado).", destructive: true }))) return;
            start(async () => {
              const res = await deleteExpense(expense.id);
              if (!res.ok) showUndoToast({ message: String(res.error) });
            });
          }}
        >
          <Trash2 className="h-4 w-4 text-destructive" />
        </Button>
      )}
    </div>
  );
}
