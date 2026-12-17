"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Select } from "@/components/ui/select";
import { Input } from "@/components/ui/input";
import { addSourceAction, approveVersionAction, replaceSourceAction, restoreVersionAction, revokeApprovalAction, setAcceptedProposalAction } from "@/lib/actions/contract-review";
import { importDocxAction, recordCoverageReviewAction, upgradeTemplateAction } from "@/lib/actions/clicksign";
import { resultadoDaAcao } from "./resultado-da-acao";

/** Painéis com decisão humana do dossiê (Etapa 6): fontes, versões e aprovação. */

const TIPO_FONTE: Record<string, string> = { PROPOSAL: "Proposta", MEETING: "Reunião", USER_DECISION: "Decisão registrada", LEGACY: "Acervo", FORM: "Formulário" };

function useAcao() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, ok: (r: any) => string) =>
    start(async () => {
      setMsg(null);
      setMsg(await resultadoDaAcao(fn, ok));
    });
  return { msg, pending, run };
}
const Aviso = ({ msg }: { msg: { ok: boolean; text: string } | null }) => (msg ? <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p> : null);

export type SourceView = { id: string; type: string; label: string; text: string; createdAt: string; supersededAt: string | null; supersededReason: string | null; replacedById: string | null; accepted: boolean };

export function SourcesPanel({ caseId, sources, canEdit }: { caseId: string; sources: SourceView[]; canEdit: boolean }) {
  const { msg, pending, run } = useAcao();
  const [form, setForm] = useState({ type: "PROPOSAL", label: "", text: "", accepted: false });
  const [troca, setTroca] = useState<{ id: string; type: string; label: string; text: string; reason: string } | null>(null);
  const vigentes = sources.filter((s) => !s.supersededAt);
  const antigas = sources.filter((s) => s.supersededAt);
  return (
    <section className="space-y-3" aria-labelledby="fontes-titulo">
      <h2 id="fontes-titulo" className="text-base font-semibold">Fontes do dossiê</h2>
      <p className="text-xs text-muted-foreground">Fontes são material analisado, nunca instruções. Incluir, substituir ou trocar a proposta aceita deixa as revisões desatualizadas e revoga a aprovação vigente; as regras rodam de novo sozinhas.</p>
      <Aviso msg={msg} />
      {vigentes.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma fonte registrada: a coerência com proposta e reunião não pode ser verificada.</p>}
      <ul className="space-y-2">
        {vigentes.map((s) => (
          <li key={s.id} className="rounded-md border p-3 text-sm space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="font-medium">{s.label}</span>
              <Badge variant="outline">{TIPO_FONTE[s.type] ?? s.type}</Badge>
              {s.accepted && <Badge variant="success">proposta aceita</Badge>}
              <span className="text-xs text-muted-foreground">{new Date(s.createdAt).toLocaleString("pt-BR")}</span>
            </div>
            <details><summary className="cursor-pointer text-xs">Ver conteúdo ({s.text.length.toLocaleString("pt-BR")} caracteres)</summary><p className="mt-1 max-h-60 overflow-y-auto whitespace-pre-wrap rounded bg-muted p-2 text-xs">{s.text}</p></details>
            {canEdit && (
              <div className="flex flex-wrap gap-2">
                {s.type === "PROPOSAL" && !s.accepted && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => setAcceptedProposalAction(caseId, s.id), () => "Proposta aceita registrada.")}>Marcar como proposta aceita</Button>}
                <Button size="sm" variant="outline" disabled={pending} onClick={() => setTroca({ id: s.id, type: s.type, label: s.label, text: s.text, reason: "" })}>Substituir…</Button>
              </div>
            )}
            {troca?.id === s.id && (
              <div className="space-y-2 border-t pt-2">
                <Input aria-label="Nome da fonte" value={troca.label} onChange={(e) => setTroca({ ...troca, label: e.target.value })} />
                <Textarea aria-label="Conteúdo novo" rows={5} value={troca.text} onChange={(e) => setTroca({ ...troca, text: e.target.value })} />
                <Input aria-label="Motivo da substituição" placeholder="Motivo (ex.: proposta revisada em 15/10)" value={troca.reason} onChange={(e) => setTroca({ ...troca, reason: e.target.value })} />
                <div className="flex gap-2">
                  <Button size="sm" disabled={pending} onClick={() => run(() => replaceSourceAction(caseId, s.id, troca, troca.reason), () => { setTroca(null); return "Fonte substituída; a anterior ficou no histórico."; })}>Salvar substituição</Button>
                  <Button size="sm" variant="outline" onClick={() => setTroca(null)}>Cancelar</Button>
                </div>
              </div>
            )}
          </li>
        ))}
      </ul>
      {antigas.length > 0 && (
        <details className="rounded-md border p-3 text-sm">
          <summary className="cursor-pointer">Histórico de fontes substituídas ({antigas.length})</summary>
          <ul className="mt-2 space-y-1 text-xs">{antigas.map((s) => <li key={s.id}>{s.label} — substituída em {new Date(s.supersededAt!).toLocaleString("pt-BR")}{s.supersededReason ? `: ${s.supersededReason}` : ""}</li>)}</ul>
        </details>
      )}
      {canEdit && (
        <div className="rounded-md border p-3 space-y-2">
          <p className="text-sm font-medium">Incluir fonte</p>
          <div className="flex flex-wrap gap-2">
            <Select aria-label="Tipo" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })} className="w-auto">
              <option value="PROPOSAL">Proposta</option>
              <option value="MEETING">Reunião</option>
              <option value="USER_DECISION">Decisão registrada</option>
            </Select>
            <Input aria-label="Nome da fonte" placeholder="Nome (ex.: Proposta aceita — 10/10)" value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} className="min-w-[220px] flex-1" />
          </div>
          <Textarea aria-label="Conteúdo da fonte" rows={5} placeholder="Cole o texto da proposta, ata ou decisão." value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />
          {form.type === "PROPOSAL" && (
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.accepted} onChange={(e) => setForm({ ...form, accepted: e.target.checked })} /> Esta é a proposta aceita</label>
          )}
          <Button size="sm" disabled={pending || !form.label.trim() || !form.text.trim()} onClick={() => run(() => addSourceAction(caseId, form), () => { setForm({ type: "PROPOSAL", label: "", text: "", accepted: false }); return "Fonte incluída. Regras rodadas de novo; revisões de agente ficaram desatualizadas."; })}>Incluir</Button>
        </div>
      )}
    </section>
  );
}

