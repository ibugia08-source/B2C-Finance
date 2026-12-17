"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { archiveSignedAction, authorizeSendAction, cancelEnvelopeAction, correctSignerAction, observeNoticeAction, reconcileSendStepAction, requestInitialInviteAction, resumeEnvelopeAction, retryCollectAction, sendReminderAction, skipNotifyStepAction, verifyCreateEnvelopeAction } from "@/lib/actions/clicksign";
import { qualificationFor, type SendPlan, type PlanSigner, type PartyRole } from "@/lib/clicksign/plan";
import { useRouter } from "next/navigation";
import { datetimeLocalParaIso, isoParaDatetimeLocal } from "@/lib/clicksign/deadline";
import { SIGNER_NAME_HELP, signerNameProblems } from "@/lib/clicksign/signer-name";
import { resultadoDaAcao } from "./resultado-da-acao";
import { sendResultHref } from "@/lib/clicksign/send-result-core";

/**
 * ABA "ASSINATURA" (Etapa 7) — Clicksign API v3, só sandbox.
 * A pessoa confere o plano INTEIRO (versão, PDF, signatários, papéis,
 * autenticação, prazo, lembretes, assunto, mensagem, ambiente e política de
 * assinatura parcial) e autoriza UMA vez; os passos técnicos seguem sem nova
 * confirmação, e o servidor confere a autorização em cada um.
 */

const ESTADO: Record<string, { rot: string; v: "success" | "warning" | "secondary" | "destructive" | "outline" }> = {
  PREPARING: { rot: "Preparando", v: "outline" }, SENT: { rot: "Enviado", v: "outline" }, PARTIALLY_SIGNED: { rot: "Parcialmente assinado", v: "warning" },
  COMPLETED: { rot: "Concluído", v: "success" }, REFUSED: { rot: "Recusado", v: "destructive" }, EXPIRED: { rot: "Expirado", v: "secondary" },
  CANCELED: { rot: "Cancelado", v: "secondary" }, NEEDS_ATTENTION: { rot: "Requer atenção", v: "warning" },
};
const PAPEL: Record<string, string> = { CONTRATANTE: "Contratante", CONTRATADA: "Contratada (B2C)", TESTEMUNHA: "Testemunha", OUTRO: "Outro" };
const QUALIF: Record<string, string> = { party: "Assinar como parte", sign: "Assinar", contractor: "Contratante", witness: "Assinar como testemunha" };
const ARQUIVO: Record<string, string> = { NOT_READY: "aguardando conclusão", DOWNLOAD_PENDING: "baixando do Clicksign", DOWNLOAD_ERROR: "pendência de arquivo", STORED_PRIVATE: "guardado no armazenamento privado", DRIVE_QUEUED: "guardado no privado; arquivamento no Drive na fila", DRIVE_PENDING: "guardado no privado; pendência para arquivar no Drive", DRIVE_SYNCED: "guardado no privado e arquivado no Drive (PDF assinado e pacote; o log de eventos fica só no privado)" };
const ARQUIVOS_PRIVADOS: Record<string, string> = { NOT_SIGNED: "aguardando a assinatura", COLLECTING: "assinado — preparando arquivos", PENDING: "assinado — arquivos com pendência (não concluído)", COMPLETE: "completos (PDF assinado, pacote ZIP e log de eventos) — concluído" };
const DRIVE: Record<string, string> = { NOT_REQUESTED: "não pedido", PENDING: "na fila do Drive", SYNCED: "no Drive", ERROR: "erro no Drive", BLOCKED: "bloqueado" };
const KIND: Record<string, string> = { INITIAL_INVITE: "Convite inicial", REMINDER: "Lembrete", COMPLETION: "Aviso de conclusão" };
const ORIG: Record<string, string> = { ACTIVATION: "pela ativação", NOTIFY_ENDPOINT: "pedido de notificação", PROVIDER_AUTOMATIC: "automático do Clicksign" };
const STAT: Record<string, string> = { PROVIDER_ACCEPTED: "aceito pelo provedor (sem prova de entrega)", UNVERIFIED: "não verificado", UNCERTAIN: "incerto (sem resposta)", FAILED: "recusado pelo provedor", NOT_SENT: "não enviado" };
const PASSO: Record<string, string> = {
  clicksign_create_envelope: "Criar envelope", clicksign_add_document: "Enviar PDF aprovado", clicksign_add_signer: "Cadastrar signatário", clicksign_add_requirement: "Criar requisito",
  clicksign_activate: "Ativar envelope", clicksign_notify: "Notificar signatários", clicksign_process_event: "Processar evento", clicksign_collect_artifacts: "Baixar arquivos assinados",
};

export type EnvelopeView = {
  id: string; state: string; step: string; environment: string; marker: string; externalEnvelopeId: string | null; externalDocumentId: string | null;
  sentPdfSha256: string | null; activatedAt: string | null; notifiedAt: string | null; completedAt: string | null; deadlineAt: string; partialPolicy: string;
  archiveState: string; archiveError: string | null; attentionReason: string | null; authorizedBy: string; authorizedAt: string; authorizationState: string; versionNumber: number;
  signers: { id: string; partyRole: string; name: string; email: string; qualification: string; auth: string; state: string; signedAt: string | null }[];
  tasks: { id: string; kind: string; state: string; failureCode: string | null }[];
  /** Cadastros parados por erro de dados e correções (lib/clicksign/signer-correction: signerCorrectionPreview). */
  correction: {
    planHash: string; externalEnvelopeId: string | null; externalDocumentId: string | null;
    preserved: { email: string; externalSignerId: string | null; requirements: number }[];
    blocked: { signerId: string; taskId: string; name: string; email: string; partyRole: string; failureCode: string | null; correctable: boolean; activeCorrection: string | null }[];
    corrections: SignerCorrectionView[];
  } | null;
  /** Solicitação inicial de assinatura (lib/clicksign/invite-recovery: initialInvitePreview). */
  invite?: {
    situation: string; label: string; planHash: string; externalEnvelopeId: string | null; externalDocumentId: string | null; markerNoticeId: string | null;
    markerObservation: { at: string; by: string | null; note: string | null } | null; recipients: string[]; blockers: string[];
  } | null;
  events: { name: string; state: string; at: string; error: string | null }[];
  signedArtifact: { id: string; fileName: string; sha256: string; archiveState: string; lastErrorCode: string | null } | null;
  evidenceArtifact: { id: string; fileName: string; sha256: string; archiveState: string; lastErrorCode: string | null } | null;
  eventsLogArtifact: { id: string; fileName: string; sha256: string } | null;
  /** Arquivos no armazenamento privado do Finance (archive-state: derivePrivateFiles) — é isto que conclui. */
  privateFiles?: { state: "NOT_SIGNED" | "COLLECTING" | "PENDING" | "COMPLETE"; missing: string[]; note: string | null };
  notices: { id: string; kind: string; origin: string; status: string; recipient: string | null; note: string | null; at: string; observedAt: string | null; observedByLabel: string | null; observedNote: string | null }[];
};

