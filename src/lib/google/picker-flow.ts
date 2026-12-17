/**
 * FLUXO DO SELETOR DO GOOGLE (Picker) NO NAVEGADOR — corrigido em 20/10/2026.
 *
 * Puro (sem React, sem servidor, sem DOM real): o botão injeta as dependências
 * de verdade; os testes injetam dublês. Regras:
 *
 *  · carregamento de script: um <script> que JÁ existe só conta como pronto se
 *    terminou de carregar; um carregamento em andamento é aguardado (não
 *    resolvido antes da hora); uma falha anterior é descartada e tentada de
 *    novo; tudo com prazo — nada de "carregando" para sempre;
 *  · gapi/picker/GIS indisponíveis viram erro com CÓDIGO, nunca TypeError;
 *  · rejeição de server action vira mensagem, e o botão é liberado;
 *  · uma seleção por vez (reentrada ignorada enquanto há uma em curso);
 *  · a autorização do Google é pedida DENTRO do clique (preparo antes, clique
 *    explícito depois) e cada desfecho descarta a instância do Picker;
 *  · o token temporário do Picker é DESCARTADO em todo desfecho (escolheu,
 *    cancelou, fechou, falhou, venceu o prazo) — sem revogar, porque revogar
 *    desfaria também a conexão do servidor (ver picker-token.ts);
 *  · resposta tardia do Google, depois de o fluxo ter terminado, é ignorada e
 *    o token que ela trouxer não é guardado;
 *  · mensagens e erros nunca carregam token, código OAuth, tíquete ou chave.
 */
import { acceptPickerToken, discardPickerToken, type PickerTokenHolder, type TokenResponseLike } from "./picker-token";

export type PickerErrorCode =
  | "SCRIPT_FALHOU"
  | "SCRIPT_PRAZO"
  | "GAPI_INDISPONIVEL"
  | "PICKER_FALHOU"
  | "PICKER_PRAZO"
  | "GIS_INDISPONIVEL"
  | "SESSAO_FALHOU"
  | "AUTORIZACAO_PRAZO"
  | "POPUP_BLOQUEADO"
  | "JANELA_FECHADA"
  | "AUTORIZACAO_RECUSADA"
  | "AUTORIZACAO_FALHOU"
  | "PICKER_NAO_ABRIU"
  | "PICKER_ERRO"
  | "REGISTRO_FALHOU";

/** Diagnóstico aceito na mensagem: só rótulos fixos (ex.: "dialogos=1;conteudo=oculto"). */
const DIAGNOSTICO_SEGURO = /^[a-z]+=[a-z0-9]+(;[a-z]+=[a-z0-9]+)*$/;

export class PickerFlowError extends Error {
  constructor(public readonly code: PickerErrorCode, public readonly diagnostico = "") {
    super(code);
    this.name = "PickerFlowError";
  }
}

const MENSAGEM: Record<PickerErrorCode, string> = {
  SCRIPT_FALHOU: "Falha ao carregar o Google (bloqueio do navegador, extensão ou rede).",
  SCRIPT_PRAZO: "O Google demorou demais para carregar.",
  GAPI_INDISPONIVEL: "A biblioteca do Google não ficou disponível na página.",
  PICKER_FALHOU: "O seletor do Google não carregou.",
  PICKER_PRAZO: "O seletor do Google demorou demais para carregar.",
  GIS_INDISPONIVEL: "A autorização do Google não ficou disponível na página.",
  SESSAO_FALHOU: "Não foi possível preparar o seletor no Finance.",
  AUTORIZACAO_PRAZO: "A janela de autorização do Google ficou aberta tempo demais e foi ignorada.",
  POPUP_BLOQUEADO: "O navegador não deixou a janela de autorização do Google abrir. Nada foi alterado; clique no botão de novo para tentar outra vez.",
  JANELA_FECHADA: "A janela de autorização do Google foi fechada antes de concluir. Nada foi alterado.",
  AUTORIZACAO_RECUSADA: "O Google informou que a autorização do seletor foi recusada. Nada foi alterado.",
  AUTORIZACAO_FALHOU: "O Google não concluiu a autorização do seletor. Nada foi alterado.",
  PICKER_NAO_ABRIU: "O seletor do Google não chegou a abrir.",
  PICKER_ERRO: "O seletor do Google informou um erro e foi fechado. Nada foi registrado.",
  REGISTRO_FALHOU: "Não foi possível registrar a seleção no Finance. Confira a lista antes de tentar de novo.",
};