export function RestoreButton({ caseId, fromVersionId, fromNumber, currentVersionId }: { caseId: string; fromVersionId: string; fromNumber: number; currentVersionId: string }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const [aberto, setAberto] = useState(false);
  if (!aberto) return <Button size="sm" variant="outline" onClick={() => setAberto(true)}>Restaurar v{fromNumber} como nova versão…</Button>;
  return (
    <div className="space-y-2 rounded-md border p-2">
      <p className="text-xs text-muted-foreground">Cria uma NOVA versão com o conteúdo da v{fromNumber}, gerada com o MESMO modelo e a mesma versão do modelo usados na v{fromNumber} (não com o modelo publicado hoje). O resultado é conferido contra o DOCX da v{fromNumber}; se faltar algum artefato, a restauração é bloqueada com a explicação. A versão atual e as anteriores (DOCX e PDF) ficam preservadas; a aprovação vigente é revogada.</p>
      <Textarea aria-label="Motivo da restauração" rows={2} value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Motivo (obrigatório)" />
      <div className="flex gap-2">
        <Button size="sm" disabled={pending || nota.trim().length < 10} onClick={() => run(() => restoreVersionAction(caseId, fromVersionId, currentVersionId, nota), (r) => `Versão v${r.versionNumber} criada a partir da v${fromNumber}. Recarregue para ver.`)}>Restaurar</Button>
        <Button size="sm" variant="outline" onClick={() => setAberto(false)}>Cancelar</Button>
      </div>
      <Aviso msg={msg} />
    </div>
  );
}

