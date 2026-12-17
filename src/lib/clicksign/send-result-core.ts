import type { InviteSituation } from "./invite-core";

/**
 * RESULTADO DO ENVIO PARA ASSINATURA (04/11/2026) — derivação PURA do que está gravado no envelope.
 *
 * A tela de resultado só afirma o que o registro prova:
 *  · "enviado com sucesso" = envelope ATIVADO e convite inicial ACEITO pela Clicksign. Aceite do provedor
 *    não é entrega de e-mail nem assinatura: o recebimento só aparece como observado quando uma pessoa
 *    registrou a observação (caixa de teste do sandbox) — nunca como "entregue";
 *  · data de envio = pedido do convite aceito (notifiedAt). Só quando o convite comprovado veio PELA
 *    ATIVAÇÃO a ativação é a data de envio. Sem registro, "data não disponível" — nunca a ativação no modo
 *    NOTIFY nem a data da autorização (que aparece só como "Tentativa autorizada em");
 *  · convite aceito só para parte dos signatários é PARCIAL: cada destinatário mostra a evidência dele;
 *  · resultado incerto (passo sem resposta, conciliação) é INCERTO, não falha nem sucesso: a tela só
 *    confere o MESMO envelope (leitura) e aponta as ações explícitas que já existem na aba Assinatura;
 *  · falha conhecida traz motivo humano e a ação útil, sem texto bruto do provedor, código interno
 *    (só nos detalhes, para quem autoriza envio) ou dado sem permissão.
 */

export type SendResultKind = "SENT" | "PENDING" | "PARTIAL_INVITE" | "INVITE_NOT_REQUESTED" | "UNCERTAIN" | "FAILED" | "PARTIALLY_SIGNED" | "COMPLETED" | "CANCELED" | "EXPIRED" | "REFUSED";
export type Tone = "success" | "warning" | "destructive" | "neutral" | "info";

export type SendSnapshot = {
  envelope: {
    id: string; state: string; environment: string; marker: string; externalEnvelopeId: string | null;
    createdAt: Date | string; activatedAt: Date | string | null; notifiedAt: Date | string | null; completedAt: Date | string | null;
    canceledAt: Date | string | null; refusedAt: Date | string | null; deadlineAt: Date | string; deadlineEventAt: Date | string | null;
  };
  caseId: string; versionId: string; versionNumber: number; client: string | null; caseTitle: string; template: string | null;
  /** Nome exibido = correção AUDITADA aplicada neste envelope (se houver); o original fica no histórico. */
  signers: { id: string; name: string; correctedName?: string | null; email: string; partyRole: string; state: string; externalSignerId: string | null; signedAt: Date | string | null; refusedAt: Date | string | null }[];
  invite: InviteSituation;
  /** Convite inicial: origem do aviso (ACTIVATION / NOTIFY_ENDPOINT…) e se o provedor o aceitou. */
  inviteNotice: { origin: string; status: string } | null;
  /** signer_id do provedor com convite aceito explicitamente (checkpoint da notificação). */
  inviteAccepted: string[];
  /** Há tarefa de notificação ainda em andamento na fila. */
  notifyActive: boolean;
  /** Observação HUMANA de recebimento do convite inicial (sandbox), se registrada. */
  inviteObservedAt: Date | string | null;
  tasks: { kind: string; businessKey: string; state: string; failureClass: string | null; failureCode: string | null }[];
};

export type SendResult = {
  kind: SendResultKind; tone: Tone; title: string; subtitle: string;
  notice: { tone: "info" | "warning"; text: string } | null;
  failure: { reason: string; action: string } | null;
  primary: { label: string; href: string } | null;
  client: string; template: string | null; versionNumber: number;
  /** Data com o rótulo exato do que ela é (envio, tentativa autorizada, conclusão…); `at` null = não disponível. */
  when: { label: string; at: string | null } | null;
  deadlineAt: string | null;
  recipients: { name: string; email: string; role: string; invite: { label: string; tone: Tone } | null; status: { label: string; tone: Tone } }[];
  /** Ainda pode mudar sozinho: a tela acompanha (leitura limitada). */
  live: boolean;
  links: { follow: string; back: string; view: string | null };
  details: { label: string; value: string }[];
};

