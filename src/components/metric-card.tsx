"use client";
import { useState } from "react";
import Link from "next/link";
import { ArrowDownRight, ArrowUpRight, Minus } from "lucide-react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MetricHelp } from "@/components/dashboard/metric-help";
import { MetricExplainer, basisDoRegistry } from "@/components/metric-explainer";
import { cn } from "@/lib/utils";

/**
 * CARD DE MÉTRICA — implementação ÚNICA do sistema (T1 · ref. 02 §5.1, §7.2, §7.4, §7.6).
 *
 * Substitui os quatro componentes que faziam a mesma coisa de quatro
 * jeitos (StatCard, KpiCard, MetricCard da Dashboard, SecondaryStat). Os
 * nomes antigos continuam exportados daqui como PRESETS de 5 linhas —
 * são configurações desta função, não implementações paralelas.
 *
 * O que a spec exige e está aqui:
 *  · valor na sans com dígitos tabulares, nunca quebrando no meio
 *    (refino dez/2026 — antes era mono; o alinhamento é o mesmo);
 *  · negativo com SINAL DE MENOS e cor semântica, jamais parênteses;
 *  · selo de base temporal ao lado de todo dinheiro (Competência|Caixa|Fotografia);
 *  · sparkline de 12 meses: 1.5px, sem eixos, área 8%, ponto final marcado (§7.4);
 *  · todo card abre detalhe já filtrado — por href ou por modal (§5.5);
 *  · nulo vira "—" e diz por quê, em vez de zero enganoso;
 */

export type DeltaInput = { pct: number | null; hasBase: boolean } | null;

/** Base temporal do número — 02 §5.5: "dinheiro informa base temporal". */
export type TemporalBasis = "competencia" | "caixa" | "fotografia";

const BASIS_LABEL: Record<TemporalBasis, string> = {
  competencia: "Competência",
  caixa: "Caixa",
  fotografia: "Fotografia",
};

/** Aceita os nomes dos 4 componentes antigos — migração sem reescrever chamadas. */
export type MetricTone =
  | "default" | "neutral"
  | "pos" | "positive"
  | "neg" | "negative"
  | "warn" | "warning";

function toneClass(tone: MetricTone): string {
  switch (tone) {
    case "pos":
    case "positive":
      return "text-success-ink";
    case "neg":
    case "negative":
      return "text-danger-ink";
    case "warn":
    case "warning":
      return "text-warning-ink";
    default:
      return "text-foreground";
  }
}

export type MetricCardProps = {
  title: string;
  /** Já formatado (formatBRL etc.). `null` = sem base para calcular → "—". */
  value: string | null;
  hint?: string;
  /** Texto do dicionário de métricas → ícone "?" no canto. */
  help?: string;
  tone?: MetricTone;
  delta?: DeltaInput;
  /** true: subir é bom. false: subir é ruim (despesa, vencido). */
  goodWhenUp?: boolean;
  /** Selo de base temporal — obrigatório quando o valor é dinheiro. */
  basis?: TemporalBasis;
  /**
   * Chave do METRIC_REGISTRY (DA-01). Informando-a, o card ganha de graça o
   * selo de base temporal e o botão "como este valor foi calculado", lidos do
   * contrato da métrica. É o caminho preferido: `basis` solto é o legado.
   */
  metrica?: string;
  /** Linhas de origem, exibidas dentro da composição da métrica. */
  composicao?: React.ReactNode;
  /** Série de 12 meses para a sparkline. */
  sparkline?: number[];
  /** Abre a tela já filtrada. */
  href?: string;
  /** Abre o detalhe em modal, sem sair da tela. Tem prioridade sobre href. */
  detail?: React.ReactNode;
  detailTitle?: string;
  footer?: React.ReactNode;
  /** sm = indicador secundário · md = padrão · lg = card do painel executivo. */
  size?: "sm" | "md" | "lg";
  /** Motivo de o valor ser nulo (vira o hint quando value === null). */
  nullReason?: string;
  className?: string;
};

// Hierarquia (refino dez/2026): rótulo 13px médio → valor grande → meta
// 12px discreta. Padding uniforme por tamanho.
const VALUE_SIZE = {
  sm: "text-emphasis font-semibold",
  md: "text-[22px] leading-[28px] xl:text-kpi",
  lg: "text-kpi xl:text-value",
} as const;

const PAD = { sm: "px-3.5 py-3", md: "p-4 md:p-5", lg: "p-5 md:p-6" } as const;

