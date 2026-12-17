import { signatureEnvironmentAllowed, type ClicksignEnvironment } from "./environment";
import { createHash } from "crypto";
import { signerNameProblems } from "./signer-name";

/**
 * PLANO DE ENVIO (Etapa 7) — o que uma pessoa autoriza, inteiro.
 *
 * A autorização fica presa ao hash deste plano + versão + hash do PDF
 * aprovado: trocar signatário, e-mail, papel, autenticação, prazo, lembrete,
 * assunto, mensagem, ambiente ou política exige NOVA autorização.
 *
 * Limites da documentação v3 (Campos e Regras de Negócio do Envelope,
 * consulta de 16/10/2026): `remind_interval` ∈ {null,1,2,3,7,14};
 * `deadline_at` até 90 dias do upload; `default_subject` até 100 caracteres;
 * qualificação `role` ∈ {sign, party, contractor, witness}. `witness` ("Assinar como testemunha") consta
 * na lista oficial de papéis do requisito de qualificação (`action: "agree"`) — consulta de 26/10/2026 em
 * developers.clicksign.com/v2.0/docs/adicionar-requisito-de-qualificacao (POST /api/v3/envelopes/{id}/
 * requirements). Testemunha (partyRole TESTEMUNHA) assina com `witness`, e `witness` só vale para ela;
 * planos já autorizados não são revalidados (o hash gravado manda). Autenticação: só `email`
 * (outras — SMS, WhatsApp, Pix, biometria… — dependem do plano contratado e
 * NÃO são presumidas).
 * Política de prazo com assinaturas parciais: `canceled` (fixa nesta etapa).
 */

export type PartyRole = "CONTRATANTE" | "CONTRATADA" | "TESTEMUNHA" | "OUTRO";
export type Qualification = "sign" | "party" | "contractor" | "witness";
export const QUALIFICATIONS: readonly Qualification[] = ["sign", "party", "contractor", "witness"];
export type PlanSigner = { partyRole: PartyRole; name: string; email: string; qualification: Qualification; auth: "email"; group: number };

/** Qualificação enviada ao provedor para cada papel do plano (a tela não pede este detalhe técnico). */
export function qualificationFor(partyRole: PartyRole): Qualification {
  return partyRole === "TESTEMUNHA" ? "witness" : partyRole === "OUTRO" ? "sign" : "party";
}
export type SendPlan = {
  environment: ClicksignEnvironment;
  signers: PlanSigner[];
  deadlineAt: string;
  remindInterval: null | 1 | 2 | 3 | 7 | 14;
  subject: string;
  message: string;
  locale: "pt-BR";
  autoClose: true;
  blockAfterRefusal: true;
  partialPolicy: "canceled";
};

export const REMIND_OPTIONS = [null, 1, 2, 3, 7, 14] as const;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

/** Endereços de TESTE permitidos no sandbox (e-mails completos ou "@dominio"). */
export function sandboxRecipients(env: Record<string, string | undefined> = process.env): string[] {
  return (env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);
}
export function recipientAllowed(email: string, allowed: string[]): boolean {
  const e = email.toLowerCase();
  return allowed.some((a) => (a.startsWith("@") ? e.endsWith(a) : e === a));
}

const PAPEL: Record<string, string> = { CONTRATANTE: "Contratante", CONTRATADA: "Contratada (B2C)", TESTEMUNHA: "Testemunha", OUTRO: "Signatário" };

/** Problemas por signatário (para a tela mostrar ao lado de cada um). Hoje: o nome de quem assina. */
export type SignerProblem = { index: number; partyRole: string; email: string; problems: string[] };
export function planSignerProblems(p: Pick<SendPlan, "signers">): SignerProblem[] {
  return p.signers
    .map((s, index) => ({ index, partyRole: s.partyRole, email: s.email, problems: signerNameProblems(s.name) }))
    .filter((x) => x.problems.length > 0);
}

