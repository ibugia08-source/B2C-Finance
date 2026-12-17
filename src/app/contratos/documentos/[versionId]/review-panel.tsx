"use client";
import { useMemo, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import {
  applyChangeSetsAction,
  decideFindingAction,
  decideLegalSupportAction,
  rejectChangeSetAction,
  requestAgentReviewAction,
  requestDrafterAction,
  requestEditorAction,
  requestLegalResearchAction,
  runDeterministicReviewAction,
} from "@/lib/actions/contract-review";
import type { ChangeView, FindingView, ReviewData, RunView } from "./review-data";

/**
 * REVISÃO DO DOCUMENTO (Etapa 5) — por cláusula/campo: achado, gravidade,
 * justificativa, fonte e trecho, impacto para as duas partes, texto atual e
 * proposta, decisão humana com responsável.
 * Nada aqui aprova: decidir um achado não aprova o contrato, e "pronto para
 * revisão humana" não é "aprovado". O chat completo é da Etapa 6.
 */

const TIPO: Record<string, string> = {
  VERIFIABLE_ERROR: "Erro verificável",
  SOURCE_DIVERGENCE: "Divergência entre fontes",
  MISSING_INFORMATION: "Informação ausente",
  WORDING_SUGGESTION: "Sugestão de redação",
  LEGAL_RISK: "Risco jurídico — exige avaliação",
};
const GRAVIDADE: Record<string, { label: string; variant: "destructive" | "warning" | "secondary" }> = {
  BLOCKER: { label: "Bloqueia aprovação", variant: "destructive" },
  WARNING: { label: "Atenção", variant: "warning" },
  INFO: { label: "Informativo", variant: "secondary" },
};
const SITUACAO: Record<string, string> = {
  OPEN: "Aberto", CONFIRMED: "Procede — corrigir", WAIVED: "Mantido como está", DISMISSED: "Não procede", RESOLVED: "Corrigido em versão posterior",
};
const PERFIL: Record<string, string> = {
  deterministic: "Regras determinísticas", extractor: "Extrator", drafter: "Redator", commercial_reviewer: "Revisor comercial",
  risk_reviewer: "Revisor de riscos", editor: "Editor", final_reviewer: "Revisor final",
};
const ESTADO_RUN: Record<string, string> = { COMPLETED: "concluída", REJECTED: "recusada pela validação — não é revisão", FAILED: "sem resultado — não é revisão", STALE: "obsoleta — descartada" };
const PESQUISA: Record<string, string> = { PENDING: "Aguardando execução", NOT_VERIFIED: "Não verificado", PARTIALLY_VERIFIED: "Parcialmente verificado", QUOTES_VERIFIED: "Trechos conferidos nas fontes oficiais" };
const PRONTIDAO: Record<string, string> = {
  NOT_RUN: "Verificações determinísticas ainda não executadas nesta versão.",
  OUTDATED: "O documento mudou depois da última verificação (ex.: PDF novo). Rode as verificações de novo.",
  BLOCKED: "Não pode ir para revisão humana: há problemas de integridade do documento.",
  READY_FOR_HUMAN_REVIEW: "Pronto para revisão humana. Isto NÃO é aprovação.",
};

function grupo(target: string): string {
  if (target.startsWith("clause:")) return target.slice(7);
  if (target.startsWith("document:")) return `Documento — ${target.slice(9)}`;
  if (target === "document") return "Documento (integridade)";
  if (target.startsWith("terms.")) return "Ficha comercial";
  if (target.startsWith("company.") || target.startsWith("representative.")) return "Partes";
  if (target.startsWith("variables.")) return "Variáveis do modelo";
  if (target.startsWith("source:")) return "Fontes do dossiê";
  if (target === "provider") return "Dados da B2C";
  return target;
}

const usd = (micros: number | null) => (micros == null ? "—" : `US$ ${(micros / 1_000_000).toFixed(4)}`);

export function ReviewPanel({ versionId, data, canEdit, canReview, superseded }: { versionId: string; data: ReviewData; canEdit: boolean; canReview?: boolean; superseded: boolean }) {
  const decide = (canReview ?? canEdit) && !superseded;
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [filtro, setFiltro] = useState<"abertos" | "todos">("abertos");
  const [pedido, setPedido] = useState("");
  const run = (fn: () => Promise<any>, ok: (r: any) => string) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      setMsg(r.ok ? { ok: true, text: ok(r) } : { ok: false, text: r.error ?? "Falha." });
    });

  const visiveis = data.findings.filter((f) => filtro === "todos" || ["OPEN", "CONFIRMED"].includes(f.status));
  const grupos = useMemo(() => {
    const m = new Map<string, FindingView[]>();
    for (const f of visiveis) m.set(grupo(f.target), [...(m.get(grupo(f.target)) ?? []), f]);
    return [...m.entries()];
  }, [visiveis]);
  const ultimos = useMemo(() => {
    const m = new Map<string, RunView>();
    for (const r of data.runs) if (!m.has(r.profile)) m.set(r.profile, r);
    return [...m.values()];
  }, [data.runs]);
  const r = data.readiness;

  return (
    <section className="space-y-3 border-t pt-3" aria-labelledby="revisao-titulo">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="revisao-titulo" className="text-base font-semibold">Revisão</h2>
        {canEdit && !superseded && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => runDeterministicReviewAction(versionId), (x) => `Verificações concluídas: ${x.findings} achado(s).`)}>Rodar verificações</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => requestAgentReviewAction(versionId), (x) => (x.enqueued ? "Revisão por agentes na fila (executada pelo worker de IA)." : "A revisão desta versão já estava na fila."))}>Pedir revisão dos agentes</Button>
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => requestDrafterAction(versionId), (x) => (x.enqueued ? "Pedido ao redator na fila." : "Já havia pedido ao redator para esta versão."))}>Pedir proposta de redação</Button>
          </div>
        )}
      </div>

      <div className={`rounded-md border p-3 text-sm ${r.state === "READY_FOR_HUMAN_REVIEW" ? "" : "border-warning"}`} role="status">
        <p className="font-medium">{PRONTIDAO[r.state]}</p>
        <p className="text-xs text-muted-foreground mt-1">
          {r.openBlockers} bloqueio(s) aguardando decisão · {r.openFindings} achado(s) aberto(s).
          Resolver um achado não aprova o contrato. A aprovação é um ato separado (seção Aprovação, na etapa Revisão); o envio para assinatura é da Etapa 7.
        </p>
      </div>
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}

      <details className="rounded-md border p-3">
        <summary className="cursor-pointer text-sm font-medium">Execuções, modelos e custos</summary>
        <ul className="mt-2 space-y-2 text-xs">
          {ultimos.map((x) => (
            <li key={x.id}>
              <span className="font-medium">{PERFIL[x.profile] ?? x.profile}</span> — {ESTADO_RUN[x.state] ?? x.state}
              {!x.fresh && <span className="text-warning-ink font-medium"> · revisão desatualizada (feita antes da última mudança de documento/fontes)</span>} · {new Date(x.createdAt).toLocaleString("pt-BR")}
              {x.kind === "AGENT" ? ` · ${x.model ?? "?"} · prompt ${x.promptVersion ?? "?"} · ${x.inputTokens ?? "?"}/${x.outputTokens ?? "?"} tokens · ${usd(x.costMicros)} · ${x.latencyMs != null ? `${Math.round(x.latencyMs / 1000)} s` : "latência ?"}` : ` · regras ${x.rulesVersion}`}
              {x.coverage === "PARTIAL" && <span className="text-warning-ink"> · análise PARCIAL (fonte limitada pelo tamanho — não é revisão integral)</span>}
              {x.failureCodes.length > 0 && <span className="text-warning-ink"> · {x.failureCodes.join(", ")}</span>}
              {x.limitations.length > 0 && <ul className="list-disc pl-5 text-muted-foreground">{x.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>}
              {x.questions.length > 0 && <ul className="list-disc pl-5">{x.questions.map((q, i) => <li key={i}>Pergunta do agente: {q}</li>)}</ul>}
            </li>
          ))}
          {!ultimos.length && <li className="text-muted-foreground">Nenhuma execução registrada.</li>}
        </ul>
        <p className="mt-2 text-xs text-muted-foreground">
          IA do dossiê: conhecido {`US$ ${(data.costs.knownMicros / 1e6).toFixed(4)}`}
          {data.costs.reservedMicros > 0 && <> · reservado (estimativa em andamento) {`US$ ${(data.costs.reservedMicros / 1e6).toFixed(4)}`}</>}
          {data.costs.unknownCalls > 0 && <> · <span className="text-warning-ink">{data.costs.unknownCalls} chamada(s) com custo desconhecido</span></>}
          {" "}de {`US$ ${(data.costs.budgetMicros / 1e6).toFixed(2)}`} (limite DESTE dossiê no Finance; não é teto da conta do provedor) · {data.costs.calls} chamada(s). Preços: {data.costs.priceSource}, consulta de {data.costs.priceDate}.
          {(data.costs.webSearchCalls > 0 || data.costs.webSearchUnknown > 0) && (
            <> Pesquisa jurídica: {data.costs.webSearchCalls} chamada(s) da ferramenta de busca{data.costs.webSearchUnknown > 0 ? ` (+${data.costs.webSearchUnknown} pesquisa(s) sem contagem registrada)` : ""}, cobradas à parte e NÃO incluídas no valor acima.</>
          )}
          {data.tasks.length > 0 && ` Tarefas de IA: ${data.tasks.map((t) => `${PERFIL[t.kind] ?? t.kind} ${t.state}${t.failureCode ? ` (${t.failureCode})` : ""}`).join("; ")}.`}
        </p>
      </details>

      <div className="flex items-center gap-2 text-sm">
        <label htmlFor="filtro-achados" className="text-xs text-muted-foreground">Mostrar</label>
        <Select id="filtro-achados" value={filtro} onChange={(e) => setFiltro(e.target.value as "abertos" | "todos")} className="w-auto">
          <option value="abertos">Abertos e a corrigir</option>
          <option value="todos">Todos</option>
        </Select>
      </div>

      {grupos.map(([nome, fs]) => (
        <div key={nome} className="rounded-md border">
          <p className="border-b px-3 py-2 text-sm font-medium">{nome}</p>
          <ul className="divide-y">
            {fs.map((f) => (
              <Achado key={f.id} f={f} versionId={versionId} canEdit={decide} researchConfigured={data.research.configured} onMsg={setMsg} />
            ))}
          </ul>
        </div>
      ))}
      {!grupos.length && <p className="text-sm text-muted-foreground">Nenhum achado {filtro === "abertos" ? "aberto " : ""}nas verificações executadas. Isso vale só para o que as regras e agentes verificaram.</p>}

      <Propostas versionId={versionId} changes={data.changes} canEdit={decide} onMsg={setMsg} />

      {canEdit && !superseded && (
        <div className="rounded-md border p-3 space-y-2">
          <label htmlFor="pedido-editor" className="text-sm font-medium">Pedir ajuste ao editor</label>
          <Textarea id="pedido-editor" value={pedido} maxLength={2000} onChange={(e) => setPedido(e.target.value)} placeholder="Ex.: mude para um mês sem renovação automática." />
          <p className="text-xs text-muted-foreground">O editor devolve uma PROPOSTA. Nada muda até uma pessoa aplicar, e aplicar gera nova versão com nova renderização e revisão. Para conversar e editar direto, use o Chat do dossiê.</p>
          <Button size="sm" disabled={pending || pedido.trim().length < 5} onClick={() => run(() => requestEditorAction(versionId, pedido), () => { setPedido(""); return "Pedido ao editor na fila."; })}>Enviar pedido</Button>
        </div>
      )}
    </section>
  );
}