export function MetricCard({
  title,
  value,
  hint,
  help,
  tone = "default",
  delta,
  goodWhenUp = true,
  basis,
  metrica,
  composicao,
  sparkline,
  href,
  detail,
  detailTitle,
  footer,
  size = "md",
  nullReason,
  className,
}: MetricCardProps) {
  const [open, setOpen] = useState(false);
  const empty = value === null;
  const shownHint = empty ? (nullReason ?? "Sem base para calcular") : hint;
  // O contrato da métrica manda no selo: `basis` explícito só sobrevive
  // enquanto o chamador não tiver chave de registry (DA-01).
  const basisEfetiva = metrica ? (basisDoRegistry(metrica) ?? basis) : basis;

  const body = (
    <>
      <div className="flex items-start justify-between gap-2">
        <p
          className={cn(
            "min-w-0 truncate font-medium text-muted-foreground",
            size === "sm" ? "text-caption" : "text-label"
          )}
          title={title}
        >
          {title}
        </p>
        {(help || metrica) && (
          // Ajuda discreta: meio-tom até o card receber hover/foco (sempre
          // visível no toque, onde não existe hover).
          <span className="relative z-10 -mr-1 -mt-1 flex shrink-0 items-center opacity-70 transition-opacity duration-fast group-hover/metric:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            {help && <MetricHelp title={title} text={help} />}
            {metrica && <MetricExplainer metrica={metrica} composicao={composicao} />}
          </span>
        )}
      </div>

      <p
        className={cn(
          // Nunca quebrar no meio de um número ("R$ 84.911 / ,00").
          "stat-number mt-2 whitespace-nowrap font-semibold tracking-[-0.025em]",
          VALUE_SIZE[size],
          empty ? "text-muted-foreground" : toneClass(tone)
        )}
      >
        {empty ? "—" : value}
      </p>

      {basisEfetiva && !empty && <BasisBadge basis={basisEfetiva} />}

      {delta !== undefined && !empty ? (
        <DeltaLine delta={delta} goodWhenUp={goodWhenUp} compact={size === "sm"} />
      ) : shownHint ? (
        <p className="mt-1.5 truncate text-caption text-muted-foreground" title={shownHint}>
          {shownHint}
        </p>
      ) : null}

      {sparkline && sparkline.length > 1 && !empty && (
        <Sparkline points={sparkline} className={cn("mt-3", toneClass(tone))} />
      )}
    </>
  );

  const shell = cn(
    "group/metric flex h-full flex-col rounded-card border border-border bg-card text-left elev-1",
    PAD[size],
    className
  );
  const interactive =
    "transition-[box-shadow,border-color] duration-fast ease-out hover:elev-2 hover:border-input/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

  // Detalhe em modal tem prioridade: mantém o contexto e o período filtrado.
  //
  // A concha clicável é uma DIV com papel de botão, e não um <button>, de
  // propósito: o card CONTÉM o botão de ajuda (?), e interativo dentro de
  // interativo é HTML inválido — o navegador reparenteia os filhos, o layout
  // desmonta (sparkline fora do padding) e a hidratação quebra. Foi um bug
  // visto em produção, não estilo.
  if (detail) {
    return (
      <>
        <div
          role="button"
          tabIndex={0}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
          onKeyDown={(e) => {
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              setOpen(true);
            }
          }}
          className={cn(shell, interactive, "cursor-pointer")}
        >
          {body}
          {footer && (
            <div className="mt-3" onClick={(e) => e.stopPropagation()}>
              {footer}
            </div>
          )}
        </div>
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>{detailTitle ?? title}</DialogTitle>
            </DialogHeader>
            <div className="text-body">{detail}</div>
          </DialogContent>
        </Dialog>
      </>
    );
  }

  if (href) {
    // Mesmo motivo da variante de detalhe: <a> contendo <button> é inválido.
    // O link vira um overlay esticado e o botão de ajuda fica ACIMA dele.
    return (
      <div className={cn(shell, interactive, "relative")}>
        <Link
          href={href}
          aria-label={title}
          className="absolute inset-0 rounded-card focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        />
        {body}
        {footer && <div className="mt-3">{footer}</div>}
      </div>
    );
  }

  return (
    <div className={shell}>
      {body}
      {footer && <div className="mt-3">{footer}</div>}
    </div>
  );
}