export function validatePlan(p: SendPlan, now: Date = new Date()): string[] {
  const out: string[] = [];
  if (!signatureEnvironmentAllowed(p.environment)) out.push("Ambiente de assinatura não autorizado: sandbox e produção exigem instalações e configurações separadas.");
  if (p.partialPolicy !== "canceled") out.push("Política de prazo com assinaturas parciais: só \"canceled\" nesta etapa.");
  if (!p.signers.length) out.push("Inclua ao menos um signatário.");
  if (p.signers.length > 10) out.push("No máximo 10 signatários por envio.");
  if (!p.signers.some((s) => s.partyRole === "CONTRATANTE")) out.push("Inclua o signatário do CONTRATANTE.");
  if (!p.signers.some((s) => s.partyRole === "CONTRATADA")) out.push("Inclua o signatário da B2C (CONTRATADA), configurado em Integrações → Clicksign.");
  const vistos = new Set<string>();
  for (const s of p.signers) {
    // Antes de qualquer gravação ou chamada ao provedor (incidente de 22/10/2026: nome com número recusado).
    for (const x of signerNameProblems(s.name)) out.push(`${PAPEL[s.partyRole] ?? "Signatário"} (${s.email || "sem e-mail"}): ${x}`);
    if (!EMAIL.test(s.email)) out.push(`E-mail inválido: ${s.email || "(vazio)"}.`);
    if (vistos.has(s.email.toLowerCase())) out.push(`E-mail repetido: ${s.email}.`);
    vistos.add(s.email.toLowerCase());
    if (!QUALIFICATIONS.includes(s.qualification)) out.push("Qualificação inválida (sign, party, contractor ou witness).");
    else if (s.partyRole === "TESTEMUNHA" && s.qualification !== "witness") out.push(`Testemunha (${s.email || "sem e-mail"}) assina como testemunha (witness).`);
    else if (s.partyRole !== "TESTEMUNHA" && s.qualification === "witness") out.push(`Só a testemunha assina como testemunha (${s.email || "sem e-mail"}).`);
    if (s.auth !== "email") out.push("Autenticação: só e-mail nesta etapa (outras dependem do plano contratado).");
    if (!Number.isInteger(s.group) || s.group < 1 || s.group > 10) out.push("Ordem de assinatura (grupo) entre 1 e 10.");
  }
  if (p.environment === "sandbox") {
    const ok = sandboxRecipients();
    if (!ok.length) out.push("Configure CLICKSIGN_SANDBOX_TEST_RECIPIENTS: no sandbox só endereços de teste explicitamente configurados recebem convite.");
    else for (const s of p.signers) if (!recipientAllowed(s.email, ok)) out.push(`${s.email} não é um endereço de teste configurado para o sandbox.`);
  }
  const prazo = Date.parse(p.deadlineAt);
  if (!Number.isFinite(prazo)) out.push("Prazo do convite inválido.");
  else {
    if (prazo <= now.getTime() + 60 * 60_000) out.push("O prazo do convite precisa ser futuro (ao menos 1 hora).");
    if (prazo > now.getTime() + 89 * 24 * 3600_000) out.push("Prazo do convite: até 89 dias (a Clicksign aceita até 90 dias do upload).");
  }
  if (!(REMIND_OPTIONS as readonly (number | null)[]).includes(p.remindInterval)) out.push("Lembretes: nenhum, 1, 2, 3, 7 ou 14 dias.");
  if (!p.subject.trim() || p.subject.length > 100) out.push("Assunto obrigatório, até 100 caracteres.");
  if (!p.message.trim() || p.message.length > 2000) out.push("Mensagem obrigatória, até 2.000 caracteres.");
  return [...new Set(out)];
}

/** JSON canônico (chaves em ordem): o jsonb do banco não preserva a ordem das chaves. */
function canonico(x: unknown): string {
  if (Array.isArray(x)) return `[${x.map(canonico).join(",")}]`;
  if (x && typeof x === "object") return `{${Object.keys(x as object).sort().map((k) => `${JSON.stringify(k)}:${canonico((x as any)[k])}`).join(",")}}`;
  return JSON.stringify(x ?? null);
}

/** Plano normalizado (só os campos do plano, ordem estável) → hash, junto da versão e do PDF. */
export function planHash(p: SendPlan, versionId: string, pdfSha256: string): string {
  const norm = {
    environment: p.environment, deadlineAt: p.deadlineAt, remindInterval: p.remindInterval, subject: p.subject, message: p.message,
    locale: p.locale, autoClose: p.autoClose, blockAfterRefusal: p.blockAfterRefusal, partialPolicy: p.partialPolicy,
    signers: [...p.signers]
      .map((s) => ({ partyRole: s.partyRole, name: s.name.trim(), email: s.email.trim().toLowerCase(), qualification: s.qualification, auth: s.auth, group: s.group }))
      .sort((a, b) => a.email.localeCompare(b.email)),
  };
  return createHash("sha256").update(canonico({ v: versionId, pdf: pdfSha256, plan: norm })).digest("hex");
}