const iso = (d: Date | string | null | undefined) => (d ? new Date(d).toISOString() : null);
const ATIVAS = ["PENDING", "LEASED", "RETRY_SCHEDULED", "WAITING_EXTERNAL"];
const PAPEL: Record<string, string> = { CONTRATANTE: "Contratante", CONTRATADA: "Contratada", TESTEMUNHA: "Testemunha", OUTRO: "Outro" };
const PASSO: Record<string, string> = {
  clicksign_create_envelope: "criar o envelope", clicksign_add_document: "enviar o PDF aprovado", clicksign_add_signer: "cadastrar o signatário",
  clicksign_add_requirement: "criar o requisito de assinatura", clicksign_activate: "ativar o envelope", clicksign_notify: "notificar os signatários",
};
const PASSOS_DO_ENVIO = Object.keys(PASSO);

/** Códigos internos que podem aparecer nos DETALHES (para quem autoriza envio). Qualquer outro: não exibido. */
const CODIGOS_EXIBIVEIS = new Set([
  "CLICKSIGN_VALIDATION", "CLICKSIGN_UNAUTHORIZED", "CLICKSIGN_FORBIDDEN", "CLICKSIGN_NOT_FOUND", "CLICKSIGN_RATE_LIMIT", "CLICKSIGN_SERVER_ERROR",
  "CLICKSIGN_UNAVAILABLE", "CLICKSIGN_NOT_CONNECTED", "CLICKSIGN_EXCEPTION", "SIGNER_NAME_INVALID", "SIGNER_LOOKUP_INCONCLUSIVE", "SIGNER_EXISTS_WITH_OTHER_NAME",
  "SIGNER_DUPLICATED_IN_PROVIDER", "SIGNER_PRECONDITION", "SIGNER_WITHOUT_ID", "APPROVED_PDF_UNAVAILABLE", "APPROVED_PDF_HASH_MISMATCH", "AUTOMATION_DISABLED",
  "ENVELOPE_NOT_FOUND", "ENVELOPE_NOT_CREATED", "CREATE_WITHOUT_ID", "UPLOAD_WITHOUT_ID", "REQUIREMENT_WITHOUT_ID", "REQUIREMENT_UNVERIFIABLE", "REQUIREMENT_PRECONDITION",
  "REQUIREMENTS_INCOMPLETE", "ACTIVATE_PRECONDITION", "NOTIFY_PRECONDITION", "NOTIFY_PARTIAL", "NOTIFY_SIGNERS_INCOMPLETE", "PROVIDER_OUTCOME_UNKNOWN",
  "LEASE_EXPIRED_DURING_OPERATION",
]);
/** Código seguro para exibição: só da lista fechada; o resto do texto gravado (detalhe do provedor) nunca sai. */
export function displayableCode(code: string | null | undefined): string | null {
  const prefixo = String(code ?? "").split(":")[0];
  return CODIGOS_EXIBIVEIS.has(prefixo) ? prefixo : null;
}

export const sendResultHref = (caseId: string, envelopeId: string) => `/contratos/dossies/${encodeURIComponent(caseId)}/envio/${encodeURIComponent(envelopeId)}`;

/**
 * Motivo humano e ação para o passo parado. Só o PREFIXO do código é lido (o resto pode ser detalhe do
 * provedor e nunca vai para a tela).
 */
