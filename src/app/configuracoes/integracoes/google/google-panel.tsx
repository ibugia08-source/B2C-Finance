"use client";
import { useEffect, useState, useTransition } from "react";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { formatInstantBR } from "@/lib/format";
import {
  activateIncrementalAction,
  configureDriveRootAction,
  configureFormAction,
  disconnectGoogleAction,
  pauseFormAction,
  resumeFormSyncAction,
  saveFormMappingAction,
  syncFormNowAction,
} from "@/lib/actions/contract-integrations";
import type { ConnectionStatus } from "@/lib/google/connection";
import type { FormQuestion } from "@/lib/google/forms";
import type { DrivePermission } from "@/lib/google/drive";
import { GooglePickerButton } from "@/components/google-picker-button";
import { DRIVE_DISABLED_NOTICE } from "@/lib/contract-integrations/drive-policy";
import { fieldConflicts, rowsFromDraft, setDestination, sharedEmailOffer, SHARED_EMAIL_FIELDS, unshareEmail, type MappingDraft } from "@/lib/contract-integrations/form-mapping-view";

export type FormView = {
  id: string;
  formId: string;
  title: string | null;
  responderUri: string | null;
  state: string;
  cutoffAt: string | null;
  cursorAt: string | null;
  lastSyncCompletedAt: string | null;
  historyImportedAt: string | null;
  lastErrorCode: string | null;
  mappingVersion: number;
  versions: { version: number; createdAt: string; count: number }[];
  questions: FormQuestion[];
  /** questionId → campos cadastrais gravados (uma pergunta pode ter mais de um). */
  mapping: MappingDraft;
  problems: string[];
  unmapped: string[];
  submissions: number;
  windows: { mode: string; state: string; pagesDone: number; responsesSeen: number; revisionsCreated: number; failureCode: string | null; createdAt: string; filterFrom: string | null }[];
};

type RootView = {
  folderId: string;
  name: string | null;
  environment: string;
  canAddChildren: boolean;
  validatedAt: string | null;
  permissions: DrivePermission[];
  lastErrorCode: string | null;
};

const ESTADO_CONEXAO: Record<ConnectionStatus["state"], { label: string; className: string }> = {
  NOT_CONNECTED: { label: "Não conectada", className: "bg-muted text-muted-foreground" },
  ACTIVE: { label: "Conectada", className: "bg-success-soft text-success-ink" },
  NEEDS_RECONNECT: { label: "Reconectar", className: "bg-warning-soft text-warning-ink" },
  INSUFFICIENT_SCOPE: { label: "Permissão faltando", className: "bg-warning-soft text-warning-ink" },
  DISCONNECTED: { label: "Desconectada", className: "bg-muted text-muted-foreground" },
};

const ESTADO_FORM: Record<string, string> = {
  DRAFT: "Não validado",
  VALIDATED: "Validado — só histórico",
  NEEDS_MAPPING: "Formulário mudou: revisar mapeamento",
  ACTIVE: "Incremental ativo",
  PAUSED: "Pausado",
};

function useAcao() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string; [k: string]: unknown }>, okText = "Feito.") =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      // Sincronização: o servidor diz o que de fato aconteceu (só janela concluída é "Sincronizado").
      const texto = r.ok ? String(r.mensagem ?? okText) : String(r.error ?? "Falha.");
      setMsg({ ok: r.ok && (r.resultado === undefined || r.resultado === "CONCLUIDA"), text: texto });
    });
  return { msg, pending, run };
}

