"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { AlertCircle, AlertTriangle, ArrowLeft, CheckCircle2, Clock, Info, UserRound, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { formatInstantTimeBR } from "@/lib/format";
import { LIVE_MAX_ERRORS, LIVE_MAX_MS, LIVE_MAX_POLLS, LIVE_REQUEST_TIMEOUT_MS, nextDelay } from "@/lib/contracts/live-refresh";
import type { SendResult, Tone } from "@/lib/clicksign/send-result-core";

/**
 * RESULTADO DO ENVIO (04/11/2026). Mostra o que está GRAVADO no envelope (lib/clicksign/send-result-core).
 * Acompanhamento SÓ DE LEITURA e limitado (mesmos limites da atualização viva da revisão): uma consulta por
 * vez, prazo próprio por consulta, intervalos crescentes, teto de tempo/quantidade e encerramento ao
 * desmontar. "Verificar envio" só relê o MESMO envelope — nada aqui reenvia, retoma ou concilia.
 */
const quando = (at: string | null) => (at ? formatInstantTimeBR(at).replace(", ", " às ") : "—");
const BADGE: Record<Tone, "success" | "warning" | "destructive" | "secondary" | "outline"> = { success: "success", warning: "warning", destructive: "destructive", neutral: "secondary", info: "outline" };
const ICONE = { success: CheckCircle2, destructive: AlertCircle, warning: AlertTriangle, info: Clock, neutral: XCircle } as const;
const COR: Record<Tone, string> = { success: "text-success", destructive: "text-destructive", warning: "text-warning", info: "text-info", neutral: "text-muted-foreground" };

type Parada = "LIMITE" | "ERROS" | "NEGADO" | null;
const PARADA: Record<Exclude<Parada, null>, string> = {
  LIMITE: "O acompanhamento automático terminou sem mudança. Use “Verificar envio” para conferir de novo.",
  ERROS: "Não foi possível consultar o envio agora (3 tentativas). Use “Verificar envio”.",
  NEGADO: "A sessão expirou ou o acesso a este contrato mudou: recarregue a página.",
};

