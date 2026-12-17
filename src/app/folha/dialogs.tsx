"use client";
import { showUndoToast } from "@/components/undo-toast";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  saveEmployee, deleteEmployee, ensurePayroll, addPayrollItem,
  deletePayrollItem, setPayrollStatus, saveCommission, deleteCommission,
  payPayrollComplement, updatePayrollItem, registrarReajuste,
} from "@/lib/actions/payroll";
import {
  Plus, Pencil, Trash2, Play, CheckCircle2, BadgeDollarSign, Percent, RefreshCw, TrendingUp,
} from "lucide-react";
import {
  formatBRL, formatDateBR, formatDateInput, formatDateInputLocal, formatDecimalInput as fmt,
} from "@/lib/format";
import { FORMAS_PAGAMENTO_FOLHA } from "@/lib/folha-regras";

import { EMPLOYEE_TYPE_LABEL, ITEM_KIND_LABEL } from "./_meta";

/** Linha do histórico de salário, já serializada para o client. */
export type LinhaSalario = {
  id: string;
  baseSalary: number;
  validFrom: string; // ISO (coluna DATE)
  reason: string | null;
};

/** Campos de data e forma do pagamento (usados em "Marcar como paga" e "Pagar itens pendentes"). */
function CamposPagamento() {
  // "Hoje" calculado ao ABRIR o diálogo, só como valor inicial do campo — a
  // data gravada é a que estiver no campo, não o instante do clique.
  const hoje = formatDateInputLocal(new Date());
  return (
    <>
      <div>
        <Label>Data do pagamento *</Label>
        <Input type="date" name="pagoEm" required defaultValue={hoje} max={hoje} />
      </div>
      <div>
        <Label>Forma de pagamento *</Label>
        <Select name="formaPagamento" defaultValue="pix" required>
          {Object.entries(FORMAS_PAGAMENTO_FOLHA).map(([v, l]) => (
            <option key={v} value={v}>{l}</option>
          ))}
        </Select>
      </div>
    </>
  );
}


