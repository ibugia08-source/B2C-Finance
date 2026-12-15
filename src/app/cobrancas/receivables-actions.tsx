"use client";
import { showUndoToast } from "@/components/undo-toast";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { useTransition, useState } from "react";
import { Trash2, RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { PRAZO_INDETERMINADO } from "@/lib/renewal-expectation";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from "@/components/ui/dialog";
import { InlineSelect } from "@/app/clientes/inline-select";
import { BulkOwnerDialog } from "@/app/clientes/bulk-owner-dialog";
import { PaymentDialog } from "./payment-dialog";
import { MessageDialog } from "./message-dialog";
import { RescheduleDialog } from "./note-dialog";
import { DollarSign, MessageSquareText, CalendarClock } from "lucide-react";
import { setClientContractMonths, bulkSetMonthStatus, bulkRemoveClientsFromList } from "@/lib/actions/receivables-inline";
import { FloatingActionBar } from "@/components/ui/floating-action-bar";
import { bulkUpdateClients } from "@/lib/actions/clients";
import { restoreBilling, registerBillingPaymentsBulk } from "@/lib/actions/billings";
import { formatBRL, formatDateInput, parseBRL } from "@/lib/format";
import { PAYMENT_METHOD_LABEL } from "./_meta";
import type { ActionResult } from "@/lib/actions/clients";
import type { ReceivableRow } from "./receivables-table";

const MODALITY_OPTIONS = [
  { value: "MRR", label: "MRR" },
  { value: "TCV", label: "TCV" },
];

const DAY_OPTIONS = Array.from({ length: 31 }, (_, i) => ({
  value: String(i + 1),
  label: `Todo dia ${String(i + 1).padStart(2, "0")}`,
}));

const STATUS_OPTIONS = [
  { value: "UPCOMING", label: "A vencer" },
  { value: "PAID", label: "Pago" },
  { value: "OVERDUE", label: "Vencido" },
  { value: "DELINQUENT", label: "Inadimplente" },
];

const TERM_OPTIONS = [
  { value: "1", label: "1 mês" },
  { value: "3", label: "3 meses" },
  { value: "6", label: "6 meses" },
  { value: "12", label: "12 meses" },
];

// Pills de status com par dark: — sem ele, fundo claro + texto escuro ficava
// ilegível no tema escuro.
const STATUS_PILL: Record<string, string> = {
  UPCOMING:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30",
  PAID: "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30",
  PAID_LATE:
    "bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-300 dark:border-emerald-500/30",
  PAID_OTHER_MONTH:
    "bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-500/10 dark:text-slate-300 dark:border-slate-500/30",
  OVERDUE:
    "bg-red-50 text-red-700 border-red-200 dark:bg-red-500/10 dark:text-red-300 dark:border-red-500/30",
  DELINQUENT:
    "bg-red-100 text-red-800 border-red-200 dark:bg-red-500/15 dark:text-red-300 dark:border-red-500/40",
  PARTIAL:
    "bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-500/10 dark:text-amber-300 dark:border-amber-500/30",
  REMOVED: "bg-muted text-muted-foreground border-transparent",
  NO_CHARGE: "bg-muted text-muted-foreground border-transparent",
};

function statusSelectValue(cycleStatus: string): string {
  if (["PAID", "PAID_LATE", "PAID_OTHER_MONTH"].includes(cycleStatus)) return "PAID";
  if (cycleStatus === "PARTIAL") return "UPCOMING";
  return cycleStatus;
}

export function StatusCell({
  row,
  onStatusChange,
  accounts = [],
}: {
  row: ReceivableRow;
  onStatusChange: (row: ReceivableRow) => (v: string) => Promise<ActionResult>;
  accounts?: { id: string; name: string }[];
}) {
  // Fase 3 (plano 4.8 e 6.4): escolher "Pago" na lista do mês abre a BAIXA
  // EM UM PASSO (data, valor — parcial permitido — e forma obrigatória), em
  // vez de quitar em silêncio com forma "Outro". A chave remonta o select se
  // o diálogo for fechado sem registrar, para ele voltar ao status real.
  const [pagar, setPagar] = useState(false);
  const [chave, setChave] = useState(0);
  if (row.cycleStatus === "REMOVED")
    return (
      <div className="inline-flex items-center gap-1.5">
        <Badge variant="outline">Removido do mês</Badge>
        <RestoreButton billingId={row.billingId!} name={row.name} />
      </div>
    );
  if (row.cycleStatus === "RENEGOTIATED")
    return (
      <span
        className="inline-flex items-center rounded-full border bg-muted px-2.5 h-6 text-xs text-muted-foreground"
        title="O saldo desta cobrança foi para um acordo de renegociação: as parcelas do acordo é que ficam a receber."
      >
        Renegociada
      </span>
    );
  if (row.cycleStatus === "NO_CHARGE")
    return (
      <span
        className="inline-flex items-center rounded-full border bg-muted px-2.5 h-6 text-xs text-muted-foreground"
        title="Cliente MRR ativo ainda sem mensalidade gerada neste mês (defina o valor mensal no cadastro)."
      >
        Sem cobrança no mês
      </span>
    );
  return (
    <div className="inline-flex flex-col gap-0.5">
      <InlineSelect
        key={chave}
        ariaLabel={`Status de ${row.name} no mês`}
        value={statusSelectValue(row.cycleStatus)}
        options={STATUS_OPTIONS}
        pillClass={() => STATUS_PILL[row.cycleStatus] ?? STATUS_PILL.UPCOMING}
        action={async (v) => {
          if (v === "PAID" && row.billingId && row.openAmount > 0) {
            setPagar(true);
            return { ok: true };
          }
          return onStatusChange(row)(v);
        }}
      />
      {row.billingId && (
        <PaymentDialog
          open={pagar}
          onOpenChange={(o) => {
            setPagar(o);
            if (!o) setChave((k) => k + 1);
          }}
          billing={{
            id: row.billingId,
            openAmount: row.openAmount,
            description: `${row.name}${row.description ? ` — ${row.description}` : ""}`,
          }}
          accounts={accounts}
        />
      )}
      <span className="text-[10px] text-muted-foreground">
        {row.cycleStatus === "OVERDUE" || row.cycleStatus === "DELINQUENT" ? (
          <span className="text-destructive font-medium">
            ! {row.daysLate} dia{row.daysLate === 1 ? "" : "s"} em atraso
          </span>
        ) : row.cycleStatus === "PAID_LATE" ? (
          `! pago com ${row.daysLate} dia${row.daysLate === 1 ? "" : "s"} de atraso`
        ) : row.cycleStatus === "PAID_OTHER_MONTH" ? (
          "inadimplência regularizada em outro mês"
        ) : row.cycleStatus === "PARTIAL" ? (
          `${formatBRL(row.openAmount)} em aberto`
        ) : row.paidAtBR ? (
          `pago em ${row.paidAtBR}`
        ) : (
          "Em dia"
        )}
      </span>
    </div>
  );
}

export function TermSelect({ row }: { row: ReceivableRow }) {
  const current = row.contractIndefinite
    ? PRAZO_INDETERMINADO
    : row.contractMonths != null ? String(row.contractMonths) : "";
  const isPreset = current === PRAZO_INDETERMINADO || TERM_OPTIONS.some((o) => o.value === current);
  // Indeterminado (sem término) só existe para MRR: TCV é valor fechado por prazo.
  const indeterminado = row.modality === "TCV" ? [] : [{ value: PRAZO_INDETERMINADO, label: "Indeterminado" }];
  const options = isPreset || !current
    ? [...TERM_OPTIONS, ...indeterminado, { value: "custom", label: "Personalizado…" }]
    : [
        ...TERM_OPTIONS,
        { value: current, label: `${current} meses` },
        ...indeterminado,
        { value: "custom", label: "Personalizado…" },
      ];
  return (
    <InlineSelect
      ariaLabel={`Prazo do contrato de ${row.name}`}
      value={current}
      options={options}
      allowEmpty
      emptyLabel="— definir —"
      action={async (v) => {
        if (v === "custom") {
          const raw = prompt("Prazo do contrato em meses (1 a 120):", /^\d+$/.test(current) ? current : "12");
          if (raw === null) return { ok: false, error: "Alteração cancelada." };
          const months = parseInt(raw, 10);
          return setClientContractMonths(row.clientId, Number.isFinite(months) ? months : null);
        }
        if (v === PRAZO_INDETERMINADO) return setClientContractMonths(row.clientId, PRAZO_INDETERMINADO);
        return setClientContractMonths(row.clientId, v ? parseInt(v, 10) : null);
      }}
    />
  );
}

export function InlineMoney({
  value,
  onSave,
  ariaLabel,
}: {
  value: number;
  onSave: (raw: string) => Promise<ActionResult>;
  ariaLabel: string;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [pending, start] = useTransition();
  const [shown, setShown] = useState(value);

  function commit() {
    const raw = draft.trim();
    setEditing(false);
    if (!raw) return;
    const prev = shown;
    start(async () => {
      const res = await onSave(raw);
      if (!res.ok) {
        setShown(prev);
        showUndoToast({ message: String(res.error) });
      } else {
        const parsed = parseBRL(raw);
        if (Number.isFinite(parsed)) setShown(parsed);
      }
    });
  }

  if (editing) {
    return (
      <Input
        autoFocus
        aria-label={ariaLabel}
        inputMode="decimal"
        className="h-7 w-28 text-right text-sm ml-auto"
        defaultValue={shown > 0 ? shown.toFixed(2).replace(".", ",") : ""}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") commit();
          if (e.key === "Escape") setEditing(false);
        }}
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={`${ariaLabel} — clique para editar`}
      title="Clique para editar o valor"
      disabled={pending}
      onClick={() => {
        setDraft("");
        setEditing(true);
      }}
      className="font-medium tabular-nums underline-offset-4 hover:underline disabled:opacity-60"
    >
      {shown > 0 ? formatBRL(shown) : "— definir —"}
    </button>
  );
}

export function DeletePaymentButton({
  row,
  primary = false,
}: {
  row: ReceivableRow;
  primary?: boolean;
}) {
  const [pending, start] = useTransition();
  async function run() {
    if (
      !(await confirmAction({
        title: `Excluir o pagamento de ${row.name} (${formatBRL(row.amountDue)})?`,
        description:
          'A cobrança volta a ficar em aberto e o valor sai de "Recebido". Não dá para desfazer.',
        confirmLabel: "Excluir pagamento",
        destructive: true,
      }))
    )
      return;
    start(async () => {
      const res = await deleteBillingPayments(row.billingId!);
      if (!res.ok) showUndoToast({ message: String(res.error) });
    });
  }
  return primary ? (
    <Button
      variant="outline"
      size="sm"
      className="text-destructive"
      aria-label="Excluir pagamento"
      disabled={pending}
      onClick={run}
    >
      <Trash2 className="h-4 w-4 mr-1" /> Excluir pagamento
    </Button>
  ) : (
    <Button
      variant="ghost"
      size="icon"
      title="Excluir pagamento (reabre a cobrança)"
      aria-label="Excluir pagamento"
      disabled={pending}
      onClick={run}
    >
      <Trash2 className="h-4 w-4 text-destructive" />
    </Button>
  );
}

export function RestoreButton({ billingId, name }: { billingId: string; name: string }) {
  const [pending, start] = useTransition();
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-6 w-6"
      title="Recolocar no ciclo deste mês"
      aria-label={`Recolocar ${name} no ciclo deste mês`}
      disabled={pending}
      onClick={async () => {
        if (!(await confirmAction({ title: `Recolocar ${name} no ciclo deste mês?` }))) return;
        start(async () => {
          const res = await restoreBilling(billingId);
          if (!res.ok) showUndoToast({ message: String(res.error) });
        });
      }}
    >
      <RotateCcw className="h-3.5 w-3.5 text-emerald-600" />
    </Button>
  );
}

