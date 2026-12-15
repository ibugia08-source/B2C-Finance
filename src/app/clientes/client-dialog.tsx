"use client";
import { useEffect, useState, useTransition } from "react";
import { z } from "zod";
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
import { Textarea } from "@/components/ui/textarea";
import {
  saveClient, getClientForEdit, listEmployeeOptions, previewChangeToTcv, changeClientToTcv,
} from "@/lib/actions/clients";
import type { PreviaMudancaTcv } from "@/lib/services/client-lifecycle";
import { listNicheOptions } from "@/lib/actions/niches";
import { Plus } from "lucide-react";
import { formatBRL, formatDateInput, parseBRL } from "@/lib/format";
import { PRAZO_INDETERMINADO } from "@/lib/renewal-expectation";
import { CLIENT_STATUSES, CLIENT_STATUS_LABEL } from "./_meta";

/** Parse tolerante de dinheiro pt-BR ("1.500,00" → 1500) só para validar > 0. */
const looseMoney = (s: string) => parseBRL(String(s));

// Validação client-side (espelha a Server Action; strings do formulário).
// Regras condicionais por modalidade (Bloco 1 §7).
const FormSchema = z
  .object({
    name: z.string().trim().min(1, "Informe o nome do cliente."),
    legalName: z.string(),
    document: z.string(),
    email: z
      .union([z.string().trim().email("E-mail inválido."), z.literal("")])
      .default(""),
    phone: z.string(),
    nicheId: z.string(),
    city: z.string(),
    state: z.string().trim().max(2, "Use a sigla da UF (ex.: BA)"),
    address: z.string(),
    legalRepresentative: z.string(),
    origin: z.string(),
    salesOwnerId: z.string(),
    opsOwner: z.string(),
    status: z.string(),
    // Modalidade — decide quais campos são exigidos.
    paymentModel: z.string(), // "" | "MRR" | "TCV"
    monthlyValue: z.string(), // MRR
    totalContractValue: z.string(), // TCV
    paymentDay: z
      .string()
      .refine(
        (v) => v === "" || (parseInt(v, 10) >= 1 && parseInt(v, 10) <= 31),
        "Dia entre 1 e 31."
      ),
    contractMonths: z.string(),
    startedAt: z.string(),
    tags: z.string(),
    notes: z.string(),
  })
  .superRefine((v, ctx) => {
    if (v.paymentModel === "MRR") {
      if (looseMoney(v.monthlyValue) <= 0)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["monthlyValue"],
          message: "Informe o valor mensal recorrente (maior que zero).",
        });
      if (v.paymentDay === "")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["paymentDay"],
          message: "Informe o dia recorrente de pagamento.",
        });
    }
    if (v.paymentModel === "TCV") {
      if (looseMoney(v.totalContractValue) <= 0)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["totalContractValue"],
          message: "Informe o valor total do contrato (maior que zero).",
        });
      if (v.contractMonths === PRAZO_INDETERMINADO)
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contractMonths"],
          message: "TCV é um valor fechado por um prazo: escolha o prazo em meses.",
        });
      else if (v.contractMonths === "")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["contractMonths"],
          message: "Informe o prazo do contrato (meses).",
        });
      if (v.startedAt === "")
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["startedAt"],
          message: "Informe a data de entrada/fechamento.",
        });
    }
  });
type FormValues = z.infer<typeof FormSchema>;
const FORM_KEYS = Object.keys(FormSchema.innerType().shape) as (keyof FormValues)[];

/** Formata dinheiro para o input: number → "1500,00"; string (form/IA) intacta. */
function moneyStr(v: any): string {
  if (v == null || v === "") return "";
  if (typeof v === "number") return v.toFixed(2).replace(".", ",");
  return String(v);
}