export function SendResultView({ caseId, envelopeId, initial }: { caseId: string; envelopeId: string; initial: SendResult }) {
  const [r, setR] = useState(initial);
  const [ativo, setAtivo] = useState(initial.live);
  const [parada, setParada] = useState<Parada>(null);
  const [verificadoEm, setVerificadoEm] = useState<string | null>(null);
  const [rodada, setRodada] = useState(0);
  const vivo = useRef(r.live);
  vivo.current = r.live;

  useEffect(() => {
    if (!ativo) return;
    let ligado = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let prazo: ReturnType<typeof setTimeout> | null = null;
    let emCurso: AbortController | null = null;
    let polls = 0;
    let erros = 0;
    const parar = (p: Parada) => {
      if (!ligado) return;
      ligado = false;
      if (timer) clearTimeout(timer);
      if (prazo) clearTimeout(prazo);
      emCurso?.abort();
      clearTimeout(limite);
      setAtivo(false);
      setParada(p);
    };
    const limite = setTimeout(() => parar("LIMITE"), LIVE_MAX_MS);
    const consultar = async () => {
      if (!ligado) return;
      polls++;
      const ctrl = new AbortController();
      emCurso = ctrl;
      prazo = setTimeout(() => ctrl.abort(), LIVE_REQUEST_TIMEOUT_MS);
      let negado = false;
      try {
        const res = await fetch(`/api/contratos/dossies/${encodeURIComponent(caseId)}/envio/${encodeURIComponent(envelopeId)}`, { cache: "no-store", signal: ctrl.signal });
        // Resposta tardia (limite, desmontagem ou outro envelope) nunca sobrescreve a tela atual.
        if (!ligado) return;
        if ([401, 403, 404].includes(res.status)) negado = true;
        else if (!res.ok) throw new Error(String(res.status));
        else {
          const novo = (await res.json()) as SendResult;
          if (!ligado) return;
          erros = 0;
          vivo.current = novo.live;
          setR(novo);
          setVerificadoEm(new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Bahia" }));
        }
      } catch {
        erros++;
      } finally {
        if (prazo) clearTimeout(prazo);
        prazo = null;
        emCurso = null;
      }
      if (!ligado) return;
      if (negado) return parar("NEGADO");
      if (erros >= LIVE_MAX_ERRORS) return parar("ERROS");
      if (!vivo.current) return parar(null);
      if (polls >= LIVE_MAX_POLLS) return parar("LIMITE");
      timer = setTimeout(consultar, nextDelay(polls));
    };
    // "Verificar envio" consulta na hora; o acompanhamento automático espera o 1º intervalo.
    timer = setTimeout(consultar, rodada > 0 ? 0 : nextDelay(0));
    return () => {
      ligado = false;
      if (timer) clearTimeout(timer);
      if (prazo) clearTimeout(prazo);
      emCurso?.abort();
      clearTimeout(limite);
    };
  }, [ativo, rodada, caseId, envelopeId]);

  const verificar = useCallback(() => {
    setParada(null);
    setAtivo(true);
    setRodada((n) => n + 1);
  }, []);

  const Icone = ICONE[r.tone];
  const podeVerificar = !ativo && (["UNCERTAIN", "PENDING", "PARTIAL_INVITE", "INVITE_NOT_REQUESTED"].includes(r.kind) || parada !== null);

  return (
    <div className="mx-auto w-full max-w-3xl space-y-4" data-testid="resultado-envio" data-kind={r.kind}>
      <nav aria-label="Caminho" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Link href={r.links.back} className="inline-flex items-center gap-1 hover:text-foreground hover:underline">
          <ArrowLeft className="h-4 w-4" aria-hidden /> Contratos
        </Link>
        <span aria-hidden>/</span>
        <span className="text-foreground">Resultado do envio</span>
      </nav>

      <header className="flex items-start gap-4">
        <Icone className={cn("h-12 w-12 shrink-0", COR[r.tone])} aria-hidden strokeWidth={1.75} />
        <div className="min-w-0">
          <h1 className="text-2xl font-semibold leading-tight sm:text-3xl">{r.title}</h1>
          <p className="mt-1 text-sm text-muted-foreground sm:text-base">{r.subtitle}</p>
        </div>
      </header>

      {r.failure && (
        <div role="alert" className="flex gap-3 rounded-lg border border-destructive/60 bg-destructive/10 p-4">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-destructive" aria-hidden />
          <div className="text-sm">
            <p className="font-semibold">Motivo do erro</p>
            <p>{r.failure.reason}</p>
            <p className="text-muted-foreground">{r.failure.action}</p>
          </div>
        </div>
      )}

      {r.notice && (
        <p className={cn("flex items-center gap-2 rounded-lg border p-3 text-sm", r.notice.tone === "warning" ? "border-warning/50 bg-warning-soft" : "bg-info-soft/40")}>
          <Info className={cn("h-4 w-4 shrink-0", r.notice.tone === "warning" ? "text-warning" : "text-info")} aria-hidden />
          {r.notice.text}
        </p>
      )}

      <section aria-label="Contrato" className="rounded-lg border bg-card p-4 elev-1">
        <dl className="grid gap-4 sm:grid-cols-[1fr_1.4fr_auto] sm:divide-x sm:divide-border">
          <div className="flex flex-col-reverse"><dt className="text-xs text-muted-foreground">Cliente</dt><dd className="text-lg font-semibold uppercase">{r.client}</dd></div>
          <div className="flex flex-col-reverse sm:pl-4"><dt className="text-xs text-muted-foreground">Modelo</dt><dd className="text-base font-medium">{r.template ?? "—"}</dd></div>
          <div className="flex flex-col-reverse sm:pl-4"><dt className="text-xs text-muted-foreground">Versão</dt><dd className="text-base font-semibold">v{r.versionNumber}</dd></div>
        </dl>
        <dl className="mt-4 grid gap-4 border-t pt-4 sm:grid-cols-2 sm:divide-x sm:divide-border">
          <div><dt className="text-xs text-muted-foreground">{r.when?.label ?? "Enviado em"}</dt><dd className="text-base font-semibold">{r.when?.at ? quando(r.when.at) : "Não disponível"}</dd></div>
          <div className="sm:pl-4"><dt className="text-xs text-muted-foreground">Prazo para assinatura</dt><dd className="text-base font-semibold">{quando(r.deadlineAt)}</dd></div>
        </dl>
      </section>

      <section aria-labelledby="destinatarios-t" className="rounded-lg border bg-card p-4 elev-1">
        <h2 id="destinatarios-t" className="mb-2 text-lg font-semibold">Destinatários e assinaturas</h2>
        <ul className="divide-y">
          {r.recipients.map((d) => (
            <li key={`${d.email}:${d.role}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-3">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-muted" aria-hidden><UserRound className="h-5 w-5 text-muted-foreground" /></span>
              {/* Nome e e-mail nunca são cortados: quebram linha (o endereço inteiro precisa ser conferível). */}
              <div className="min-w-0 flex-1 basis-40">
                <p className="break-words font-medium">{d.name}</p>
                <p className="break-all text-sm text-muted-foreground">{d.status.label === "Requer correção" ? `${d.email} · dados recusados` : d.email}</p>
              </div>
              {/* Celular: papel e situação na linha de baixo, alinhados ao nome; a partir de sm, na mesma linha. */}
              <div className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 pl-14 sm:w-auto sm:pl-0">
                <span className="text-sm text-muted-foreground sm:w-28">{d.role}</span>
                <span className="flex flex-wrap gap-2">
                  {d.invite && <Badge variant={BADGE[d.invite.tone]} className="font-normal">{d.invite.label}</Badge>}
                  <Badge variant={BADGE[d.status.tone]}>{d.status.label}</Badge>
                </span>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <p role="status" aria-live="polite" className="min-h-5 text-xs text-muted-foreground" data-testid="acompanhamento">
        {ativo ? `Acompanhando este envio automaticamente${verificadoEm ? ` (última verificação ${verificadoEm})` : ""}…` : parada ? PARADA[parada] : verificadoEm ? `Verificado às ${verificadoEm}.` : ""}
      </p>

      <div className="flex flex-wrap items-center gap-3">
        {r.primary && <Button asChild size="lg"><Link href={r.primary.href}>{r.primary.label}</Link></Button>}
        {podeVerificar && <Button type="button" size="lg" variant="outline" onClick={verificar}>Verificar envio</Button>}
        <Button asChild size="lg" variant="outline"><Link href={r.links.back}>Voltar aos contratos</Link></Button>
        {r.links.view && <a href={r.links.view} target="_blank" rel="noopener" className="text-sm underline underline-offset-4 sm:ml-auto">Visualizar contrato</a>}
      </div>

      <details className="group rounded-lg border bg-card elev-1">
        <summary className="cursor-pointer list-none p-4 font-medium marker:hidden">{r.kind === "FAILED" ? "Detalhes do erro" : "Detalhes do envio"}</summary>
        <dl className="grid gap-2 border-t p-4 text-sm sm:grid-cols-[auto_1fr]">
          {r.details.map((d) => (
            <div key={d.label} className="contents">
              <dt className="text-muted-foreground">{d.label}</dt>
              <dd className="break-all">{/^\d{4}-\d{2}-\d{2}T/.test(d.value) ? quando(d.value) : d.value}</dd>
            </div>
          ))}
        </dl>
      </details>
    </div>
  );
}