export function RowActions({
  row,
  accounts,
  primary = false,
}: {
  row: ReceivableRow;
  accounts: { id: string; name: string }[];
  primary?: boolean;
}) {
  const open = row.billingId && !["PAID", "PAID_LATE", "PAID_OTHER_MONTH", "REMOVED", "NO_CHARGE", "RENEGOTIATED"].includes(row.cycleStatus);
  const paid = row.billingId && ["PAID", "PAID_LATE", "PAID_OTHER_MONTH"].includes(row.cycleStatus);
  return (
    <div className="flex gap-0.5 justify-end flex-wrap items-center">
      {paid && <DeletePaymentButton row={row} primary={primary} />}
      {open && (
        <PaymentDialog
          billing={{ id: row.billingId!, openAmount: row.openAmount, description: row.description ?? row.name }}
          accounts={accounts}
          trigger={
            primary ? (
              <Button size="sm" aria-label="Registrar pagamento">
                <DollarSign className="h-4 w-4 mr-1" /> Registrar pagamento
              </Button>
            ) : (
              <Button variant="ghost" size="icon" title="Registrar pagamento (valor e data)" aria-label="Registrar pagamento">
                <DollarSign className="h-4 w-4 text-emerald-600" />
              </Button>
            )
          }
        />
      )}
      {row.cycleStatus !== "REMOVED" && row.cycleStatus !== "RENEGOTIATED" && (
        <MessageDialog
          input={row.msg}
          phone={row.phone}
          billingId={row.billingId ?? undefined}
          trigger={
            primary ? (
              <Button variant="outline" size="sm" aria-label="Gerar texto de cobrança">
                <MessageSquareText className="h-4 w-4 mr-1" /> Cobrar
              </Button>
            ) : (
              <Button variant="ghost" size="icon" title="Gerar texto de cobrança / WhatsApp" aria-label="Gerar texto de cobrança">
                <MessageSquareText className="h-4 w-4" />
              </Button>
            )
          }
        />
      )}
      {open && (
        <RescheduleDialog
          billingId={row.billingId!}
          trigger={
            <Button
              variant="ghost"
              size="icon"
              title="Alterar a data de cobrança deste mês (não muda o dia recorrente)"
              aria-label="Alterar data de cobrança deste mês"
            >
              <CalendarClock className="h-4 w-4" />
            </Button>
          }
        />
      )}
    </div>
  );
}