function useAcao() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<any>, ok: (r: any) => string) =>
    start(async () => {
      setMsg(null);
      setMsg(await resultadoDaAcao(fn, ok));
    });
  return { msg, pending, run };
}
/**
 * Envio autorizado (04/11/2026): com envelope GRAVADO — sucesso, falha depois do registro ou passos incertos —
 * a tela vai para o resultado do MESMO envelope (só leitura). O botão fica travado até a navegação: duplo
 * clique não autoriza de novo, e recarregar/voltar no resultado não envia nada. Sem envelope (recusa antes do
 * registro), a mensagem fica aqui. Exceção de transporte é INCERTA: conferir antes de repetir.
 */
/** Sem envelope, mas resultado NÃO comprovado (autorização pode ou não ter sido gravada / conflito a conferir). */
export const ENVIO_INCERTO = new Set(["SEND_AUTH_FAILED", "SEND_AUTH_CONFLICT"]);
export function useEnvio(caseId: string) {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, start] = useTransition();
  // locked: depois de um resultado incerto, nada de nova autorização nesta tela até recarregar e conferir.
  const [locked, setLocked] = useState(false);
  const [indo, setIndo] = useState(false);
  // Trava SÍNCRONA, antes de qualquer await: dois cliques no mesmo tique não fazem duas chamadas.
  const emCurso = useRef(false);
  const conferir = "Não é possível confirmar se o envio foi registrado. Nada é repetido automaticamente: recarregue a aba Assinatura e confira o envelope antes de qualquer nova autorização.";
  const enviar = (fn: () => Promise<any>) => {
    if (emCurso.current) return;
    emCurso.current = true;
    setMsg(null);
    start(async () => {
      try {
        const r = await fn();
        if (r?.envelopeId) {
          setIndo(true);
          router.push(sendResultHref(caseId, String(r.envelopeId)));
          return; // continua travado até a navegação
        }
        if (ENVIO_INCERTO.has(String(r?.code ?? "")) || r?.uncertain) {
          setLocked(true);
          setMsg({ ok: false, text: r?.error ?? conferir });
          return;
        }
        // Recusa COMPROVADA antes do registro (validação, permissão, PDF, banco sem gravar…): pode corrigir e repetir.
        emCurso.current = false;
        setMsg({ ok: false, text: r?.error ?? "O envio não foi registrado." });
      } catch {
        setLocked(true);
        setMsg({ ok: false, text: conferir });
      }
    });
  };
  return { msg, busy: busy || indo, locked, enviar, conferirHref: `/contratos/dossies/${encodeURIComponent(caseId)}?etapa=assinatura` };
}
/** Depois de um resultado incerto: só conferir (recarregar a aba), nunca autorizar de novo daqui. */
const ConferirEnvio = ({ href }: { href: string }) => (
  <p className="text-sm"><a className="underline" href={href}>Recarregar e conferir o envio</a></p>
);
const Aviso = ({ msg }: { msg: { ok: boolean; text: string } | null }) => (msg ? <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p> : null);
const dt = (s: string | null) => (s ? new Date(s).toLocaleString("pt-BR") : "—");

export function SignaturePanel(props: {
  environment?: SendPlan["environment"];
  caseId: string; versionId: string; versionNumber: number; isCurrent: boolean; approved: boolean; pdfSha256: string | null;
  connected: boolean; canSend: boolean; canCancel: boolean; suggested: SendPlan | null; testRecipients: string[]; serviceTerm: string;
  envelopes: EnvelopeView[]; inviteMode: "ACTIVATION" | "NOTIFY" | "UNVERIFIED";
  /** Arquivamento no Drive (drive-policy): desligado por padrão — só histórico. */
  driveEnabled?: boolean;
  /** Fluxo "modelo aprovado": formulário simples (signatários, testemunhas, mensagem e um "Enviar"). */
  simple?: boolean;
}) {
  const aberto = props.envelopes.find((e) => ["PREPARING", "SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION"].includes(e.state)) ?? null;
  return (
    <section className="space-y-4" aria-labelledby="ass-titulo">
      <h2 id="ass-titulo" className="text-base font-semibold">Assinatura eletrônica — Clicksign</h2>
      <p className="rounded-md border border-dashed p-2 text-xs text-muted-foreground">
        Ambiente: <strong>{props.environment ?? props.suggested?.environment ?? "não informado"}</strong>. Vai para o Clicksign apenas o PDF aprovado no Finance — os modelos não são migrados. Autenticação: só e-mail (outras dependem do plano contratado). Assinatura concluída não é pagamento.
      </p>
      {props.inviteMode === "UNVERIFIED" ? (props.envelopes.some((e) => e.state === "COMPLETED") ? null : (
        <p className="rounded-md border border-warning p-2 text-xs text-warning-ink">
          Pendência: a documentação lista ativar e notificar como passos distintos e não diz que ativar já manda a solicitação. Sem a verificação no sandbox (CLICKSIGN_INITIAL_INVITE), o envelope ativado fica com a solicitação inicial PENDENTE até uma pessoa pedi-la — uma vez — e produção continua bloqueada.
        </p>
      )) : (
        <p className="text-xs text-muted-foreground">Convite inicial: {props.inviteMode === "ACTIVATION" ? "enviado pela ativação (verificado)" : "por notificação separada após ativar (verificado)"}.</p>
      )}
      {props.envelopes.map((e) => <EnvelopeCard key={e.id} e={e} caseId={props.caseId} canSend={props.canSend} canCancel={props.canCancel} driveEnabled={!!props.driveEnabled} />)}
      {!aberto && !props.envelopes.some((e) => e.state === "COMPLETED") && (props.simple ? <SimpleSendForm {...props} /> : <SendForm {...props} />)}
    </section>
  );
}