/** Mensagem para a tela: texto + código. Nunca inclui detalhe do erro original. */
export function mensagemDeErro(e: unknown): string {
  const code: PickerErrorCode = e instanceof PickerFlowError ? e.code : "PICKER_FALHOU";
  const diag = e instanceof PickerFlowError && DIAGNOSTICO_SEGURO.test(e.diagnostico) ? `; ${e.diagnostico}` : "";
  return `${MENSAGEM[code]} (código ${code}${diag})`;
}

// ---------------------------------------------------------------------------
// Carregamento de scripts
// ---------------------------------------------------------------------------

/** O mínimo do DOM que o carregador usa (permite dublê nos testes). */
export type ScriptElementLike = {
  src: string;
  async: boolean;
  dataset: Record<string, string | undefined>;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  remove(): void;
};
export type DocumentLike = {
  querySelector(sel: string): ScriptElementLike | null;
  createElement(tag: "script"): ScriptElementLike;
  head: { appendChild(el: ScriptElementLike): unknown };
};

type Timers = { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void };
const TIMERS: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

export function criarCarregadorDeScripts(doc: DocumentLike, opts: { prazoMs?: number; timers?: Timers } = {}) {
  const prazo = opts.prazoMs ?? 20_000;
  const timers = opts.timers ?? TIMERS;
  const emCurso = new Map<string, Promise<void>>();

  return function carregar(src: string, pronto?: () => boolean): Promise<void> {
    if (pronto?.()) return Promise.resolve();
    const pendente = emCurso.get(src);
    if (pendente) return pendente;
    const existente = doc.querySelector(`script[src="${src}"]`);
    if (existente && existente.dataset.b2cState === "loaded") return Promise.resolve();
    // Falhou antes, ou foi inserido por outro código e não sabemos o estado: recomeça.
    existente?.remove();

    const p = new Promise<void>((resolve, reject) => {
      const s = doc.createElement("script");
      s.src = src;
      s.async = true;
      s.dataset.b2cState = "loading";
      const falhar = (code: PickerErrorCode) => {
        timers.clear(t);
        s.onload = s.onerror = null;
        s.dataset.b2cState = "failed";
        s.remove();
        emCurso.delete(src);
        reject(new PickerFlowError(code));
      };
      const t = timers.set(() => falhar("SCRIPT_PRAZO"), prazo);
      s.onload = () => {
        timers.clear(t);
        s.dataset.b2cState = "loaded";
        emCurso.delete(src);
        resolve();
      };
      s.onerror = () => falhar("SCRIPT_FALHOU");
      doc.head.appendChild(s);
    });
    emCurso.set(src, p);
    return p;
  };
}

/** gapi.load("picker") com erro e prazo; confere que Picker e GIS ficaram disponíveis. */
export function carregarBibliotecaPicker(win: { gapi?: any; google?: any }, opts: { prazoMs?: number; timers?: Timers } = {}): Promise<void> {
  const timers = opts.timers ?? TIMERS;
  return new Promise<void>((resolve, reject) => {
    if (!win.gapi || typeof win.gapi.load !== "function") return reject(new PickerFlowError("GAPI_INDISPONIVEL"));
    let feito = false;
    const fim = (erro?: PickerErrorCode) => {
      if (feito) return;
      feito = true;
      timers.clear(t);
      if (erro) return reject(new PickerFlowError(erro));
      if (!win.google?.picker) return reject(new PickerFlowError("PICKER_FALHOU"));
      if (typeof win.google?.accounts?.oauth2?.initTokenClient !== "function") return reject(new PickerFlowError("GIS_INDISPONIVEL"));
      resolve();
    };
    const t = timers.set(() => fim("PICKER_PRAZO"), opts.prazoMs ?? 20_000);
    try {
      win.gapi.load("picker", { callback: () => fim(), onerror: () => fim("PICKER_FALHOU"), timeout: opts.prazoMs ?? 20_000, ontimeout: () => fim("PICKER_PRAZO") });
    } catch {
      fim("PICKER_FALHOU");
    }
  });
}