function Achado({ f, versionId, canEdit, researchConfigured, onMsg }: { f: FindingView; versionId: string; canEdit: boolean; researchConfigured: boolean; onMsg: (m: { ok: boolean; text: string } | null) => void }) {
  const [status, setStatus] = useState(f.status === "OPEN" ? "CONFIRMED" : f.status);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  const g = GRAVIDADE[f.severity];
  const decidir = () =>
    start(async () => {
      const r = await decideFindingAction(f.id, status, note, versionId);
      onMsg(r.ok ? { ok: true, text: "Decisão registrada. (Não aprova o contrato.)" } : { ok: false, text: r.error });
      if (r.ok) setNote("");
    });
  const pesquisar = () =>
    start(async () => {
      const r = await requestLegalResearchAction(f.id, versionId);
      onMsg(r.ok ? { ok: true, text: researchConfigured ? "Pesquisa em fontes oficiais na fila." : "Pesquisa registrada. Sem provedor configurado ela fica como \"não verificado\"." } : { ok: false, text: r.error });
    });
  return (
    <li className="space-y-2 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge variant={g.variant}>{g.label}</Badge>
        <Badge variant="outline">{TIPO[f.findingType] ?? f.findingType}</Badge>
        {f.blocksHumanReview && <Badge variant="destructive">Impede a revisão humana</Badge>}
        <Badge variant="secondary">{SITUACAO[f.status] ?? f.status}</Badge>
        <span className="text-xs text-muted-foreground">{f.origin === "DETERMINISTIC" ? "regra" : PERFIL[f.agent ?? ""] ?? f.agent} · {f.code}</span>
      </div>
      <p>{f.description}</p>
      {f.rationale && <p className="text-xs text-muted-foreground">Justificativa: {f.rationale}</p>}
      {f.evidence.length > 0 && (
        <ul className="space-y-1">
          {f.evidence.map((e, i) => (
            <li key={i} className="rounded bg-muted px-2 py-1 text-xs">
              <span className="font-medium">{e.sourceLabel}</span> · {e.location}: “{e.quote}”{e.verified ? " (trecho conferido)" : ""}
            </li>
          ))}
        </ul>
      )}
      {f.origin === "AGENT" && !f.evidence.length && <p className="text-xs text-warning-ink">Sem evidência citada: tratar como não verificado.</p>}
      {(f.impactB2C || f.impactClient) && (
        <dl className="grid gap-1 text-xs sm:grid-cols-2">
          <div><dt className="text-muted-foreground">Impacto para a B2C</dt><dd>{f.impactB2C || "—"}</dd></div>
          <div><dt className="text-muted-foreground">Impacto para o cliente</dt><dd>{f.impactClient || "—"}</dd></div>
        </dl>
      )}
      {(f.currentText || f.suggestedText) && (
        <div className="grid gap-2 text-xs sm:grid-cols-2">
          <div><p className="text-muted-foreground">Texto atual</p><p className="whitespace-pre-wrap rounded border p-2">{f.currentText ?? "—"}</p></div>
          <div><p className="text-muted-foreground">Proposta</p><p className="whitespace-pre-wrap rounded border p-2">{f.suggestedText ?? "—"}</p></div>
        </div>
      )}
      {f.decidedByLabel && <p className="text-xs text-muted-foreground">Decidido por {f.decidedByLabel} em {f.decidedAt ? new Date(f.decidedAt).toLocaleString("pt-BR") : "?"}: {f.decisionNote}</p>}

      {f.research.map((r) => (
        <div key={r.id} className="rounded border p-2 text-xs space-y-1">
          <p><span className="font-medium">Pesquisa jurídica:</span> {PESQUISA[r.state] ?? r.state}{r.limitation ? ` — ${r.limitation}` : ""}</p>
          <p className="text-muted-foreground">Pergunta enviada (minimizada): {r.question}</p>
          <p className="text-muted-foreground">
            Busca na web: {r.webSearchCalls == null ? "chamadas não registradas" : `${r.webSearchCalls} chamada(s) da ferramenta`} — tarifa cobrada pelo provedor à parte, fora do custo estimado em tokens.
          </p>
          {r.evidences.map((e) => (
            <div key={e.id} className="border-t pt-1">
              <p><a className="underline" href={e.url} target="_blank" rel="noopener noreferrer">{e.authority}</a> · consultado em {new Date(e.retrievedAt).toLocaleDateString("pt-BR")} · {e.quoteFound ? "trecho encontrado na página" : `trecho NÃO conferido — ${e.fetchStatus === "OK" ? "não está literalmente na página oficial" : e.fetchLabel} (${e.fetchStatus})`}</p>
              <p>Afirmação: {e.statement}</p>
              <p>“{e.quote}”</p>
              {e.supportDecision ? (
                <p className="text-muted-foreground">{e.supportDecision === "SUPPORTS" ? "Sustenta a afirmação" : "Não sustenta"} — {e.supportDecidedByLabel}</p>
              ) : canEdit && (
                <span className="flex gap-2">
                  {e.quoteFound && <Button size="sm" variant="outline" disabled={pending} onClick={() => start(async () => { const x = await decideLegalSupportAction(e.id, "SUPPORTS", versionId); onMsg(x.ok ? { ok: true, text: "Registrado." } : { ok: false, text: x.error }); })}>Sustenta</Button>}
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => start(async () => { const x = await decideLegalSupportAction(e.id, "DOES_NOT_SUPPORT", versionId); onMsg(x.ok ? { ok: true, text: "Registrado." } : { ok: false, text: x.error }); })}>Não sustenta</Button>
                </span>
              )}
            </div>
          ))}
          <p className="text-muted-foreground">Pesquisa automática não garante validade jurídica nem esgota o tema.</p>
        </div>
      ))}

      {canEdit && f.severity === "INFO" && <p className="text-xs text-muted-foreground">Informativo: registro do que foi verificado, não pede decisão.</p>}
      {canEdit && f.severity !== "INFO" && (
        <div className="flex flex-wrap items-end gap-2">
          <div>
            <label htmlFor={`d-${f.id}`} className="sr-only">Decisão</label>
            <Select id={`d-${f.id}`} value={status} onChange={(e) => setStatus(e.target.value)} className="w-auto">
              <option value="CONFIRMED">Procede — corrigir</option>
              {f.waivable && <option value="WAIVED">Manter como está (risco aceito)</option>}
              {f.waivable && <option value="DISMISSED">Não procede</option>}
              {f.status !== "OPEN" && <option value="OPEN">Reabrir</option>}
            </Select>
          </div>
          <div className="min-w-[220px] flex-1">
            <label htmlFor={`n-${f.id}`} className="sr-only">Justificativa</label>
            <Textarea id={`n-${f.id}`} rows={1} className="min-h-[38px]" value={note} onChange={(e) => setNote(e.target.value)} placeholder="Justificativa (obrigatória)" />
          </div>
          <Button size="sm" disabled={pending} onClick={decidir}>Registrar decisão</Button>
          {(f.findingType === "LEGAL_RISK" || f.category === "legal") && f.research.every((r) => r.state !== "PENDING") && (
            <Button size="sm" variant="outline" disabled={pending} onClick={pesquisar}>Pesquisar fontes oficiais</Button>
          )}
        </div>
      )}
      {!f.waivable && <p className="text-xs text-muted-foreground">Não pode ser dispensado: deixa de valer só corrigindo o documento.</p>}
    </li>
  );
}

