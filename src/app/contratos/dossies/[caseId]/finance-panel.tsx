"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { adjustObligationAction, cancelOpenBillingsAction, confirmFinanceAction, endServiceAction, refreshFinanceProposalAction, startExpressRenewalAction } from "@/lib/actions/contract-finance";
import type { Proposal } from "@/lib/contract-finance/reconciliation";

/**
 * ABA "FINANCEIRO" (Etapa 8). Mostra a PROPOSTA de conciliação (acordo
 * candidato, parcelas × cobranças existentes, divergências) ANTES de qualquer
 * alteração; uma pessoa autorizada confirma. Assinatura não é pagamento.
 * Encerramento da prestação, ajustes e renovação são ações separadas.
 */

const brl = (c: number) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dia = (k: string | null) => (k ? `${k.slice(8, 10)}/${k.slice(5, 7)}/${k.slice(0, 4)}` : "—");
const ST: Record<string, string> = { PENDING: "em aberto", OVERDUE: "vencida", PARTIAL: "parcial", PAID: "paga", CANCELED: "cancelada", RENEGOTIATED: "renegociada" };
const ACAO: Record<string, string> = { KEEP: "já vinculada (mantida)", LINK: "vincular cobrança existente", CREATE: "criar cobrança", CHOOSE: "escolher" };

function useAcao() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, ok: (r: any) => string) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: ok(r) } : { ok: false, text: r.error ?? "Falha." });
    });
  return { msg, pending, run };
}
const Aviso = ({ msg }: { msg: { ok: boolean; text: string } | null }) => (msg ? <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p> : null);

export type FinanceView = {
  caseId: string;
  signedVersion: { id: string; number: number; source: string } | null;
  reconciliation: { id: string; state: string; decision: string | null; confirmedByLabel: string | null; confirmedAt: string | null } | null;
  proposal: Proposal | null;
  proposalHash: string | null;
  contract: { id: string; title: string; type: string; status: string; isTest: boolean; renewalOfContractId: string | null } | null;
  billings: { id: string; sequence: number | null; description: string | null; competence: string; dueDate: string; amountCents: number; paidCents: number; status: string; isTest: boolean }[];
  renewal: { policy: string; label: string; note: string; operating: boolean; renewalOf: { id: string; title: string } | null; renewals: { id: string; title: string; documentState: string }[] };
  service: { state: string; endDate: string | null; termsEnd: string | null; impact: { billingId: string; description: string | null; dueDate: string; status: string; amountCents: number; paidCents: number; impact: string; cancelable: boolean; obligation: boolean }[]; notice: string };
  perms: { edit: boolean; bill: boolean; editBilling: boolean };
};

export function FinancePanel({ f }: { f: FinanceView }) {
  return (
    <section className="space-y-4" aria-labelledby="fin-titulo">
      <h2 id="fin-titulo" className="text-base font-semibold">Financeiro</h2>
      <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">
        Vínculo explícito: dossiê → versão assinada → acordo financeiro → parcelas → cobranças. Assinatura <strong>não</strong> é pagamento: nada aqui registra recebimento (TCV antecipado só fica pago com o registro do pagamento em Recebimentos). Cobranças pagas e competências fechadas são preservadas.
      </p>
      <Reconciliation f={f} />
      {f.contract && <Linked f={f} />}
      <Renewal f={f} />
      <Service f={f} />
    </section>
  );
}

