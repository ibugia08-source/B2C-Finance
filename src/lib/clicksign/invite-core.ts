/**
 * CONVITE INICIAL — núcleo puro (23/10/2026).
 *
 * Referência (consulta de 23/10/2026, developers.clicksign.com):
 *  · /docs/guia-de-migracao: "6. Ativar Envelope" e "7. Enviar Notificação"
 *    são passos distintos; nenhuma página diz que ativar já manda a
 *    solicitação de assinatura;
 *  · /reference/api-notificar-envelope: POST /envelopes/{id}/notifications →
 *    200 com `data.attributes.summary: [{ signer_id, notified }]`;
 *  · /reference/api-notificar-signatario: POST
 *    /envelopes/{id}/signers/{signer_id}/notifications (um signatário);
 *  · /docs/notificacoes: só envelope `running`; 1 notificação por minuto por
 *    endpoint; entregue "por meio do canal de comunicação configurado" — a
 *    API não confirma entrega. Aceite do provedor NÃO é recebimento.
 */

export type InviteAnswer =
  | { kind: "ALL"; ref: string | null; accepted: string[] }
  | { kind: "PARTIAL"; ref: string | null; accepted: string[]; refused: string[] }
  /** Resposta que não prova nada (ilegível, sem resumo, signatário faltando ou estranho): conciliar. */
  | { kind: "INCOMPLETE"; reason: string };

/**
 * Lê o resumo de uma notificação para os signatários ESPERADOS. Só `notified: true` explícito conta
 * como aceito; `false` explícito é recusa daquele signatário; qualquer lacuna é INCOMPLETE.
 */
export function readInviteAnswer(r: { status: number; json: { data?: any; errors?: unknown[] }; unreadable?: true }, expected: string[]): InviteAnswer {
  if (r.unreadable) return { kind: "INCOMPLETE", reason: "UNREADABLE" };
  if (Array.isArray(r.json.errors) && r.json.errors.length) return { kind: "INCOMPLETE", reason: "ERRORS_IN_2XX" };
  const d = r.json.data;
  if (!d || typeof d !== "object" || Array.isArray(d)) return { kind: "INCOMPLETE", reason: "NO_DATA" };
  const summary = d.attributes?.summary;
  if (!Array.isArray(summary)) return { kind: "INCOMPLETE", reason: "NO_SUMMARY" };
  const visto = new Map<string, boolean>();
  for (const s of summary) {
    const id = typeof s?.signer_id === "string" ? s.signer_id : null;
    if (!id || typeof s?.notified !== "boolean") return { kind: "INCOMPLETE", reason: "MALFORMED_ENTRY" };
    if (!expected.includes(id)) return { kind: "INCOMPLETE", reason: "UNEXPECTED_SIGNER" };
    if (visto.has(id)) return { kind: "INCOMPLETE", reason: "DUPLICATED_SIGNER" };
    visto.set(id, s.notified);
  }
  if (expected.some((id) => !visto.has(id))) return { kind: "INCOMPLETE", reason: "MISSING_SIGNER" };
  const ref = d.id === undefined || d.id === null ? null : String(d.id);
  const accepted = expected.filter((id) => visto.get(id) === true);
  const refused = expected.filter((id) => visto.get(id) === false);
  return refused.length ? { kind: "PARTIAL", ref, accepted, refused } : { kind: "ALL", ref, accepted };
}

/** Checkpoint da operação de convite (ContractProviderOperation.checkpoint). */
export type InviteCheckpoint = {
  /** O pedido GERAL já foi feito e respondido de forma legível. */
  general?: "answered";
  ref?: string | null;
  /** signer_id do provedor com `notified: true` explícito — nunca pedidos de novo. */
  accepted: string[];
};
export function readInviteCheckpoint(raw: unknown): InviteCheckpoint {
  const c = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    ...(c.general === "answered" ? { general: "answered" as const } : {}),
    ref: typeof c.ref === "string" ? c.ref : null,
    accepted: Array.isArray(c.accepted) ? c.accepted.filter((x): x is string => typeof x === "string") : [],
  };
}

/** Marcador antigo da ativação no modo não verificado: NÃO houve chamada ao provedor por ele. */
export function isActivationMarker(n: { kind: string; origin: string; status: string; providerRef: string | null }) {
  return n.kind === "INITIAL_INVITE" && n.origin === "ACTIVATION" && n.status === "UNVERIFIED" && !n.providerRef;
}

/** Entrada gravada na tarefa clicksign_notify pela recuperação humana (invite-recovery.ts). */
export type InviteRecoveryInput = {
  markerNoticeId: string | null;
  authorizedById: string;
  authorizedByLabel: string;
  authorizedAt: string;
  signerIds: string[];
  note: string;
};
export function readRecoveryInput(raw: unknown): InviteRecoveryInput | null {
  const r = (raw && typeof raw === "object" ? (raw as Record<string, any>).initialInviteRecovery : null) as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return null;
  if (typeof r.authorizedById !== "string" || typeof r.authorizedByLabel !== "string" || typeof r.authorizedAt !== "string" || !Array.isArray(r.signerIds)) return null;
  return {
    markerNoticeId: typeof r.markerNoticeId === "string" ? r.markerNoticeId : null,
    authorizedById: r.authorizedById, authorizedByLabel: r.authorizedByLabel, authorizedAt: r.authorizedAt,
    signerIds: r.signerIds.filter((x): x is string => typeof x === "string"), note: typeof r.note === "string" ? r.note : "",
  };
}

/** Mesma projeção para o painel e a central; nunca prova entrega de e-mail. */
export type InviteSituation = "NOT_ACTIVATED" | "PENDING" | "MARKER_ONLY" | "QUEUED" | "ACCEPTED" | "PARTIAL" | "UNCERTAIN" | "FAILED";
export function deriveInviteSituation(e: {
  activatedAt: Date | string | null; notifiedAt: Date | string | null;
  notices: { kind: string; origin: string; status: string; providerRef: string | null }[];
}, task: { state: string } | null, op: { state: string; checkpoint: unknown } | null): InviteSituation {
  const notice = e.notices.find((n) => n.kind === "INITIAL_INVITE");
  if (!e.activatedAt) return "NOT_ACTIVATED";
  if (notice?.status === "PROVIDER_ACCEPTED" || e.notifiedAt) return "ACCEPTED";
  if (notice && !isActivationMarker(notice)) return notice.status === "UNCERTAIN" ? "UNCERTAIN" : "FAILED";
  if (op && ["IN_FLIGHT", "UNKNOWN"].includes(op.state)) return "UNCERTAIN";
  if (task?.state === "NEEDS_RECONCILIATION") return "UNCERTAIN";
  if (op && readInviteCheckpoint(op.checkpoint).accepted.length) return "PARTIAL";
  if (task && ["PENDING", "LEASED", "RETRY_SCHEDULED"].includes(task.state)) return "QUEUED";
  if (task) return "FAILED";
  return notice ? "MARKER_ONLY" : "PENDING";
}