function SendForm(p: Parameters<typeof SignaturePanel>[0]) {
  const { msg, busy, locked, enviar, conferirHref } = useEnvio(p.caseId);
  const pending = busy || locked;
  const [plan, setPlan] = useState<SendPlan | null>(p.suggested);
  const [confirmo, setConfirmo] = useState(false);
  // Fuso do NAVEGADOR só depois de montar: o HTML do servidor (fuso UTC) não fixa uma hora de parede errada no campo.
  const [fuso, setFuso] = useState<string | null>(null);
  useEffect(() => setFuso(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"), []);
  if (!p.isCurrent) return <p className="text-sm text-muted-foreground">Versão anterior: só a versão atual aprovada pode ser enviada.</p>;
  if (!p.approved || !p.pdfSha256) return <p className="text-sm text-warning-ink">Envio indisponível: a v{p.versionNumber} precisa estar APROVADA (etapa Revisão → Aprovação), com PDF congelado.</p>;
  if (!p.connected) return <p className="text-sm text-warning-ink">Clicksign do ambiente selecionado não conectado. Configure em Configurações → Integrações → Clicksign.</p>;
  if (!plan) return null;
  const sig = (i: number, patch: Partial<PlanSigner>) => {
    setConfirmo(false);
    setPlan({ ...plan, signers: plan.signers.map((s, k) => (k === i ? { ...s, ...patch } : s)) });
  };
  const muda = (patch: Partial<SendPlan>) => {
    setConfirmo(false);
    setPlan({ ...plan, ...patch });
  };
  // datetime-local é hora de PAREDE do navegador; deadlineAt é um instante (ISO em UTC). Converter nos
  // dois sentidos pelo mesmo fuso — fatiar o ISO mostrava a hora UTC e a edição deslocava o prazo.
  const prazoLocal = fuso ? isoParaDatetimeLocal(plan.deadlineAt, fuso) : "";
  const nomesInvalidos = plan.signers.some((x) => signerNameProblems(x.name).length > 0);
  return (
    <div className="space-y-3 rounded-md border p-3">
      <h3 className="text-sm font-semibold">Plano de envio — v{p.versionNumber}</h3>
      <p className="text-xs break-all">PDF aprovado que será enviado (sha256): <strong>{p.pdfSha256}</strong></p>
      <div className="space-y-2">
        {plan.signers.map((s, i) => (
          <fieldset key={i} className="grid gap-2 rounded border p-2 sm:grid-cols-5">
            <legend className="px-1 text-xs font-medium">{PAPEL[s.partyRole] ?? s.partyRole}</legend>
            <Input aria-label="Nome" aria-invalid={signerNameProblems(s.name).length > 0} value={s.name} onChange={(e) => sig(i, { name: e.target.value })} placeholder="Nome e sobrenome de quem assina" />
            <Input aria-label="E-mail" value={s.email} onChange={(e) => sig(i, { email: e.target.value })} placeholder="E-mail" className="sm:col-span-2" />
            <Select aria-label="Qualificação" value={s.qualification} onChange={(e) => sig(i, { qualification: e.target.value as PlanSigner["qualification"] })}>
              {Object.entries(QUALIF).map(([k, r]) => <option key={k} value={k}>{r}</option>)}
            </Select>
            <span className="self-center text-xs text-muted-foreground">Autenticação: e-mail · ordem {s.group}</span>
            {signerNameProblems(s.name).length > 0 && (
              <p role="alert" className="text-xs text-destructive sm:col-span-5">
                {signerNameProblems(s.name).join(" ")}
                {s.partyRole === "CONTRATADA" ? " O padrão vem de Configurações → Integrações → Clicksign (signatário da B2C): corrija lá ou aqui, para este envio." : ""}
              </p>
            )}
          </fieldset>
        ))}
        <p className="text-xs text-muted-foreground">{SIGNER_NAME_HELP} O nome da empresa no contrato não muda.</p>
        <p className="text-xs text-muted-foreground">O signatário da B2C vem de Integrações → Clicksign (nunca de contratos antigos). {plan.environment === "sandbox" ? `No sandbox só recebem convite endereços de teste configurados${p.testRecipients.length ? `: ${p.testRecipients.join(", ")}` : " (nenhum configurado)"}.` : "Ambiente real: confira cuidadosamente os destinatários antes de enviar."}</p>
      </div>
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="text-xs">Prazo do CONVITE de assinatura{fuso ? ` (horário de ${fuso})` : ""}
          <Input type="datetime-local" value={prazoLocal} disabled={!fuso} onChange={(e) => { const iso = fuso ? datetimeLocalParaIso(e.target.value, fuso) : null; if (iso) muda({ deadlineAt: iso }); }} />
        </label>
        <label className="text-xs">Lembretes automáticos
          <Select value={String(plan.remindInterval ?? "")} onChange={(e) => muda({ remindInterval: (e.target.value ? Number(e.target.value) : null) as SendPlan["remindInterval"] })}>
            <option value="">Sem lembretes</option>
            {[1, 2, 3, 7, 14].map((n) => <option key={n} value={n}>A cada {n} dia(s)</option>)}
          </Select>
        </label>
        <div className="text-xs">Assinaturas parciais ao fim do prazo
          <p className="mt-1 rounded bg-muted p-2"><strong>Cancelar o envelope</strong> (deadline_partial_signature_action = canceled) — política inicial fixa.</p>
        </div>
      </div>
      <p className="text-xs text-warning-ink">Atenção: o prazo do convite é só para assinar. Não é o prazo do serviço ({p.serviceTerm}).</p>
      <label className="block text-xs">Assunto do e-mail (até 100)
        <Input value={plan.subject} maxLength={100} onChange={(e) => muda({ subject: e.target.value })} />
      </label>
      <label className="block text-xs">Mensagem
        <Textarea rows={6} value={plan.message} onChange={(e) => muda({ message: e.target.value })} />
      </label>
      {p.canSend ? (
        <div className="space-y-2 rounded-md border border-warning p-2">
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={confirmo} onChange={(e) => setConfirmo(e.target.checked)} />
            Autorizo enviar ESTE PDF (v{p.versionNumber}) para assinatura no Clicksign {plan.environment}, para os signatários, papéis, prazo, lembretes, assunto e mensagem acima. Qualquer alteração no documento, nos destinatários ou nas condições invalida esta autorização.
          </label>
          {nomesInvalidos && <p className="text-xs text-destructive">Corrija o nome de quem assina acima: a Clicksign recusaria o cadastro e o envio pararia no meio.</p>}
          <Button disabled={pending || !confirmo || nomesInvalidos} onClick={() => enviar(() => authorizeSendAction(p.caseId, { versionId: p.versionId, expectedPdfSha256: p.pdfSha256!, plan }))}>
            {busy ? "Enviando…" : locked ? "Conferir antes de repetir" : "Autorizar e enviar para assinatura"}
          </Button>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">Você não tem a permissão “Autorizar envio para assinatura”.</p>
      )}
      <Aviso msg={msg} />
      {locked && <ConferirEnvio href={conferirHref} />}
    </div>
  );
}

/**
 * ENVIO SIMPLES (fluxo "modelo aprovado", 26/10/2026): confirmar contratante e B2C, adicionar/remover
 * testemunhas e outros signatários (nome, e-mail, papel), assunto e mensagem, conferir o resumo e UM botão
 * "Enviar para assinatura" — que autoriza ESTE plano exato e inicia os passos com as proteções de sempre
 * (servidor revalida aprovação, PDF, sandbox/lista de teste e envelope em andamento). A qualificação enviada
 * ao Clicksign sai do papel (testemunha = witness). Plano autorizado/envelope em andamento não mudam aqui.
 */
export function SimpleSendForm(p: Parameters<typeof SignaturePanel>[0]) {
  const { msg, busy, locked, enviar, conferirHref } = useEnvio(p.caseId);
  const pending = busy || locked;
  const [plan, setPlan] = useState<SendPlan | null>(p.suggested);
  const [fuso, setFuso] = useState<string | null>(null);
  useEffect(() => setFuso(Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"), []);
  if (!p.isCurrent) return <p className="text-sm text-muted-foreground">Versão anterior: só a versão atual aprovada pode ser enviada.</p>;
  if (!p.approved || !p.pdfSha256) return <p className="text-sm text-warning-ink">Envio indisponível: aprove a v{p.versionNumber} em “Prévia e ajustes” (com o PDF pronto).</p>;
  if (!p.connected) return <p className="text-sm text-warning-ink">Clicksign do ambiente selecionado não conectado. Configure em Configurações → Integrações → Clicksign.</p>;
  if (!plan) return null;
  const sig = (i: number, patch: Partial<PlanSigner>) => setPlan({ ...plan, signers: plan.signers.map((s, k) => (k === i ? { ...s, ...patch, ...(patch.partyRole ? { qualification: qualificationFor(patch.partyRole) } : {}) } : s)) });
  const adicionar = (partyRole: PartyRole) => setPlan({ ...plan, signers: [...plan.signers, { partyRole, name: "", email: "", qualification: qualificationFor(partyRole), auth: "email", group: 1 }] });
  const remover = (i: number) => setPlan({ ...plan, signers: plan.signers.filter((_, k) => k !== i) });
  const muda = (patch: Partial<SendPlan>) => setPlan({ ...plan, ...patch });
  const obrigatorio = (r: string) => r === "CONTRATANTE" || r === "CONTRATADA";
  const nomesInvalidos = plan.signers.some((x) => signerNameProblems(x.name).length > 0);
  const semEmail = plan.signers.some((x) => !x.email.trim());
  const prazoLocal = fuso ? isoParaDatetimeLocal(plan.deadlineAt, fuso) : "";
  return (
    <div className="space-y-3 rounded-md border p-3" data-testid="envio-simples">
      <h3 className="text-sm font-semibold">Quem assina — v{p.versionNumber}</h3>
      <ul className="space-y-2">
        {plan.signers.map((s, i) => (
          <li key={i} className="grid gap-2 rounded border p-2 sm:grid-cols-6" data-testid={`signatario-${i}`}>
            {obrigatorio(s.partyRole) ? (
              <span className="self-center text-xs font-medium">{PAPEL[s.partyRole]}</span>
            ) : (
              <Select aria-label="Papel" value={s.partyRole} onChange={(e) => sig(i, { partyRole: e.target.value as PartyRole })}>
                <option value="TESTEMUNHA">Testemunha</option>
                <option value="OUTRO">Outro signatário</option>
              </Select>
            )}
            <Input aria-label="Nome" aria-invalid={signerNameProblems(s.name).length > 0} value={s.name} onChange={(e) => sig(i, { name: e.target.value })} placeholder="Nome e sobrenome" className="sm:col-span-2" />
            <Input aria-label="E-mail" value={s.email} onChange={(e) => sig(i, { email: e.target.value })} placeholder="E-mail" className="sm:col-span-2" />
            {obrigatorio(s.partyRole) ? <span /> : <Button type="button" size="sm" variant="ghost" onClick={() => remover(i)}>Remover</Button>}
            {signerNameProblems(s.name).length > 0 && <p role="alert" className="text-xs text-destructive sm:col-span-6">{signerNameProblems(s.name).join(" ")}</p>}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" onClick={() => adicionar("TESTEMUNHA")} disabled={plan.signers.length >= 10}>+ Testemunha</Button>
        <Button type="button" size="sm" variant="outline" onClick={() => adicionar("OUTRO")} disabled={plan.signers.length >= 10}>+ Outro signatário</Button>
      </div>
      <p className="text-xs text-muted-foreground">{SIGNER_NAME_HELP} {plan.environment === "sandbox" ? `No sandbox só recebem convite endereços de teste configurados${p.testRecipients.length ? `: ${p.testRecipients.join(", ")}` : " (nenhum configurado)"}.` : "Ambiente real: confira cuidadosamente os destinatários antes de enviar."}</p>
      <label className="block text-xs">Assunto do e-mail (até 100)
        <Input value={plan.subject} maxLength={100} onChange={(e) => muda({ subject: e.target.value })} />
      </label>
      <label className="block text-xs">Mensagem
        <Textarea rows={5} value={plan.message} onChange={(e) => muda({ message: e.target.value })} />
      </label>
      <details className="text-xs">
        <summary className="cursor-pointer">Prazo e lembretes do convite</summary>
        <div className="mt-2 grid gap-2 sm:grid-cols-2">
          <label>Prazo para assinar{fuso ? ` (horário de ${fuso})` : ""}
            <Input type="datetime-local" value={prazoLocal} disabled={!fuso} onChange={(e) => { const iso = fuso ? datetimeLocalParaIso(e.target.value, fuso) : null; if (iso) muda({ deadlineAt: iso }); }} />
          </label>
          <label>Lembretes
            <Select value={String(plan.remindInterval ?? "")} onChange={(e) => muda({ remindInterval: (e.target.value ? Number(e.target.value) : null) as SendPlan["remindInterval"] })}>
              <option value="">Sem lembretes</option>
              {[1, 2, 3, 7, 14].map((n) => <option key={n} value={n}>A cada {n} dia(s)</option>)}
            </Select>
          </label>
        </div>
        <p className="mt-1 text-muted-foreground">O prazo é só para assinar; não é o prazo do serviço ({p.serviceTerm}).</p>
      </details>
      <div className="rounded-md bg-muted p-2 text-xs" data-testid="resumo-envio">
        <p className="font-medium">{plan.environment === "production" ? "Produção — convites reais serão enviados aos destinatários abaixo." : "Sandbox — envio de teste, sem valor legal."}</p>
        <p className="font-medium">Resumo: PDF aprovado da v{p.versionNumber} (sha256 {p.pdfSha256.slice(0, 12)}…) para {plan.signers.length} pessoa(s):</p>
        <ul className="mt-1 list-disc pl-5">{plan.signers.map((s, i) => <li key={i}>{PAPEL[s.partyRole]}: {s.name || "—"} &lt;{s.email || "sem e-mail"}&gt; · {QUALIF[s.qualification]}</li>)}</ul>
        {p.inviteMode === "UNVERIFIED" && <p className="mt-1 text-warning-ink">Neste ambiente o envio ativa o envelope, mas a solicitação de assinatura fica PENDENTE até ser pedida (convite inicial não configurado). A tela mostra essa pendência — não “Enviado”.</p>}
      </div>
      {p.canSend ? (
        <Button
          disabled={pending || nomesInvalidos || semEmail}
          onClick={() => enviar(() => authorizeSendAction(p.caseId, { versionId: p.versionId, expectedPdfSha256: p.pdfSha256!, plan }))}
        >
          {busy ? "Enviando…" : locked ? "Conferir antes de repetir" : plan.environment === "production" ? "Enviar convites reais" : "Enviar para assinatura"}
        </Button>
      ) : (
        <p className="text-sm text-muted-foreground">Você não tem a permissão “Autorizar envio para assinatura”.</p>
      )}
      <Aviso msg={msg} />
      {locked && <ConferirEnvio href={conferirHref} />}
    </div>
  );
}

export function EnvelopeCard({ e, caseId, canSend, canCancel, driveEnabled = false }: { e: EnvelopeView; caseId: string; canSend: boolean; canCancel: boolean; driveEnabled?: boolean }) {
  const arquivos = e.privateFiles ?? { state: "PENDING" as const, missing: [], note: null };
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const [conc, setConc] = useState<{ taskId: string; ref: string; note: string } | null>(null);
  // Ativar não é solicitar: com o convite inicial ainda pendente, o rótulo diz isso (nunca "Enviado").
  const est =
    e.state === "SENT" && e.step === "INVITE_PENDING" ? { rot: "Ativado — solicitação de assinatura pendente", v: "warning" as const }
    : e.state === "SENT" && e.step === "NOTIFY" ? { rot: "Ativado — solicitando assinatura", v: "outline" as const }
    : ESTADO[e.state] ?? { rot: e.state, v: "outline" as const };
  const andamento = ["PREPARING", "SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION"].includes(e.state);
  const parados = e.tasks.filter((t) => t.state === "NEEDS_RECONCILIATION" || t.state === "NEEDS_ATTENTION" || t.state === "RETRY_SCHEDULED");
  // Cadastro de signatário parado por erro de DADOS (nome): o estado agregado pode parecer "Preparando", mas o envio NÃO segue sem correção.
  const bloqueadosPorDado = e.correction?.blocked ?? [];
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <Badge variant={est.v}>{est.rot}</Badge>
        <span className="font-medium">Envelope {e.marker}</span>
        <span className="text-xs text-muted-foreground">v{e.versionNumber} · {e.environment} · autorizado por {e.authorizedBy} em {dt(e.authorizedAt)} · autorização {e.authorizationState === "ACTIVE" ? "vigente" : e.authorizationState === "CONSUMED" ? "usada" : "revogada"}</span>
        <a className="text-xs underline" href={sendResultHref(caseId, e.id)}>Resultado do envio</a>
      </div>
      {e.attentionReason && <p className="rounded-md border border-warning p-2 text-warning-ink">{e.attentionReason}</p>}
      {bloqueadosPorDado.map((b) => (
        <SignerCorrectionBox key={b.signerId} b={b} e={e} caseId={caseId} canSend={canSend} />
      ))}
      {e.invite && e.invite.situation !== "NOT_ACTIVATED" && <InitialInviteBox e={e} inv={e.invite} caseId={caseId} canSend={canSend} />}
      <dl className="grid gap-1 text-xs sm:grid-cols-3">
        <div><dt className="text-muted-foreground">Etapa técnica</dt><dd>{e.step}</dd></div>
        <div><dt className="text-muted-foreground">ID no Clicksign</dt><dd className="break-all">{e.externalEnvelopeId ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">PDF enviado (sha256)</dt><dd className="break-all">{e.sentPdfSha256 ?? "—"}</dd></div>
        <div><dt className="text-muted-foreground">Ativado / solicitação aceita pelo provedor</dt><dd>{dt(e.activatedAt)} / {dt(e.notifiedAt)}</dd></div>
        <div><dt className="text-muted-foreground">Prazo do convite</dt><dd>{dt(e.deadlineAt)}</dd></div>
        <div><dt className="text-muted-foreground">Assinatura parcial no prazo</dt><dd>{e.partialPolicy === "canceled" ? "cancelar envelope" : e.partialPolicy}</dd></div>
      </dl>
      <div className="overflow-x-auto"><table className="w-full min-w-[520px] text-xs">
        <thead><tr className="text-left text-muted-foreground"><th className="p-1">Signatário</th><th className="p-1">Papel</th><th className="p-1">Qualificação · autenticação</th><th className="p-1">Situação</th></tr></thead>
        <tbody>
          {e.signers.map((s) => (
            <tr key={s.id} className="border-t"><td className="p-1"><SignerNameCell s={s} corrections={e.correction?.corrections ?? []} /></td><td className="p-1">{PAPEL[s.partyRole] ?? s.partyRole}</td><td className="p-1">{QUALIF[s.qualification] ?? s.qualification} · {s.auth}</td><td className="p-1">{s.state === "SIGNED" ? `assinou em ${dt(s.signedAt)}` : s.state === "REFUSED" ? "recusou" : "pendente"}</td></tr>
          ))}
        </tbody>
      </table></div>
      <SignerCorrectionHistory e={e} />
      {parados.length > 0 && (
        <div className="space-y-2 rounded-md border p-2">
          <p className="text-xs font-medium">Passos parados</p>
          <ul className="space-y-1 text-xs">
            {parados.map((t) => (
              <li key={t.id} className="flex flex-wrap items-center gap-2">
                <span>{PASSO[t.kind] ?? t.kind}: {t.state === "NEEDS_RECONCILIATION" ? "efeito incerto (conciliação)" : t.state === "RETRY_SCHEDULED" ? "nova tentativa programada" : "requer atenção"}{t.failureCode ? ` · ${t.failureCode}` : ""}</span>
                {canSend && t.state === "NEEDS_RECONCILIATION" && t.kind === "clicksign_create_envelope" && (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => verifyCreateEnvelopeAction(caseId, e.id), (r) => (r.found === "ADOPTED" ? "Envelope encontrado no Clicksign pela marca e adotado; o envio seguiu." : r.found === "NONE" ? `Nenhum envelope com a marca ${e.marker} no Clicksign. Se confirmar que não foi criado, registre abaixo.` : "Já registrado."))}>Verificar no Clicksign</Button>
                )}
                {canSend && t.state === "NEEDS_RECONCILIATION" && <Button size="sm" variant="outline" onClick={() => setConc({ taskId: t.id, ref: "", note: "" })}>Registrar conciliação…</Button>}
              </li>
            ))}
          </ul>
          {conc && (
            <div className="space-y-1 border-t pt-2">
              <Input aria-label="Referência conferida" placeholder="O que foi conferido (ex.: painel do Clicksign, caixa de teste)" value={conc.ref} onChange={(x) => setConc({ ...conc, ref: x.target.value })} />
              <Textarea aria-label="Justificativa" rows={2} placeholder="Justificativa (mínimo 10 caracteres)" value={conc.note} onChange={(x) => setConc({ ...conc, note: x.target.value })} />
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => reconcileSendStepAction(caseId, conc.taskId, "DID_NOT_HAPPEN", conc.ref, conc.note), () => "Registrado: não ocorreu. O passo foi refeito.")}>Confirmo que NÃO ocorreu</Button>
                {e.tasks.find((t) => t.id === conc.taskId)?.kind === "clicksign_notify" && (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => skipNotifyStepAction(caseId, e.id, conc.note), () => "Passo encerrado sem reenviar; convite registrado como INCERTO.")}>Encerrar sem reenviar</Button>
                )}
              </div>
            </div>
          )}
          {canSend && andamento && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => resumeEnvelopeAction(caseId, e.id), (r) => `${r.steps} passo(s) executado(s).${r.warning ? ` ${r.warning}` : ""}`)}>Retomar passos pendentes</Button>}
          {bloqueadosPorDado.some((b) => b.correctable) && <p className="text-xs text-muted-foreground">“Retomar” não resolve erro de dados: corrija o cadastro indicado acima.</p>}
        </div>
      )}
      {e.state === "COMPLETED" && (
        <div className="space-y-1 rounded-md border p-2 text-xs">
          <p className="text-sm">
            Arquivos no Finance:{" "}
            <strong className={arquivos.state === "COMPLETE" ? "text-success-ink" : "text-warning-ink"}>{ARQUIVOS_PRIVADOS[arquivos.state]}</strong>
          </p>
          {arquivos.missing.length > 0 && arquivos.state !== "COMPLETE" && <p className="text-warning-ink">Falta: {arquivos.missing.join("; ")}.{arquivos.note ? ` ${arquivos.note}` : ""}</p>}
          {e.signedArtifact && (
            <p className="flex flex-wrap gap-3">
              <a className="underline" href={`/api/contratos/artefatos/${e.signedArtifact.id}`} target="_blank" rel="noopener">Ver PDF assinado</a>
              <a className="underline" href={`/api/contratos/artefatos/${e.signedArtifact.id}?baixar=1`}>Baixar PDF assinado</a>
              {e.evidenceArtifact && <a className="underline" href={`/api/contratos/artefatos/${e.evidenceArtifact.id}?baixar=1`}>Baixar pacote de evidências (ZIP)</a>}
            </p>
          )}
          {e.signedArtifact && <p className="break-all text-muted-foreground">PDF assinado: {e.signedArtifact.fileName} · sha256 {e.signedArtifact.sha256} (diferente do original {e.sentPdfSha256?.slice(0, 12)}…, como esperado: inclui o registro de assinaturas)</p>}
          {e.evidenceArtifact && <p className="break-all text-muted-foreground">Pacote de evidências: {e.evidenceArtifact.fileName} · sha256 {e.evidenceArtifact.sha256}</p>}
          {e.eventsLogArtifact && <p className="break-all text-muted-foreground">Log técnico de eventos guardado só no armazenamento privado (sha256 {e.eventsLogArtifact.sha256.slice(0, 12)}…).</p>}
          {(e.archiveState === "DOWNLOAD_ERROR" || (e.signedArtifact && (!e.eventsLogArtifact || !e.evidenceArtifact))) && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => retryCollectAction(caseId, e.id), () => "Download pedido de novo.")}>Baixar de novo</Button>}
          {(driveEnabled || [e.signedArtifact, e.evidenceArtifact].some((a) => a && a.archiveState !== "NOT_REQUESTED")) && (
            <details className="text-muted-foreground">
              <summary className="cursor-pointer">Google Drive {driveEnabled ? "(arquivamento ligado)" : "(histórico — arquivamento desligado)"}</summary>
              <p>Situação registrada: {ARQUIVO[e.archiveState] ?? e.archiveState}{e.archiveError ? ` — ${e.archiveError}` : ""}</p>
              {e.signedArtifact && <p>PDF assinado: {DRIVE[e.signedArtifact.archiveState] ?? e.signedArtifact.archiveState}{e.signedArtifact.lastErrorCode ? ` · ${e.signedArtifact.lastErrorCode}` : ""}</p>}
              {e.evidenceArtifact && <p>Pacote: {DRIVE[e.evidenceArtifact.archiveState] ?? e.evidenceArtifact.archiveState}{e.evidenceArtifact.lastErrorCode ? ` · ${e.evidenceArtifact.lastErrorCode}` : ""}</p>}
              {driveEnabled && e.signedArtifact && ["STORED_PRIVATE", "DRIVE_PENDING", "DRIVE_QUEUED"].includes(e.archiveState) && (
                <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => archiveSignedAction(caseId, e.id), (r) => `Arquivamento no Drive: ${r.ran} envio(s) executado(s).`)}>Arquivar no Drive agora</Button>
              )}
              <p>O Drive não é necessário para concluir: assinatura e arquivos valem pelo armazenamento privado.</p>
            </details>
          )}
        </div>
      )}
      {e.notices.length > 0 && (
        <div className="space-y-1 rounded-md border p-2 text-xs">
          <p className="font-medium">Convites, lembretes e avisos (registrados separadamente; nenhum consta como “entregue”)</p>
          <ul className="space-y-1">
            {e.notices.map((n) => <NoticeRow key={n.id} n={n} caseId={caseId} sandbox={e.environment === "sandbox"} canSend={canSend} />)}
          </ul>
        </div>
      )}
      {canSend && ["SENT", "PARTIALLY_SIGNED"].includes(e.state) && e.authorizationState === "ACTIVE" && (!e.invite || e.invite.situation === "ACCEPTED") && (
        <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => sendReminderAction(caseId, e.id), () => "Lembrete pedido ao Clicksign (aceito; entrega não é confirmada pela API).")}>Enviar lembrete</Button>
      )}
      {e.events.length > 0 && (
        <details className="text-xs">
          <summary className="cursor-pointer">Eventos recebidos ({e.events.length})</summary>
          <ul className="mt-1 space-y-0.5">{e.events.map((x, i) => <li key={i}>{dt(x.at)} · {x.name} · {x.state}{x.error ? ` (${x.error})` : ""}</li>)}</ul>
        </details>
      )}
      {andamento && e.externalEnvelopeId && (
        canCancel ? (
          <div className="space-y-1 border-t pt-2">
            <Textarea aria-label="Motivo do cancelamento" rows={2} value={nota} onChange={(x) => setNota(x.target.value)} placeholder="Motivo para cancelar o envelope no Clicksign (obrigatório)" />
            <Button size="sm" variant="destructive" disabled={pending || nota.trim().length < 10} onClick={() => run(() => cancelEnvelopeAction(caseId, e.id, nota), (r) => (r.confirmed ? "Envelope cancelado no Clicksign." : "Cancelamento pedido; aguardando confirmação do Clicksign."))}>Cancelar envelope no Clicksign</Button>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Cancelar o envelope exige a permissão “Cancelar envelope de assinatura”. Editar o contrato ou revogar a aprovação NÃO cancela o envelope.</p>
        )
      )}
      <Aviso msg={msg} />
    </div>
  );
}

