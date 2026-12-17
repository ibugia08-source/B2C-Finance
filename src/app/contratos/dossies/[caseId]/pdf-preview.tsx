"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";

/**
 * PDF DA PRÉVIA COM ESTADO (27/10/2026). O iframe sozinho ficava em branco (about:blank) enquanto a rota
 * respondia (2–4 s medidos na homologação, mais em partida a frio) e também quando ela devolvia erro ou o
 * navegador baixa PDFs em vez de exibi-los — sem nada dizendo o que acontecia. Agora:
 *  · carregando: aviso acima do PDF até o `load` do iframe com o documento da rota;
 *  · pronto: SÓ quando o frame (mesma origem) diz `application/pdf` — o documento integral no visualizador;
 *  · erro da rota (401/403/404/409/503 em texto): a mensagem da rota + "Tentar de novo";
 *  · não confirmado: carregou, mas o tipo não pôde ser lido (frame nulo/inacessível) — o frame fica à vista
 *    com aviso, "Tentar de novo" e links; nunca é dado como pronto por falta de leitura;
 *  · demorando além do prazo: aviso + "Tentar de novo" (a carga continua; nada é cancelado em silêncio);
 *  · navegador sem visualizador de PDF: "Abrir em nova aba" e "Baixar PDF" em vez de uma área vazia.
 * O visualizador nativo pode não entregar `load`: carregamento/demora nunca cobrem o frame nem afirmam
 * sucesso sem confirmação. Assim um PDF já visível continua acessível mesmo sem esse evento.
 * `load` do about:blank inicial é ignorado. Mesma rota autenticada de sempre (sessão, permissão, dono e hash
 * conferidos no servidor): nada de URL pública.
 */
export type PdfPhase = "loading" | "ready" | "unverified" | "slow" | "error" | "no-viewer";

const semVisualizador = () => typeof navigator !== "undefined" && (navigator as { pdfViewerEnabled?: boolean }).pdfViewerEnabled === false;

/** O que o frame carregou: null = ainda o about:blank inicial (nada a concluir). */
function avaliar(el: HTMLIFrameElement | null): { tipo: "pdf" } | { tipo: "erro"; texto: string } | { tipo: "ilegivel" } | null {
  let d: Document | null = null;
  try {
    d = el?.contentDocument ?? null;
  } catch {
    return { tipo: "ilegivel" };
  }
  if (!d) return { tipo: "ilegivel" };
  if (!d.URL || d.URL === "about:blank") return null;
  if (d.contentType === "application/pdf") return { tipo: "pdf" };
  if (!d.contentType) return { tipo: "ilegivel" };
  const texto = (d.body?.textContent ?? "").trim();
  return { tipo: "erro", texto: texto ? texto.slice(0, 300) : "O servidor não devolveu o PDF." };
}

export function PdfPreview(p: { src: string; title: string; downloadUrl: string | null; slowAfterMs?: number }) {
  const [tentativa, setTentativa] = useState(0);
  const [fase, setFase] = useState<PdfPhase>("loading");
  const [erro, setErro] = useState<string | null>(null);
  const frame = useRef<HTMLIFrameElement | null>(null);
  const faseRef = useRef(fase);
  faseRef.current = fase;
  const slowAfterMs = p.slowAfterMs ?? 20_000;

  function carregou(el: HTMLIFrameElement | null) {
    if (semVisualizador()) return; // "sem visualizador" é definitivo nesta tela
    const r = avaliar(el);
    if (!r) return;
    if (r.tipo === "pdf") setFase("ready");
    else if (r.tipo === "erro") {
      setErro(r.texto);
      setFase("error");
    } else setFase("unverified");
  }

  // Montagem: navegador sem visualizador decide tudo; senão, o iframe vem no HTML do servidor e pode ter
  // terminado ANTES da hidratação (o React não repete esse `load`) — avaliado na hora.
  useEffect(() => {
    if (semVisualizador()) {
      setFase("no-viewer");
      return;
    }
    const d = (() => {
      try {
        return frame.current?.contentDocument ?? null;
      } catch {
        return null;
      }
    })();
    if (d && d.readyState === "complete") carregou(frame.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tentativa]);

  useEffect(() => {
    if (fase !== "loading") return;
    const t = setTimeout(() => {
      if (faseRef.current === "loading") setFase("slow");
    }, slowAfterMs);
    return () => clearTimeout(t);
  }, [fase, tentativa, slowAfterMs]);

  function tentarDeNovo() {
    setErro(null);
    setFase("loading");
    setTentativa((n) => n + 1);
  }

  const src = tentativa === 0 ? p.src : `${p.src}${p.src.includes("?") ? "&" : "?"}tentativa=${tentativa}`;
  const abrir = (
    <span className="flex flex-wrap justify-center gap-3 text-sm">
      <a className="underline" href={src} target="_blank" rel="noopener">Abrir o PDF em nova aba</a>
      {p.downloadUrl && <a className="underline" href={p.downloadUrl}>Baixar PDF</a>}
    </span>
  );

  if (fase === "no-viewer") {
    return (
      <div className="space-y-2 rounded-md border p-6 text-center text-sm" data-testid="pdf-sem-visualizador" data-fase={fase}>
        <p className="text-muted-foreground">Este navegador está configurado para baixar PDFs em vez de exibi-los na página.</p>
        {abrir}
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="pdf-area" data-fase={fase}>
      {(fase === "loading" || fase === "slow") && (
        <div className="flex flex-wrap items-center justify-center gap-3 rounded-md border px-3 py-2 text-center text-sm" role="status" data-testid="pdf-estado">
          <p className="text-muted-foreground">
            {fase === "loading" ? "Carregando o PDF…" : "Não foi possível confirmar o carregamento do PDF. Se ele não aparecer abaixo, tente de novo ou abra em outra aba."}
          </p>
          {fase === "slow" && <Button size="sm" variant="outline" onClick={tentarDeNovo}>Tentar de novo</Button>}
          {fase === "slow" && abrir}
        </div>
      )}
      {fase === "unverified" && (
        <div role="status" data-testid="pdf-nao-confirmado" className="flex flex-wrap items-center gap-3 rounded-md border border-warning/40 bg-warning-soft px-3 py-2 text-xs text-warning-ink">
          <span>Não foi possível confirmar que o PDF carregou. Se a área abaixo estiver vazia, tente de novo ou abra o arquivo.</span>
          <Button size="sm" variant="outline" onClick={tentarDeNovo}>Tentar de novo</Button>
          {abrir}
        </div>
      )}
      <div className="relative">
        <iframe key={tentativa} ref={frame} title={p.title} src={src} onLoad={(e) => carregou(e.currentTarget)} className={`h-[80vh] w-full rounded-md border ${fase === "error" ? "invisible" : ""}`} />
        {fase === "error" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 rounded-md border bg-background/95 p-6 text-center text-sm" role="alert" data-testid="pdf-estado">
            <p className="text-destructive">Não foi possível exibir o PDF: {erro}</p>
            <Button size="sm" variant="outline" onClick={tentarDeNovo}>Tentar de novo</Button>
            {abrir}
          </div>
        )}
      </div>
    </div>
  );
}