function Reconciliation({ f }: { f: FinanceView }) {
  const { msg, pending, run } = useAcao();
  const p = f.proposal;
  const [decisao, setDecisao] = useState<"LINK_EXISTING" | "CREATE_NEW">(p?.recommended.decision ?? "CREATE_NEW");
  const [acordo, setAcordo] = useState<string>(p?.recommended.financialContractId ?? p?.contractCandidates[0]?.id ?? "");
  const [escolhas, setEscolhas] = useState<Record<string, string>>({});
  const [ciente, setCiente] = useState(false);
  const [nota, setNota] = useState("");
  if (!f.signedVersion) return <p className="text-sm text-muted-foreground">Sem versão assinada (evidência do provedor) nem declaração legada: a conciliação financeira começa depois da assinatura.</p>;
  if (f.reconciliation?.state === "CONFIRMED") {
    return <p className="rounded-md border border-success p-2 text-sm">Conciliação confirmada por {f.reconciliation.confirmedByLabel} em {f.reconciliation.confirmedAt ? new Date(f.reconciliation.confirmedAt).toLocaleString("pt-BR") : "—"} ({f.reconciliation.decision === "LINK_EXISTING" ? "vinculou acordo existente" : "criou acordo"}).</p>;
  }
  if (!p) {
    return (
      <div className="space-y-2 rounded-md border p-3 text-sm">
        <p>A proposta de conciliação da v{f.signedVersion.number} ainda não foi preparada.</p>
        {f.perms.edit && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => refreshFinanceProposalAction(f.caseId, f.signedVersion!.id), () => "Proposta preparada. Recarregue.")}>Preparar proposta</Button>}
        <Aviso msg={msg} />
      </div>
    );
  }
  const divergeVinculada = p.items.some((i) => i.divergences.some((d) => /exige ajuste explícito/.test(d)));
  const faltaEscolha = p.items.some((i) => i.suggested.action === "CHOOSE" && !escolhas[String(i.sequence)]);
  const bloqueios = p.blockers;
  return (
    <div className="space-y-3 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">Prévia da conciliação — v{p.versionNumber}</h3>
        <Badge variant={p.environment === "sandbox" ? "warning" : p.environment === "legacy" ? "secondary" : "outline"}>{p.environment === "sandbox" ? "assinatura de SANDBOX" : p.environment === "legacy" ? "declaração legada" : "Clicksign produção"}</Badge>
        {p.isTest && !p.blockers.some((b) => /SANDBOX/.test(b)) && <Badge variant="warning">registros sintéticos de teste</Badge>}
      </div>
      <p className="text-xs text-muted-foreground">Cliente: {p.clientName ?? "—"} · {p.terms.modality} · total {brl(p.terms.totalCents)}{p.terms.monthlyCents ? ` · mensalidade ${brl(p.terms.monthlyCents)}` : ""} · {p.terms.installmentCount} parcela(s) · prestação {dia(p.terms.startDate)}–{dia(p.terms.endDate)}</p>
      {bloqueios.length > 0 && <ul className="list-disc rounded-md border border-warning p-2 pl-6 text-warning-ink">{bloqueios.map((b, i) => <li key={i}>{b}</li>)}</ul>}
      {p.warnings.length > 0 && <ul className="list-disc pl-6 text-xs text-muted-foreground">{p.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>}

      <fieldset className="space-y-2">
        <legend className="text-xs font-medium">Acordo financeiro</legend>
        {p.contractCandidates.map((c) => (
          <label key={c.id} className="flex items-start gap-2 rounded border p-2">
            <input type="radio" name="acordo" checked={decisao === "LINK_EXISTING" && acordo === c.id} onChange={() => { setDecisao("LINK_EXISTING"); setAcordo(c.id); }} />
            <span>
              <strong>{c.title}</strong> · {c.type} · {c.status} · {dia(c.startDate)}–{dia(c.endDate)} · total {brl(c.totalCents)}{c.isTest ? " · TESTE" : ""}
              <span className="block text-xs text-success">Critérios: {c.criteria.join("; ") || "—"}</span>
              {c.mismatches.length > 0 && <span className="block text-xs text-warning-ink">Divergências: {c.mismatches.join("; ")}</span>}
            </span>
          </label>
        ))}
        {!p.currentFinancialContractId && (
          <label className="flex items-start gap-2 rounded border p-2">
            <input type="radio" name="acordo" checked={decisao === "CREATE_NEW"} onChange={() => setDecisao("CREATE_NEW")} />
            <span>Criar acordo financeiro novo a partir da versão assinada (renovação automática desligada; só o cronograma explícito).</span>
          </label>
        )}
      </fieldset>

      <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-xs">
        <thead><tr className="text-left text-muted-foreground"><th className="p-1">Parcela</th><th className="p-1">Competência · vencimento</th><th className="p-1">Valor</th><th className="p-1">Cobrança no financeiro</th><th className="p-1">Ação</th></tr></thead>
        <tbody>
          {p.items.map((i) => (
            <tr key={i.sequence} className="border-t align-top">
              <td className="p-1">{i.sequence}/{p.items.length}</td>
              <td className="p-1">{i.competence} · {dia(i.adjustedDueDate)}{i.adjustedDueDate !== i.originalDueDate ? ` (original ${dia(i.originalDueDate)})` : ""}</td>
              <td className="p-1">{brl(i.amountCents)}</td>
              <td className="p-1">
                {i.existing && <span>{i.existing.description ?? i.existing.billingId} · {ST[i.existing.status] ?? i.existing.status} · {brl(i.existing.amountCents)}</span>}
                {!i.existing && i.candidates.length === 0 && <span className="text-muted-foreground">nenhuma cadastrada</span>}
                {i.candidates.map((c) => (
                  <span key={c.billingId} className="block">{c.description ?? c.billingId} · {ST[c.status] ?? c.status} · {brl(c.amountCents)} · {dia(c.dueDate)}{c.divergences.length ? <span className="block text-warning-ink">{c.divergences.join("; ")}</span> : null}</span>
                ))}
                {i.divergences.map((d, k) => <span key={k} className="block text-warning-ink">{d}</span>)}
              </td>
              <td className="p-1">
                {i.existing ? ACAO.KEEP : (i.candidates.length > 0) ? (
                  <Select aria-label={`Parcela ${i.sequence}`} value={escolhas[String(i.sequence)] ?? (i.suggested.billingId ?? "")} onChange={(e) => setEscolhas({ ...escolhas, [String(i.sequence)]: e.target.value })}>
                    {i.suggested.action === "CHOOSE" && <option value="">— escolha —</option>}
                    {i.candidates.map((c) => <option key={c.billingId} value={c.billingId}>vincular {c.description ?? c.billingId}</option>)}
                    <option value="CREATE">criar nova cobrança</option>
                  </Select>
                ) : ACAO.CREATE}
              </td>
            </tr>
          ))}
        </tbody>
      </table></div>
      {p.orphanObligations.length > 0 && <p className="text-xs text-warning-ink">Obrigações anteriores sem parcela nesta versão: {p.orphanObligations.map((o) => `${o.description ?? o.billingId} (${ST[o.status] ?? o.status})`).join("; ")} — não são canceladas sozinhas.</p>}
      {f.perms.edit && f.perms.bill ? (
        <div className="space-y-2 border-t pt-2">
          {divergeVinculada && (
            <label className="flex items-start gap-2 text-xs"><input type="checkbox" checked={ciente} onChange={(e) => setCiente(e.target.checked)} /> As cobranças já vinculadas com divergência ficam como estão; a diferença será tratada por ajuste explícito.</label>
          )}
          <Textarea aria-label="Observação" rows={2} value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Observação da conciliação (opcional)" />
          <Button size="sm" disabled={pending || bloqueios.length > 0 || faltaEscolha || (divergeVinculada && !ciente) || (decisao === "LINK_EXISTING" && !acordo)} onClick={() => run(() => confirmFinanceAction(f.caseId, f.reconciliation!.id, { decision: decisao, financialContractId: decisao === "LINK_EXISTING" ? acordo : null, choices: escolhas, expectedProposalHash: f.proposalHash!, acknowledgeDivergences: ciente, note: nota }), (r) => `Conciliação confirmada: ${r.created} cobrança(s) criada(s), ${r.linked} vinculada(s). Nenhum pagamento registrado. Recarregue.`)}>
            Confirmar conciliação financeira
          </Button>
          <p className="text-xs text-muted-foreground">Se o financeiro mudar entre esta prévia e a confirmação, nada é gravado e a prévia é refeita.</p>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">Confirmar exige as permissões “Editar contratos” e “Gerar cobrança”.</p>
      )}
      <Aviso msg={msg} />
    </div>
  );
}