export type SignerCorrectionView = {
  id: string; signerId: string; before: string; after: string; state: string; consentedByLabel: string; consentedAt: string;
  appliedAt: string | null; appliedExternalSignerId: string | null; revokedAt: string | null; revokedReason: string | null;
};

/**
 * Nome do signatário na tabela (revisão de 22/10/2026). A linha do signatário guarda, imutável, o nome do
 * plano AUTORIZADO; com uma correção VIGENTE consentida, o nome que vale no envelope é o corrigido. A tela
 * mostra os dois — o efetivo em destaque e o original como histórico — com quem consentiu, quando e se já
 * foi aplicado na Clicksign. Continua visível depois do cadastro, da ativação e da assinatura.
 */
export function SignerNameCell({ s, corrections }: { s: { id: string; name: string; email: string }; corrections: SignerCorrectionView[] }) {
  const c = corrections.find((x) => x.signerId === s.id && x.state === "ACTIVE");
  if (!c) return <>{s.name} &lt;{s.email}&gt;</>;
  return (
    <div className="space-y-0.5">
      <div>
        <span className="font-medium">{c.after}</span> &lt;{s.email}&gt;{" "}
        <Badge variant={c.appliedAt ? "secondary" : "warning"}>{c.appliedAt ? "nome corrigido" : "correção ainda não aplicada"}</Badge>
      </div>
      <p className="text-muted-foreground">
        Nome no plano autorizado: <span className="line-through">{c.before}</span>. Correção consentida por {c.consentedByLabel} em {dt(c.consentedAt)};{" "}
        {c.appliedAt ? `aplicada na Clicksign em ${dt(c.appliedAt)}${c.appliedExternalSignerId ? ` (cadastro ${c.appliedExternalSignerId})` : ""}.` : "o cadastro na Clicksign ainda não foi feito com este nome."}
      </p>
    </div>
  );
}