export function EmployeeDialog({ initial, trigger }: { initial?: any; trigger?: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        {trigger ?? <Button variant="outline"><Plus className="h-4 w-4 mr-1" /> Colaborador</Button>}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{initial ? "Editar colaborador" : "Novo colaborador"}</DialogTitle>
        </DialogHeader>
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await saveEmployee(fd);
            if (res.ok) setOpen(false); else setError(res.error);
          })}
          className="grid grid-cols-2 gap-3"
        >
          {initial?.id && <input type="hidden" name="id" value={initial.id} />}
          <div className="col-span-2">
            <Label>Nome *</Label>
            <Input name="name" defaultValue={initial?.name ?? ""} required />
          </div>
          <div>
            <Label>Cargo / função</Label>
            <Input name="role" defaultValue={initial?.role ?? ""}
              placeholder="Gestor de tráfego, designer…" />
          </div>
          <div>
            <Label>Vínculo</Label>
            <Select name="type" defaultValue={initial?.type ?? "PJ"}>
              {Object.entries(EMPLOYEE_TYPE_LABEL).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Salário fixo (R$)</Label>
            <Input name="baseSalary" inputMode="decimal" placeholder="0,00"
              defaultValue={fmt(initial?.baseSalary)} />
            {initial?.id && (
              <p className="text-[10px] text-muted-foreground mt-0.5">
                Aumento com data de vigência: use &ldquo;Registrar reajuste&rdquo; abaixo.
              </p>
            )}
          </div>
          <div>
            <Label>Início</Label>
            <Input type="date" name="startedAt"
              defaultValue={initial?.startedAt ? formatDateInput(initial.startedAt) : ""} />
          </div>
          <div className="col-span-2">
            <Label>Status</Label>
            <Select name="active" defaultValue={String(initial?.active ?? true)}>
              <option value="true">Ativo</option>
              <option value="false">Desligado</option>
            </Select>
          </div>
          <div className="col-span-2">
            <Label>Observações</Label>
            <Textarea name="notes" defaultValue={initial?.notes ?? ""} />
          </div>
          {error && <p className="col-span-2 text-sm text-destructive">{error}</p>}
          <DialogFooter className="col-span-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Salvando…" : "Salvar"}</Button>
          </DialogFooter>
        </form>
        {/* Fora do <form> de cadastro: o reajuste tem formulário próprio. */}
        {initial?.id && (
          <HistoricoSalario
            employeeId={initial.id}
            employeeName={initial.name}
            historico={(initial.salaryHistory ?? []) as LinhaSalario[]}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Histórico de salário (mínimo) + botão "Registrar reajuste". */
function HistoricoSalario({
  employeeId,
  employeeName,
  historico,
}: {
  employeeId: string;
  employeeName: string;
  historico: LinhaSalario[];
}) {
  return (
    <div className="border-t pt-3 space-y-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">Histórico de salário</p>
        <ReajusteDialog employeeId={employeeId} employeeName={employeeName} />
      </div>
      {historico.length === 0 ? (
        <p className="text-xs text-muted-foreground">
          Nenhum reajuste registrado — a folha usa o salário do cadastro.
        </p>
      ) : (
        <ul className="text-xs space-y-1">
          {historico.map((h) => (
            <li key={h.id} className="flex justify-between gap-2">
              <span>
                a partir de {formatDateBR(h.validFrom)}
                {h.reason ? <span className="text-muted-foreground"> · {h.reason}</span> : null}
              </span>
              <span className="font-medium">{formatBRL(h.baseSalary)}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ReajusteDialog({ employeeId, employeeName }: { employeeId: string; employeeName: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm">
          <TrendingUp className="h-4 w-4 mr-1" /> Registrar reajuste
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader><DialogTitle>Reajuste — {employeeName}</DialogTitle></DialogHeader>
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await registrarReajuste(fd);
            if (!res.ok) return setError(res.error);
            if (res.warning) showUndoToast({ message: res.warning });
            setOpen(false);
          })}
          className="space-y-3"
        >
          <input type="hidden" name="employeeId" value={employeeId} />
          <div>
            <Label>Novo salário (R$) *</Label>
            <Input name="baseSalary" inputMode="decimal" required placeholder="0,00" />
          </div>
          <div>
            <Label>Vigência (a partir de) *</Label>
            <Input type="date" name="validFrom" required />
          </div>
          <div>
            <Label>Motivo *</Label>
            <Input name="reason" required placeholder="ex.: reajuste anual, promoção" />
          </div>
          <p className="text-xs text-muted-foreground">
            O reajuste vale nas folhas a partir do mês da vigência. Folhas já
            geradas não mudam; o cadastro passa a mostrar o novo valor quando a
            vigência começar.
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Salvando…" : "Registrar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function EmployeeActions({ employee }: { employee: any }) {
  const [pending, start] = useTransition();
  return (
    <div className="flex gap-1 justify-end">
      <EmployeeDialog initial={employee} trigger={
        <Button variant="ghost" size="icon" aria-label="Editar colaborador"><Pencil className="h-4 w-4" /></Button>
      } />
      <Button variant="ghost" size="icon" aria-label="Excluir colaborador" disabled={pending}
        onClick={async () => {
          if (!(await confirmAction({ title: `Excluir "${employee.name}"?`, destructive: true }))) return;
          start(async () => {
            const res = await deleteEmployee(employee.id);
            if (!res.ok) showUndoToast({ message: String(res.error) });
          });
        }}>
        <Trash2 className="h-4 w-4 text-destructive" />
      </Button>
    </div>
  );
}

// ===== Folha do mês =====

export function GeneratePayrollButton({
  month,
  year,
  exists = false,
}: {
  month: number;
  year: number;
  /** true quando a folha já foi gerada — vira "Atualizar" (puxa comissões novas) */
  exists?: boolean;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="flex flex-col items-end gap-1">
      <Button variant={exists ? "outline" : "default"} disabled={pending}
        onClick={() => start(async () => {
          const res = await ensurePayroll(month, year);
          if (!res.ok) setError(res.error);
        })}>
        {exists ? <RefreshCw className="h-4 w-4 mr-1" /> : <Play className="h-4 w-4 mr-1" />}
        {pending ? "Processando…" : exists ? "Atualizar folha" : "Gerar folha do mês"}
      </Button>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

// ===== Comissões =====

export function CommissionDialog({
  employees,
  clients,
  defaultMonth,
  defaultEmployeeId,
  trigger,
}: {
  employees: { id: string; name: string }[];
  clients: { id: string; name: string }[];
  defaultMonth: string; // "YYYY-MM"
  defaultEmployeeId?: string;
  trigger?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="outline">
            <Percent className="h-4 w-4 mr-1" /> Nova comissão
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader><DialogTitle>Registrar comissão</DialogTitle></DialogHeader>
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await saveCommission(fd);
            if (res.ok) setOpen(false); else setError(res.error);
          })}
          className="grid grid-cols-2 gap-3"
        >
          <div className="col-span-2">
            <Label>Colaborador *</Label>
            <Select name="employeeId" required defaultValue={defaultEmployeeId ?? ""}>
              <option value="">Selecione…</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Competência *</Label>
            <Input type="month" name="competencia" required defaultValue={defaultMonth} />
          </div>
          <div>
            <Label>Valor (R$)</Label>
            <Input name="amount" inputMode="decimal" placeholder="0,00" />
            <p className="text-[10px] text-muted-foreground mt-0.5">vazio = base × percentual</p>
          </div>
          <div>
            <Label>Base de cálculo (R$)</Label>
            <Input name="basisAmount" inputMode="decimal" placeholder="ex.: 5000,00" />
          </div>
          <div>
            <Label>Percentual (%)</Label>
            <Input name="rate" inputMode="decimal" placeholder="ex.: 10" />
          </div>
          <div className="col-span-2">
            <Label>Cliente (opcional)</Label>
            <Select name="clientId" defaultValue="">
              <option value="">—</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>{c.name}</option>
              ))}
            </Select>
          </div>
          <div className="col-span-2">
            <Label>Observação</Label>
            <Input name="notes" placeholder="ex.: venda contrato de tráfego junho" />
          </div>
          <p className="col-span-2 text-xs text-muted-foreground">
            A comissão entra na folha da competência ao clicar em “Gerar/Atualizar folha”
            e soma no total a pagar.
          </p>
          {error && <p className="col-span-2 text-sm text-destructive">{error}</p>}
          <DialogFooter className="col-span-2">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Salvando…" : "Registrar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteCommissionButton({ id }: { id: string }) {
  const [pending, start] = useTransition();
  return (
    <Button variant="ghost" size="icon" aria-label="Excluir comissão" disabled={pending}
      onClick={async () => {
        if (!(await confirmAction({ title: "Excluir esta comissão pendente?", destructive: true }))) return;
        start(async () => {
          const res = await deleteCommission(id);
          if (!res.ok) showUndoToast({ message: String(res.error) });
        });
      }}>
      <Trash2 className="h-4 w-4 text-destructive" />
    </Button>
  );
}

export function PayrollItemDialog({
  payrollId,
  employees,
  paid = false,
  trigger,
}: {
  payrollId: string;
  employees: { id: string; name: string }[];
  /** Folha já paga: o item entra A PAGAR (exige confirmação explícita). */
  paid?: boolean;
  trigger?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        {trigger ?? (
          <Button variant="outline" size="sm">
            <Plus className="h-4 w-4 mr-1" /> Adicionar item
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>{paid ? "Item em folha já paga" : "Item da folha"}</DialogTitle>
        </DialogHeader>
        {paid && (
          <p className="text-xs text-muted-foreground -mt-1">
            Esta folha já foi paga e o que foi pago não muda. O item novo entra
            como <strong>a pagar</strong> e só é pago depois, pelo botão
            &ldquo;Pagar itens pendentes&rdquo; (com a data e a forma do
            pagamento).
          </p>
        )}
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await addPayrollItem(fd);
            if (res.ok) setOpen(false); else setError(res.error);
          })}
          className="space-y-3"
        >
          <input type="hidden" name="payrollId" value={payrollId} />
          <div>
            <Label>Colaborador *</Label>
            <Select name="employeeId" required defaultValue="">
              <option value="">Selecione…</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.name}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Tipo</Label>
            <Select name="kind" defaultValue={paid ? "COMMISSION" : "BONUS"}>
              {Object.entries(ITEM_KIND_LABEL).map(([v, l]) => (
                <option key={v} value={v}>{l}</option>
              ))}
            </Select>
          </div>
          <div>
            <Label>Valor (R$) *</Label>
            <Input name="amount" inputMode="decimal" required placeholder="0,00" />
            <p className="text-xs text-muted-foreground mt-1">
              Descontos entram automaticamente como negativo no total.
            </p>
          </div>
          <div>
            <Label>Observação</Label>
            <Input name="notes" placeholder="opcional" />
          </div>
          {paid && (
            <label className="flex items-start gap-2 text-sm rounded-md border border-warning/30 bg-warning-soft p-2 text-warning-ink">
              <input type="checkbox" name="confirmarFolhaPaga" value="sim" required className="mt-1" />
              <span>
                Entendo que a folha já foi paga e que este item fica <strong>a pagar</strong>,
                para ser pago depois em &ldquo;Pagar itens pendentes&rdquo;.
              </span>
            </label>
          )}
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Salvando…" : "Adicionar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Editar linha da folha. Item ainda não pago: edição livre. Item já pago:
 * pede motivo; o valor pago não muda e a diferença entra como
 * "Ajuste de …" a pagar na mesma folha.
 */
export function EditItemDialog({
  item,
}: {
  item: { id: string; kind: string; amount: number; notes: string | null; paid: boolean; employeeName: string };
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="icon" aria-label="Editar item da folha">
          <Pencil className="h-4 w-4" />
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle>
            Editar {ITEM_KIND_LABEL[item.kind] ?? item.kind} — {item.employeeName}
          </DialogTitle>
        </DialogHeader>
        {item.paid && (
          <p className="text-xs text-muted-foreground -mt-1">
            Este item <strong>já foi pago</strong> ({formatBRL(item.amount)}) e o
            pagamento não é alterado. Se o valor mudar, a diferença entra como
            uma linha &ldquo;Ajuste de …&rdquo; <strong>a pagar</strong> nesta
            folha (ou Desconto, se for menor).
          </p>
        )}
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await updatePayrollItem(fd);
            if (!res.ok) return setError(res.error);
            if (res.warning) showUndoToast({ message: res.warning });
            setOpen(false);
          })}
          className="space-y-3"
        >
          <input type="hidden" name="id" value={item.id} />
          <div>
            <Label>{item.paid ? "Valor correto (R$) *" : "Valor (R$) *"}</Label>
            <Input name="amount" inputMode="decimal" required defaultValue={fmt(item.amount)} />
          </div>
          <div>
            <Label>Observação</Label>
            <Input name="notes" defaultValue={item.notes ?? ""} />
          </div>
          <div>
            <Label>Motivo{item.paid ? " *" : ""}</Label>
            <Input name="reason" required={item.paid}
              placeholder={item.paid ? "obrigatório para item pago" : "opcional"} />
          </div>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Salvando…" : "Salvar"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function DeleteItemButton({ id, kind }: { id: string; kind?: string }) {
  const [pending, start] = useTransition();
  return (
    <Button variant="ghost" size="icon" aria-label="Remover item da folha" disabled={pending}
      onClick={async () => {
        if (
          !(await confirmAction({
            title: "Remover este item da folha?",
            description:
              kind === "COMMISSION"
                ? "A comissão correspondente volta para “Aguardando folha”."
                : undefined,
            destructive: true,
          }))
        )
          return;
        start(async () => {
          const res = await deletePayrollItem(id);
          if (!res.ok) showUndoToast({ message: String(res.error) });
          else if (res.warning) showUndoToast({ message: res.warning });
        });
      }}>
      <Trash2 className="h-4 w-4 text-destructive" />
    </Button>
  );
}

export function PayrollStatusButtons({ runId, status }: { runId: string; status: string }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);

  function aprovar() {
    start(async () => {
      setError(null);
      const res = await setPayrollStatus(runId, "APPROVED");
      if (!res.ok) setError(res.error);
    });
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <div className="flex gap-2">
        {status === "DRAFT" && (
          <Button variant="outline" disabled={pending} onClick={aprovar}>
            <CheckCircle2 className="h-4 w-4 mr-1" /> Aprovar
          </Button>
        )}
        {status !== "PAID" && <MarcarPagaDialog runId={runId} />}
      </div>
      {error && <p className="text-xs text-destructive">{error}</p>}
    </div>
  );
}

/** "Marcar como paga": pede a data e a forma do pagamento. */
function MarcarPagaDialog({ runId }: { runId: string }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        <Button disabled={pending}>
          <BadgeDollarSign className="h-4 w-4 mr-1" /> Marcar como paga
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader><DialogTitle>Marcar folha como paga</DialogTitle></DialogHeader>
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await setPayrollStatus(runId, "PAID", {
              pagoEm: String(fd.get("pagoEm") ?? ""),
              formaPagamento: String(fd.get("formaPagamento") ?? ""),
            });
            if (res.ok) setOpen(false); else setError(res.error);
          })}
          className="space-y-3"
        >
          <CamposPagamento />
          <p className="text-xs text-muted-foreground">
            Cria a despesa da folha no financeiro com esta data, e todos os
            itens ficam &ldquo;Pago em&rdquo; esta data.
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Pagando…" : "Confirmar pagamento"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/**
 * "Pagar itens pendentes" de uma folha já paga: os itens lançados depois do
 * pagamento viram uma nova despesa vinculada à folha, na data e forma
 * informadas — o que já foi pago não muda.
 */
export function PayPendingItemsButton({
  runId,
  amount,
  competencia,
}: {
  runId: string;
  amount: number;
  competencia: string; // "MM/AAAA"
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  return (
    <Dialog open={open} onOpenChange={(o) => { setOpen(o); if (!o) setError(null); }}>
      <DialogTrigger asChild>
        <Button disabled={pending}>
          <BadgeDollarSign className="h-4 w-4 mr-1" />
          Pagar itens pendentes ({formatBRL(amount)})
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader><DialogTitle>Pagar itens pendentes — folha {competencia}</DialogTitle></DialogHeader>
        <form
          action={(fd) => start(async () => {
            setError(null);
            const res = await payPayrollComplement(runId, {
              pagoEm: String(fd.get("pagoEm") ?? ""),
              formaPagamento: String(fd.get("formaPagamento") ?? ""),
            });
            if (res.ok) setOpen(false); else setError(res.error);
          })}
          className="space-y-3"
        >
          <CamposPagamento />
          <p className="text-xs text-muted-foreground">
            Cria uma despesa de {formatBRL(amount)} vinculada à folha {competencia}
            (&ldquo;Folha {competencia} — itens pagos em DD/MM&rdquo;). O que já
            foi pago não muda.
          </p>
          {error && <p className="text-sm text-destructive">{error}</p>}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Cancelar</Button>
            <Button type="submit" disabled={pending}>{pending ? "Pagando…" : "Confirmar pagamento"}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