function Linked({ f }: { f: FinanceView }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const divergentes = (f.proposal?.items ?? []).filter((i) => i.existing && i.divergences.some((d) => /exige ajuste explícito/.test(d)));
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <h3 className="font-semibold">Acordo vinculado</h3>
      <p><Link className="underline" href="/acordos">{f.contract!.title}</Link> · {f.contract!.type} · {f.contract!.status}{f.contract!.isTest ? " · TESTE (sintético)" : ""}{f.contract!.renewalOfContractId ? " · renovação de acordo anterior" : ""}</p>
      <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-xs">
        <thead><tr className="text-left text-muted-foreground"><th className="p-1">Parcela</th><th className="p-1">Competência</th><th className="p-1">Vencimento</th><th className="p-1">Valor</th><th className="p-1">Pago</th><th className="p-1">Estado</th></tr></thead>
        <tbody>{f.billings.map((b) => <tr key={b.id} className="border-t"><td className="p-1">{b.sequence ?? "—"}</td><td className="p-1">{b.competence}</td><td className="p-1">{dia(b.dueDate)}</td><td className="p-1">{brl(b.amountCents)}</td><td className="p-1">{brl(b.paidCents)}</td><td className="p-1">{ST[b.status] ?? b.status}{b.isTest ? " · teste" : ""}</td></tr>)}</tbody>
      </table></div>
      <p className="text-xs text-muted-foreground">Pagamentos são registrados em Recebimentos, pelo fluxo financeiro autorizado.</p>
      {divergentes.length > 0 && (
        <div className="space-y-1 border-t pt-2 text-xs">
          <p className="font-medium text-warning-ink">Cobranças que divergem da versão assinada (ajuste explícito, só em aberto e sem pagamento):</p>
          {divergentes.map((i) => (
            <div key={i.sequence} className="flex flex-wrap items-center gap-2">
              <span>Parcela {i.sequence}: {i.divergences.join(" ")}</span>
              {f.perms.editBilling && <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10} onClick={() => run(() => adjustObligationAction(f.caseId, i.sequence, nota), () => "Cobrança ajustada ao cronograma assinado.")}>Ajustar parcela {i.sequence}</Button>}
            </div>
          ))}
          {f.perms.editBilling && <Input aria-label="Motivo do ajuste" value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Motivo do ajuste (mínimo 10 caracteres)" />}
        </div>
      )}
      <Aviso msg={msg} />
    </div>
  );
}

