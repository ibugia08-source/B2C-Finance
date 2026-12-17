/**
 * TRANSIÇÕES DO DOCUMENTO GERADO (GeneratedContract) — Etapa 1.
 *
 * Antes qualquer status ia para qualquer status pelo seletor, inclusive
 * CANCELADO → ASSINADO, e o assinado podia ser excluído fisicamente. Agora:
 *  · ASSINADO só vai para ARQUIVADO (documento assinado é imutável);
 *  · CANCELADO/ARQUIVADO nunca viram ASSINADO;
 *  · marcar ASSINADO à mão continua possível (não há Clicksign ainda), mas
 *    fica registrado como assinatura SEM evidência do provedor — o dossiê vai
 *    para NEEDS_RECONCILIATION, nunca para FULLY_SIGNED;
 *  · documento ASSINADO ou ligado a uma versão do dossiê não é excluído —
 *    cancela-se ou arquiva-se, preservando o histórico.
 */

export type GeneratedStatus = "GENERATED" | "SENT" | "SIGNED" | "CANCELED" | "ARCHIVED";

const ALLOWED: Record<GeneratedStatus, GeneratedStatus[]> = {
  GENERATED: ["SENT", "SIGNED", "CANCELED", "ARCHIVED"],
  SENT: ["GENERATED", "SIGNED", "CANCELED", "ARCHIVED"],
  SIGNED: ["ARCHIVED"],
  CANCELED: ["ARCHIVED"],
  ARCHIVED: [],
};

export function allowedGeneratedTransitions(from: GeneratedStatus): GeneratedStatus[] {
  return ALLOWED[from] ?? [];
}

export function canTransitionGenerated(from: GeneratedStatus, to: GeneratedStatus): boolean {
  return from === to || allowedGeneratedTransitions(from).includes(to);
}

export function deleteBlockReason(
  status: GeneratedStatus,
  linkedToCaseVersion: boolean
): string | null {
  if (status === "SIGNED") {
    return "Contrato assinado não pode ser excluído — arquive-o para manter o histórico.";
  }
  if (linkedToCaseVersion) {
    return "Este documento é uma versão do dossiê do contrato — cancele ou arquive em vez de excluir.";
  }
  return null;
}

/**
 * FLUXO INTEGRADO (25/10/2026): documento ligado a uma versão do dossiê não é
 * marcado "Enviado"/"Assinado" à mão — envio e assinatura vêm do Clicksign
 * (autorização humana, envelope, eventos). Cancelar/arquivar continuam.
 * Documentos avulsos antigos (sem dossiê) mantêm a regra anterior.
 */
export function integratedStatusBlock(to: GeneratedStatus, linkedToCaseVersion: boolean): string | null {
  if (!linkedToCaseVersion || (to !== "SENT" && to !== "SIGNED")) return null;
  return "Este contrato faz parte da jornada integrada: envio e assinatura são registrados pelo Clicksign no espaço do contrato, não marcados à mão.";
}