/** Histórico de TODAS as correções de cadastro do envelope (vigentes e revogadas), sempre visível. */
export function SignerCorrectionHistory({ e }: { e: Pick<EnvelopeView, "signers" | "correction"> }) {
  const lista = e.correction?.corrections ?? [];
  if (!lista.length) return null;
  return (
    <div className="space-y-1 rounded-md border p-2 text-xs">
      <p className="font-medium">Correções de cadastro (consentimento específico deste envio)</p>
      <ul className="space-y-1">
        {lista.map((c) => {
          const sg = e.signers.find((x) => x.id === c.signerId);
          return (
            <li key={c.id}>
              {sg?.email ?? c.signerId}: nome “{c.before}” → “{c.after}” · consentida por {c.consentedByLabel} em {dt(c.consentedAt)} ·{" "}
              {c.state === "REVOKED" ? `revogada em ${dt(c.revokedAt)}${c.revokedReason ? ` (${c.revokedReason})` : ""}` : c.appliedAt ? `aplicada em ${dt(c.appliedAt)}` : "vigente, ainda não aplicada"}
            </li>
          );
        })}
      </ul>
      <p className="text-muted-foreground">O plano autorizado, o hash e a aprovação do documento não mudam; a correção é registrada à parte.</p>
    </div>
  );
}