/** Selo de base temporal — 02 §5.5: todo dinheiro diz de que base veio. */
function BasisBadge({ basis }: { basis: TemporalBasis }) {
  return (
    <span className="mt-2 inline-flex w-fit items-center rounded-pill bg-muted px-2 py-px text-micro font-medium text-muted-foreground">
      {BASIS_LABEL[basis]}
    </span>
  );
}

/** Comparação com o período anterior. Sinal de menos, nunca parênteses. */
function DeltaLine({
  delta,
  goodWhenUp,
  compact,
}: {
  delta: DeltaInput;
  goodWhenUp: boolean;
  compact?: boolean;
}) {
  if (!delta || !delta.hasBase || delta.pct == null) {
    return <p className="mt-1.5 text-caption text-muted-foreground">Sem base anterior</p>;
  }
  const up = delta.pct >= 0;
  const good = goodWhenUp ? up : !up;
  const color =
    delta.pct === 0 ? "text-muted-foreground" : good ? "text-success-ink" : "text-danger-ink";
  const Icon = delta.pct === 0 ? Minus : up ? ArrowUpRight : ArrowDownRight;
  return (
    <p className={cn("mt-1.5 flex items-center gap-1 text-caption font-medium", color)}>
      <Icon className="h-3 w-3 shrink-0" aria-hidden />
      {up ? "+" : "−"}
      {Math.abs(delta.pct * 100).toFixed(0)}%
      {!compact && <span className="font-normal text-muted-foreground">vs. período anterior</span>}
    </p>
  );
}

/**
 * Sparkline de 12 meses (02 §7.4): traço 1.5px, sem eixos, área a 8% e
 * ponto final marcado. `vectorEffect` preserva a espessura mesmo com o
 * SVG esticado na largura do card.
 */
export function Sparkline({
  points,
  className,
  height = 28,
}: {
  points: number[];
  className?: string;
  height?: number;
}) {
  const W = 100;
  const pad = 2;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const x = (i: number) => (i / (points.length - 1)) * W;
  const y = (v: number) => pad + (1 - (v - min) / span) * (height - pad * 2);
  const line = points
    .map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(2)},${y(v).toFixed(2)}`)
    .join(" ");

  return (
    <svg
      viewBox={`0 0 ${W} ${height}`}
      preserveAspectRatio="none"
      className={cn("h-7 w-full", className)}
      aria-hidden
      focusable="false"
    >
      <path d={`${line} L${W},${height} L0,${height} Z`} fill="currentColor" opacity={0.08} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle
        cx={x(points.length - 1)}
        cy={y(points[points.length - 1])}
        r={2}
        fill="currentColor"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/* ===================== PRESETS =====================
   Configurações da função acima — mantidos para não reescrever ~115
   chamadas. Código NOVO deve usar <MetricCard/> direto. */

/** Card simples de listagem: título, valor, dica. */
export function StatCard({
  title,
  value,
  hint,
  intent = "default",
  href,
  metrica,
}: {
  title: string;
  value: string;
  hint?: string;
  intent?: "default" | "positive" | "negative" | "warning";
  href?: string;
  /** Chave do METRIC_REGISTRY — traz selo de base e composição (DA-01). */
  metrica?: string;
}) {
  return (
    <MetricCard
      title={title}
      value={value}
      hint={hint}
      tone={intent}
      href={href}
      metrica={metrica}
    />
  );
}

/** Card de métrica clicável com ajuda — usado na Carteira. */
export function KpiCard({
  title,
  value,
  hint,
  help,
  href,
  tone = "default",
}: {
  title: string;
  value: string;
  hint?: string;
  help: string;
  href: string;
  tone?: MetricTone;
}) {
  return (
    <MetricCard title={title} value={value} hint={hint} help={help} href={href} tone={tone} />
  );
}

/** Indicador secundário compacto do painel executivo. */
export function SecondaryStat({
  label,
  value,
  help,
  hint,
  tone = "default",
  delta,
  goodWhenUp = true,
  detailTitle,
  detail,
}: {
  label: string;
  value: string;
  help?: string;
  hint?: string;
  tone?: MetricTone;
  delta?: DeltaInput;
  goodWhenUp?: boolean;
  detailTitle?: string;
  detail?: React.ReactNode;
}) {
  return (
    <MetricCard
      size="sm"
      title={label}
      value={value}
      help={help}
      hint={hint}
      tone={tone}
      delta={delta}
      goodWhenUp={goodWhenUp}
      detail={detail}
      detailTitle={detailTitle}
    />
  );
}