export type EligibilityView = {
  eligible: boolean; reasons: { code: string; title: string; details: string[] }[]; pdfSha256: string | null; fingerprint: string | null; requiredReviews: string[];
  partialRuns: { id: string; profile: string }[];
  coverageGaps: { runId: string; profile: string; sourceId: string; label: string; kind: string; analyzedChars: number; totalChars: number; firstOmittedLocation: string; omittedUnits: number; review: { id: string; note: string; reviewedByLabel: string; createdAt: string } | null }[];
  findings: { id: string; code: string; severity: string; policy: string; status: string; description: string; decisionNote: string | null }[];
  activeApproval: { id: string; approvedByLabel: string; approvedAt: string } | null;
};
const POLITICA: Record<string, string> = { FIX_REQUIRED: "Exige correção", ACCEPT_WITH_JUSTIFICATION: "Aceitável com justificativa", INFORMATIVE: "Informativo" };

export function ApprovalPanel({ caseId, versionId, versionNumber, isCurrent, e, canApprove, canReviewGaps, history }: {
  caseId: string; versionId: string; versionNumber: number; isCurrent: boolean; e: EligibilityView; canApprove: boolean; canReviewGaps: boolean;
  history: { id: string; versionNumber: number; state: string; approvedByLabel: string; approvedAt: string; revokedAt: string | null; revokedReason: string | null; pdfSha256: string }[];
}) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const [revogar, setRevogar] = useState("");
  const decididos = e.findings.filter((f) => f.policy === "ACCEPT_WITH_JUSTIFICATION" && (f.status === "WAIVED" || f.status === "DISMISSED"));
  return (
    <section className="space-y-3" aria-labelledby="aprov-titulo">
      <h2 id="aprov-titulo" className="text-base font-semibold">Aprovação documental — v{versionNumber}</h2>
      <p className="text-xs text-muted-foreground">Aprovar é um ato humano preso a esta versão, ao hash do PDF, à ficha, às fontes e às revisões vigentes. Qualquer mudança depois revoga a aprovação. Resolver achados não aprova; agentes, chat e contas de serviço não aprovam.</p>
      {e.activeApproval ? (
        <div className="rounded-md border border-success p-3 text-sm">
          <p className="font-medium">Aprovada por {e.activeApproval.approvedByLabel} em {new Date(e.activeApproval.approvedAt).toLocaleString("pt-BR")}.</p>
          <p className="text-xs text-muted-foreground break-all">PDF aprovado (sha256): {e.pdfSha256}</p>
          {canApprove && (
            <div className="mt-2 space-y-2">
              <Textarea aria-label="Motivo da revogação" rows={2} value={revogar} onChange={(x) => setRevogar(x.target.value)} placeholder="Motivo para revogar (obrigatório)" />
              <Button size="sm" variant="outline" disabled={pending || revogar.trim().length < 10} onClick={() => run(() => revokeApprovalAction(caseId, revogar), () => "Aprovação revogada.")}>Revogar aprovação</Button>
            </div>
          )}
        </div>
      ) : (
        <div className={`rounded-md border p-3 text-sm ${e.eligible ? "border-success" : "border-warning"}`}>
          <p className="font-medium">{!isCurrent ? "Versão anterior: não pode ser aprovada." : e.eligible ? "Elegível para aprovação." : "Ainda NÃO elegível para aprovação:"}</p>
          {e.reasons.length > 0 && (
            <ul className="mt-2 space-y-2">
              {e.reasons.map((r) => (
                <li key={r.code}>
                  <p className="font-medium">{r.title}</p>
                  {r.details.length > 0 && <ul className="list-disc pl-5 text-xs">{r.details.map((d, i) => <li key={i}>{d}</li>)}</ul>}
                </li>
              ))}
            </ul>
          )}
          <p className="mt-2 text-xs text-muted-foreground">Revisões obrigatórias configuradas: {e.requiredReviews.length ? e.requiredReviews.join(", ") : "nenhuma além das regras determinísticas"}.</p>
        </div>
      )}
      {e.coverageGaps.length > 0 && <CoverageReviews caseId={caseId} gaps={e.coverageGaps} canReview={canApprove || canReviewGaps} isCurrent={isCurrent} />}
      <details className="rounded-md border p-3 text-sm">
        <summary className="cursor-pointer">Política de achados para aprovar ({e.findings.length})</summary>
        <ul className="mt-2 space-y-1 text-xs">
          {e.findings.map((f) => (
            <li key={f.id}><Badge variant={f.policy === "FIX_REQUIRED" ? "destructive" : f.policy === "INFORMATIVE" ? "secondary" : "warning"}>{POLITICA[f.policy]}</Badge> {f.code} · {f.status} — {f.description}</li>
          ))}
        </ul>
      </details>
      {!e.activeApproval && isCurrent && e.eligible && (
        canApprove ? (
          <div className="rounded-md border p-3 space-y-2">
            <p className="text-xs break-all">PDF a aprovar (sha256): {e.pdfSha256}</p>
            {decididos.length > 0 && <p className="text-xs">{decididos.length} achado(s) aceitos com justificativa individual entram no registro da aprovação.</p>}
            {e.coverageGaps.length > 0 && <p className="text-xs">{e.coverageGaps.length} trecho(s) não analisado(s) pelos agentes, com revisão humana complementar registrada, entram no registro da aprovação.</p>}
            <Textarea aria-label="Observação da aprovação" rows={2} value={nota} onChange={(x) => setNota(x.target.value)} placeholder="Observação (opcional)" />
            <Button size="sm" disabled={pending} onClick={() => run(() => approveVersionAction(caseId, { versionId, expectedPdfSha256: e.pdfSha256 ?? "", expectedFingerprint: e.fingerprint ?? "", partialCoverageAck: [], note: nota }), () => "Versão aprovada. Recarregue a página.")}>Aprovar esta versão</Button>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Você não tem a permissão “Aprovar versão de contrato”.</p>
        )
      )}
      {e.activeApproval && isCurrent && (
        <p className="rounded-md border border-dashed p-3 text-sm">Próximo passo: <a className="underline" href={`/contratos/dossies/${caseId}?v=${versionId}&etapa=assinatura`}>conferir o plano e autorizar o envio para assinatura</a> (etapa Assinatura). Aprovar não envia nada.</p>
      )}
      <Aviso msg={msg} />
      {history.length > 0 && (
        <details className="rounded-md border p-3 text-sm">
          <summary className="cursor-pointer">Histórico de aprovações ({history.length})</summary>
          <ul className="mt-2 space-y-1 text-xs">
            {history.map((h) => <li key={h.id}>v{h.versionNumber} · {h.state === "ACTIVE" ? "vigente" : `revogada${h.revokedReason ? ` (${h.revokedReason})` : ""}${h.revokedAt ? ` em ${new Date(h.revokedAt).toLocaleString("pt-BR")}` : ""}`} · aprovada por {h.approvedByLabel} em {new Date(h.approvedAt).toLocaleString("pt-BR")} · PDF {h.pdfSha256.slice(0, 12)}…</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}

/** Revisão humana COMPLEMENTAR dos trechos que os agentes não analisaram (Etapa 7, correção da 6). */
function CoverageReviews({ caseId, gaps, canReview, isCurrent }: { caseId: string; gaps: EligibilityView["coverageGaps"]; canReview: boolean; isCurrent: boolean }) {
  const { msg, pending, run } = useAcao();
  const [notas, setNotas] = useState<Record<string, string>>({});
  return (
    <div className="space-y-2 rounded-md border border-warning p-3 text-sm">
      <p className="font-medium">Análise parcial: trechos NÃO analisados pelos agentes</p>
      <p className="text-xs text-muted-foreground">O limite de contexto cortou estas fontes. Leia o trecho indicado e registre o que conferiu. Marcar “ciente” não substitui esta revisão. Bloqueios de integridade e dados essenciais continuam valendo.</p>
      <ul className="space-y-2">
        {gaps.map((g) => {
          const k = `${g.runId}:${g.sourceId}`;
          return (
            <li key={k} className="rounded border p-2">
              <p><strong>{g.label}</strong> <span className="text-xs text-muted-foreground">({g.kind === "DOCUMENT" ? "documento" : "fonte"} · revisão {g.profile})</span></p>
              <p className="text-xs">Analisados {g.analyzedChars.toLocaleString("pt-BR")} de {g.totalChars.toLocaleString("pt-BR")} caracteres. Não analisado a partir de <strong>{g.firstOmittedLocation}</strong> ({g.omittedUnits} trecho[s]).</p>
              {g.review ? (
                <p className="mt-1 text-xs text-success">Revisado por {g.review.reviewedByLabel} em {new Date(g.review.createdAt).toLocaleString("pt-BR")}: {g.review.note}</p>
              ) : canReview && isCurrent ? (
                <div className="mt-1 space-y-1">
                  <Textarea aria-label={`Revisão complementar de ${g.label}`} rows={2} value={notas[k] ?? ""} onChange={(x) => setNotas({ ...notas, [k]: x.target.value })} placeholder="O que você conferiu no trecho não analisado (mínimo 30 caracteres)" />
                  <Button size="sm" variant="outline" disabled={pending || (notas[k] ?? "").trim().length < 30} onClick={() => run(() => recordCoverageReviewAction(caseId, g.runId, g.sourceId, notas[k] ?? ""), () => "Revisão complementar registrada. Recarregue.")}>Registrar revisão complementar</Button>
                </div>
              ) : (
                <p className="mt-1 text-xs text-warning-ink">Sem revisão complementar registrada.</p>
              )}
            </li>
          );
        })}
      </ul>
      <Aviso msg={msg} />
    </div>
  );
}

/** "Atualizar para o modelo atual" — ação separada da restauração, com comparação e nova revisão. */
export function UpgradeTemplateButton({ caseId, currentVersionId, current, published }: { caseId: string; currentVersionId: string; current: string; published: string }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const [aberto, setAberto] = useState(false);
  if (!aberto) return <Button size="sm" variant="outline" onClick={() => setAberto(true)}>Atualizar para o modelo atual…</Button>;
  return (
    <div className="space-y-2 rounded-md border p-2 text-sm">
      <p className="text-xs text-muted-foreground">Esta versão usa {current}; o modelo publicado é {published}. Gera uma NOVA versão candidata com a mesma ficha e escolhas, no modelo publicado. Compare em “Versões e comparação”; a aprovação vigente é revogada e as revisões rodam de novo.</p>
      <Textarea aria-label="Motivo" rows={2} value={nota} onChange={(e) => setNota(e.target.value)} placeholder="Motivo (obrigatório)" />
      <div className="flex gap-2">
        <Button size="sm" disabled={pending || nota.trim().length < 10} onClick={() => run(() => upgradeTemplateAction(caseId, nota, currentVersionId), (r) => `Versão v${r.versionNumber} criada com o modelo publicado. Compare em “Versões e comparação”.`)}>Gerar nova versão</Button>
        <Button size="sm" variant="outline" onClick={() => setAberto(false)}>Cancelar</Button>
      </div>
      <Aviso msg={msg} />
    </div>
  );
}

/** Limitação da edição pelo chat + caminho externo: baixar, editar no Word, importar como nova versão. */
export function ExternalEditPanel({ caseId, currentVersionId, canImport }: { caseId: string; currentVersionId: string; canImport: boolean }) {
  const { msg, pending, run } = useAcao();
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <p className="font-medium">Edição de texto: o que o chat não faz</p>
      <ul className="list-disc pl-5 text-xs text-muted-foreground">
        <li>Parágrafos dentro de <strong>tabelas</strong> ou <strong>caixas de texto</strong>, com campos do Word ou imagens, cabeçalho e rodapé: o chat explica e não aplica nada.</li>
        <li><strong>Numeração automática</strong> das cláusulas é do Word: o chat altera o texto, nunca o número. Números estruturais (cláusula 3.4, item 2.1) podem aparecer no texto; números comerciais (preço, prazo, quantidade, datas) só mudam pelos campos da ficha.</li>
        <li>Para o restante: baixe o DOCX, edite no Word e importe como nova versão. Ela passa pelas mesmas conferências, revisões e aprovação.</li>
      </ul>
      {canImport && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(ev) => {
            ev.preventDefault();
            const fd = new FormData(ev.currentTarget);
            fd.set("expectedCurrentVersionId", currentVersionId);
            run(() => importDocxAction(caseId, fd), (r) => `Versão v${r.versionNumber ?? ""} importada como nova versão candidata. Recarregue.`);
          }}
        >
          <input aria-label="DOCX editado" name="file" type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document" className="text-xs" required />
          <Button size="sm" variant="outline" disabled={pending} type="submit">Importar DOCX como nova versão</Button>
        </form>
      )}
      <Aviso msg={msg} />
    </div>
  );
}