const FALHA_CADASTRO = (code: string | null) =>
  !code ? "motivo não registrado"
  : /^SIGNER_LOOKUP_INCONCLUSIVE:/.test(code) ? "a lista de signatários da Clicksign veio incompleta ou num formato inesperado; nada foi criado — o passo tenta de novo"
  : /^CLICKSIGN_VALIDATION:.*\bname\b/i.test(code) ? `a Clicksign recusou o NOME (${code.replace(/^CLICKSIGN_VALIDATION:/, "")})`
  : /^SIGNER_NAME_INVALID:/.test(code) ? `o nome não segue as regras da Clicksign (${code.replace(/^SIGNER_NAME_INVALID:/, "")})`
  : code;

/** Correção do cadastro de um signatário ainda não criado: antes/depois, o que é reutilizado e NOVO consentimento. */
function SignerCorrectionBox({ b, e, caseId, canSend }: { b: NonNullable<EnvelopeView["correction"]>["blocked"][number]; e: EnvelopeView; caseId: string; canSend: boolean }) {
  const { msg, pending, run } = useAcao();
  const [aberto, setAberto] = useState(false);
  const [novo, setNovo] = useState(b.name);
  const [consinto, setConsinto] = useState(false);
  const problemas = signerNameProblems(novo);
  const igual = novo === b.name;
  return (
    <div className="space-y-2 rounded-md border border-warning p-2 text-xs" role="group" aria-label={`Cadastro parado de ${b.email}`}>
      <p className="text-warning-ink">
        <strong>Cadastro do signatário parado</strong> — {PAPEL[b.partyRole] ?? b.partyRole} &lt;{b.email}&gt;: {FALHA_CADASTRO(b.failureCode)}. O envio não segue sem corrigir este cadastro.
      </p>
      {b.activeCorrection && <p>Correção já autorizada para este signatário: “{b.activeCorrection}”. Use “Retomar passos pendentes”.</p>}
      {!b.correctable && <p>Este cadastro parou por outro motivo: corrigir o nome não resolve. Confira o código acima.</p>}
      {b.correctable && !b.activeCorrection && canSend && (aberto ? (
        <div className="space-y-2 border-t pt-2">
          <dl className="grid gap-1 sm:grid-cols-2">
            <div><dt className="text-muted-foreground">Nome autorizado (recusado)</dt><dd>{b.name}</dd></div>
            <div><dt className="text-muted-foreground">E-mail, papel, qualificação, autenticação e ordem</dt><dd>sem mudança</dd></div>
          </dl>
          <label className="block">Novo nome de quem assina
            <Input aria-label="Novo nome do signatário" aria-invalid={problemas.length > 0} value={novo} onChange={(x) => { setNovo(x.target.value); setConsinto(false); }} />
          </label>
          <p className="text-muted-foreground">{SIGNER_NAME_HELP}</p>
          {problemas.length > 0 && <p role="alert" className="text-destructive">{problemas.join(" ")}</p>}
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            <li>Reutiliza o MESMO envelope na Clicksign ({e.correction?.externalEnvelopeId ?? "—"}) e o MESMO documento ({e.correction?.externalDocumentId ?? "—"}) — nada é recriado.</li>
            {(e.correction?.preserved ?? []).map((x) => <li key={x.email}>Mantém {x.email} já cadastrado ({x.externalSignerId}) e seus {x.requirements} requisito(s).</li>)}
            <li>A aprovação documental da v{e.versionNumber} continua valendo; PDF, prazo, lembretes, assunto e mensagem do plano não mudam.</li>
            <li>Antes de gravar, o Finance confere na Clicksign que o envelope segue em rascunho e que não há cadastro com este e-mail.</li>
          </ul>
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consinto} disabled={igual || problemas.length > 0} onChange={(x) => setConsinto(x.target.checked)} />
            Autorizo cadastrar {b.email} como “{novo}” neste envelope (correção do nome autorizado) e RETOMAR o envio: os passos seguintes (requisitos e ativação) rodam e, ao ativar, a Clicksign pode enviar os convites aos signatários. É um novo consentimento só para esta correção.
          </label>
          <Button size="sm" disabled={pending || !consinto || igual || problemas.length > 0} onClick={() => run(() => correctSignerAction(caseId, { envelopeId: e.id, signerId: b.signerId, expectedBeforeName: b.name, expectedPlanHash: e.correction!.planHash, newName: novo, consent: consinto }), (r) => `Correção registrada. ${r.steps} passo(s) executado(s) no mesmo envelope${r.warning ? ` — ${r.warning}` : ""}. Recarregue para acompanhar.`)}>
            Autorizar correção e retomar
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setAberto(true)}>Corrigir cadastro…</Button>
      ))}
      <Aviso msg={msg} />
    </div>
  );
}