function toFormValues(src: any): FormValues {
  return {
    name: src?.name ?? "",
    legalName: src?.legalName ?? "",
    document: src?.document ?? "",
    email: src?.email ?? "",
    phone: src?.phone ?? "",
    nicheId: src?.nicheId ?? "",
    city: src?.city ?? "",
    state: src?.state ?? "",
    address: src?.address ?? "",
    legalRepresentative: src?.legalRepresentative ?? "",
    origin: src?.origin ?? "",
    // Responsável só em TEXTO (importação antiga): o select abre nele, e não
    // em "sem responsável" — senão salvar qualquer campo apagava o nome.
    salesOwnerId: src?.salesOwnerId ?? (src?.salesOwner ? "__texto__" : ""),
    opsOwner: src?.opsOwner ?? "",
    status: src?.status ?? "ACTIVE",
    // Aceita `modality` (cadastro/edição) ou `paymentModel` (pré-fill da IA).
    paymentModel: src?.modality ?? src?.paymentModel ?? "",
    monthlyValue: moneyStr(src?.monthlyValue),
    // Aceita `totalContractValue` (cadastro) ou `contractTotal` (pré-fill da IA).
    totalContractValue: moneyStr(src?.totalContractValue ?? src?.contractTotal),
    paymentDay: src?.paymentDay != null ? String(src.paymentDay) : "",
    contractMonths: src?.contractIndefinite
      ? PRAZO_INDETERMINADO
      : src?.contractMonths != null ? String(src.contractMonths) : "",
    startedAt: src?.startedAt ? formatDateInput(src.startedAt) : "",
    tags: Array.isArray(src?.tags) ? src.tags.join(", ") : "",
    notes: src?.notes ?? "",
  };
}