// ---------------------------------------------------------------------------
// Orquestração
// ---------------------------------------------------------------------------

export type SessaoPicker<C> = { ok: true; config: C; ticket: string } | { ok: false; error?: string };
export type ResultadoPicker = { action: "picked"; ids: string[] } | { action: "cancel" };
export type RegistroPicker = { ok: boolean; error?: string; accepted?: unknown[]; rejected?: { id: string; reason: string }[]; note?: string };

/** Como o botão encerra a instância do Picker; `diagnostico` só devolve rótulos fixos (nunca token/URL). */
export type ControlePicker = { descartar: () => void; diagnostico?: () => string };

export type DepsPicker<C> = {
  /** Opções atuais da tela (finalidade, cliente, ambiente) — lidas no clique. */
  chave: () => string;
  sessao: () => Promise<SessaoPicker<C>>;
  carregarBibliotecas: () => Promise<void>;
  /**
   * Abre a autorização do Google (GIS). É chamado de forma SÍNCRONA dentro do
   * clique: nenhum await antes dele, senão o Chrome bloqueia a janela.
   */
  pedirToken: (cfg: C, respostas: { aoToken: (r: TokenResponseLike) => void; aoErroJanela: (tipo: string | undefined) => void }) => void;
  /** Mostra o Picker; `aoTerminar`/`aoErro` uma vez; devolve como descartar a instância. */
  mostrarPicker: (cfg: C, token: string, eventos: { aoCarregar: () => void; aoTerminar: (r: ResultadoPicker) => void; aoErro: () => void }) => ControlePicker;
  registrar: (ticket: string, ids: string[]) => Promise<RegistroPicker>;
  timers?: Timers;
  agora?: () => number;
  prazoAutorizacaoMs?: number;
  prazoAberturaPickerMs?: number;
  /** Quanto tempo a preparação (sessão + tíquete) vale antes de ser refeita. */
  validadePreparoMs?: number;
};

export type DesfechoPicker = { tipo: "pronto" } | { tipo: "fim"; mensagem: string } | { tipo: "ignorado" };
export type EstadoPicker = "ocioso" | "preparando" | "pronto" | "abrindo";

export function resumoRegistro(r: RegistroPicker): string {
  const rec = (r.rejected ?? []).map((x) => `${x.id}: ${x.reason}`);
  return `${(r.accepted ?? []).length} item(ns) aceito(s).${rec.length ? ` Recusados: ${rec.join("; ")}.` : ""}${r.note ? ` ${r.note}` : ""}`;
}

/** Erro da janela do GIS (error_callback) → código. Tipos oficiais: popup_failed_to_open, popup_closed, unknown. */
export function codigoDaJanela(tipo: string | undefined): PickerErrorCode {
  if (tipo === "popup_failed_to_open") return "POPUP_BLOQUEADO";
  if (tipo === "popup_closed") return "JANELA_FECHADA";
  return "AUTORIZACAO_FALHOU";
}

const IGNORADO: DesfechoPicker = { tipo: "ignorado" };
const ABORTADO = Symbol("abortado");
const fim = (mensagem: string): DesfechoPicker => ({ tipo: "fim", mensagem });

type RespostaAutorizacao =
  | { tipo: "token"; r: TokenResponseLike }
  | { tipo: "janela"; erro: string | undefined }
  | { tipo: "prazo" }
  | { tipo: "gis" };
type Preparo<C> = { config: C; ticket: string; chave: string; em: number };

