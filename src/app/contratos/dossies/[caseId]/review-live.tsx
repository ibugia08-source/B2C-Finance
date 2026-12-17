"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  nextDelay, snapshotSignature, stillMoving, stopReason, LIVE_MAX_MS, LIVE_REQUEST_TIMEOUT_MS, STOP_TEXT, type LiveSnapshot, type StopReason,
} from "@/lib/contracts/live-refresh";

/**
 * Atualização viva e LIMITADA da Revisão (lib/contracts/live-refresh): enquanto houver etapa em andamento,
 * consulta a rota só de leitura do andamento; quando o retrato muda (ex.: o PDF ficou pronto), pede ao Next
 * um refresh da página — o chat, o texto digitado e as decisões abertas continuam onde estavam. Uma
 * consulta por vez, cada uma com prazo próprio; intervalos crescentes; relógio global de 10 min que não
 * depende de resposta; parada ao concluir, desmontar (troca de aba/versão), trocar a versão atual ou no
 * limite. Nada aqui gera PDF nem executa revisor.
 */
export function ReviewLive({ caseId, initial, accelerateRender = false }: { caseId: string; initial: LiveSnapshot; accelerateRender?: boolean }) {
  const router = useRouter();
  // Ref: uma identidade nova do router a cada render não pode reiniciar a consulta nem o relógio global.
  const routerRef = useRef(router);
  routerRef.current = router;
  const ultima = useRef(snapshotSignature(initial));
  const [estado, setEstado] = useState<{ ativo: boolean; parada: StopReason | null; verificadoEm: string | null; atual: string | null }>({
    // PDF pendente e nada andando sozinho: a linha não some — "Verificar agora" permite reiniciar a verificação
    // limitada, pelos mesmos controles.
    ativo: stillMoving(initial), parada: !stillMoving(initial) && !initial.hasPdf && initial.steps.some((s) => s.key === "pdf" && s.state !== "done") ? "IDLE" : null,
    verificadoEm: null, atual: initial.currentVersionId,
  });
  const [rodada, setRodada] = useState(0);
  const versionId = initial.versionId;

  useEffect(() => {
    if (!estado.ativo) return;
    let vivo = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let prazoDaConsulta: ReturnType<typeof setTimeout> | null = null;
    let emCurso: AbortController | null = null;
    const inicio = Date.now();
    let polls = 0;
    let erros = 0;
    let pdfPronto = initial.hasPdf;
    const encerrar = () => {
      vivo = false;
      if (timer) clearTimeout(timer);
      if (prazoDaConsulta) clearTimeout(prazoDaConsulta);
      emCurso?.abort();
    };
    const parar = (r: StopReason) => {
      if (!vivo) return;
      encerrar();
      clearTimeout(limiteGlobal);
      setEstado((e) => ({ ...e, ativo: false, parada: r }));
    };
    // Relógio global: vence mesmo com uma consulta pendurada (e a aborta).
    const limiteGlobal = setTimeout(() => parar("TIME_LIMIT"), LIVE_MAX_MS);
    const consultar = async () => {
      if (!vivo) return;
      polls++;
      const ctrl = new AbortController();
      emCurso = ctrl;
      // A conversão já solicitada pode avançar na MESMA fila durante esta requisição. Não há trabalho
      // depois da resposta. Seu prazo local inclui o checkpoint/Storage; leitura comum mantém 15 s.
      prazoDaConsulta = setTimeout(() => ctrl.abort(), accelerateRender && !pdfPronto ? 90_000 : LIVE_REQUEST_TIMEOUT_MS);
      let snap: LiveSnapshot | null = null;
      let negado = false;
      try {
        if (accelerateRender && !pdfPronto) {
          const advance = await fetch(`/api/contratos/dossies/${caseId}/preparar-previa`, {
            method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ versionId }), signal: ctrl.signal,
          });
          if ([401, 403, 404].includes(advance.status)) return parar("DENIED");
          if (advance.ok) {
            const { state } = await advance.json();
            if (state === "STOPPED") {
              routerRef.current.refresh();
              return parar("IDLE");
            }
            // READY confirma somente o PDF. A revisão pode estar sendo concluída por outra requisição.
            // Continue pela leitura da elegibilidade, sem executar novamente a conversão ou aprovar.
            if (state === "READY") pdfPronto = true;
            if (state === "PENDING") {
              // A leitura completa da elegibilidade/revisões não é necessária enquanto só falta PDF.
              // Uma requisição de cada vez, mesmos limites de duração/quantidade da atualização viva.
              setEstado((e) => ({ ...e, verificadoEm: new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" }) }));
              const fim = stopReason({ snapshot: null, openVersionId: versionId, errors: 0, polls, elapsedMs: Date.now() - inicio });
              if (fim) return parar(fim);
              timer = setTimeout(consultar, nextDelay(polls));
              return;
            }
          }
        }
        const r = await fetch(`/api/contratos/dossies/${caseId}/progresso?v=${encodeURIComponent(versionId)}`, { cache: "no-store", signal: ctrl.signal });
        if (r.status === 401 || r.status === 403 || r.status === 404) negado = true;
        else if (!r.ok) throw new Error(String(r.status));
        else {
          snap = (await r.json()) as LiveSnapshot;
          erros = 0;
        }
      } catch {
        erros++; // falha, resposta inválida ou prazo da consulta vencido
      } finally {
        if (prazoDaConsulta) clearTimeout(prazoDaConsulta);
        prazoDaConsulta = null;
        emCurso = null;
      }
      if (!vivo) return; // desmontado ou parado pelo relógio global durante a consulta
      if (negado) return parar("DENIED");
      if (snap) {
        const assinatura = snapshotSignature(snap);
        const atual = snap.currentVersionId;
        setEstado((e) => ({ ...e, atual, verificadoEm: new Date().toLocaleTimeString("pt-BR", { timeZone: "America/Sao_Paulo" }) }));
        if (assinatura !== ultima.current) {
          ultima.current = assinatura;
          routerRef.current.refresh();
        }
      }
      const fim = stopReason({ snapshot: snap, openVersionId: versionId, errors: erros, polls, elapsedMs: Date.now() - inicio });
      if (fim) return parar(fim);
      timer = setTimeout(consultar, nextDelay(polls));
    };
    timer = setTimeout(consultar, nextDelay(0));
    return () => {
      encerrar();
      clearTimeout(limiteGlobal);
    };
    // `rodada` reinicia a consulta quando a pessoa pede "Verificar agora".
  }, [caseId, versionId, estado.ativo, rodada, accelerateRender, initial.hasPdf]);

  const verificar = useCallback(() => {
    setEstado((e) => ({ ...e, ativo: true, parada: null, verificadoEm: null }));
    setRodada((n) => n + 1);
  }, []);

  if (!estado.ativo && !estado.parada) return null;
  const outraAtual = estado.parada === "VERSION_CHANGED" && estado.atual && estado.atual !== versionId ? estado.atual : null;
  return (
    <p role="status" className="text-xs text-muted-foreground" data-testid="revisao-viva">
      {estado.ativo
        ? `Acompanhando o andamento automaticamente${estado.verificadoEm ? ` (última verificação ${estado.verificadoEm})` : ""}.`
        : STOP_TEXT[estado.parada!]}{" "}
      {outraAtual && (
        <Link className="underline" href={`/contratos/dossies/${caseId}?v=${outraAtual}&etapa=revisao`}>Abrir a versão atual</Link>
      )}
      {!estado.ativo && estado.parada !== "COMPLETE" && estado.parada !== "VERSION_CHANGED" && estado.parada !== "DENIED" && (
        <button type="button" className="underline" onClick={verificar}>Verificar agora</button>
      )}
    </p>
  );
}
