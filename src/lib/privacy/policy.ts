/** Definições aprovadas em 28/10/2026. Somente planejamento: não há executor de descarte. */
export const PRIVACY_POLICY = Object.freeze({
  revision: "2026-10-28", mode: "REVIEW_ONLY", deletionEnabled: false,
  periods: { unconvertedFormsMonths: 6, archivedDraftDays: 90, auxiliaryChatDays: 90,
    essentialContractYears: 10, operationalLogDays: 30, accessLogMonths: 6,
    diagnosticDays: 7, temporaryHours: 24, backupDays: 30, testDataDays: 30,
    browserPreferenceDays: 180, pendingChatHours: 24 },
} as const);

export type RetentionCategory = "FORM" | "DRAFT" | "CHAT" | "CONTRACT" | "LOG" | "ACCESS" | "DIAGNOSTIC" | "TEMPORARY" | "BACKUP" | "TEST";
export type RetentionInput = {
  category: RetentionCategory;
  /** Data do evento humano/encerramento validado; nunca updatedAt de uma sincronização. */
  startsAt: Date | null;
  signed: boolean; hasApproval: boolean; hasEnvelope: boolean; legalHold: boolean;
  /** Exige inventário confirmado: ausência de informação nunca autoriza descarte. */
  relationshipsVerified: boolean;
};
function addMonths(date: Date, count: number): Date {
  const d = new Date(date); const day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + count);
  const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, end)); return d;
}
export function retentionReview(input: RetentionInput, now = new Date()) {
  const result = (status: string, reviewAt: Date | null = null) => ({ status, reviewAt, canDelete: false as const });
  if (input.legalHold) return result("LEGAL_HOLD");
  if (!input.relationshipsVerified) return result("INVENTORY_REQUIRED");
  if (input.signed || input.hasApproval || input.hasEnvelope) return result("PROTECTED_CONTRACT_HISTORY");
  if (!Number.isFinite(now.getTime()) || !input.startsAt || !Number.isFinite(input.startsAt.getTime()) || input.startsAt > now) return result("START_DATE_REQUIRED");
  const p = PRIVACY_POLICY.periods;
  const days = { DRAFT: p.archivedDraftDays, CHAT: p.auxiliaryChatDays, LOG: p.operationalLogDays,
    DIAGNOSTIC: p.diagnosticDays, TEMPORARY: p.temporaryHours / 24, BACKUP: p.backupDays, TEST: p.testDataDays };
  const due = input.category === "FORM" ? addMonths(input.startsAt, p.unconvertedFormsMonths)
    : input.category === "ACCESS" ? addMonths(input.startsAt, p.accessLogMonths)
    : input.category === "CONTRACT" ? addMonths(input.startsAt, p.essentialContractYears * 12)
    : new Date(input.startsAt.getTime() + days[input.category] * 86_400_000);
  return result(due <= now ? "HUMAN_REVIEW_DUE" : "KEEP", due);
}