export function failureReason(t: { kind: string; failureClass: string | null; failureCode: string | null }): { reason: string; action: string; signerData: boolean } {
  const code = t.failureCode ?? "";
  const prefixo = code.split(":")[0];
  const signer = t.kind === "clicksign_add_signer";
  if (signer && prefixo === "CLICKSIGN_VALIDATION" && /e-?mail/i.test(code)) {
    return { reason: "A Clicksign recusou o e-mail de um signatário.", action: "Revise o endereço do signatário indicado abaixo antes de enviar novamente.", signerData: true };
  }
  if (signer && (prefixo === "SIGNER_NAME_INVALID" || (prefixo === "CLICKSIGN_VALIDATION" && /\bname\b/i.test(code)))) {
    return { reason: "O nome de um signatário não segue as regras da Clicksign.", action: "Corrija o nome na aba Assinatura; a correção pede um novo consentimento.", signerData: true };
  }
  if (signer && prefixo === "CLICKSIGN_VALIDATION") {
    return { reason: "A Clicksign recusou os dados de um signatário.", action: "Confira nome e e-mail do signatário indicado abaixo na aba Assinatura.", signerData: true };
  }
  if (prefixo === "CLICKSIGN_UNAUTHORIZED" || prefixo === "CLICKSIGN_FORBIDDEN") {
    return { reason: "A conexão com a Clicksign não foi aceita (acesso inválido ou sem permissão).", action: "Peça a quem administra as integrações para reconectar a Clicksign e retome o envio pela aba Assinatura.", signerData: false };
  }
  if (prefixo === "CLICKSIGN_NOT_CONNECTED") {
    return { reason: "A Clicksign não está conectada neste ambiente.", action: "Peça a quem administra as integrações para conectar a Clicksign.", signerData: false };
  }
  if (prefixo === "APPROVED_PDF_UNAVAILABLE" || prefixo === "APPROVED_PDF_HASH_MISMATCH") {
    return { reason: "O PDF aprovado não pôde ser conferido para envio.", action: "Abra o contrato e confira a versão aprovada antes de autorizar um novo envio.", signerData: false };
  }
  if (prefixo === "AUTOMATION_DISABLED") {
    return { reason: "A automação de contratos está desligada: o envio não continua.", action: "Peça a quem administra o sistema para religar a automação e retome pela aba Assinatura.", signerData: false };
  }
  if (prefixo === "CLICKSIGN_RATE_LIMIT") {
    return { reason: "A Clicksign limitou as requisições e o envio parou.", action: "Retome o envio pela aba Assinatura em alguns minutos.", signerData: false };
  }
  return { reason: `O envio parou ao ${PASSO[t.kind] ?? "executar um passo técnico"}.`, action: "Confira o passo parado na aba Assinatura e siga a orientação dele.", signerData: false };
}