function Renewal({ f }: { f: FinanceView }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const r = f.renewal;
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <h3 className="font-semibold">Renovação</h3>
      <p>{r.label}. <span className="text-xs text-muted-foreground">{r.note}</span></p>
      {r.renewalOf && <p className="text-xs">Este dossiê renova <Link className="underline" href={`/contratos/dossies/${r.renewalOf.id}`}>{r.renewalOf.title}</Link>.</p>}
      {r.renewals.map((x) => <p key={x.id} className="text-xs">Renovado em <Link className="underline" href={`/contratos/dossies/${x.id}`}>{x.title}</Link> ({x.documentState}).</p>)}
      {f.signedVersion && f.signedVersion.source !== "CLICKSIGN" && <p className="text-xs text-muted-foreground">Renovação expressa por este fluxo exige versão assinada com evidência do provedor (declaração legada não basta): crie o novo dossiê manualmente.</p>}
      {f.perms.edit && f.signedVersion?.source === "CLICKSIGN" && !r.renewals.some((x) => x.documentState !== "CANCELED") && (
        <div className="space-y-1">
          <Textarea aria-label="Condições da renovação" rows={2} value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Condições/motivo da renovação expressa (obrigatório)" />
          <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10} onClick={() => run(() => startExpressRenewalAction(f.caseId, nota), (x) => `Novo dossiê de renovação criado (revisão, aprovação, assinatura e conciliação próprias). Abra: /contratos/dossies/${x.caseId}`)}>Iniciar renovação expressa</Button>
          <p className="text-xs text-muted-foreground">Cria o próximo ciclo como NOVO dossiê vinculado. Nada é cobrado, enviado ou renovado automaticamente.</p>
        </div>
      )}
      <Aviso msg={msg} />
    </div>
  );
}

