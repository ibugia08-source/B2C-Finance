"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { disconnectClicksignAction, prepareClicksignWebhookAction, saveClicksignConnectionAction, saveSignatureSettingsAction } from "@/lib/actions/clicksign";
import { SIGNER_NAME_HELP, signerNameProblems } from "@/lib/clicksign/signer-name";
import { resultadoDaAcao } from "@/app/contratos/dossies/[caseId]/resultado-da-acao";

type Settings = { providerSignerName: string; providerSignerEmail: string; providerSignerRole: string; defaultSubject: string; defaultMessage: string; defaultDeadlineDays: number; remindInterval: number | null };

export function ClicksignPanel({ environment = "sandbox", connectionAllowed = true, sendAllowed = connectionAllowed, canManage, connection, settings, testRecipients, inviteMode, productionBlockers }: {
  /** connectionAllowed: preparar URL e conectar (guardas de instalação). sendAllowed: envio real liberado. */
  environment?: "sandbox" | "production"; connectionAllowed?: boolean; sendAllowed?: boolean;
  canManage: boolean; connection: { state: string; accountKey: string | null; connectedAt: string | null; webhookUrl: string | null } | null; settings: Settings; testRecipients: string[]; inviteMode: "ACTIVATION" | "NOTIFY" | "UNVERIFIED"; productionBlockers: string[];
}) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [con, setCon] = useState({ token: "", webhookSecret: "", accountKey: connection?.accountKey ?? "" });
  const [cfg, setCfg] = useState<Settings>(settings);
  // Exceção (servidor, rede) vira mensagem recuperável: resultado incerto, conferir antes de repetir.
  const run = (fn: () => Promise<any>, ok: string) =>
    start(async () => {
      setMsg(null);
      const r = await resultadoDaAcao(fn, () => ok);
      setMsg(r);
      if (r.ok) setCon((c) => ({ ...c, token: "", webhookSecret: "" }));
    });
  const ambiente = environment === "production" ? "Produção" : "Sandbox";
  const ativo = connection?.state === "ACTIVE";
  // URL gerada (passo 1) e nunca conectada: falta cadastrar o webhook na Clicksign e colar token + segredo.
  const preparada = !!connection?.webhookUrl && !ativo && !connection.connectedAt;
  return (
    <div className="space-y-4">
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}
      <section className="space-y-2 rounded-md border p-4" aria-labelledby="cs-con">
        <h2 id="cs-con" className="text-base font-semibold">Conexão</h2>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <Badge variant={ativo ? "success" : "warning"}>{ativo ? `${ambiente} conectado` : preparada ? `${ambiente}: URL do webhook pronta, falta conectar` : connection ? `${ambiente} desconectado` : `${ambiente} não conectado`}</Badge>
          <Badge variant="secondary">{environment === "sandbox" ? "Ambiente de testes" : sendAllowed ? "Ambiente real — envio exige aprovação humana" : "Envio real bloqueado"}</Badge>
          {connection?.connectedAt && <span className="text-xs text-muted-foreground">desde {new Date(connection.connectedAt).toLocaleString("pt-BR")}</span>}
        </div>
        <p className="text-xs text-muted-foreground">Host fixo: {environment === "sandbox" ? "https://sandbox.clicksign.com/api/v3" : "https://app.clicksign.com/api/v3"}. Cabeçalho Authorization com o token puro (sem “Bearer”) e JSON:API. Não presumimos ClickFlow, ClickForm nem autenticações além de e-mail. O token é conferido no Clicksign antes de gravar e fica cifrado no servidor.</p>
        {connection?.webhookUrl && (
          <div className="rounded bg-muted p-2 text-xs">
            <p className="font-medium">URL do webhook (cadastre no painel do {ambiente}, formato JSON, com HMAC SHA256):</p>
            <p className="break-all font-mono">{connection.webhookUrl}</p>
            <p className="mt-1 text-muted-foreground">Exige HTTPS público. Eventos usados: sign, refusal, close, auto_close, document_closed, deadline, cancel.</p>
          </div>
        )}
        {canManage && !connection?.webhookUrl && (
          <div className="space-y-1">
            <p className="text-xs text-muted-foreground">1. Gere a URL do webhook. 2. Cadastre-a no painel do {ambiente} da Clicksign (Configurações → API → Adicionar Webhook); a Clicksign gera então o segredo HMAC SHA256. 3. Cole aqui o Access Token e esse segredo e conecte.</p>
            <Button size="sm" variant="outline" disabled={pending || !connectionAllowed} onClick={() => run(() => prepareClicksignWebhookAction(environment), "URL do webhook gerada. Recarregue para vê-la.")}>Gerar URL do webhook</Button>
          </div>
        )}
        {canManage && connection?.webhookUrl && (
          <div className="grid gap-2 sm:grid-cols-3">
            <Input aria-label={`Access Token do ${ambiente}`} type="password" autoComplete="off" placeholder={`Access Token do ${ambiente}`} value={con.token} onChange={(e) => setCon({ ...con, token: e.target.value })} />
            <Input aria-label="Segredo HMAC do webhook" type="password" autoComplete="off" placeholder="Segredo HMAC SHA256 do webhook" value={con.webhookSecret} onChange={(e) => setCon({ ...con, webhookSecret: e.target.value })} />
            <Input aria-label="Chave da conta (opcional)" placeholder="Chave da conta (opcional — confere os webhooks)" value={con.accountKey} onChange={(e) => setCon({ ...con, accountKey: e.target.value })} />
            <div className="flex gap-2 sm:col-span-3">
              <Button size="sm" disabled={pending || !connectionAllowed || !con.token || !con.webhookSecret} onClick={() => run(() => saveClicksignConnectionAction({ environment, ...con }), `${ambiente} conectado.`)}>{ativo ? "Trocar credenciais" : `Conectar ${ambiente}`}</Button>
              {ativo && <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => disconnectClicksignAction(environment), "Desconectado; credenciais apagadas.")}>Desconectar</Button>}
            </div>
          </div>
        )}
      </section>

      <section className="space-y-2 rounded-md border p-4" aria-labelledby="cs-cfg">
        <h2 id="cs-cfg" className="text-base font-semibold">Signatário da B2C e padrões do envio</h2>
        <p className="text-xs text-muted-foreground">Configurado aqui, nunca inferido de contratos antigos. Cada envio mostra e congela estes dados no plano autorizado.</p>
        <div className="grid gap-2 sm:grid-cols-3">
          <Input aria-label="Nome do signatário da B2C" aria-invalid={!!cfg.providerSignerName && signerNameProblems(cfg.providerSignerName).length > 0} placeholder="Nome e sobrenome da pessoa que assina pela B2C" value={cfg.providerSignerName} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, providerSignerName: e.target.value })} />
          {cfg.providerSignerName && signerNameProblems(cfg.providerSignerName).length > 0 && (
            <p role="alert" className="text-xs text-destructive sm:col-span-full">{signerNameProblems(cfg.providerSignerName).join(" ")}</p>
          )}
          <p className="text-xs text-muted-foreground sm:col-span-full">{SIGNER_NAME_HELP}</p>
          <Input aria-label="E-mail do signatário da B2C" placeholder="E-mail" value={cfg.providerSignerEmail} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, providerSignerEmail: e.target.value })} />
          <Input aria-label="Qualidade" placeholder="Qualidade (ex.: sócio-administrador)" value={cfg.providerSignerRole} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, providerSignerRole: e.target.value })} />
          <label className="text-xs">Prazo padrão do convite (dias)
            <Input type="number" min={1} max={89} value={cfg.defaultDeadlineDays} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, defaultDeadlineDays: Number(e.target.value) })} />
          </label>
          <label className="text-xs">Lembretes
            <Select value={String(cfg.remindInterval ?? "")} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, remindInterval: e.target.value ? Number(e.target.value) : null })}>
              <option value="">Sem lembretes</option>
              {[1, 2, 3, 7, 14].map((n) => <option key={n} value={n}>A cada {n} dia(s)</option>)}
            </Select>
          </label>
          <div className="text-xs">Assinaturas parciais ao fim do prazo<p className="mt-1 rounded bg-muted p-2">Cancelar o envelope (<code>deadline_partial_signature_action=canceled</code>) — fixo nesta etapa.</p></div>
        </div>
        <Input aria-label="Assunto padrão" maxLength={100} placeholder="Assunto padrão (até 100 caracteres; vazio = sugerido por contrato)" value={cfg.defaultSubject} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, defaultSubject: e.target.value })} />
        <Textarea aria-label="Mensagem padrão" rows={5} placeholder="Mensagem padrão (vazio = mensagem padrão do pacote)" value={cfg.defaultMessage} disabled={!canManage} onChange={(e) => setCfg({ ...cfg, defaultMessage: e.target.value })} />
        <p className="text-xs text-muted-foreground">O prazo do convite é só para assinar; não é o prazo do serviço do contrato.</p>
        {canManage && <Button size="sm" disabled={pending} onClick={() => run(() => saveSignatureSettingsAction(cfg), "Padrões salvos.")}>Salvar padrões</Button>}
      </section>

      <section className="space-y-1 rounded-md border p-4 text-xs text-muted-foreground" aria-labelledby="cs-amb">
        <h2 id="cs-amb" className="text-base font-semibold text-foreground">Ambiente e liberação</h2>
        {environment === "sandbox" && <p>Endereços de teste permitidos no sandbox (CLICKSIGN_SANDBOX_TEST_RECIPIENTS): {testRecipients.length ? testRecipients.join(", ") : "nenhum — o envio fica bloqueado até configurar"}.</p>}
        <p>Convite inicial (CLICKSIGN_INITIAL_INVITE): {inviteMode === "UNVERIFIED" ? <strong className="text-warning-ink">Não configurado — o convite exige solicitação manual no sandbox; produção bloqueada</strong> : inviteMode === "ACTIVATION" ? "pela ativação" : "notificação separada após ativar"}.</p>
        {productionBlockers.length > 0 && <p>Antes de habilitar produção: {productionBlockers.join(" ")}</p>}
      </section>
    </div>
  );
}