export function deriveSendResult(s: SendSnapshot, perm: { canViewPdf: boolean; canSend: boolean }): SendResult {
  const e = s.envelope;
  // Acompanhar = aba Assinatura na versão DESTE envelope (onde ficam o cartão dele e as ações explícitas).
  const follow = `/contratos/dossies/${encodeURIComponent(s.caseId)}?v=${encodeURIComponent(s.versionId)}&etapa=assinatura`;
  const links = { follow, back: "/contratos", view: perm.canViewPdf ? `/api/contratos/documentos/${encodeURIComponent(s.versionId)}/arquivo?tipo=pdf` : null };
  const passos = s.tasks.filter((t) => PASSOS_DO_ENVIO.includes(t.kind));
  const parado = passos.find((t) => t.state === "NEEDS_ATTENTION") ?? null;
  const incerto = passos.find((t) => t.state === "NEEDS_RECONCILIATION") ?? null;
  const andando = passos.some((t) => ATIVAS.includes(t.state));
  const falha = parado ? failureReason(parado) : null;
  const signerParado = parado?.kind === "clicksign_add_signer" ? parado.businessKey.split(":")[2] ?? null : null;
  const ativado = !!e.activatedAt;
  // Convite comprovado PELA ativação: só então a ativação é a data de envio. Modo NOTIFY sem notifiedAt: indisponível.
  const pelaAtivacao = s.inviteNotice?.origin === "ACTIVATION" && s.inviteNotice.status === "PROVIDER_ACCEPTED";
  const enviadoEm = iso(e.notifiedAt) ?? (pelaAtivacao ? iso(e.activatedAt) : null);
  const aceitoPara = (x: { externalSignerId: string | null }) => s.invite === "ACCEPTED" || (!!x.externalSignerId && s.inviteAccepted.includes(x.externalSignerId));

  let kind: SendResultKind;
  if (e.state === "COMPLETED") kind = "COMPLETED";
  else if (e.state === "PARTIALLY_SIGNED") kind = "PARTIALLY_SIGNED";
  else if (e.state === "CANCELED") kind = "CANCELED";
  else if (e.state === "EXPIRED") kind = "EXPIRED";
  else if (e.state === "REFUSED") kind = "REFUSED";
  else if (falha || s.invite === "FAILED") kind = "FAILED";
  else if (incerto || s.invite === "UNCERTAIN") kind = "UNCERTAIN";
  else if (ativado && s.invite === "ACCEPTED") kind = "SENT";
  else if (ativado && s.invite === "PARTIAL") kind = "PARTIAL_INVITE";
  // Ativado sem convite pedido e sem tarefa de notificação andando: depende de ação, não "em andamento".
  else if (ativado && (s.invite === "MARKER_ONLY" || (s.invite === "PENDING" && !s.notifyActive))) kind = "INVITE_NOT_REQUESTED";
  else if (andando || (ativado && (s.invite === "QUEUED" || s.notifyActive))) kind = "PENDING";
  else if (e.state === "NEEDS_ATTENTION") kind = "FAILED";
  else kind = "UNCERTAIN"; // nada andando, nada concluído: não afirmar sucesso nem falha

  const convite = (x: { externalSignerId: string | null }): { label: string; tone: Tone } | null => {
    if (!ativado) return null;
    if (aceitoPara(x)) return { label: "Convite enviado", tone: "neutral" };
    if (s.invite === "PARTIAL") return { label: "Convite sem confirmação", tone: "warning" };
    if (s.invite === "UNCERTAIN") return { label: "Convite sem confirmação", tone: "warning" };
    if (s.invite === "FAILED") return { label: "Convite não enviado", tone: "destructive" };
    if (s.invite === "MARKER_ONLY") return { label: "Convite não pedido", tone: "warning" };
    return { label: "Convite em andamento", tone: "neutral" };
  };
  const encerrado = ["CANCELED", "EXPIRED", "REFUSED"].includes(kind);
  const recipients = s.signers.map((x) => {
    const status: { label: string; tone: Tone } =
      x.state === "SIGNED" ? { label: "Assinado", tone: "success" }
      : x.state === "REFUSED" ? { label: "Recusou", tone: "destructive" }
      : signerParado === x.id ? { label: "Requer correção", tone: "destructive" }
      : encerrado ? { label: "Não assinou", tone: "neutral" }
      : (kind === "SENT" || kind === "PARTIALLY_SIGNED" || kind === "PARTIAL_INVITE") && aceitoPara(x) ? { label: "Aguardando assinatura", tone: "success" }
      : { label: "Aguardando envio", tone: "neutral" };
    return { name: x.correctedName || x.name, email: x.email, role: PAPEL[x.partyRole] ?? x.partyRole, invite: x.state === "PENDING" && !encerrado ? convite(x) : null, status };
  });

  const recebimento = s.inviteObservedAt
    ? { tone: "info" as const, text: "Recebimento observado e registrado por uma pessoa (caixa de teste); não é confirmação da Clicksign." }
    : { tone: "info" as const, text: "O recebimento do e-mail ainda não foi confirmado." };
  const autorizado = { label: "Tentativa autorizada em", at: iso(e.createdAt)! };
  const base = { client: s.client ?? s.caseTitle, template: s.template, versionNumber: s.versionNumber, links, deadlineAt: iso(e.deadlineAt) };
  const verDossie = { label: "Acompanhar assinaturas", href: follow };
  const envio = { label: "Enviado em", at: enviadoEm };

  const textos: Record<SendResultKind, Pick<SendResult, "tone" | "title" | "subtitle" | "notice" | "when" | "primary">> = {
    SENT: { tone: "success", title: "Contrato enviado com sucesso", subtitle: "Enviado para assinatura pela Clicksign. Aguardando os signatários.", notice: recebimento, when: envio, primary: verDossie },
    PARTIALLY_SIGNED: { tone: "success", title: "Assinatura em andamento", subtitle: "Parte dos signatários já assinou. Aguardando os demais.", notice: recebimento, when: envio, primary: verDossie },
    COMPLETED: { tone: "success", title: "Contrato assinado", subtitle: "Todos os signatários assinaram pela Clicksign.", notice: null, when: e.completedAt ? { label: "Concluído em", at: iso(e.completedAt) } : envio, primary: verDossie },
    PENDING: { tone: "info", title: "Enviando para assinatura…", subtitle: ativado ? "Envelope ativado na Clicksign; a notificação aos signatários está na fila." : "Preparando o envelope na Clicksign. Esta tela acompanha sozinha por alguns minutos.", notice: { tone: "info", text: "Nenhum convite foi confirmado ainda. Nada é reenviado automaticamente." }, when: autorizado, primary: verDossie },
    PARTIAL_INVITE: { tone: "warning", title: "Convite aceito só para parte dos signatários", subtitle: "A Clicksign confirmou o convite de parte dos signatários; os demais ainda não têm confirmação.", notice: { tone: "warning", text: "Confira os signatários sem confirmação na aba Assinatura antes de qualquer nova tentativa." }, when: { label: "Envelope ativado em", at: iso(e.activatedAt) }, primary: { label: "Conferir na aba Assinatura", href: follow } },
    INVITE_NOT_REQUESTED: { tone: "warning", title: "Envelope ativado, convite ainda não pedido", subtitle: "Os signatários ainda não foram convidados e nada está na fila para isso.", notice: { tone: "warning", text: "Peça o convite inicial pela aba Assinatura." }, when: { label: "Envelope ativado em", at: iso(e.activatedAt) }, primary: { label: "Pedir o convite na aba Assinatura", href: follow } },
    UNCERTAIN: { tone: "warning", title: "Envio sem confirmação", subtitle: "Não foi possível confirmar o que a Clicksign recebeu. Nada é reenviado automaticamente.", notice: { tone: "warning", text: "Verifique este mesmo envio antes de qualquer nova tentativa: autorizar de novo poderia duplicar o envelope." }, when: autorizado, primary: { label: "Conferir na aba Assinatura", href: follow } },
    FAILED: { tone: "destructive", title: "Não foi possível enviar o contrato", subtitle: "Corrija o problema indicado para continuar.", notice: { tone: "info", text: ativado ? "O envelope foi ativado, mas o convite aos signatários não foi confirmado." : "Nenhum convite foi enviado nesta tentativa." }, when: autorizado, primary: { label: falha?.signerData ? "Corrigir destinatário" : "Abrir a aba Assinatura", href: follow } },
    CANCELED: { tone: "neutral", title: "Envio cancelado", subtitle: "Este envelope foi cancelado e não recebe mais assinaturas.", notice: null, when: e.canceledAt ? { label: "Cancelado em", at: iso(e.canceledAt)! } : autorizado, primary: verDossie },
    EXPIRED: { tone: "neutral", title: "Prazo de assinatura vencido", subtitle: "O prazo terminou antes de todas as assinaturas.", notice: null, when: e.deadlineEventAt ? { label: "Vencido em", at: iso(e.deadlineEventAt)! } : null, primary: verDossie },
    REFUSED: { tone: "destructive", title: "Assinatura recusada", subtitle: "Um signatário recusou a assinatura deste envelope.", notice: null, when: e.refusedAt ? { label: "Recusado em", at: iso(e.refusedAt)! } : null, primary: verDossie },
  };

  const details: { label: string; value: string }[] = [
    { label: "Ambiente", value: e.environment === "production" ? "Produção" : "Sandbox (teste, sem valor legal)" },
    { label: "Identificador do envio", value: e.marker },
    { label: "Autorizado em", value: iso(e.createdAt)! },
  ];
  if (e.activatedAt) details.push({ label: "Envelope ativado em", value: iso(e.activatedAt)! });
  if (e.notifiedAt) details.push({ label: "Convite pedido em", value: iso(e.notifiedAt)! });
  if (perm.canSend) {
    if (e.externalEnvelopeId) details.push({ label: "Envelope na Clicksign", value: e.externalEnvelopeId });
    const p = parado ?? incerto;
    if (p) {
      const codigo = displayableCode(p.failureCode);
      details.push({ label: "Passo", value: `${PASSO[p.kind] ?? "passo técnico"} · ${p.state === "NEEDS_RECONCILIATION" ? "efeito incerto" : "parado"}${codigo ? ` · ${codigo}` : p.failureCode ? " · código não exibido" : ""}` });
    }
  }

  return {
    kind, ...textos[kind], failure: kind === "FAILED" ? (falha ? { reason: falha.reason, action: falha.action } : s.invite === "FAILED" ? { reason: "A Clicksign não aceitou o convite inicial aos signatários.", action: "Confira a pendência do convite na aba Assinatura." } : { reason: "O envio parou e precisa de conferência.", action: "Confira o envelope na aba Assinatura." }) : null,
    ...base, recipients, live: kind === "PENDING" || (kind === "PARTIAL_INVITE" && s.notifyActive), details,
  };
}