// ===== Barra de ações em massa =====

type BulkDialogKind = null | "status" | "modality" | "day" | "owner" | "pay";

export function BulkBar({
  rows,
  accounts,
  month,
  year,
  onClear,
}: {
  rows: ReceivableRow[];
  accounts: { id: string; name: string }[];
  month: number;
  year: number;
  onClear: () => void;
}) {
  const [dialog, setDialog] = useState<BulkDialogKind>(null);
  const [pending, start] = useTransition();

  const clientIds = Array.from(new Set(rows.map((r) => r.clientId)));
  const billingIds = rows.filter((r) => r.billingId).map((r) => r.billingId!);
  // Cobranças em aberto (têm billing e não estão pagas/removidas) — alvo do
  // "Registrar pagamentos" em massa, o acelerador do backfill de histórico.
  const payableIds = rows
    .filter(
      (r) =>
        r.billingId &&
        !["PAID", "PAID_LATE", "PAID_OTHER_MONTH", "REMOVED", "NO_CHARGE", "RENEGOTIATED"].includes(r.cycleStatus)
    )
    .map((r) => r.billingId!);
  const count = rows.length;

  function removeFromMonth() {
    const reason = prompt(
      `Remover ${count} cliente(s) selecionado(s) do mês?\n\nNão apaga: fica em Removidos do mês e pode ser restaurado. Eles continuam na Gestão de Carteira. Motivo (opcional):`
    );
    if (reason === null) return;
    start(async () => {
      const res = await bulkRemoveClientsFromList(
        rows.map((r) => ({ clientId: r.clientId, billingId: r.billingId })),
        month,
        year,
        reason
      );
      if (!res.ok) showUndoToast({ message: String(res.error) });
      else onClear();
    });
  }

  return (
    <>
      <FloatingActionBar>
        <div className="pointer-events-auto mx-auto flex max-w-4xl flex-wrap items-center gap-2 rounded-xl border bg-background/95 px-4 py-3 shadow-lg backdrop-blur">
          <span className="text-sm font-medium">
            {count} selecionado{count === 1 ? "" : "s"}
          </span>
          <div className="ml-auto flex flex-wrap gap-2">
            {payableIds.length > 0 && (
              <Button size="sm" onClick={() => setDialog("pay")}>
                Registrar pagamentos
              </Button>
            )}
            <Button size="sm" variant="outline" onClick={() => setDialog("status")}>
              Status do mês
            </Button>
            <Button size="sm" variant="outline" onClick={() => setDialog("modality")}>
              Modalidade
            </Button>
            <Button size="sm" variant="outline" onClick={() => setDialog("day")}>
              Vencimento
            </Button>
            <Button size="sm" variant="outline" onClick={() => setDialog("owner")}>
              Responsável
            </Button>
            <Button
              size="sm"
              variant="outline"
              className="text-destructive"
              disabled={pending}
              onClick={removeFromMonth}
              title="Não apaga: fica em Removidos do mês e pode ser restaurado."
            >
              Remover do mês
            </Button>
            <Button size="sm" variant="ghost" onClick={onClear}>
              Cancelar
            </Button>
          </div>
        </div>
      </FloatingActionBar>

      {dialog === "pay" && (
        <BulkPayDialog
          count={payableIds.length}
          accounts={accounts}
          onClose={() => setDialog(null)}
          onConfirm={(opts) => registerBillingPaymentsBulk(payableIds, opts)}
          onDone={onClear}
        />
      )}
      {dialog === "status" && (
        <BulkValueDialog
          title="Status do mês em massa"
          hint="Pagamentos são registrados individualmente (ação $ na linha)."
          count={billingIds.length}
          options={STATUS_OPTIONS.filter((o) => o.value !== "PAID")}
          onClose={() => setDialog(null)}
          onConfirm={(v) => bulkSetMonthStatus(billingIds, v as any)}
          onDone={onClear}
        />
      )}
      {dialog === "modality" && (
        <BulkValueDialog
          title="Modalidade em massa"
          hint="Atualiza também o cadastro dos clientes na Gestão de Carteira."
          count={clientIds.length}
          options={MODALITY_OPTIONS}
          onClose={() => setDialog(null)}
          onConfirm={(v) => bulkUpdateClients({ ids: clientIds, modality: v })}
          onDone={onClear}
        />
      )}
      {dialog === "day" && (
        <BulkValueDialog
          title="Vencimento recorrente em massa"
          hint="Atualiza o cadastro e a cobrança em aberto deste mês."
          count={clientIds.length}
          options={DAY_OPTIONS}
          onClose={() => setDialog(null)}
          onConfirm={async (v) => {
            const { setClientPaymentDay } = await import("@/lib/actions/receivables-inline");
            const day = parseInt(v, 10);
            let okCount = 0;
            for (const id of clientIds) {
              const res = await setClientPaymentDay(id, day, month, year);
              if (res.ok) okCount++;
            }
            return okCount > 0
              ? { ok: true }
              : { ok: false, error: "Nenhum cliente pôde ser atualizado." };
          }}
          onDone={onClear}
        />
      )}
      {dialog === "owner" && (
        <BulkOwnerDialog ids={clientIds} onClose={() => setDialog(null)} onDone={onClear} />
      )}
    </>
  );
}

