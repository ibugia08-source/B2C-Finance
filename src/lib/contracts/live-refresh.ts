import type { ProgressStep } from "./review-progress";

/**
 * ATUALIZAÇÃO VIVA DA REVISÃO (25/10/2026). A tela de revisão é renderizada no servidor: se o PDF ou uma
 * etapa terminava depois, ela ficava com o retrato antigo ("PDF ausente") até recarregar. Agora a tela
 * consulta uma rota SÓ DE LEITURA e, quando o retrato muda, pede ao Next um refresh (que preserva o estado
 * do chat e o que está sendo digitado). Política limitada — nada de laço eterno nem consultas concorrentes:
 *  · só enquanto houver etapa "em andamento" (PDF convertendo, revisor em execução/na fila);
 *  · intervalos crescentes 3 s → 5 s → 8 s → 13 s → 20 s → 30 s (teto), uma consulta por vez;
 *  · para ao concluir, quando nada mais anda sozinho, ao trocar de versão, depois de 3 erros seguidos ou de
 *    10 minutos (ou 60 consultas); a pessoa pode verificar de novo à mão;
 *  · cada consulta tem prazo próprio (15 s, abortada se não responder) e o limite de 10 min é um relógio
 *    INDEPENDENTE das respostas: uma consulta pendurada não deixa a tela "acompanhando" para sempre;
 *  · sessão/acesso recusados (401/403/404) param na hora, sem insistir.
 */

export const LIVE_DELAYS_MS = [3_000, 5_000, 8_000, 13_000, 20_000, 30_000] as const;
export const LIVE_MAX_MS = 10 * 60_000;
export const LIVE_MAX_POLLS = 60;
export const LIVE_MAX_ERRORS = 3;
export const LIVE_REQUEST_TIMEOUT_MS = 15_000;

export type LiveSnapshot = {
  versionId: string;
  currentVersionId: string | null;
  hasPdf: boolean;
  pdfSha256: string | null;
  steps: Pick<ProgressStep, "key" | "state">[];
  complete: boolean;
  /** Aprovação pronta para o clique humano; nunca grava aprovação. */
  approvalStatus?: "WAITING" | "READY" | "BLOCKED" | "APPROVED";
};

export function approvalLiveStatus(e: { eligible: boolean; activeApproval: unknown; reasons: { code: string }[] } | null): NonNullable<LiveSnapshot["approvalStatus"]> {
  if (e?.activeApproval) return "APPROVED";
  if (e?.eligible) return "READY";
  return e?.reasons.length && e.reasons.every((r) => ["PDF_MISSING", "REVIEW_OUTDATED", "DETERMINISTIC_NOT_RUN"].includes(r.code)) ? "WAITING" : "BLOCKED";
}

/** Há algo que ainda pode mudar sozinho (sem ação humana)? */
export function stillMoving(s: Pick<LiveSnapshot, "steps" | "complete" | "approvalStatus">): boolean {
  return s.approvalStatus === "WAITING" || (!s.complete && s.steps.some((x) => x.state === "running"));
}

/** Assinatura do retrato: mudou → a tela precisa do refresh do servidor (inclui qual versão é a atual). */
export function snapshotSignature(s: Pick<LiveSnapshot, "versionId" | "currentVersionId" | "hasPdf" | "pdfSha256" | "steps" | "complete" | "approvalStatus">): string {
  return JSON.stringify([s.versionId, s.currentVersionId ?? null, s.hasPdf, s.pdfSha256, s.complete, s.steps.map((x) => `${x.key}:${x.state}`), s.approvalStatus]);
}

export function nextDelay(poll: number): number {
  return LIVE_DELAYS_MS[Math.min(Math.max(poll, 0), LIVE_DELAYS_MS.length - 1)];
}

export type StopReason = "COMPLETE" | "IDLE" | "VERSION_CHANGED" | "ERRORS" | "TIME_LIMIT" | "DENIED";

/** Decide se a consulta para (e por quê) depois de uma resposta, de um erro ou do tempo. */
export function stopReason(p: { snapshot: LiveSnapshot | null; openVersionId: string; errors: number; polls: number; elapsedMs: number }): StopReason | null {
  if (p.errors >= LIVE_MAX_ERRORS) return "ERRORS";
  if (p.snapshot) {
    if (p.snapshot.versionId !== p.openVersionId || (p.snapshot.currentVersionId && p.snapshot.currentVersionId !== p.openVersionId)) return "VERSION_CHANGED";
    if (p.snapshot.complete && p.snapshot.approvalStatus !== "WAITING") return "COMPLETE";
    if (!stillMoving(p.snapshot)) return "IDLE";
  }
  if (p.polls >= LIVE_MAX_POLLS || p.elapsedMs >= LIVE_MAX_MS) return "TIME_LIMIT";
  return null;
}

export const STOP_TEXT: Record<StopReason, string> = {
  COMPLETE: "Revisão automática concluída. Atualizando o documento na tela…",
  IDLE: "Nada mais avança sozinho agora: veja as pendências.",
  VERSION_CHANGED: "Outra versão passou a ser a atual — abra a versão atual.",
  ERRORS: "Não foi possível consultar o andamento (3 tentativas sem resposta ou com erro). Use “Verificar agora”.",
  TIME_LIMIT: "Ainda em andamento depois de 10 minutos: a consulta automática parou. Use “Verificar agora”.",
  DENIED: "A sessão expirou ou o acesso a este contrato mudou: recarregue a página.",
};