export function ClientDialog({
  initial,
  trigger,
}: {
  initial?: any;
  trigger?: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [serverError, setServerError] = useState<string | null>(null);
  // Cadastro deduplica (02 §4.1). Nome repetido não é erro definitivo:
  // pode haver duas empresas com o mesmo nome. Quando o servidor devolve
  // DUPLICADO_NOME, oferecemos confirmar em vez de barrar de vez.
  const [nomeDuplicado, setNomeDuplicado] = useState(false);
  const [errors, setErrors] = useState<Partial<Record<keyof FormValues, string>>>({});
  const [pending, start] = useTransition();
  // Fluxo "Mudar para TCV" (só na edição de cliente MRR).
  const [tcv, setTcv] = useState<TcvStep | null>(null);
  const isNew = !initial?.id;
  // Em edição, a lista passa uma projeção enxuta — carregamos o registro
  // COMPLETO ao abrir para não sobrescrever campos com vazio ao salvar.
  const [data, setData] = useState<any>(initial);
  const [loaded, setLoaded] = useState<boolean>(isNew);

  // Valores default dos inputs (não-controlados). O `key` no <form> força
  // remount quando o registro completo chega, repopulando os campos.
  const dv = toFormValues(data);
  const [paymentModel, setPaymentModel] = useState<string>(dv.paymentModel);

  // Colaboradores ativos (Folha) para o select de Responsável — fetch ao abrir,
  // no mesmo padrão do registro completo. `null` = ainda não carregado.
  const [employees, setEmployees] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (!open || employees) return;
    let active = true;
    listEmployeeOptions().then((list) => {
      if (active) setEmployees(list);
    });
    return () => {
      active = false;
    };
  }, [open, employees]);

  // Nichos do catálogo (Configurações) — o campo é lista, nunca texto livre.
  const [niches, setNiches] = useState<{ id: string; name: string }[] | null>(null);
  useEffect(() => {
    if (!open || niches) return;
    let active = true;
    listNicheOptions().then((list) => {
      if (active) setNiches(list);
    });
    return () => {
      active = false;
    };
  }, [open, niches]);

  useEffect(() => {
    if (!open || isNew || loaded) return;
    let active = true;
    (async () => {
      const full = await getClientForEdit(initial.id);
      if (active && full) {
        setData(full);
        setPaymentModel(toFormValues(full).paymentModel);
        setLoaded(true);
      }
    })();
    return () => {
      active = false;
    };
  }, [open, isNew, loaded, initial?.id]);

  function onSubmit(e: React.FormEvent<HTMLFormElement>, permitirDuplicado = false) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const raw = Object.fromEntries(
      FORM_KEYS.map((k) => [k, String(fd.get(k) ?? "")])
    );
    const parsed = FormSchema.safeParse(raw);
    if (!parsed.success) {
      const next: Partial<Record<keyof FormValues, string>> = {};
      for (const issue of parsed.error.issues) {
        const field = issue.path[0] as keyof FormValues;
        if (field && !next[field]) next[field] = issue.message;
      }
      setErrors(next);
      return;
    }
    setErrors({});
    const out = new FormData();
    if (initial?.id) out.set("id", initial.id);
    for (const [k, v] of Object.entries(parsed.data)) out.set(k, v);
    if (permitirDuplicado) out.set("permitirDuplicado", "1");
    // MRR → TCV na edição: em vez de só trocar o campo, abre o fluxo
    // "Mudar para TCV" (prévia + confirmação). O resto do cadastro é salvo
    // depois que a mudança for confirmada.
    if (!isNew && data?.modality === "MRR" && parsed.data.paymentModel === "TCV") {
      const months = parseInt(parsed.data.contractMonths, 10);
      setTcv({
        out,
        totalValue: parsed.data.totalContractValue,
        months: Number.isFinite(months) ? months : null,
        competence: competenciaAtual(),
      });
      setServerError(null);
      return;
    }
    start(async () => {
      setServerError(null);
      const res = await saveClient(out);
      if (res.ok) {
        setOpen(false);
        setNomeDuplicado(false);
      } else {
        setServerError(res.error);
        setNomeDuplicado(res.code === "DUPLICADO_NOME");
      }
    });
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          setServerError(null);
          setErrors({});
          setTcv(null);
        }
      }}
    >
      <DialogTrigger asChild>
        {trigger ?? (
          <Button>
            <Plus className="h-4 w-4 mr-1" /> Cadastrar novo cliente
          </Button>
        )}
      </DialogTrigger>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{initial?.id ? "Editar cliente" : "Cadastrar novo cliente"}</DialogTitle>
        </DialogHeader>
        {tcv && initial?.id && (
          <MudancaTcvStep
            clientId={initial.id}
            step={tcv}
            onChange={setTcv}
            onCancel={() => setTcv(null)}
            onDone={() => {
              setTcv(null);
              setOpen(false);
            }}
          />
        )}
        <form
          key={`${loaded ? "full" : "lite"}-${employees ? "emps" : "sem-emps"}`}
          onSubmit={onSubmit}
          className={`grid grid-cols-1 sm:grid-cols-2 gap-3${tcv ? " hidden" : ""}`}
        >
          {/* ===== Campos principais — o essencial para operar ===== */}
          <div className="col-span-full">
            <Label>Nome do cliente *</Label>
            <Input name="name" defaultValue={dv.name} placeholder="ex.: Clínica Sorriso" />
            {errors.name && <FieldError msg={errors.name} />}
          </div>

          <div>
            <Label>WhatsApp / Telefone</Label>
            <Input name="phone" defaultValue={dv.phone} placeholder="(71) 9 9999-9999" />
          </div>
          <div>
            <Label>E-mail</Label>
            <Input type="email" name="email" defaultValue={dv.email} placeholder="contato@cliente.com" />
            {errors.email && <FieldError msg={errors.email} />}
          </div>

          <div>
            <Label>Status</Label>
            {isNew ? (
              <Select name="status" defaultValue={dv.status}>
                {CLIENT_STATUSES.filter((s) => s !== "LEAD").map((s) => (
                  <option key={s} value={s}>
                    {CLIENT_STATUS_LABEL[s]}
                  </option>
                ))}
              </Select>
            ) : (
              <>
                {/* Status tem VIGÊNCIA (26/09/2026): editar o cadastro não troca
                    o status — isso é o botão "Alterar status", com data. */}
                <input type="hidden" name="status" value={dv.status} />
                <Select value={dv.status} disabled aria-readonly>
                  {CLIENT_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {CLIENT_STATUS_LABEL[s]}
                    </option>
                  ))}
                </Select>
                <p className="mt-1 text-xs text-muted-foreground">
                  Para mudar, use &quot;Alterar status&quot; — a mudança vale a partir de uma data e preserva os meses anteriores.
                </p>
              </>
            )}
          </div>
          <div>
            <Label>Responsável</Label>
            <Select name="salesOwnerId" defaultValue={dv.salesOwnerId}>
              <option value="">— sem responsável —</option>
              {/* Vínculo atual com colaborador fora da lista (inativo):
                  mantém a option para não perder o vínculo ao salvar. */}
              {dv.salesOwnerId === "__texto__" && (
                <option value="__texto__">
                  {data?.salesOwner} (sem cadastro de colaborador)
                </option>
              )}
              {dv.salesOwnerId && dv.salesOwnerId !== "__texto__" &&
                !(employees ?? []).some((e) => e.id === dv.salesOwnerId) && (
                  <option value={dv.salesOwnerId}>
                    {data?.salesOwner ?? "(colaborador inativo)"}
                  </option>
                )}
              {(employees ?? []).map((e) => (
                <option key={e.id} value={e.id}>
                  {e.name}
                </option>
              ))}
            </Select>
            {employees && employees.length === 0 && (
              <p className="mt-1 text-[11px] text-muted-foreground">
                Cadastre colaboradores na Folha para escolher aqui.
              </p>
            )}
          </div>

          {/* ===== Modalidade & cobrança — campos dinâmicos por MRR/TCV ===== */}
          <div className="col-span-full rounded-lg border bg-muted/30 p-3 grid grid-cols-1 sm:grid-cols-2 gap-3">
            <p className="col-span-full text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Modalidade e cobrança
            </p>
            <div>
              <Label>Modalidade</Label>
              <Select
                name="paymentModel"
                value={paymentModel}
                onChange={(e) => setPaymentModel(e.target.value)}
              >
                <option value="">— definir depois —</option>
                <option value="MRR">MRR — mensalidade recorrente</option>
                <option value="TCV">TCV — valor fechado (pago no ato)</option>
              </Select>
            </div>
            <div>
              <Label>
                {paymentModel === "TCV" ? "Entrada / fechamento *" : "Entrada"}
              </Label>
              <Input type="date" name="startedAt" defaultValue={dv.startedAt} />
              {errors.startedAt && <FieldError msg={errors.startedAt} />}
            </div>

            {paymentModel === "MRR" && (
              <>
                <div>
                  <Label>Valor mensal recorrente (R$) *</Label>
                  <Input
                    name="monthlyValue"
                    defaultValue={dv.monthlyValue}
                    inputMode="decimal"
                    placeholder="ex.: 1.500,00"
                  />
                  {errors.monthlyValue && <FieldError msg={errors.monthlyValue} />}
                </div>
                <div>
                  <Label>Dia recorrente de pagamento *</Label>
                  <Input
                    type="number"
                    min={1}
                    max={31}
                    name="paymentDay"
                    defaultValue={dv.paymentDay}
                    placeholder="ex.: 10"
                  />
                  {errors.paymentDay && <FieldError msg={errors.paymentDay} />}
                </div>
                <div>
                  <Label>Prazo do contrato</Label>
                  <TermField defaultValue={dv.contractMonths} allowIndefinite />
                  {errors.contractMonths && <FieldError msg={errors.contractMonths} />}
                </div>
                <p className="col-span-full text-xs text-muted-foreground">
                  MRR é uma mensalidade recorrente. Este cliente entra todos os
                  meses na lista de recebimentos enquanto estiver ativo.
                </p>
              </>
            )}

            {paymentModel === "TCV" && (
              <>
                <div>
                  <Label>Valor total do contrato (R$) *</Label>
                  <Input
                    name="totalContractValue"
                    defaultValue={dv.totalContractValue}
                    inputMode="decimal"
                    placeholder="ex.: 3.000,00"
                  />
                  {errors.totalContractValue && (
                    <FieldError msg={errors.totalContractValue} />
                  )}
                </div>
                <div>
                  <Label>Prazo do contrato *</Label>
                  <TermField defaultValue={dv.contractMonths} />
                  {errors.contractMonths && <FieldError msg={errors.contractMonths} />}
                </div>
                <p className="col-span-full text-xs text-muted-foreground">
                  TCV é um pagamento único do contrato. O valor entra
                  integralmente no mês de fechamento e não é dividido nos meses
                  seguintes. Na renovação, o cliente paga o valor cheio de novo.
                </p>
              </>
            )}
          </div>

          {/* ===== Avançado — dados fiscais, contratuais e internos ===== */}
          <details className="col-span-full rounded-lg border">
            <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium text-muted-foreground hover:text-foreground">
              Avançado — dados fiscais, endereço e detalhes internos (opcional)
            </summary>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 pt-1">
              <div>
                <Label>Razão social</Label>
                <Input name="legalName" defaultValue={dv.legalName} />
              </div>
              <div>
                <Label>CNPJ / CPF</Label>
                <Input name="document" defaultValue={dv.document} placeholder="00.000.000/0000-00" />
              </div>
              <div>
                <Label>Nicho</Label>
                <Select name="nicheId" defaultValue={dv.nicheId}>
                  <option value="">— sem nicho —</option>
                  {dv.nicheId && !(niches ?? []).some((n) => n.id === dv.nicheId) && (
                    <option value={dv.nicheId}>{data?.segment ?? "(nicho atual)"}</option>
                  )}
                  {(niches ?? []).map((n) => (
                    <option key={n.id} value={n.id}>{n.name}</option>
                  ))}
                </Select>
                {niches && niches.length === 0 && (
                  <p className="mt-1 text-[11px] text-muted-foreground">
                    Nenhum nicho cadastrado. O administrador cadastra em Configurações.
                  </p>
                )}
              </div>
              <div className="grid grid-cols-3 gap-2">
                <div className="col-span-2">
                  <Label>Cidade</Label>
                  <Input name="city" defaultValue={dv.city} />
                </div>
                <div>
                  <Label>UF</Label>
                  <Input name="state" defaultValue={dv.state} maxLength={2} placeholder="BA" />
                  {errors.state && <FieldError msg={errors.state} />}
                </div>
              </div>
              <div>
                <Label>Endereço (usado nos contratos)</Label>
                <Input name="address" defaultValue={dv.address} placeholder="rua, nº, bairro, cidade/UF" />
              </div>
              <div>
                <Label>Representante legal</Label>
                <Input name="legalRepresentative" defaultValue={dv.legalRepresentative} placeholder="quem assina o contrato" />
              </div>
              <div>
                <Label>Origem</Label>
                <Input name="origin" defaultValue={dv.origin} placeholder="indicação, tráfego, orgânico…" />
              </div>
              <div>
                <Label>Responsável operacional</Label>
                <Input name="opsOwner" defaultValue={dv.opsOwner} />
              </div>
              <div className="col-span-full">
                <Label>Tags</Label>
                <Input name="tags" defaultValue={dv.tags} placeholder="vip, mensal, tráfego" />
                <p className="text-xs text-muted-foreground mt-1">Separe por vírgula.</p>
              </div>
              <div className="col-span-full">
                <Label>Observações</Label>
                <Textarea name="notes" defaultValue={dv.notes} />
              </div>
            </div>
          </details>

          {serverError && (
            <div className="col-span-full">
              <p className="text-body text-destructive">{serverError}</p>
              {nomeDuplicado && (
                <button
                  type="button"
                  className="mt-1.5 rounded-pill border border-warning/40 bg-warning-soft px-3 py-1 text-caption font-medium text-foreground transition-colors duration-fast hover:bg-warning/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onClick={(ev) => {
                    const form = (ev.currentTarget as HTMLElement).closest("form");
                    if (form) onSubmit({ preventDefault() {}, currentTarget: form } as any, true);
                  }}
                >
                  São empresas diferentes — cadastrar mesmo assim
                </button>
              )}
            </div>
          )}

          <DialogFooter className="col-span-full">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button type="submit" disabled={pending || !loaded}>
              {pending ? "Salvando…" : !loaded ? "Carregando…" : "Salvar"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

type TcvStep = {
  /** O resto do cadastro, salvo depois que a mudança for confirmada. */
  out: FormData;
  totalValue: string;
  months: number | null;
  competence: string;
};

function competenciaAtual(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

const compBR = (c: string) => `${c.slice(5, 7)}/${c.slice(0, 4)}`;

/**
 * MUDAR PARA TCV (plano 4.2): prévia do que acontece — contrato MRR
 * encerrado, mensalidades sem pagamento canceladas (vão para "Removidos do
 * mês"), pagas mantidas, cobrança TCV criada — e confirmação explícita.
 */
function MudancaTcvStep({
  clientId,
  step,
  onChange,
  onCancel,
  onDone,
}: {
  clientId: string;
  step: TcvStep;
  onChange: (s: TcvStep) => void;
  onCancel: () => void;
  onDone: () => void;
}) {
  const [previa, setPrevia] = useState<PreviaMudancaTcv | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [carregando, startLoad] = useTransition();
  const [salvando, startSave] = useTransition();

  const entrada = {
    clientId,
    totalValue: step.totalValue,
    months: step.months,
    competence: step.competence,
  };

  useEffect(() => {
    let ativo = true;
    setErro(null);
    startLoad(async () => {
      const r = await previewChangeToTcv(entrada);
      if (!ativo) return;
      if (r.ok && "previa" in r) setPrevia(r.previa);
      else {
        setPrevia(null);
        setErro((r as { error: string }).error);
      }
    });
    return () => {
      ativo = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clientId, step.competence, step.totalValue, step.months]);

  function confirmar() {
    startSave(async () => {
      const r = await changeClientToTcv(entrada);
      if (!r.ok) {
        setErro(r.error);
        return;
      }
      // Demais campos do formulário (nome, contato…): a modalidade já é TCV.
      const s = await saveClient(step.out);
      if (!s.ok) {
        setErro(`A mudança para TCV foi feita, mas o restante do cadastro não foi salvo: ${s.error}`);
        return;
      }
      onDone();
    });
  }

  return (
    <div className="space-y-3 text-sm">
      <p className="font-medium">Mudar de MRR para TCV</p>
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <Label>Valor total</Label>
          <p className="tabular-nums">{step.totalValue}</p>
        </div>
        <div>
          <Label>Prazo</Label>
          <p>{step.months ? `${step.months} meses` : "—"}</p>
        </div>
        <div>
          <Label>Competência da cobrança TCV</Label>
          <Input
            type="month"
            value={step.competence}
            onChange={(e) => e.target.value && onChange({ ...step, competence: e.target.value })}
          />
        </div>
      </div>

      {carregando && <p className="text-muted-foreground">Montando a prévia…</p>}
      {previa && (
        <ul className="list-disc pl-5 space-y-1">
          <li>
            Contrato(s) MRR encerrado(s) (sem apagar):{" "}
            {previa.contratosAEncerrar.length === 0
              ? "nenhum"
              : previa.contratosAEncerrar.map((c) => c.title).join(", ")}
          </li>
          <li>
            Mensalidades sem pagamento canceladas ({previa.cobrancasACancelar.length}) — ficam em
            &quot;Removidos do mês&quot;
            {previa.cobrancasACancelar.length > 0 &&
              `: ${previa.cobrancasACancelar.map((b) => compBR(b.competence)).join(", ")}`}
          </li>
          {previa.cobrancasMantidas.length > 0 && (
            <li>
              Mensalidades com pagamento mantidas ({previa.cobrancasMantidas.length}):{" "}
              {previa.cobrancasMantidas.map((b) => compBR(b.competence)).join(", ")}
            </li>
          )}
          <li>
            Cobrança TCV criada: {formatBRL(previa.novaCobranca.amount)} em{" "}
            {compBR(previa.novaCobranca.competence)}, vencimento{" "}
            {new Date(previa.novaCobranca.dueDate).toLocaleDateString("pt-BR")}
          </li>
          {previa.termo.abreNovo && <li>Termo comercial MRR encerrado e termo TCV aberto.</li>}
          {previa.avisos.map((a) => (
            <li key={a} className="text-muted-foreground">{a}</li>
          ))}
        </ul>
      )}
      {erro && <p className="text-destructive">{erro}</p>}

      <DialogFooter>
        <Button type="button" variant="outline" onClick={onCancel} disabled={salvando}>
          Voltar
        </Button>
        <Button type="button" onClick={confirmar} disabled={!previa || salvando || carregando}>
          {salvando ? "Aplicando…" : "Confirmar mudança para TCV"}
        </Button>
      </DialogFooter>
    </div>
  );
}

const TERM_PRESETS = ["1", "3", "6", "12", "24"];

/**
 * Prazo do contrato em lista suspensa: meses prontos, "Indeterminado" (só
 * MRR — sem término, ativo até ser dado como perdido, fora de Renovações
 * até ser agendado) ou outro número de meses. Envia `contractMonths`.
 */
function TermField({ defaultValue, allowIndefinite = false }: { defaultValue: string; allowIndefinite?: boolean }) {
  const inicial =
    defaultValue === "" || TERM_PRESETS.includes(defaultValue) ||
    (allowIndefinite && defaultValue === PRAZO_INDETERMINADO)
      ? defaultValue
      : "outro";
  const [choice, setChoice] = useState(inicial);
  const [custom, setCustom] = useState(inicial === "outro" && /^\d+$/.test(defaultValue) ? defaultValue : "");
  const value = choice === "outro" ? custom : choice;
  return (
    <>
      <Select aria-label="Prazo do contrato" value={choice} onChange={(e) => setChoice(e.target.value)}>
        <option value="">— não informado —</option>
        {TERM_PRESETS.map((m) => (
          <option key={m} value={m}>{m} {m === "1" ? "mês" : "meses"}</option>
        ))}
        {allowIndefinite && <option value={PRAZO_INDETERMINADO}>Indeterminado</option>}
        <option value="outro">Outro prazo…</option>
      </Select>
      {choice === "outro" && (
        <Input
          className="mt-1.5"
          type="number"
          min={1}
          aria-label="Prazo em meses"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
          placeholder="meses, ex.: 18"
        />
      )}
      <input type="hidden" name="contractMonths" value={value} />
      {choice === PRAZO_INDETERMINADO && (
        <p className="mt-1 text-xs text-muted-foreground">
          Sem término: fica ativo até ser dado como perdido e só entra em Renovações se for agendado.
        </p>
      )}
    </>
  );
}

function FieldError({ msg }: { msg?: string }) {
  return <p className="text-xs text-destructive mt-1">{msg}</p>;
}
