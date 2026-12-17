"use client";
import * as React from "react";
import { Sparkles, X } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  PASSOS_TOUR,
  TOUR_EVENTO_ABRIR,
  chaveTour,
  deveAbrirSozinho,
  ehUltimoPasso,
  reduzirTour,
  rotuloPasso,
  type AcaoTour,
  type EstadoTour,
} from "@/lib/tour-novidades";

/** Abre o tour de qualquer lugar (menu do usuário, gaveta "Mais"). */
export function abrirTourNovidades() {
  window.dispatchEvent(new Event(TOUR_EVENTO_ABRIR));
}

type Caixa = { top: number; left: number; width: number; height: number };

/** Primeira âncora visível (com tamanho e dentro da tela) entre as candidatas. */
function acharAlvo(alvos: string[]): HTMLElement | null {
  for (const alvo of alvos) {
    const els = document.querySelectorAll<HTMLElement>(`[data-tour="${alvo}"]`);
    for (const el of Array.from(els)) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight) return el;
    }
  }
  return null;
}

const MARGEM = 6;

/**
 * TOUR "O QUE MUDOU" — aparece sozinho uma vez por usuário (localStorage,
 * chave versionada) e reabre por "Ver novidades". Sem biblioteca: um
 * destaque recortado sobre a âncora `data-tour` e um cartão de diálogo.
 *
 * Celular (< 640px): cartão fixo embaixo, acima da barra inferior, com
 * rolagem interna — nunca corta. Desktop: cartão logo abaixo da âncora;
 * sem âncora visível, centralizado.
 */