function Propostas({ versionId, changes, canEdit, onMsg }: { versionId: string; changes: ChangeView[]; canEdit: boolean; onMsg: (m: { ok: boolean; text: string } | null) => void }) {
  const [sel, setSel] = useState<string[]>([]);
  const [note, setNote] = useState("");
  const [pending, start] = useTransition();
  if (!changes.length) return null;
  const ESTADO: Record<string, string> = { PROPOSED: "Proposta", APPLIED: "Aplicada em nova versão", REJECTED: "Rejeitada", STALE: "Obsoleta (versão mudou)" };
  return (
    <div className="rounded-md border p-3 space-y-2">
      <p className="text-sm font-medium">Propostas de alteração</p>
      <ul className="divide-y text-sm">
        {changes.map((c) => (
          <li key={c.id} className="py-2 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              {canEdit && c.state === "PROPOSED" && c.applicable && (
                <input type="checkbox" aria-label={`Selecionar proposta para ${c.targetId}`} checked={sel.includes(c.id)} onChange={(e) => setSel(e.target.checked ? [...sel, c.id] : sel.filter((x) => x !== c.id))} />
              )}
              <span className="font-medium">{c.targetId}</span>
              <Badge variant="outline">{c.operation}</Badge>
              <Badge variant={c.materialImpact === "none" ? "secondary" : "warning"}>impacto: {c.materialImpact}</Badge>
              <span className="text-xs text-muted-foreground">{PERFIL[c.agent] ?? c.agent} · {ESTADO[c.state] ?? c.state}</span>
            </div>
            <div className="grid gap-2 text-xs sm:grid-cols-2">
              <div><p className="text-muted-foreground">Antes</p><p className="whitespace-pre-wrap rounded border p-2">{c.beforeValue ?? "—"}</p></div>
              <div><p className="text-muted-foreground">Depois</p><p className="whitespace-pre-wrap rounded border p-2">{c.afterValue ?? "—"}</p></div>
            </div>
            <p className="text-xs">Motivo do agente: {c.reason}</p>
            {!c.applicable && <p className="text-xs text-warning-ink">{c.notApplicableReason}</p>}
            {c.decidedByLabel && <p className="text-xs text-muted-foreground">Decidido por {c.decidedByLabel}: {c.decisionNote}</p>}
            {c.appliedVersionId && <a className="text-xs underline" href={`/contratos/documentos/${c.appliedVersionId}`}>Ver a nova versão</a>}
            {canEdit && c.state === "PROPOSED" && (
              <Button size="sm" variant="outline" disabled={pending || note.trim().length < 10} onClick={() => start(async () => { const r = await rejectChangeSetAction(c.id, note, versionId); onMsg(r.ok ? { ok: true, text: "Proposta rejeitada." } : { ok: false, text: r.error }); })}>Rejeitar</Button>
            )}
          </li>
        ))}
      </ul>
      {canEdit && changes.some((c) => c.state === "PROPOSED") && (
        <div className="space-y-2">
          <label htmlFor="nota-propostas" className="text-xs text-muted-foreground">Motivo da decisão (obrigatório para aplicar ou rejeitar)</label>
          <Textarea id="nota-propostas" rows={2} value={note} onChange={(e) => setNote(e.target.value)} />
          <Button size="sm" disabled={pending || !sel.length || note.trim().length < 10} onClick={() => start(async () => { const r = await applyChangeSetsAction(sel, note, versionId); onMsg(r.ok ? { ok: true, text: `Nova versão v${(r as any).versionNumber} criada. Ela será renderizada e revisada de novo; esta versão e o PDF dela não mudam.` } : { ok: false, text: r.error }); if (r.ok) setSel([]); })}>
            Aplicar selecionadas em nova versão
          </Button>
        </div>
      )}
    </div>
  );
}
