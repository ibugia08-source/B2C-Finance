"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { readPendingChat, savePendingChat, clearPendingChat } from "@/lib/privacy/pending-chat";
import { useDocumentEditing } from "./document-edit-context";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";

/**
 * CHAT DO DOSSIÊ (Etapa 6).
 *  · cada envio leva um clientMessageId; enquanto não há confirmação ele fica
 *    guardado nesta aba (sessionStorage) e é reenviado IGUAL — o servidor
 *    devolve a mesma mensagem, nada é feito duas vezes;
 *  · pergunta: resposta progressiva; o texto em andamento é provisório;
 *  · edição: vira tarefa na fila; o estado é acompanhado por consulta, então
 *    recarregar a página não perde nem repete o trabalho;
 *  · versão mudou (409): avisa e pede para atualizar o contexto.
 */

type Msg = {
  id: string; role: "USER" | "ASSISTANT"; content: string; state: string; intent: string | null; authorLabel: string | null; createdAt: string;
  baseVersionId: string | null; replyToId: string | null; resultVersionId: string | null; questions: string[]; details: any; failureCode: string | null;
  clientMessageId: string | null; provider: string | null; model: string | null; costMicros: number | null; estimatedCostMicros: number | null; inputTokens: number | null; outputTokens: number | null;
};