function Mensagem({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return <p role="status" className={`text-sm ${msg.ok ? "text-success-ink" : "text-destructive"}`}>{msg.text}</p>;
}

export function GooglePanel(p: {
  ambiente: "local" | "staging" | "production";
  gerencia: boolean;
  status: ConnectionStatus;
  featureLabels: Record<string, string>;
  fieldOptions: { value: string; label: string }[];
  forms: FormView[];
  root: RootView | null;
  /** Política de arquivamento no Drive (desligada por padrão): sem ela, a raiz não é configurada aqui. */
  driveLigado: boolean;
  health: { leaseSecret: "dedicated" | "session_fallback" | "missing" };
}) {
  const conectada = p.status.state === "ACTIVE" || p.status.state === "INSUFFICIENT_SCOPE";
  return (
    <div className="space-y-4">
      <Conexao {...p} />
      {conectada && (
        <>
          <Formularios gerencia={p.gerencia} forms={p.forms} fieldOptions={p.fieldOptions} formsOk={p.status.features.forms} />
          <Raiz gerencia={p.gerencia} root={p.root} driveOk={p.status.features.drive} driveLigado={p.driveLigado} ambiente={p.ambiente} />
        </>
      )}
      <Card>
        <CardContent className="p-4 text-xs text-muted-foreground space-y-1">
          <p className="font-medium text-foreground text-sm">Saúde da configuração (sem valores)</p>
          <p>Cliente OAuth e chave de criptografia: {p.status.configured ? "configurados" : `faltando ${p.status.missingConfig.join(", ")}`}</p>
          <p>
            Segredo das reservas da automação:{" "}
            {p.health.leaseSecret === "dedicated" ? "próprio (CONTRACT_AUTOMATION_LEASE_SECRET)" : p.health.leaseSecret === "session_fallback" ? "usando SESSION_SECRET (só fora de produção)" : "AUSENTE — automação recusa reservas"}
          </p>
        </CardContent>
      </Card>
    </div>
  );
}

/** Rota do formulário que inicia o OAuth (POST → 303 para accounts.google.com). */
const CONNECT_ACTION = "/api/integrations/google/connect";

/**
 * O redirecionamento ao Google acontece no NAVEGADOR depois do POST. Se a
 * política de segurança da página (CSP form-action) não permitir o destino, o
 * navegador cancela em silêncio e a tela fica parada — o servidor já respondeu
 * 303 e não tem como avisar. Aqui a própria página escuta a violação e mostra
 * um aviso com código, sem dado nenhum da autorização.
 */
function useAvisoBloqueioOAuth() {
  const [abrindo, setAbrindo] = useState(false);
  const [bloqueado, setBloqueado] = useState(false);
  useEffect(() => {
    const onViolacao = (e: SecurityPolicyViolationEvent) => {
      const diretiva = e.effectiveDirective || e.violatedDirective || "";
      if (diretiva.startsWith("form-action") && String(e.blockedURI).includes(CONNECT_ACTION)) {
        setAbrindo(false);
        setBloqueado(true);
      }
    };
    // Voltar do Google pelo histórico restaura a página do cache: libera o botão.
    const onPageShow = (e: PageTransitionEvent) => e.persisted && setAbrindo(false);
    document.addEventListener("securitypolicyviolation", onViolacao);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      document.removeEventListener("securitypolicyviolation", onViolacao);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, []);
  // Se a navegação não acontecer por outro motivo, o botão não fica preso.
  useEffect(() => {
    if (!abrindo) return;
    const t = window.setTimeout(() => setAbrindo(false), 15_000);
    return () => window.clearTimeout(t);
  }, [abrindo]);
  const aoEnviar = () => {
    setBloqueado(false);
    setAbrindo(true);
  };
  return { abrindo, bloqueado, aoEnviar };
}

function Conexao({ gerencia, status, featureLabels }: { gerencia: boolean; status: ConnectionStatus; featureLabels: Record<string, string> }) {
  const { msg, pending, run } = useAcao();
  const oauth = useAvisoBloqueioOAuth();
  const est = ESTADO_CONEXAO[status.state];
  async function desconectar() {
    const ok = await confirmAction({
      title: "Desconectar a conta Google?",
      description:
        "O Finance revoga no Google a autorização do aplicativo Finance para esta conta e apaga os tokens guardados. A revogação vale para TODAS as permissões dadas ao Finance por esta conta: a conexão do servidor (Forms e Drive) e qualquer acesso temporário do seletor de arquivos. Formulários e pastas configurados param de sincronizar até reconectar. Arquivos e pastas no Drive não são apagados.",
      confirmLabel: "Desconectar",
    });
    if (ok) run(() => disconnectGoogleAction(), "Conta desconectada e tokens apagados.");
  }
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-sm font-semibold">Conta Google do Finance</h2>
          <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${est.className}`}>{est.label}</span>
        </div>
        {!status.configured && (
          <p className="text-sm text-warning-ink">
            Integração indisponível neste ambiente: falta configurar {status.missingConfig.join(", ")}. Veja docs/contracts/ETAPA-3-GOOGLE.md.
          </p>
        )}
        {status.accountEmail && (
          <dl className="grid grid-cols-1 gap-1 text-sm sm:grid-cols-2">
            <div><dt className="text-xs text-muted-foreground">Conta</dt><dd>{status.accountEmail}</dd></div>
            <div><dt className="text-xs text-muted-foreground">Conectada em</dt><dd>{status.connectedAt ? formatInstantBR(new Date(status.connectedAt)) : "—"}</dd></div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">Funcionalidades liberadas</dt>
              <dd className="flex flex-wrap gap-1.5 mt-1">
                {(["identity", "forms", "drive"] as const).map((f) => (
                  <Badge key={f} variant={status.features[f] ? "secondary" : "outline"}>
                    {status.features[f] ? "✓" : "✗"} {featureLabels[f]}
                  </Badge>
                ))}
              </dd>
            </div>
            <div className="sm:col-span-2">
              <dt className="text-xs text-muted-foreground">Permissões concedidas pelo Google</dt>
              <dd className="text-xs break-all">{status.grantedScopes.join(" · ") || "nenhuma"}</dd>
            </div>
          </dl>
        )}
        {status.state === "NEEDS_RECONNECT" && (
          <p className="text-sm text-warning-ink">O Google recusou a renovação do acesso (revogado ou expirado). Nenhuma sincronização roda até reconectar.</p>
        )}
        <p className="text-xs text-muted-foreground">
          Drive com <code>drive.file</code>: o Finance só enxerga pastas e arquivos que ele mesmo criou ou que foram concedidos ao app. O acervo antigo não fica
          acessível por esta permissão, e selecionar uma pasta não garante acesso ao que está dentro dela.
        </p>
        {gerencia && status.configured && (
          <form method="post" action={CONNECT_ACTION} onSubmit={oauth.aoEnviar} className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" name="feature" value="forms" defaultChecked /> Google Forms (leitura)</label>
            <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" name="feature" value="drive" defaultChecked /> Google Drive (drive.file)</label>
            <Button type="submit" size="sm" disabled={oauth.abrindo}>
              {oauth.abrindo ? "Abrindo o Google…" : status.accountEmail && status.state !== "DISCONNECTED" ? "Reconectar / ampliar" : "Conectar conta Google"}
            </Button>
            {status.accountEmail && status.state !== "DISCONNECTED" && (
              <Button type="button" size="sm" variant="outline" disabled={pending} onClick={desconectar}>Desconectar</Button>
            )}
          </form>
        )}
        {oauth.bloqueado && (
          <p role="alert" className="text-sm text-destructive">
            O navegador bloqueou a abertura da autorização do Google pela política de segurança desta página (código CSP_FORM_ACTION). Nada foi conectado.
            Avise o suporte informando esse código.
          </p>
        )}
        <Mensagem msg={msg} />
      </CardContent>
    </Card>
  );
}

function Formularios({ gerencia, forms, fieldOptions, formsOk }: { gerencia: boolean; forms: FormView[]; fieldOptions: { value: string; label: string }[]; formsOk: boolean }) {
  const { msg, pending, run } = useAcao();
  const [ref, setRef] = useState("");
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <h2 className="text-sm font-semibold">Google Forms</h2>
        {!formsOk && <p className="text-sm text-warning-ink">A conta não concedeu a leitura do Forms. Reconecte marcando “Google Forms”.</p>}
        <p className="text-xs text-muted-foreground">
          Informe o ID ou a URL de EDIÇÃO (docs.google.com/forms/d/…/edit). O link curto de resposta (forms.gle/…) não identifica o formulário na API.
        </p>
        {gerencia && formsOk && (
          <div className="flex flex-wrap gap-2">
            <Input className="max-w-md" placeholder="URL de edição ou ID do formulário" value={ref} onChange={(e) => setRef(e.target.value)} />
            <Button size="sm" disabled={pending || !ref.trim()} onClick={() => run(() => configureFormAction(ref), "Formulário lido e validado.")}>Validar formulário</Button>
          </div>
        )}
        <Mensagem msg={msg} />
        {forms.map((f) => <Formulario key={f.id} f={f} gerencia={gerencia} fieldOptions={fieldOptions} />)}
      </CardContent>
    </Card>
  );
}

export function Formulario({ f, gerencia, fieldOptions }: { f: FormView; gerencia: boolean; fieldOptions: { value: string; label: string }[] }) {
  const { msg, pending, run } = useAcao();
  const [map, setMap] = useState<MappingDraft>(f.mapping);
  const [maisUm, setMaisUm] = useState<Record<string, boolean>>({});
  const conflitos = fieldConflicts(map);
  const rotulo = (v: string) => fieldOptions.find((o) => o.value === v)?.label ?? v;
  const [corte, setCorte] = useState("");
  const [confirmo, setConfirmo] = useState(false);
  const pendente = f.windows.find((w) => w.state === "OPEN") ?? null;
  // Reativar com a MESMA data de corte (no fuso do navegador), sem digitar de novo.
  useEffect(() => {
    if (!f.cutoffAt) return;
    const d = new Date(f.cutoffAt);
    const dois = (n: number) => String(n).padStart(2, "0");
    setCorte(`${d.getFullYear()}-${dois(d.getMonth() + 1)}-${dois(d.getDate())}T${dois(d.getHours())}:${dois(d.getMinutes())}`);
  }, [f.cutoffAt]);
  return (
    <div className="rounded-md border p-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium truncate">{f.title ?? f.formId}</p>
          <p className="text-xs text-muted-foreground break-all">formId {f.formId}</p>
        </div>
        <Badge variant="outline">{ESTADO_FORM[f.state] ?? f.state}</Badge>
      </div>
      {f.problems.length > 0 && <p className="text-sm text-warning-ink">Perguntas mapeadas mudaram ou sumiram ({f.problems.join(", ")}). Sincronização pausada até salvar novo mapeamento.</p>}
      {f.unmapped.length > 0 && f.mappingVersion > 0 && <p className="text-xs text-warning-ink">Perguntas sem mapeamento: {f.unmapped.slice(0, 6).join("; ")}{f.unmapped.length > 6 ? "…" : ""}</p>}
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1 pr-2">Pergunta (questionId)</th><th className="py-1">Campo(s) cadastral(is)</th></tr></thead>
          <tbody>
            {f.questions.map((q) => {
              const campos = map[q.questionId] ?? [];
              // Sempre um seletor por destino gravado; um vazio quando não há nenhum ou quando a pessoa pede mais um.
              const linhas = campos.length === 0 || maisUm[q.questionId] ? [...campos, ""] : campos;
              const oferta = sharedEmailOffer(map, q.questionId);
              const compartilhado = SHARED_EMAIL_FIELDS.every((c) => campos.includes(c));
              return (
                <tr key={q.questionId} className="border-t align-top">
                  <td className="py-1 pr-2"><span className="block">{q.title}</span><code className="text-[11px] text-muted-foreground">{q.questionId} · {q.kind}</code></td>
                  <td className="space-y-1 py-1">
                    {linhas.map((campo, i) => (
                      <select
                        key={`${i}:${campo}`}
                        aria-label={`Campo ${i + 1} da pergunta ${q.title}`}
                        disabled={!gerencia}
                        className="h-9 w-full min-w-48 rounded-md border border-input bg-background px-2 text-sm"
                        value={campo}
                        onChange={(e) => {
                          setMap(setDestination(map, q.questionId, i, e.target.value));
                          if (i >= campos.length) setMaisUm({ ...maisUm, [q.questionId]: false });
                        }}
                      >
                        <option value="">— não usar —</option>
                        {fieldOptions.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                      </select>
                    ))}
                    {gerencia && (oferta || compartilhado) && (
                      <label className="flex items-start gap-2 text-xs">
                        <input
                          type="checkbox"
                          checked={compartilhado}
                          onChange={(e) => {
                            if (e.target.checked && oferta) setMap(setDestination(map, q.questionId, campos.length, oferta));
                            else if (!e.target.checked) setMap(unshareEmail(map, q.questionId));
                          }}
                        />
                        <span>Usar este e-mail para a empresa e para a assinatura ({rotulo(SHARED_EMAIL_FIELDS[0])} e {rotulo(SHARED_EMAIL_FIELDS[1])})</span>
                      </label>
                    )}
                    {gerencia && campos.length > 0 && !maisUm[q.questionId] && (
                      <button type="button" className="text-xs underline" onClick={() => setMaisUm({ ...maisUm, [q.questionId]: true })}>Adicionar outro campo para esta pergunta</button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {conflitos.length > 0 && <p role="alert" className="text-sm text-destructive">Cada campo só pode vir de uma pergunta: {conflitos.map(rotulo).join("; ")}.</p>}
      <p className="text-xs text-muted-foreground">
        Mapeamento v{f.mappingVersion || "—"}{f.versions.length > 1 ? ` (anteriores: ${f.versions.slice(1).map((v) => `v${v.version}`).join(", ")})` : ""}. Salvar cria uma NOVA versão; respostas já recebidas guardam a versão com que foram lidas. Condições comerciais nunca vêm do formulário.
      </p>
      {gerencia && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" disabled={pending || conflitos.length > 0} onClick={() => run(() => saveFormMappingAction(f.id, rowsFromDraft(map)), "Nova versão do mapeamento salva.")}>
            Salvar mapeamento (nova versão)
          </Button>
          <Button size="sm" variant="outline" disabled={pending || f.mappingVersion < 1} onClick={() => run(() => syncFormNowAction(f.id, "history"), "Histórico importado para as Entradas (sem dossiê e sem automação).")}>
            Importar histórico para Entradas
          </Button>
          {f.state === "ACTIVE" && (
            <>
              <Button size="sm" variant="outline" disabled={pending || !!pendente} onClick={() => run(() => syncFormNowAction(f.id, "incremental"), "Sincronizado.")}>Sincronizar agora</Button>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => pauseFormAction(f.id), "Pausado.")}>Pausar</Button>
            </>
          )}
          {pendente && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => resumeFormSyncAction(f.id), "Sincronizado.")}>
              Retomar sincronização pendente
            </Button>
          )}
        </div>
      )}
      {pendente && (
        <p className="text-xs text-muted-foreground">
          Há uma sincronização {pendente.mode === "INCREMENTAL" ? "incremental" : "do histórico"} pendente (página {pendente.pagesDone + 1}
          {pendente.failureCode ? `, código ${pendente.failureCode}` : ""}; {pendente.revisionsCreated} revisão(ões) dela já gravada(s)). Retomar usa a mesma janela: nada é duplicado e o cursor só avança quando ela terminar.
          {pendente.mode === "INCREMENTAL" && f.state !== "ACTIVE" ? " Com o formulário pausado ela não é processada: reative com a MESMA data de corte antes de retomar." : ""}
        </p>
      )}
      {gerencia && f.state !== "ACTIVE" && f.mappingVersion > 0 && f.problems.length === 0 && (
        <div className="rounded-md bg-muted p-3 space-y-2">
          <p className="text-sm font-medium">Ativar processamento incremental</p>
          <p className="text-xs text-muted-foreground">
            Respostas ANTERIORES à data de corte ficam como histórico nas Entradas. Respostas a partir dela também entram nas Entradas, disponíveis para revisão. Nada é gerado sozinho: dossiê e contrato só começam quando alguém clica em “Gerar contrato”.
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <Input type="datetime-local" className="max-w-xs" value={corte} onChange={(e) => setCorte(e.target.value)} />
            <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={confirmo} onChange={(e) => setConfirmo(e.target.checked)} /> Confirmo esta data de corte</label>
            <Button size="sm" disabled={pending || !corte || !confirmo} onClick={() => run(() => activateIncrementalAction(f.id, new Date(corte).toISOString(), confirmo), "Incremental ativado.")}>Ativar</Button>
          </div>
        </div>
      )}
      <dl className="grid grid-cols-2 gap-1 text-xs text-muted-foreground sm:grid-cols-4">
        <div><dt>Data de corte</dt><dd className="text-foreground">{f.cutoffAt ? formatInstantBR(new Date(f.cutoffAt)) : "não definida"}</dd></div>
        <div><dt>Cursor confirmado</dt><dd className="text-foreground">{f.cursorAt ? formatInstantBR(new Date(f.cursorAt)) : "—"}</dd></div>
        <div><dt>Última sincronização</dt><dd className="text-foreground">{f.lastSyncCompletedAt ? formatInstantBR(new Date(f.lastSyncCompletedAt)) : "—"}</dd></div>
        <div><dt>Revisões recebidas</dt><dd className="text-foreground">{f.submissions}</dd></div>
      </dl>
      {f.windows.length > 0 && (
        <ul className="text-xs text-muted-foreground">
          {f.windows.map((w, i) => (
            <li key={i}>
              {formatInstantBR(new Date(w.createdAt))} · {w.mode === "HISTORY" ? "histórico" : w.filterFrom ? "incremental" : "varredura completa"} · {w.state} · {w.pagesDone} página(s), {w.responsesSeen} resposta(s), {w.revisionsCreated} nova(s)
              {w.failureCode ? ` · ${w.failureCode}` : ""}
            </li>
          ))}
        </ul>
      )}
      <Mensagem msg={msg} />
    </div>
  );
}

function Raiz({ gerencia, root, driveOk, driveLigado, ambiente }: { gerencia: boolean; root: RootView | null; driveOk: boolean; driveLigado: boolean; ambiente: "local" | "staging" | "production" }) {
  const { msg, pending, run } = useAcao();
  // Sem raiz configurada o campo começa VAZIO: nunca sugerir a pasta do acervo real.
  const [ref, setRef] = useState(root?.folderId ?? "");
  // Na homologação só existe raiz de homologação (o servidor também recusa produção).
  const soHomologacao = ambiente === "staging";
  const [env, setEnv] = useState(soHomologacao ? "HOMOLOGATION" : root?.environment ?? "HOMOLOGATION");
  return (
    <Card>
      <CardContent className="p-4 space-y-3">
        <h2 className="text-sm font-semibold">Google Drive — pasta raiz dos contratos</h2>
        {!driveLigado && <p className="text-sm text-muted-foreground">{DRIVE_DISABLED_NOTICE} A pasta raiz não é configurada nem trocada enquanto isso; a configuração existente fica como está.</p>}
        {driveLigado && !driveOk && <p className="text-sm text-warning-ink">A conta não concedeu o Drive. Reconecte marcando “Google Drive”.</p>}
        <p className="text-xs text-muted-foreground">
          Pastas de clientes ficam DENTRO desta raiz e são identificadas pelo ID (há nomes repetidos). Para testes de gravação use uma pasta EXCLUSIVA de homologação — nunca o acervo real.
        </p>
        {gerencia && driveOk && driveLigado && (
          <div className="flex flex-wrap gap-2">
            <Input className="max-w-md" value={ref} onChange={(e) => setRef(e.target.value)} placeholder="ID ou link da pasta" />
            <select className="h-10 rounded-md border border-input bg-background px-3 text-sm" value={env} onChange={(e) => setEnv(e.target.value)}>
              <option value="HOMOLOGATION">Homologação (pasta de teste)</option>
              {!soHomologacao && <option value="PRODUCTION">Produção (acervo real)</option>}
            </select>
            <Button size="sm" disabled={pending || !ref.trim()} onClick={() => run(() => configureDriveRootAction(ref, env), "Pasta raiz validada.")}>Validar e salvar</Button>
            <GooglePickerButton purpose="root" environment={env} label="Escolher no Google Drive…" />
          </div>
        )}
        {gerencia && driveOk && driveLigado && (
          <p className="text-xs text-muted-foreground">
            Com drive.file, uma pasta que o Finance não criou só fica acessível depois de escolhida no seletor do Google. O seletor usa um token temporário só
            com drive.file, mantido apenas na memória da página e descartado ao fechar o seletor. Ele não é revogado automaticamente: revogar no Google desfaria
            também a conexão do Finance. Revogação só acontece em “Desconectar”.
          </p>
        )}
        {root && (
          <div className="text-sm space-y-1">
            <p>
              <span className="font-medium">{root.name ?? root.folderId}</span>{" "}
              <Badge variant="outline">{root.environment === "HOMOLOGATION" ? "homologação" : "produção"}</Badge>{" "}
              {root.canAddChildren ? <Badge variant="secondary">pode criar pastas</Badge> : <Badge variant="outline">somente leitura</Badge>}
            </p>
            <p className="text-xs text-muted-foreground">Validada em {root.validatedAt ? formatInstantBR(new Date(root.validatedAt)) : "—"}</p>
            <Permissoes perms={root.permissions} />
          </div>
        )}
        <Mensagem msg={msg} />
      </CardContent>
    </Card>
  );
}

export function Permissoes({ perms }: { perms: DrivePermission[] }) {
  if (!perms?.length) return <p className="text-xs text-muted-foreground">Sem permissões lidas.</p>;
  return (
    <ul className="text-xs">
      {perms.map((p, i) => (
        <li key={i} className={p.type === "anyone" ? "text-destructive" : "text-muted-foreground"}>
          {p.who} — {p.role}{p.inherited ? " (herdada)" : ""}
        </li>
      ))}
    </ul>
  );
}
