"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { decideLegacyContractAction, keepClientsSeparateAction } from "@/lib/actions/contract-finance";

type Inv = {
  contracts: { contract: { id: string; title: string; type: string; status: string; startDate: string; endDate: string | null; totalCents: number; monthlyCents: number; autoRenew: boolean }; client: { id: string; name: string }; candidates: { kind: string; id: string; label: string; criteria: string[]; mismatches: string[]; legacySigned: boolean }[]; needsChoice: boolean }[];
  duplicates: { a: { id: string; name: string }; b: { id: string; name: string }; reasons: string[] }[];
  legacyDeclarations: { id: string; name: string; clientId: string | null; caseId: string | null; note: string }[];
};
const brl = (c: number) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
const dia = (k: string | null) => (k ? `${k.slice(8, 10)}/${k.slice(5, 7)}/${k.slice(0, 4)}` : "—");

function useAcao() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, ok: string) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: ok } : { ok: false, text: r.error ?? "Falha." });
    });
  return { msg, pending, run };
}

export function LegacyPanel({ inv, canEdit }: { inv: Inv; canEdit: boolean }) {
  return (
    <div className="space-y-4">
      <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">Prévia: nada é alterado até uma decisão. Vínculo é sempre pelo MESMO cliente (id), nunca por nome. Nenhum envio, cobrança, renovação ou mescla de clientes acontece aqui. Documento marcado “assinado” à mão continua <strong>declaração legada</strong> — sem ID do Clicksign nem evidência do provedor.</p>
      <section className="space-y-2" aria-labelledby="leg-c">
        <h2 id="leg-c" className="text-base font-semibold">Acordos financeiros sem dossiê ({inv.contracts.length})</h2>
        {inv.contracts.length === 0 && <p className="text-sm text-muted-foreground">Nenhum acordo pendente de decisão.</p>}
        {inv.contracts.map((c) => <ContractRow key={c.contract.id} c={c} canEdit={canEdit} />)}
      </section>
      <section className="space-y-2" aria-labelledby="leg-d">
        <h2 id="leg-d" className="text-base font-semibold">Clientes possivelmente duplicados ({inv.duplicates.length})</h2>
        {inv.duplicates.map((d) => <DupRow key={`${d.a.id}|${d.b.id}`} d={d} canEdit={canEdit} />)}
        {inv.duplicates.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma duplicidade pendente.</p>}
      </section>
      <section className="space-y-1" aria-labelledby="leg-l">
        <h2 id="leg-l" className="text-base font-semibold">Declarações legadas de assinatura ({inv.legacyDeclarations.length})</h2>
        <ul className="text-xs">{inv.legacyDeclarations.map((l) => <li key={l.id}><Badge variant="secondary">declaração legada</Badge> {l.name} — {l.note}</li>)}</ul>
      </section>
    </div>
  );
}

function ContractRow({ c, canEdit }: { c: Inv["contracts"][number]; canEdit: boolean }) {
  const { msg, pending, run } = useAcao();
  const [escolha, setEscolha] = useState<string>(c.candidates.length === 1 ? `${c.candidates[0].kind}:${c.candidates[0].id}` : "");
  const [nota, setNota] = useState("");
  const [kind, id] = escolha.split(":");
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p><strong>{c.contract.title}</strong> · {c.client.name} · {c.contract.type} · {c.contract.status} · {dia(c.contract.startDate)}–{dia(c.contract.endDate)} · total {brl(c.contract.totalCents)}{c.contract.autoRenew ? " · campo “renovação automática” marcado (não executa renovação)" : ""}</p>
      {c.needsChoice && <p className="text-xs text-warning-ink">Mais de um candidato: escolha qual corresponde (o Finance não escolhe).</p>}
      {c.candidates.map((x) => (
        <label key={x.id} className="flex items-start gap-2 rounded border p-2 text-xs">
          <input type="radio" name={`leg-${c.contract.id}`} checked={escolha === `${x.kind}:${x.id}`} onChange={() => setEscolha(`${x.kind}:${x.id}`)} disabled={!canEdit} />
          <span>{x.label}<span className="block text-success">Critérios: {x.criteria.join("; ")}</span>{x.mismatches.length > 0 && <span className="block text-warning-ink">Divergências: {x.mismatches.join("; ")}</span>}</span>
        </label>
      ))}
      {c.candidates.length === 0 && <p className="text-xs text-muted-foreground">Nenhum documento ou dossiê do mesmo cliente.</p>}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          <Input aria-label="Justificativa" value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Justificativa da decisão (mínimo 10 caracteres)" className="min-w-[260px] flex-1" />
          <Button size="sm" disabled={pending || !escolha || nota.trim().length < 10} onClick={() => run(() => decideLegacyContractAction(c.contract.id, { decision: "LINKED", generatedContractId: kind === "GENERATED_CONTRACT" ? id : null, caseId: kind === "CASE" ? id : null, note: nota }), "Vínculo registrado (sem envio, cobrança ou renovação).")}>Vincular escolhido</Button>
          <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10} onClick={() => run(() => decideLegacyContractAction(c.contract.id, { decision: "NO_DOCUMENT", note: nota }), "Registrado: acordo sem documento correspondente.")}>Sem documento</Button>
        </div>
      )}
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}
    </div>
  );
}

function DupRow({ d, canEdit }: { d: Inv["duplicates"][number]; canEdit: boolean }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-md border p-2 text-sm">
      <span><strong>{d.a.name}</strong> × <strong>{d.b.name}</strong> — {d.reasons.join(", ")}</span>
      {canEdit && (
        <>
          <Input aria-label="Justificativa" value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Por que são clientes distintos?" className="min-w-[220px] flex-1" />
          <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10} onClick={() => run(() => keepClientsSeparateAction(d.a.id, d.b.id, nota), "Registrado: manter separados.")}>Manter separados</Button>
        </>
      )}
      <span className="w-full text-xs text-muted-foreground">Unificar clientes não é feito aqui (sem mescla automática).</span>
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}
    </div>
  );
}