function Service({ f }: { f: FinanceView }) {
  const { msg, pending, run } = useAcao();
  const [tipo, setTipo] = useState<"ENDED" | "TERMINATED">("ENDED");
  const [data, setData] = useState(f.service.termsEnd ?? "");
  const [nota, setNota] = useState("");
  const [sel, setSel] = useState<string[]>([]);
  const [motivo, setMotivo] = useState("");
  const encerrada = f.service.state === "ENDED" || f.service.state === "TERMINATED";
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <h3 className="font-semibold">Prestação do serviço</h3>
      <p>Estado: <strong>{({ PLANNED: "prevista", ACTIVE: "em andamento", ENDED: "terminada", TERMINATED: "rescindida" } as Record<string, string>)[f.service.state] ?? f.service.state}</strong>{f.service.endDate ? ` em ${dia(f.service.endDate)}` : ""}. Término contratado: {dia(f.service.termsEnd)}.</p>
      <p className="text-xs text-muted-foreground">{f.service.notice} Cancelar o envelope de assinatura é outra ação (etapa Assinatura).</p>
      {f.service.impact.length > 0 && (
        <div className="overflow-x-auto"><table className="w-full min-w-[560px] text-xs">
          <thead><tr className="text-left text-muted-foreground"><th className="p-1"></th><th className="p-1">Cobrança</th><th className="p-1">Vencimento</th><th className="p-1">Valor / pago</th><th className="p-1">Impacto</th></tr></thead>
          <tbody>
            {f.service.impact.map((l) => (
              <tr key={l.billingId} className="border-t align-top">
                <td className="p-1">{l.cancelable && f.perms.editBilling && <input type="checkbox" aria-label="Selecionar para cancelamento explícito" checked={sel.includes(l.billingId)} onChange={(e) => setSel(e.target.checked ? [...sel, l.billingId] : sel.filter((x) => x !== l.billingId))} />}</td>
                <td className="p-1">{l.description}</td><td className="p-1">{dia(l.dueDate)}</td><td className="p-1">{brl(l.amountCents)} / {brl(l.paidCents)}</td><td className="p-1">{l.impact}</td>
              </tr>
            ))}
          </tbody>
        </table></div>
      )}
      {f.perms.edit && !encerrada && (
        <div className="flex flex-wrap items-end gap-2 border-t pt-2">
          <Select aria-label="Tipo de encerramento" value={tipo} onChange={(e) => setTipo(e.target.value as any)} className="w-auto"><option value="ENDED">Término</option><option value="TERMINATED">Rescisão</option></Select>
          <Input aria-label="Data de encerramento" type="date" value={data} onChange={(e) => setData(e.target.value)} className="w-auto" />
          <Input aria-label="Motivo" value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Motivo (obrigatório)" className="min-w-[220px] flex-1" />
          <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10 || !data} onClick={() => run(() => endServiceAction(f.caseId, { kind: tipo, endDate: data, note: nota }), () => "Prestação encerrada. Nenhuma cobrança foi alterada.")}>Encerrar prestação</Button>
        </div>
      )}
      {f.perms.editBilling && sel.length > 0 && (
        <div className="flex flex-wrap items-end gap-2 border-t pt-2">
          <Input aria-label="Motivo do cancelamento" value={motivo} onChange={(e) => setMotivo(e.target.value)} placeholder="Motivo do cancelamento das cobranças selecionadas" className="min-w-[260px] flex-1" />
          <Button size="sm" variant="destructive" disabled={pending || motivo.trim().length < 10} onClick={() => run(() => cancelOpenBillingsAction(f.caseId, sel, motivo), (r) => `${r.results.filter((x: any) => x.ok).length} cobrança(s) cancelada(s); ${r.results.filter((x: any) => !x.ok).length} recusada(s).`)}>Cancelar {sel.length} cobrança(s) sem pagamento</Button>
        </div>
      )}
      <Aviso msg={msg} />
    </div>
  );
}