function BulkValueDialog({
  title,
  hint,
  count,
  options,
  onConfirm,
  onClose,
  onDone,
}: {
  title: string;
  hint?: string;
  count: number;
  options: { value: string; label: string }[];
  onConfirm: (value: string) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [value, setValue] = useState("");
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Aplicar a {count} item{count === 1 ? "" : "s"} selecionado{count === 1 ? "" : "s"}.
          {hint ? ` ${hint}` : ""}
        </p>
        <Select value={value} onChange={(e) => setValue(e.target.value)}>
          <option value="">Selecione…</option>
          {options.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={pending}
            onClick={() => {
              if (!value) {
                setError("Selecione um valor.");
                return;
              }
              start(async () => {
                setError(null);
                const res = await onConfirm(value);
                if (res.ok) {
                  onClose();
                  onDone();
                } else setError(res.error ?? "Falha ao atualizar.");
              });
            }}
          >
            {pending ? "Aplicando…" : "Aplicar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function BulkTextDialog({
  title,
  count,
  placeholder,
  onConfirm,
  onClose,
  onDone,
}: {
  title: string;
  count: number;
  placeholder: string;
  onConfirm: (value: string) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [value, setValue] = useState("");
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Aplicar a {count} cliente{count === 1 ? "" : "s"} selecionado{count === 1 ? "" : "s"}.
        </p>
        <Input
          placeholder={placeholder}
          value={value}
          onChange={(e) => setValue(e.target.value)}
        />
        {error && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const res = await onConfirm(value);
                if (res.ok) {
                  onClose();
                  onDone();
                } else setError(res.error ?? "Falha ao atualizar.");
              })
            }
          >
            {pending ? "Aplicando…" : "Aplicar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// Import missing from receivables-inline
async function deleteBillingPayments(billingId: string) {
  const { deleteBillingPayments: dbp } = await import("@/lib/actions/receivables-inline");
  return dbp(billingId);
}

/**
 * Pagamento em massa: quita o saldo em aberto das cobranças selecionadas.
 * "No vencimento de cada uma" é o modo do backfill de histórico ("todos
 * pagaram em dia"); data única cobre mutirões de conciliação.
 */
function BulkPayDialog({
  count,
  accounts,
  onConfirm,
  onClose,
  onDone,
}: {
  count: number;
  accounts: { id: string; name: string }[];
  onConfirm: (opts: {
    mode: "due" | "single";
    paidAt?: string;
    method: string;
    accountId?: string | null;
  }) => Promise<{ ok: boolean; error?: string; warning?: string }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const [mode, setMode] = useState<"due" | "single">("due");
  const [paidAt, setPaidAt] = useState(formatDateInput(new Date()));
  // Sem Pix presumido (plano 4.8): a forma é escolhida a cada lote.
  const [method, setMethod] = useState("");
  const [accountId, setAccountId] = useState("");
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Registrar pagamentos em massa</DialogTitle>
        </DialogHeader>
        <p className="text-sm text-muted-foreground">
          Quita o saldo em aberto de {count} cobrança{count === 1 ? "" : "s"}{" "}
          selecionada{count === 1 ? "" : "s"}.
        </p>
        <div className="space-y-3">
          <div className="space-y-1.5">
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name="bulk-pay-mode"
                checked={mode === "due"}
                onChange={() => setMode("due")}
              />
              No vencimento de cada cobrança (pagaram em dia)
            </label>
            <label className="flex cursor-pointer items-center gap-2 text-sm">
              <input
                type="radio"
                name="bulk-pay-mode"
                checked={mode === "single"}
                onChange={() => setMode("single")}
              />
              Numa data única:
            </label>
            {mode === "single" && (
              <Input
                type="date"
                value={paidAt}
                onChange={(e) => setPaidAt(e.target.value)}
                className="ml-6 w-auto"
              />
            )}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label>Forma</Label>
              <Select value={method} onChange={(e) => setMethod(e.target.value)} required>
                <option value="" disabled>Escolha…</option>
                {Object.entries(PAYMENT_METHOD_LABEL).map(([v, l]) => (
                  <option key={v} value={v}>{l}</option>
                ))}
              </Select>
            </div>
            <div>
              <Label>Conta de destino</Label>
              <Select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
                <option value="">—</option>
                {accounts.map((a) => (
                  <option key={a.id} value={a.id}>{a.name}</option>
                ))}
              </Select>
            </div>
          </div>
        </div>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            Cancelar
          </Button>
          <Button
            disabled={pending || !method}
            onClick={() =>
              start(async () => {
                setError(null);
                if (!method) {
                  setError("Escolha a forma de pagamento.");
                  return;
                }
                const res = await onConfirm({
                  mode,
                  paidAt: mode === "single" ? paidAt : undefined,
                  method,
                  accountId: accountId || null,
                });
                if (!res.ok) {
                  setError(res.error ?? "Falha ao registrar os pagamentos.");
                  return;
                }
                if (res.warning) showUndoToast({ message: String(res.warning) });
                onClose();
                onDone();
              })
            }
          >
            {pending ? "Registrando…" : "Registrar"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