/** Solicitação inicial: ativado ≠ solicitado ≠ aceito ≠ entregue. Recuperação explícita só no sandbox. */
export function InitialInviteBox({ e, inv, caseId, canSend }: { e: EnvelopeView; inv: NonNullable<EnvelopeView["invite"]>; caseId: string; canSend: boolean }) {
  const { msg, pending, run } = useAcao();
  const [aberto, setAberto] = useState(false);
  const [nota, setNota] = useState("");
  const [consinto, setConsinto] = useState(false);
  const pendente = inv.situation === "PENDING" || inv.situation === "MARKER_ONLY";
  const alerta = pendente || inv.situation === "UNCERTAIN" || inv.situation === "PARTIAL" || inv.situation === "FAILED";
  return (
    <div className={`space-y-2 rounded-md border p-2 text-xs ${alerta ? "border-warning" : ""}`} role="group" aria-label="Solicitação inicial de assinatura">
      <p className={alerta ? "text-warning-ink" : ""}><strong>Solicitação inicial de assinatura:</strong> {inv.label}.</p>
      {inv.markerObservation && <p>Observação humana registrada no marcador (não é prova do provedor): {inv.markerObservation.note} — {inv.markerObservation.by}, {dt(inv.markerObservation.at)}</p>}
      {pendente && inv.blockers.length > 0 && <ul className="list-disc pl-4 text-muted-foreground">{inv.blockers.map((b) => <li key={b}>{b}</li>)}</ul>}
      {pendente && inv.blockers.length === 0 && canSend && (aberto ? (
        <div className="space-y-2 border-t pt-2">
          <ul className="list-disc space-y-0.5 pl-4 text-muted-foreground">
            <li>Um único pedido de notificação ao Clicksign no MESMO envelope ({inv.externalEnvelopeId ?? "—"}) e documento ({inv.externalDocumentId ?? "—"}) — nada é recriado, reativado ou cancelado.</li>
            <li>Destinatários: {inv.recipients.join(", ")}. Prazo, plano, PDF e a aprovação da v{e.versionNumber} não mudam.</li>
            <li>Antes de gravar, o Finance confere a conta, o envelope em andamento e os cadastros na Clicksign. Qualquer incerteza: nada é gravado.</li>
            <li>A Clicksign pode responder “aceito”; isso NÃO prova entrega na caixa. Sem resposta clara, o passo vai para conciliação — não é repetido.</li>
          </ul>
          <Textarea aria-label="O que foi conferido" rows={2} value={nota} onChange={(x) => { setNota(x.target.value); setConsinto(false); }} placeholder="O que foi conferido antes de pedir (ex.: caixas de teste, painel do Clicksign) — mínimo 10 caracteres" />
          <label className="flex items-start gap-2 text-sm">
            <input type="checkbox" checked={consinto} disabled={nota.trim().length < 10} onChange={(x) => setConsinto(x.target.checked)} />
            Autorizo pedir UMA vez a solicitação inicial de assinatura deste envelope aos signatários acima. Entendo que um pedido anterior não registrado no Finance não pode ser descartado.
          </label>
          <Button size="sm" disabled={pending || !consinto || nota.trim().length < 10} onClick={() => run(() => requestInitialInviteAction(caseId, { envelopeId: e.id, expectedPlanHash: inv.planHash, expectedExternalEnvelopeId: inv.externalEnvelopeId ?? "", expectedMarkerNoticeId: inv.markerNoticeId, consent: consinto, note: nota }), (r) => `Pedido registrado. ${r.steps} passo(s) executado(s)${r.lastState ? ` (${r.lastState})` : ""}${r.warning ? ` — ${r.warning}` : ""}. Recarregue para ver o resultado.`)}>
            Pedir solicitação inicial
          </Button>
        </div>
      ) : (
        <Button size="sm" variant="outline" onClick={() => setAberto(true)}>Pedir solicitação inicial…</Button>
      ))}
      <Aviso msg={msg} />
    </div>
  );
}

