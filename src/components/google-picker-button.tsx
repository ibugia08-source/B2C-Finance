"use client";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { pickerSessionAction, registerPickedAction } from "@/lib/actions/contract-integrations";
import { newPickerTokenHolder, PICKER_TOKEN_SCOPE, type PickerTokenHolder } from "@/lib/google/picker-token";
import { carregarBibliotecaPicker, criarCarregadorDeScripts, criarExecutorPicker, type DocumentLike, type EstadoPicker, type ResultadoPicker } from "@/lib/google/picker-flow";

/**
 * BOTÃO DO SELETOR OFICIAL DO GOOGLE (Picker) — complemento da Etapa 3.
 *
 * Token: pedido AQUI, no navegador, pelo Google Identity Services, só com
 * `drive.file` e `include_granted_scopes: false` (não herda Forms nem outra
 * permissão). Fica numa variável local (ref), nunca em estado persistido,
 * URL, localStorage, log ou analytics. Ao encerrar a seleção é DESCARTADO da
 * memória — sem revogar: revogar pelo Google desfaz todas as permissões do
 * app, inclusive a conexão de servidor (ver lib/google/picker-token.ts).
 * Escopo inesperado interrompe o fluxo com explicação, sem revogação
 * silenciosa. Os IDs escolhidos vão ao servidor com um tíquete assinado e
 * são revalidados com a conexão do Finance.
 *
 * Dois cliques (20/10/2026): o primeiro PREPARA (sessão + bibliotecas); o
 * segundo, "Abrir o Google", pede o token dentro do próprio clique — pedido
 * feito depois de awaits perdia a ativação do usuário e o Chrome bloqueava a
 * janela (popup_failed_to_open). Cada Picker é descartado (dispose) no fim.
 */

const FOLDER = "application/vnd.google-apps.folder";
const LEGACY_MIMES = [FOLDER, "application/vnd.google-apps.document", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "application/pdf"].join(",");
const GIS_SRC = "https://accounts.google.com/gsi/client";
const GAPI_SRC = "https://apis.google.com/js/api.js";

declare global {
  interface Window {
    google?: any;
    gapi?: any;
  }
}

type PickerConfig = { clientId: string; apiKey: string; appId: string; loginHint: string | null; rootFolderId: string | null };

// Um carregador por página: dois botões não inserem o mesmo script duas vezes.
let carregador: ReturnType<typeof criarCarregadorDeScripts> | null = null;
function carregarScripts() {
  carregador ??= criarCarregadorDeScripts(document as unknown as DocumentLike);
  return Promise.all([
    carregador(GIS_SRC, () => typeof window.google?.accounts?.oauth2?.initTokenClient === "function"),
    carregador(GAPI_SRC, () => typeof window.gapi?.load === "function"),
  ]).then(() => carregarBibliotecaPicker(window));
}

/** Rótulos fixos sobre o estado do diálogo do Picker — nada de URL, token ou ID. */
function diagnosticoDoPicker(): string {
  const dialogos = Array.from(document.querySelectorAll<HTMLElement>(".picker-dialog"));
  const visivel = dialogos.filter((d) => getComputedStyle(d).display !== "none" && getComputedStyle(d).visibility !== "hidden").pop();
  const conteudo = visivel?.querySelector<HTMLElement>(".picker-dialog-content");
  const quadro = conteudo?.querySelector("iframe");
  const estado = !visivel ? "semdialogo" : !quadro ? "semquadro" : getComputedStyle(conteudo!).display === "none" ? "oculto" : "visivel";
  return `dialogos=${dialogos.length};conteudo=${estado}`;
}

const ROTULO: Record<EstadoPicker, string | null> = {
  ocioso: null,
  preparando: "Preparando o Google…",
  pronto: "Abrir o Google",
  abrindo: "Seletor do Google aberto…",
};