export function TourNovidades({ userId }: { userId?: string | null }) {
  const [estado, despachar] = React.useReducer(
    // React 19: o reducer não pode ter parâmetro extra opcional (total).
    (e: EstadoTour, a: AcaoTour) => reduzirTour(e, a),
    { aberto: false, passo: 0 },
  );
  const [caixa, setCaixa] = React.useState<Caixa | null>(null);
  const [larguraTela, setLarguraTela] = React.useState(1280);
  const cartaoRef = React.useRef<HTMLDivElement>(null);
  const focoAnterior = React.useRef<HTMLElement | null>(null);
  const tituloId = React.useId();
  const textoId = React.useId();

  const total = PASSOS_TOUR.length;
  const passo = PASSOS_TOUR[estado.passo];

  // Primeiro acesso: abre sozinho. Só no cliente (localStorage) — nada
  // disso roda no servidor, então não há diferença de hidratação.
  React.useEffect(() => {
    if (!userId) return;
    let marca: string | null = null;
    try {
      marca = window.localStorage.getItem(chaveTour(userId));
    } catch {
      marca = "indisponivel"; // modo privado sem storage: não insiste
    }
    if (!deveAbrirSozinho(userId, marca)) return;
    const t = window.setTimeout(() => despachar({ tipo: "abrir" }), 600);
    return () => window.clearTimeout(t);
  }, [userId]);

  React.useEffect(() => {
    const abrir = () => despachar({ tipo: "abrir" });
    window.addEventListener(TOUR_EVENTO_ABRIR, abrir);
    return () => window.removeEventListener(TOUR_EVENTO_ABRIR, abrir);
  }, []);

  const fechar = React.useCallback(
    (tipo: "pular" | "concluir") => {
      if (userId) {
        try {
          window.localStorage.setItem(chaveTour(userId), new Date().toISOString());
        } catch {
          /* sem storage: só fecha */
        }
      }
      despachar({ tipo });
    },
    [userId]
  );

  // Mede a âncora do passo atual (e de novo em resize/scroll).
  React.useLayoutEffect(() => {
    if (!estado.aberto || !passo) return;
    const medir = () => {
      setLarguraTela(window.innerWidth);
      const el = acharAlvo(passo.alvos);
      if (!el) return setCaixa(null);
      const r = el.getBoundingClientRect();
      setCaixa({ top: r.top, left: r.left, width: r.width, height: r.height });
    };
    acharAlvo(passo.alvos)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    medir();
    window.addEventListener("resize", medir);
    window.addEventListener("scroll", medir, true);
    return () => {
      window.removeEventListener("resize", medir);
      window.removeEventListener("scroll", medir, true);
    };
  }, [estado.aberto, passo]);

  // Foco: entra no cartão ao abrir/trocar de passo; volta ao que estava ao fechar.
  React.useEffect(() => {
    if (estado.aberto) {
      if (!focoAnterior.current) focoAnterior.current = document.activeElement as HTMLElement | null;
      cartaoRef.current?.focus();
    } else if (focoAnterior.current) {
      focoAnterior.current.focus?.();
      focoAnterior.current = null;
    }
  }, [estado.aberto, estado.passo]);

  if (!estado.aberto || !passo) return null;

  const ultimo = ehUltimoPasso(estado.passo, total);
  const celular = larguraTela < 640;

  const aoTeclar = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      fechar("pular");
      return;
    }
    if (e.key === "ArrowRight") return ultimo ? fechar("concluir") : despachar({ tipo: "proximo" });
    if (e.key === "ArrowLeft") return despachar({ tipo: "anterior" });
    if (e.key !== "Tab") return;
    // Prende o Tab dentro do cartão.
    const focaveis = cartaoRef.current?.querySelectorAll<HTMLElement>("button:not([disabled])");
    if (!focaveis || focaveis.length === 0) return;
    const primeiro = focaveis[0];
    const fim = focaveis[focaveis.length - 1];
    if (e.shiftKey && (document.activeElement === primeiro || document.activeElement === cartaoRef.current)) {
      e.preventDefault();
      fim.focus();
    } else if (!e.shiftKey && document.activeElement === fim) {
      e.preventDefault();
      primeiro.focus();
    }
  };

  // Posição do cartão no desktop: abaixo da âncora, preso à tela.
  const LARGURA_CARTAO = 380;
  const estiloCartao: React.CSSProperties | undefined =
    !celular && caixa
      ? {
          top: Math.min(caixa.top + caixa.height + MARGEM + 10, window.innerHeight - 280),
          left: Math.max(16, Math.min(caixa.left, larguraTela - LARGURA_CARTAO - 16)),
          width: LARGURA_CARTAO,
        }
      : celular
        ? { bottom: "calc(env(safe-area-inset-bottom) + 72px)" }
        : undefined;

  return (
    <div className="fixed inset-0 z-[60] print:hidden">
      {/* Fundo escurecido: recortado em volta da âncora (box-shadow) ou cheio. */}
      {caixa ? (
        <div
          aria-hidden
          className="pointer-events-none fixed rounded-lg ring-2 ring-primary transition-all duration-fast"
          style={{
            top: caixa.top - MARGEM,
            left: caixa.left - MARGEM,
            width: caixa.width + MARGEM * 2,
            height: caixa.height + MARGEM * 2,
            boxShadow: "0 0 0 9999px rgb(0 0 0 / 0.55)",
          }}
        />
      ) : (
        <div aria-hidden className="fixed inset-0 bg-black/55" />
      )}

      <div
        ref={cartaoRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={tituloId}
        aria-describedby={textoId}
        tabIndex={-1}
        onKeyDown={aoTeclar}
        style={estiloCartao}
        className={cn(
          "fixed flex max-h-[60svh] flex-col rounded-panel border bg-card text-card-foreground shadow-2xl focus:outline-none",
          celular
            ? "inset-x-3"
            : caixa
              ? ""
              : "left-1/2 top-1/2 w-[min(420px,calc(100vw-32px))] -translate-x-1/2 -translate-y-1/2"
        )}
      >
        <div className="flex items-start gap-3 px-4 pt-4">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary">
            <Sparkles className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-caption font-medium uppercase tracking-[0.04em] text-muted-foreground">
              O que mudou · <span aria-label={`Passo ${estado.passo + 1} de ${total}`}>{rotuloPasso(estado.passo, total)}</span>
            </p>
            <h2 id={tituloId} className="mt-0.5 text-body font-semibold">
              {passo.titulo}
            </h2>
          </div>
          <button
            type="button"
            onClick={() => fechar("pular")}
            aria-label="Fechar o tour"
            className="-mr-1 -mt-1 flex h-9 w-9 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            <X className="h-4 w-4" aria-hidden />
          </button>
        </div>

        <div id={textoId} className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 pb-3 pt-2 text-dense text-muted-foreground">
          {passo.texto.map((t) => (
            <p key={t}>{t}</p>
          ))}
        </div>

        {/* Pontos do progresso */}
        <div className="flex justify-center gap-1 pb-2" aria-hidden>
          {PASSOS_TOUR.map((p, i) => (
            <span
              key={p.id}
              className={cn("h-1.5 rounded-pill transition-all", i === estado.passo ? "w-4 bg-primary" : "w-1.5 bg-border")}
            />
          ))}
        </div>

        <div className="flex items-center gap-2 border-t px-4 py-3">
          <button
            type="button"
            onClick={() => fechar("pular")}
            className="min-h-touch rounded-md px-2 text-dense font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            Pular
          </button>
          <div className="ml-auto flex gap-2">
            <button
              type="button"
              onClick={() => despachar({ tipo: "anterior" })}
              disabled={estado.passo === 0}
              className="min-h-touch rounded-md border px-3 text-dense font-medium hover:bg-accent disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Anterior
            </button>
            <button
              type="button"
              onClick={() => (ultimo ? fechar("concluir") : despachar({ tipo: "proximo" }))}
              className="min-h-touch rounded-md bg-primary px-4 text-dense font-semibold text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            >
              {ultimo ? "Concluir" : "Próximo"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