/**
 * Executor de UMA seleção por vez, em dois passos:
 *
 *  1. `acionar()` sem preparo válido → PREPARA (sessão/tíquete + bibliotecas)
 *     e devolve {tipo:"pronto"}: a tela pede um clique explícito em "Abrir o
 *     Google". Motivo (20/10/2026): `requestAccessToken` depois de awaits de
 *     servidor e scripts perde a ativação transitória do clique (~5 s no
 *     Chrome) e a janela é bloqueada (`popup_failed_to_open`);
 *  2. `acionar()` com preparo válido para as MESMAS opções → pede o token
 *     SINCRONAMENTE, mostra o Picker, registra. O preparo é consumido (um
 *     tíquete por tentativa) e vence em `validadePreparoMs`.
 *
 * Em TODO desfecho (escolheu, cancelou, erro, prazo, `cancelar()`): timers
 * limpos, instância do Picker descartada (`dispose`: a biblioteca só a
 * esconde ao cancelar/escolher) e token esquecido. `cancelar()` (saída da
 * página) invalida a tentativa: respostas tardias não guardam token, não
 * abrem Picker e não registram seleção.
 */
export function criarExecutorPicker<C>(holder: PickerTokenHolder, deps: DepsPicker<C>) {
  const timers = deps.timers ?? TIMERS;
  const agora = deps.agora ?? Date.now;
  let geracao = 0;
  let fase: "ocioso" | "preparando" | "abrindo" = "ocioso";
  let preparo: Preparo<C> | null = null;
  const timersAtivos = new Set<unknown>();
  let pickerAtual: ControlePicker | null = null;
  let abortar: (() => void) | null = null;

  function armar(fn: () => void, ms: number) {
    const h = timers.set(() => {
      timersAtivos.delete(h);
      fn();
    }, ms);
    timersAtivos.add(h);
    return h;
  }
  function desarmar(h: unknown) {
    timers.clear(h);
    timersAtivos.delete(h);
  }
  function descartarPicker() {
    const p = pickerAtual;
    pickerAtual = null;
    try {
      p?.descartar();
    } catch {
      // instância já destruída pela biblioteca: nada a fazer
    }
  }
  function encerrarRecursos() {
    for (const h of timersAtivos) timers.clear(h);
    timersAtivos.clear();
    descartarPicker();
    discardPickerToken(holder);
    abortar = null;
  }

  function estado(): EstadoPicker {
    if (fase !== "ocioso") return fase;
    return preparo ? "pronto" : "ocioso";
  }

  /** Chamado direto no onClick. Nunca faz await antes de pedir o token. */
  function acionar(): Promise<DesfechoPicker> {
    if (fase !== "ocioso") return Promise.resolve(IGNORADO);
    const chave = deps.chave();
    const p = preparo;
    preparo = null;
    if (p && p.chave === chave && agora() - p.em < (deps.validadePreparoMs ?? 120_000)) return abrirComPreparo(p);
    return preparar(chave);
  }

  async function preparar(chave: string): Promise<DesfechoPicker> {
    const g = ++geracao;
    fase = "preparando";
    try {
      let s: SessaoPicker<C>;
      try {
        s = await deps.sessao();
      } catch {
        throw new PickerFlowError("SESSAO_FALHOU");
      }
      if (g !== geracao) return IGNORADO;
      if (!s.ok) return fim(s.error ?? "Seletor indisponível.");
      await deps.carregarBibliotecas();
      if (g !== geracao) return IGNORADO;
      if (deps.chave() !== chave) return fim("As opções mudaram durante a preparação. Clique de novo.");
      preparo = { config: s.config, ticket: s.ticket, chave, em: agora() };
      return { tipo: "pronto" };
    } catch (e) {
      return g === geracao ? fim(mensagemDeErro(e)) : IGNORADO;
    } finally {
      if (g === geracao) fase = "ocioso";
    }
  }

  function abrirComPreparo(p: Preparo<C>): Promise<DesfechoPicker> {
    const g = ++geracao;
    fase = "abrindo";
    discardPickerToken(holder);
    const abortado = new Promise<typeof ABORTADO>((r) => (abortar = () => r(ABORTADO)));

    // Autorização: só a PRIMEIRA resposta desta tentativa vale.
    let responder!: (r: RespostaAutorizacao) => void;
    const autorizacao = new Promise<RespostaAutorizacao>((resolve) => {
      let feito = false;
      const t = armar(() => responder({ tipo: "prazo" }), deps.prazoAutorizacaoMs ?? 300_000);
      responder = (r) => {
        if (feito || g !== geracao) return; // tardia ou de tentativa cancelada: token não é guardado
        feito = true;
        desarmar(t);
        resolve(r);
      };
    });
    try {
      deps.pedirToken(p.config, {
        aoToken: (r) => responder({ tipo: "token", r }),
        aoErroJanela: (tipo) => responder({ tipo: "janela", erro: tipo }),
      });
    } catch {
      responder({ tipo: "gis" });
    }
    return continuar(g, p, autorizacao, abortado);
  }

  async function continuar(g: number, p: Preparo<C>, autorizacao: Promise<RespostaAutorizacao>, abortado: Promise<typeof ABORTADO>): Promise<DesfechoPicker> {
    try {
      const resp = await Promise.race([autorizacao, abortado]);
      if (resp === ABORTADO || g !== geracao) return IGNORADO;
      if (resp.tipo === "prazo") throw new PickerFlowError("AUTORIZACAO_PRAZO");
      if (resp.tipo === "gis") throw new PickerFlowError("GIS_INDISPONIVEL");
      if (resp.tipo === "janela") throw new PickerFlowError(codigoDaJanela(resp.erro));
      const erroOAuth = resp.r?.error;
      if (erroOAuth) throw new PickerFlowError(erroOAuth === "access_denied" ? "AUTORIZACAO_RECUSADA" : "AUTORIZACAO_FALHOU");
      const aceito = acceptPickerToken(holder, resp.r);
      if (!aceito.ok) return fim(aceito.message);

      let diagnostico = "";
      const resultado = await Promise.race([
        new Promise<ResultadoPicker | "NAO_ABRIU" | "ERRO">((resolve) => {
          let feito = false;
          let carregou = false;
          const terminar = (r: ResultadoPicker | "NAO_ABRIU" | "ERRO") => {
            if (feito || g !== geracao) return;
            feito = true;
            desarmar(t);
            resolve(r);
          };
          const t = armar(() => {
            if (carregou) return;
            try {
              diagnostico = pickerAtual?.diagnostico?.() ?? "";
            } catch {
              diagnostico = "";
            }
            terminar("NAO_ABRIU");
          }, deps.prazoAberturaPickerMs ?? 30_000);
          try {
            pickerAtual = deps.mostrarPicker(p.config, holder.current!, {
              aoCarregar: () => {
                if (g !== geracao) return;
                carregou = true;
                desarmar(t);
              },
              aoTerminar: terminar,
              aoErro: () => terminar("ERRO"),
            });
          } catch {
            terminar("NAO_ABRIU");
          }
        }),
        abortado,
      ]);
      // Já saímos do callback do Picker (estamos numa continuação de promise):
      // a biblioteca terminou o próprio setVisible(false); agora é seguro descartar.
      descartarPicker();
      discardPickerToken(holder); // o servidor revalida com a conexão dele
      if (resultado === ABORTADO || g !== geracao) return IGNORADO;
      if (resultado === "NAO_ABRIU") throw new PickerFlowError("PICKER_NAO_ABRIU", diagnostico);
      if (resultado === "ERRO") throw new PickerFlowError("PICKER_ERRO");
      if (resultado.action === "cancel") return fim("Seleção cancelada.");
      if (resultado.ids.length === 0) return fim("Nada foi selecionado.");
      let r: RegistroPicker;
      try {
        r = await deps.registrar(p.ticket, resultado.ids);
      } catch {
        throw new PickerFlowError("REGISTRO_FALHOU");
      }
      if (g !== geracao) return IGNORADO;
      return fim(r.ok ? resumoRegistro(r) : r.error ?? "Falha ao registrar a seleção.");
    } catch (e) {
      return g === geracao ? fim(mensagemDeErro(e)) : IGNORADO;
    } finally {
      if (g === geracao) {
        encerrarRecursos();
        fase = "ocioso";
      }
    }
  }

  /** Saída da página / desmontagem: invalida a tentativa e limpa tudo. */
  function cancelar() {
    geracao++;
    const a = abortar;
    encerrarRecursos();
    a?.();
    preparo = null;
    fase = "ocioso";
  }

  return { acionar, cancelar, estado, emCurso: () => fase !== "ocioso" };
}