const ESTADO: Record<string, { label: string; variant: "secondary" | "warning" | "destructive" | "success" | "outline" }> = {
  PENDING: { label: "aguardando", variant: "secondary" }, STREAMING: { label: "respondendo (texto provisório)", variant: "warning" }, COMPLETED: { label: "concluída", variant: "success" },
  INTERRUPTED: { label: "interrompida — texto provisório", variant: "destructive" }, QUEUED: { label: "na fila do editor", variant: "secondary" }, PROCESSING: { label: "editor trabalhando", variant: "warning" },
  NEEDS_INPUT: { label: "precisa de decisão sua", variant: "warning" }, PROPOSED: { label: "proposta pronta", variant: "warning" }, APPLIED: { label: "nova versão criada", variant: "success" },
  CONFLICT: { label: "versão mudou — nada aplicado", variant: "destructive" }, FAILED: { label: "falhou — nada aplicado", variant: "destructive" }, STALE: { label: "obsoleta — nada aplicado", variant: "destructive" },
};
const IMPACTO: Record<string, string> = { price: "preço", term: "prazo", scope: "escopo", liability: "responsabilidades", identity: "partes", multiple: "vários", none: "redação" };
const novoId = () => (globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`).replace(/[^A-Za-z0-9_-]/g, "");

export function DossierChat({ userId, caseId, openVersionId, currentVersionId, initial, canEdit, followEdits = false }: { userId?: string; caseId: string; openVersionId: string; currentVersionId: string | null; initial: Msg[]; canEdit: boolean; followEdits?: boolean }) {
  const router = useRouter();
  const { editing } = useDocumentEditing();
  const editingRef = useRef(editing);
  editingRef.current = editing;
  const contexto = useRef({ caseId, openVersionId, followEdits, router });
  contexto.current = { caseId, openVersionId, followEdits, router };
  const acompanhadas = useRef(new Set(initial.filter((m) => m.role === "USER" && m.intent === "EDIT" && ["QUEUED", "PROCESSING"].includes(m.state) && m.baseVersionId === openVersionId).map((m) => m.id)));
  const navegando = useRef<string | null>(null);
  const consulta = useRef<AbortController | null>(null);
  const reler = useRef(false);
  const montado = useRef(false);
  useEffect(() => {
    montado.current = true;
    return () => { montado.current = false; consulta.current?.abort(); };
  }, []);
  const [msgs, setMsgs] = useState<Msg[]>(initial);
  const [atual, setAtual] = useState<string | null>(currentVersionId);
  const [texto, setTexto] = useState("");
  const [aviso, setAviso] = useState<string | null>(null);
  const [enviando, setEnviando] = useState(false);
  const [provisorio, setProvisorio] = useState<Record<string, string>>({});
  const [provedor, setProvedor] = useState<Record<string, string>>({});
  const ouvindo = useRef(new Set<string>());
  const fim = useRef<HTMLDivElement>(null);

  const recarregar = useCallback(async (): Promise<void> => {
    // Uma leitura por vez: um GET lento não pode voltar depois e regredir o chat/prévia.
    if (consulta.current) { reler.current = true; return; }
    const ctrl = new AbortController();
    consulta.current = ctrl;
    const base = contexto.current.openVersionId;
    const prazo = setTimeout(() => ctrl.abort(), 30_000);
    try {
      const r = await fetch(`/api/contratos/dossies/${caseId}/chat`, { cache: "no-store", signal: ctrl.signal });
      if (!r.ok) return;
      const j = await r.json();
      const c = contexto.current;
      if (!montado.current || c.caseId !== caseId || c.openVersionId !== base) return;
      const mensagens: Msg[] = j.data.messages;
      setMsgs(mensagens);
      setAtual(j.data.currentVersionId);
      if (!c.followEdits || editingRef.current) return;
      for (const m of mensagens) {
        if (m.role !== "USER" || m.intent !== "EDIT" || m.baseVersionId !== base) continue;
        if (["QUEUED", "PROCESSING"].includes(m.state)) acompanhadas.current.add(m.id);
        if (m.state !== "APPLIED" || !acompanhadas.current.has(m.id) || !m.resultVersionId || m.resultVersionId === base || m.resultVersionId !== j.data.currentVersionId) continue;
        if (navegando.current === m.resultVersionId) continue;
        navegando.current = m.resultVersionId;
        // Somente navegação: não reenvia mensagem, não aprova, não gera nem assina.
        c.router.replace(`/contratos/dossies/${caseId}?v=${encodeURIComponent(m.resultVersionId)}&etapa=revisao`, { scroll: false });
      }
    } catch {
      // A próxima leitura retoma; falha de consulta não repete o pedido de edição.
    } finally {
      clearTimeout(prazo);
      if (consulta.current === ctrl) consulta.current = null;
      if (reler.current && montado.current && contexto.current.caseId === caseId) {
        reler.current = false;
        void recarregar();
      }
    }
  }, [caseId]);

  const wasEditing = useRef(editing);
  useEffect(() => {
    if (wasEditing.current && !editing) void recarregar();
    wasEditing.current = editing;
  }, [editing, recarregar]);

  const ouvir = useCallback((id: string) => {
    if (ouvindo.current.has(id)) return;
    ouvindo.current.add(id);
    const es = new EventSource(`/api/contratos/dossies/${caseId}/chat/${id}/stream`);
    es.addEventListener("delta", (e) => setProvisorio((p) => ({ ...p, [id]: (p[id] ?? "") + JSON.parse((e as MessageEvent).data).text })));
    es.addEventListener("state", (e) => {
      const dado = JSON.parse((e as MessageEvent).data);
      const st = dado.state;
      if (st === "STREAMING" && dado.provider) setProvedor((p) => ({ ...p, [id]: dado.provider }));
      if (["COMPLETED", "INTERRUPTED", "FAILED"].includes(st)) {
        es.close();
        ouvindo.current.delete(id);
        setProvisorio((p) => {
          const { [id]: _x, ...resto } = p;
          return resto;
        });
        void recarregar();
      }
    });
    es.onerror = () => {
      // Conexão caiu: o servidor continua; a lista (consulta) mostra o resultado.
      es.close();
      ouvindo.current.delete(id);
      void recarregar();
    };
  }, [caseId, recarregar]);

  const enviar = useCallback(async (payload: { clientMessageId: string; text: string; baseVersionId: string | null }) => {
    setEnviando(true);
    setAviso(null);
    try {
      savePendingChat(userId, caseId, payload);
    } catch {
      /* sem armazenamento: o reenvio manual usa o mesmo id enquanto a tela estiver aberta */
    }
    try {
      const r = await fetch(`/api/contratos/dossies/${caseId}/chat`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload) });
      const j = await r.json().catch(() => null);
      if (r.status === 409) {
        setAviso(`${j?.error?.message ?? "A versão mudou."} Recarregue a página para trabalhar na versão atual; sua mensagem não foi enviada.`);
        try { clearPendingChat(userId, caseId); } catch { /* */ }
        return;
      }
      if (!r.ok) {
        if (r.status === 401 || r.status === 403) clearPendingChat(userId, caseId);
        setAviso(j?.error?.message ?? "Falha ao enviar. Tente de novo: a mensagem não será duplicada.");
        return;
      }
      try { clearPendingChat(userId, caseId); } catch { /* */ }
      if (j.data.message?.intent === "EDIT" && j.data.message.baseVersionId === contexto.current.openVersionId) acompanhadas.current.add(j.data.message.id);
      setTexto("");
      await recarregar();
      if (j.data.reply && j.data.reply.state === "PENDING") ouvir(j.data.reply.id);
    } catch {
      setAviso("Sem conexão. Ao reenviar, a mesma mensagem é usada — não haverá duplicidade.");
    } finally {
      setEnviando(false);
    }
  }, [userId, caseId, ouvir, recarregar]);

  // Recarga com envio sem confirmação: reenvia o MESMO clientMessageId.
  useEffect(() => {
    try {
      const p = readPendingChat(userId, caseId);
      if (p) void enviar(p);
    } catch {
      /* */
    }
  }, [userId, caseId, enviar]);

  // Respostas pendentes/em andamento: acompanha; edições na fila: consulta periódica.
  useEffect(() => {
    for (const m of msgs) if (m.role === "ASSISTANT" && (m.state === "PENDING" || m.state === "STREAMING")) ouvir(m.id);
    const fila = msgs.some((m) => m.role === "USER" && ["QUEUED", "PROCESSING"].includes(m.state));
    if (!fila) return;
    const t = setInterval(() => void recarregar(), 3000);
    return () => clearInterval(t);
  }, [msgs, ouvir, recarregar]);

  // Chaves: em navegadores recentes scrollIntoView devolve uma Promise, e efeito só pode devolver função.
  useEffect(() => {
    fim.current?.scrollIntoView({ block: "nearest" });
  }, [msgs.length]);

  const vendoAntiga = openVersionId !== atual;
  const atualizandoPrevia = followEdits && vendoAntiga && navegando.current === atual;
  const tentarDeNovo = async (id: string) => {
    const r = await fetch(`/api/contratos/dossies/${caseId}/chat/${id}/retry`, { method: "POST" });
    if (r.ok) {
      await recarregar();
      ouvir((await r.json()).data.id);
    }
  };

  return (
    <section aria-labelledby="chat-titulo" className="space-y-3">
      <h2 id="chat-titulo" className="text-base font-semibold">Chat do contrato</h2>
      <p className="text-xs text-muted-foreground">
        Perguntas e opiniões não mudam o contrato. Pedidos claros de edição (“Reduza a cláusula 3.4”, “Somente Meta Ads”) criam uma nova versão, reversível; se faltar uma decisão (ex.: nova data de término), pergunto antes. Nada aqui aprova ou envia o contrato.
      </p>
      {atualizandoPrevia && <p role="status" className="text-sm text-muted-foreground">Atualizando a prévia para a nova versão…</p>}
      {vendoAntiga && !atualizandoPrevia && <p className="rounded-md border border-warning p-2 text-sm text-warning-ink">Você está vendo uma versão anterior. O chat trabalha sempre sobre a versão atual — abra a versão atual para pedir mudanças.</p>}
      <div className="max-h-[60vh] space-y-2 overflow-y-auto rounded-md border p-3" aria-live="polite">
        {msgs.length === 0 && <p className="text-sm text-muted-foreground">Nenhuma mensagem ainda.</p>}
        {msgs.map((m) => {
          // Trechos chegando = resposta em andamento, mesmo antes da lista atualizar o estado.
          const e = m.role === "ASSISTANT" && provisorio[m.id] !== undefined ? ESTADO.STREAMING : ESTADO[m.state] ?? { label: m.state, variant: "outline" as const };
          const texto = m.role === "ASSISTANT" && provisorio[m.id] !== undefined ? provisorio[m.id] : m.content;
          return (
            <div key={m.id} className={`rounded-md p-2 text-sm ${m.role === "USER" ? "ml-8 bg-muted" : "mr-8 border"}`}>
              <div className="mb-1 flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{m.role === "USER" ? m.authorLabel ?? "Equipe" : (m.provider ?? provedor[m.id]) === "simulado" ? "Assistente (SIMULADO — sem modelo real)" : "Assistente"}</span>
                <span>{new Date(m.createdAt).toLocaleString("pt-BR")}</span>
                {m.role === "USER" && m.intent && <Badge variant="outline">{m.intent === "EDIT" ? "pedido de edição" : "pergunta"}</Badge>}
                <Badge variant={e.variant}>{e.label}</Badge>
              </div>
              <p className="whitespace-pre-wrap">{texto || (m.state === "PENDING" ? "…" : "")}</p>
              {m.questions?.length > 0 && (
                <ul className="mt-1 list-disc pl-5 text-sm">{m.questions.map((q, i) => <li key={i}>{q}</li>)}</ul>
              )}
              {m.details?.changes?.length > 0 && (
                <div className="mt-2 space-y-1 text-xs">
                  {m.details.impacts?.length > 0 && <p><span className="font-medium">Impacto:</span> {m.details.impacts.join(", ")}</p>}
                  {m.details.changes.map((c: any) => (
                    <div key={c.id} className="rounded border p-1.5">
                      <p className="font-medium">{c.targetId} <span className="text-muted-foreground">({IMPACTO[c.materialImpact] ?? c.materialImpact})</span></p>
                      <p className="text-muted-foreground line-through">{c.before ?? "—"}</p>
                      <p>{c.after ?? "(removido)"}</p>
                    </div>
                  ))}
                </div>
              )}
              {m.resultVersionId && <a className="mt-1 inline-block text-xs underline" href={`/contratos/dossies/${caseId}?v=${m.resultVersionId}&etapa=revisao&secao=versoes`}>Ver a nova versão e o antes/depois</a>}
              {m.role === "ASSISTANT" && m.model && m.provider !== "simulado" && (
                <p className="mt-1 text-[11px] text-muted-foreground">{m.model} · {m.inputTokens ?? "?"}/{m.outputTokens ?? "?"} tokens · {m.costMicros != null ? `US$ ${(m.costMicros / 1e6).toFixed(4)}` : "custo desconhecido"}{m.estimatedCostMicros != null ? ` (teto estimado US$ ${(m.estimatedCostMicros / 1e6).toFixed(4)})` : ""}</p>
              )}
              {m.role === "ASSISTANT" && ["FAILED", "INTERRUPTED"].includes(m.state) && m.replyToId && (
                <Button size="sm" variant="outline" className="mt-1" onClick={() => void tentarDeNovo(m.id)}>Tentar de novo</Button>
              )}
            </div>
          );
        })}
        <div ref={fim} />
      </div>
      {aviso && <p role="alert" className="text-sm text-destructive">{aviso}</p>}
      <div className="space-y-2">
        <label htmlFor="chat-texto" className="sr-only">Mensagem</label>
        <Textarea id="chat-texto" value={texto} maxLength={4000} disabled={vendoAntiga || enviando || editing} onChange={(e) => setTexto(e.target.value)} placeholder={canEdit ? "Pergunte ou peça um ajuste. Ex.: “Essa cláusula está rigorosa?” ou “Reduza a cláusula 3.4 sem perder o sentido.”" : "Faça uma pergunta sobre o contrato."} />
        <Button size="sm" disabled={vendoAntiga || enviando || editing || !texto.trim()} onClick={() => void enviar({ clientMessageId: novoId(), text: texto, baseVersionId: atual })}>
          {enviando ? "Enviando…" : "Enviar"}
        </Button>
      </div>
    </section>
  );
}