function NoticeRow({ n, caseId, sandbox, canSend }: { n: EnvelopeView["notices"][number]; caseId: string; sandbox: boolean; canSend: boolean }) {
  const { msg, pending, run } = useAcao();
  const [nota, setNota] = useState("");
  const [aberto, setAberto] = useState(false);
  return (
    <li className="border-t pt-1">
      <span className="font-medium">{KIND[n.kind] ?? n.kind}</span> · {ORIG[n.origin] ?? n.origin} · {n.kind === "INITIAL_INVITE" && n.origin === "ACTIVATION" && n.status === "UNVERIFIED" ? "marcador da ativação — nenhum pedido feito, não é prova de solicitação" : STAT[n.status] ?? n.status}{n.recipient ? ` · ${n.recipient}` : ""} · {dt(n.at)}
      {n.note && <span className="block text-muted-foreground">{n.note}</span>}
      {n.observedAt ? (
        <span className="block">Observação humana (caixa de teste, não é prova do provedor): {n.observedNote} — {n.observedByLabel}, {dt(n.observedAt)}</span>
      ) : sandbox && canSend && n.kind !== "COMPLETION" ? (
        aberto ? (
          <span className="mt-1 flex flex-wrap gap-1">
            <Input aria-label="Observação" value={nota} onChange={(x) => setNota(x.target.value)} placeholder="O que você viu na caixa de teste" className="h-8 min-w-[260px] flex-1" />
            <Button size="sm" variant="outline" disabled={pending || nota.trim().length < 10} onClick={() => run(() => observeNoticeAction(caseId, n.id, nota), () => "Observação registrada.")}>Registrar</Button>
          </span>
        ) : (
          <button type="button" className="ml-1 underline" onClick={() => setAberto(true)}>registrar o que chegou na caixa de teste</button>
        )
      ) : null}
      <Aviso msg={msg} />
    </li>
  );
}