export function GooglePickerButton({
  purpose,
  clientId,
  environment,
  label,
  onDone,
}: {
  purpose: "root" | "client_folder" | "legacy";
  clientId?: string | null;
  environment?: string | null;
  label: string;
  onDone?: (msg: string) => void;
}) {
  const tokenRef = useRef<PickerTokenHolder>(newPickerTokenHolder());
  const [msg, setMsg] = useState<string | null>(null);
  const [estado, setEstado] = useState<EstadoPicker>("ocioso");

  // O executor é criado uma vez; as propriedades (ex.: ambiente escolhido na
  // tela) são lidas no momento do clique, nunca da primeira renderização.
  const props = useRef({ purpose, clientId, environment, onDone });
  props.current = { purpose, clientId, environment, onDone };

  const executor = useRef(
    criarExecutorPicker<PickerConfig>(tokenRef.current, {
      chave: () => JSON.stringify([props.current.purpose, props.current.clientId ?? null, props.current.environment ?? null]),
      sessao: async () => {
        const { purpose, clientId, environment } = props.current;
        const s = await pickerSessionAction(purpose, clientId ?? null, environment ?? null);
        return s.ok && "config" in s ? { ok: true, config: s.config as PickerConfig, ticket: s.ticket } : { ok: false, error: (s as { error?: string }).error };
      },
      carregarBibliotecas: carregarScripts,
      pedirToken: (cfg, respostas) => {
        const tokenClient = window.google.accounts.oauth2.initTokenClient({
          client_id: cfg.clientId,
          scope: PICKER_TOKEN_SCOPE,
          include_granted_scopes: false,
          login_hint: cfg.loginHint ?? undefined,
          prompt: "",
          callback: (resp: unknown) => respostas.aoToken(resp as never),
          // popup_failed_to_open / popup_closed / unknown: só o tipo, nunca detalhes.
          error_callback: (err: { type?: string } | undefined) => respostas.aoErroJanela(err?.type),
        });
        tokenClient.requestAccessToken();
      },
      mostrarPicker: (cfg, token, eventos) => {
        const { purpose } = props.current;
        const g = window.google.picker;
        const multi = purpose === "legacy";
        const view = new g.DocsView(multi ? g.ViewId.DOCS : g.ViewId.FOLDERS)
          .setIncludeFolders(true)
          .setSelectFolderEnabled(true)
          .setMimeTypes(multi ? LEGACY_MIMES : FOLDER)
          .setMode(g.DocsViewMode.LIST);
        if (cfg.rootFolderId && purpose !== "root") view.setParent(cfg.rootFolderId);
        let b = new g.PickerBuilder()
          .setAppId(cfg.appId)
          .setDeveloperKey(cfg.apiKey)
          .setOAuthToken(token)
          .setOrigin(`${window.location.protocol}//${window.location.host}`)
          .addView(view)
          .setTitle(purpose === "root" ? "Escolha a pasta raiz dos contratos" : purpose === "client_folder" ? "Escolha a pasta deste cliente" : "Escolha pastas e arquivos antigos")
          .setCallback((data: Record<string, unknown>) => {
            const acao = data?.[g.Response.ACTION];
            if (acao === g.Action.LOADED) return eventos.aoCarregar();
            if (acao === g.Action.CANCEL) return eventos.aoTerminar({ action: "cancel" });
            if (acao === g.Action.ERROR) return eventos.aoErro();
            if (acao !== g.Action.PICKED) return;
            const docs = (data[g.Response.DOCUMENTS] as Record<string, unknown>[] | undefined) ?? [];
            const r: ResultadoPicker = { action: "picked", ids: docs.map((d) => String(d[g.Document.ID])) };
            eventos.aoTerminar(r);
          });
        if (multi) b = b.enableFeature(g.Feature.MULTISELECT_ENABLED);
        const picker = b.build();
        picker.setVisible(true);
        // Ao cancelar/escolher a biblioteca só ESCONDE o diálogo (iframe e canal
        // continuam vivos); dispose remove a instância antes da próxima abertura.
        return { descartar: () => picker.dispose(), diagnostico: diagnosticoDoPicker };
      },
      registrar: (ticket, ids) => registerPickedAction(ticket, ids),
    }),
  );

  // Saiu da página: a tentativa é invalidada (token, timers e Picker descartados;
  // respostas tardias não abrem Picker nem registram seleção).
  useEffect(() => {
    const ex = executor.current;
    return () => ex.cancelar();
  }, []);

  function acionar() {
    // Síncrono até o pedido do token: nada de await antes de executor.acionar().
    const desfecho = executor.current.acionar();
    const agora = executor.current.estado();
    setEstado(agora);
    if (agora === "abrindo" || agora === "preparando") setMsg(null);
    void desfecho.then((d) => {
      if (d.tipo === "ignorado") return;
      setEstado(executor.current.estado());
      if (d.tipo === "pronto") {
        setMsg("Pronto. Clique em “Abrir o Google” para escolher.");
        return;
      }
      setMsg(d.mensagem);
      props.current.onDone?.(d.mensagem);
    });
  }

  const ocupado = estado === "preparando" || estado === "abrindo";
  return (
    <span className="inline-flex flex-col gap-1">
      <Button type="button" size="sm" variant={estado === "pronto" ? "default" : "outline"} disabled={ocupado} onClick={acionar}>
        {ROTULO[estado] ?? label}
      </Button>
      {msg && <span role="status" className="text-xs text-muted-foreground">{msg}</span>}
    </span>
  );
}
