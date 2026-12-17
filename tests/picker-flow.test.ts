import { describe, expect, it, vi } from "vitest";
import { driveLigadoExplicitamente } from "./support/drive-policy";
import { newPickerTokenHolder, PICKER_TOKEN_SCOPE } from "@/lib/google/picker-token";
import {
  carregarBibliotecaPicker,
  codigoDaJanela,
  criarCarregadorDeScripts,
  criarExecutorPicker,
  mensagemDeErro,
  PickerFlowError,
  type DepsPicker,
  type DesfechoPicker,
  type DocumentLike,
  type ResultadoPicker,
  type ScriptElementLike,
} from "@/lib/google/picker-flow";

/**
 * REGRESSÃO — seletor do Google (20/10/2026). Sem navegador: DOM e relógio
 * falsos. Cobre o carregador (script já em carregamento, falha anterior,
 * prazo), a disponibilidade de gapi/Picker/GIS e o fluxo inteiro em dois
 * cliques (preparo → "Abrir o Google"), com a sequência real do ensaio:
 * primeira abertura com bibliotecas frias, abrir → cancelar → reabrir →
 * escolher, saída da página no meio, e um código distinto para cada desfecho
 * — sempre com token descartado, instância do Picker descartada, timers
 * limpos e sem token/tíquete em mensagem.
 */

const TOKEN = "ya29.TOKEN-SINTETICO-NAO-PODE-VAZAR";
const TICKET = "tik.SINTETICO.NAO-PODE-VAZAR";

function relogio() {
  let agora = 0;
  const fila: { em: number; fn: () => void; id: number }[] = [];
  let seq = 0;
  return {
    set: (fn: () => void, ms: number) => {
      const id = ++seq;
      fila.push({ em: agora + ms, fn, id });
      return id;
    },
    clear: (h: unknown) => {
      const i = fila.findIndex((x) => x.id === h);
      if (i >= 0) fila.splice(i, 1);
    },
    pendentes: () => fila.length,
    avancar(ms: number) {
      agora += ms;
      for (const t of [...fila].sort((a, b) => a.em - b.em)) {
        if (t.em <= agora && fila.includes(t)) {
          fila.splice(fila.indexOf(t), 1);
          t.fn();
        }
      }
    },
  };
}

function domFalso() {
  const elementos: ScriptElementLike[] = [];
  const doc: DocumentLike & { elementos: ScriptElementLike[] } = {
    elementos,
    querySelector: (sel) => elementos.find((e) => sel === `script[src="${e.src}"]`) ?? null,
    createElement: () => {
      const el: ScriptElementLike = {
        src: "",
        async: false,
        dataset: {},
        onload: null,
        onerror: null,
        remove: () => {
          const i = elementos.indexOf(el);
          if (i >= 0) elementos.splice(i, 1);
        },
      };
      return el;
    },
    head: { appendChild: (el) => elementos.push(el) },
  };
  return doc;
}
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("carregador de scripts", () => {
  it("carregamento em andamento é AGUARDADO por quem chega depois (antes: resolvia na hora)", async () => {
    const doc = domFalso();
    const carregar = criarCarregadorDeScripts(doc, { timers: relogio() });
    let a = false, b = false;
    void carregar("https://x/s.js").then(() => (a = true));
    void carregar("https://x/s.js").then(() => (b = true));
    await tick();
    expect(doc.elementos).toHaveLength(1);
    expect([a, b]).toEqual([false, false]);
    doc.elementos[0].onload!();
    await tick();
    expect([a, b]).toEqual([true, true]);
    await expect(carregar("https://x/s.js")).resolves.toBeUndefined(); // já carregado: não insere de novo
    expect(doc.elementos).toHaveLength(1);
  });

  it("falha anterior não fica presa: o script é removido e a próxima tentativa recomeça", async () => {
    const doc = domFalso();
    const carregar = criarCarregadorDeScripts(doc, { timers: relogio() });
    const p = carregar("https://x/s.js");
    doc.elementos[0].onerror!();
    await expect(p).rejects.toMatchObject({ code: "SCRIPT_FALHOU" });
    expect(doc.elementos).toHaveLength(0);
    const p2 = carregar("https://x/s.js");
    expect(doc.elementos).toHaveLength(1);
    doc.elementos[0].onload!();
    await expect(p2).resolves.toBeUndefined();
  });

  it("<script> de origem desconhecida (sem estado) é substituído; prazo vira SCRIPT_PRAZO", async () => {
    const doc = domFalso();
    const t = relogio();
    const antigo = doc.createElement("script");
    antigo.src = "https://x/s.js";
    doc.head.appendChild(antigo);
    const carregar = criarCarregadorDeScripts(doc, { timers: t, prazoMs: 1000 });
    const p = carregar("https://x/s.js");
    expect(doc.elementos).toHaveLength(1);
    expect(doc.elementos[0]).not.toBe(antigo);
    t.avancar(1000);
    await expect(p).rejects.toMatchObject({ code: "SCRIPT_PRAZO" });
  });

  it("biblioteca já disponível (pronto) não recarrega", async () => {
    const doc = domFalso();
    await criarCarregadorDeScripts(doc)("https://x/s.js", () => true);
    expect(doc.elementos).toHaveLength(0);
  });
});

describe("gapi / Picker / GIS", () => {
  const google = { picker: {}, accounts: { oauth2: { initTokenClient: () => ({}) } } };
  it("indisponibilidades viram códigos, nunca TypeError", async () => {
    await expect(carregarBibliotecaPicker({})).rejects.toMatchObject({ code: "GAPI_INDISPONIVEL" });
    await expect(carregarBibliotecaPicker({ gapi: { load: (_: string, o: any) => o.onerror() }, google })).rejects.toMatchObject({ code: "PICKER_FALHOU" });
    await expect(carregarBibliotecaPicker({ gapi: { load: (_: string, o: any) => o.callback() }, google: { accounts: google.accounts } })).rejects.toMatchObject({ code: "PICKER_FALHOU" });
    await expect(carregarBibliotecaPicker({ gapi: { load: (_: string, o: any) => o.callback() }, google: { picker: {} } })).rejects.toMatchObject({ code: "GIS_INDISPONIVEL" });
    await expect(carregarBibliotecaPicker({ gapi: { load: () => { throw new Error("x"); } }, google })).rejects.toMatchObject({ code: "PICKER_FALHOU" });
    const t = relogio();
    const p = carregarBibliotecaPicker({ gapi: { load: () => undefined }, google }, { timers: t, prazoMs: 500 });
    t.avancar(500);
    await expect(p).rejects.toMatchObject({ code: "PICKER_PRAZO" });
    await expect(carregarBibliotecaPicker({ gapi: { load: (_: string, o: any) => o.callback() }, google })).resolves.toBeUndefined();
  });
});

type Cfg = { id: string };
type Eventos = Parameters<DepsPicker<Cfg>["mostrarPicker"]>[2];
type Respostas = Parameters<DepsPicker<Cfg>["pedirToken"]>[1];
const TOKEN_OK = { access_token: TOKEN, scope: PICKER_TOKEN_SCOPE };

/**
 * Google falso com o comportamento OBSERVADO (20/10/2026):
 *  · GIS: a janela só abre se o pedido acontecer dentro do clique (ativação
 *    transitória). Fora dele → error_callback "popup_failed_to_open", como o
 *    Chrome fez na primeira abertura real. Aqui o modelo é estrito: qualquer
 *    await antes do pedido já conta como fora do clique;
 *  · Picker: ao cancelar/escolher, a biblioteca chama o callback e SÓ DEPOIS
 *    faz setVisible(false) na instância, que continua viva até dispose().
 */
function googleFalso() {
  let dentroDoClique = false;
  const pedidos: { cfg: Cfg; r: Respostas }[] = [];
  const instancias: { token: string; ev: Eventos; descartada: boolean; visivel: boolean; vivasAoCriar: number }[] = [];
  return {
    pedidos,
    instancias,
    vivas: () => instancias.filter((i) => !i.descartada).length,
    clicar<T>(fn: () => T): T {
      dentroDoClique = true;
      try {
        return fn();
      } finally {
        dentroDoClique = false;
      }
    },
    pedirToken: (cfg: Cfg, r: Respostas) => {
      if (!dentroDoClique) return void queueMicrotask(() => r.aoErroJanela("popup_failed_to_open"));
      pedidos.push({ cfg, r });
    },
    mostrarPicker: (_cfg: Cfg, token: string, ev: Eventos) => {
      const inst = { token, ev, descartada: false, visivel: true, vivasAoCriar: instancias.filter((i) => !i.descartada).length };
      instancias.push(inst);
      return {
        descartar: () => {
          inst.descartada = true;
          inst.visivel = false;
        },
        diagnostico: () => `dialogos=${instancias.filter((i) => !i.descartada).length};conteudo=oculto`,
      };
    },
    /** Ações que o Google faria na instância n. */
    carregar: (n: number) => instancias[n].ev.aoCarregar(),
    terminar(n: number, r: ResultadoPicker) {
      const inst = instancias[n];
      inst.ev.aoTerminar(r);
      if (inst.descartada) throw new Error("setVisible(false) numa instância já descartada");
      inst.visivel = false;
    },
    erro: (n: number) => instancias[n].ev.aoErro(),
  };
}

function cenario(over: Partial<DepsPicker<Cfg>> = {}) {
  const holder = newPickerTokenHolder();
  const timers = relogio();
  const g = googleFalso();
  let agora = 0;
  let nSessao = 0;
  const opcoes = { chave: "root|homolog" };
  const chamadas = { registrar: [] as [string, string[]][], sessao: 0 };
  const deps: DepsPicker<Cfg> = {
    chave: () => opcoes.chave,
    sessao: async () => {
      chamadas.sessao++;
      return { ok: true, config: { id: opcoes.chave }, ticket: `${TICKET}#${++nSessao}` };
    },
    carregarBibliotecas: async () => undefined,
    pedirToken: g.pedirToken,
    mostrarPicker: g.mostrarPicker,
    registrar: async (ticket, ids) => {
      chamadas.registrar.push([ticket, ids]);
      return { ok: true, accepted: ids, rejected: [] };
    },
    timers,
    agora: () => agora,
    ...over,
  };
  const ex = criarExecutorPicker(holder, deps);
  return {
    holder, timers, g, chamadas, opcoes, ex,
    passar: (ms: number) => { agora += ms; timers.avancar(ms); },
    clicar: () => g.clicar(() => ex.acionar()),
    /** Preparo + clique em "Abrir o Google"; devolve a promessa da abertura (embrulhada, para não ser aguardada junto). */
    async abrir(): Promise<{ p: Promise<DesfechoPicker> }> {
      expect(await this.clicar()).toEqual({ tipo: "pronto" });
      return { p: this.clicar() };
    },
  };
}
const flush = async () => { for (let i = 0; i < 10; i++) await tick(); };
const semSegredos = (m: unknown) => {
  const t = JSON.stringify(m);
  expect(t).not.toContain(TOKEN);
  expect(t).not.toContain(TICKET);
};
const mensagem = (d: DesfechoPicker) => (d.tipo === "fim" ? d.mensagem : d.tipo);

describe("primeira abertura (bibliotecas frias) e ativação do clique", () => {
  it("REGRESSÃO: pedir o token depois de awaits (sessão/scripts) é bloqueado pelo navegador — e vira POPUP_BLOQUEADO, não 'cancelada ou negada'", async () => {
    // Reproduz o fluxo publicado em 8d11942: sessão e scripts aguardados ANTES do pedido.
    const g = googleFalso();
    let resposta = "";
    await g.clicar(async () => {
      await Promise.resolve(); // pickerSessionAction
      await Promise.resolve(); // carregar scripts / gapi.load
      g.pedirToken({ id: "x" }, { aoToken: () => undefined, aoErroJanela: (t) => (resposta = t ?? "") });
    });
    await flush();
    expect(resposta).toBe("popup_failed_to_open");
    expect(mensagemDeErro(new PickerFlowError(codigoDaJanela(resposta)))).toMatch(/não deixou a janela.*POPUP_BLOQUEADO/);
  });

  it("primeiro clique só PREPARA (nada de janela); o clique em 'Abrir o Google' pede o token na hora, dentro do clique", async () => {
    const c = cenario({ carregarBibliotecas: () => new Promise((r) => setTimeout(r, 5)) }); // scripts frios
    const preparo = c.clicar();
    expect(c.ex.estado()).toBe("preparando");
    expect(c.g.pedidos).toHaveLength(0);
    expect(await preparo).toEqual({ tipo: "pronto" });
    expect(c.ex.estado()).toBe("pronto");
    expect(c.g.pedidos).toHaveLength(0);

    const abertura = c.clicar();
    expect(c.g.pedidos).toHaveLength(1); // síncrono: antes de qualquer await
    expect(c.ex.estado()).toBe("abrindo");
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    expect(c.g.instancias).toHaveLength(1);
    expect(c.g.instancias[0].token).toBe(TOKEN);
    c.g.carregar(0);
    c.g.terminar(0, { action: "picked", ids: ["pasta-homolog-1"] });
    const d = await abertura;
    expect(mensagem(d)).toBe("1 item(ns) aceito(s).");
    expect(c.chamadas.registrar).toEqual([[`${TICKET}#1`, ["pasta-homolog-1"]]]);
    expect(c.holder.current).toBeNull();
    expect(c.g.vivas()).toBe(0);
    expect(c.timers.pendentes()).toBe(0);
    expect(c.ex.estado()).toBe("ocioso");
    semSegredos(d);
  });

  it("opções mudaram depois do preparo, ou preparo velho: prepara de novo em vez de abrir com o tíquete antigo", async () => {
    const c = cenario({ validadePreparoMs: 120_000 });
    expect(await c.clicar()).toEqual({ tipo: "pronto" });
    c.opcoes.chave = "root|outro-ambiente";
    expect(await c.clicar()).toEqual({ tipo: "pronto" });
    expect(c.g.pedidos).toHaveLength(0);
    expect(c.chamadas.sessao).toBe(2);
    c.passar(120_000);
    expect(await c.clicar()).toEqual({ tipo: "pronto" });
    expect(c.chamadas.sessao).toBe(3);
    const p = c.clicar();
    expect(c.g.pedidos[0].cfg).toEqual({ id: "root|outro-ambiente" });
    c.g.pedidos[0].r.aoErroJanela("popup_closed");
    await p;
  });
});

describe("abrir → cancelar → reabrir → escolher", () => {
  it("cada instância é descartada após o desfecho; a reabertura parte de zero instâncias vivas e registra com tíquete novo", async () => {
    const c = cenario();
    // 1ª abertura: carregou, pessoa cancelou
    const { p: p1 } = await c.abrir();
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    c.g.carregar(0);
    c.g.terminar(0, { action: "cancel" }); // callback e DEPOIS setVisible(false), como a biblioteca
    expect(mensagem(await p1)).toBe("Seleção cancelada.");
    expect(c.g.instancias[0].descartada).toBe(true); // antes: ficava viva e escondida
    expect(c.holder.current).toBeNull();
    expect(c.chamadas.registrar).toEqual([]);
    expect(c.ex.estado()).toBe("ocioso"); // preparo consumido: novo tíquete na próxima

    // reabertura
    const { p: p2 } = await c.abrir();
    c.g.pedidos[1].r.aoToken(TOKEN_OK);
    await flush();
    expect(c.g.instancias).toHaveLength(2);
    expect(c.g.instancias[1].vivasAoCriar).toBe(0);
    c.g.carregar(1);
    c.g.terminar(1, { action: "picked", ids: ["1dmMwQJb0z7lGEpLyxeFZJBf5uv_zRZrZ"] });
    expect(mensagem(await p2)).toBe("1 item(ns) aceito(s).");
    expect(c.chamadas.registrar).toEqual([[`${TICKET}#2`, ["1dmMwQJb0z7lGEpLyxeFZJBf5uv_zRZrZ"]]]);
    expect(c.g.vivas()).toBe(0);
    expect(c.timers.pendentes()).toBe(0);
  });

  it("Picker que não chega a carregar: descartado no prazo, mensagem com diagnóstico seguro; a próxima abertura funciona", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    c.passar(30_000);
    const m = mensagem(await p);
    expect(m).toMatch(/não chegou a abrir\. \(código PICKER_NAO_ABRIU; dialogos=1;conteudo=oculto\)/);
    expect(c.g.vivas()).toBe(0);
    expect(c.holder.current).toBeNull();
    const { p: p2 } = await c.abrir();
    c.g.pedidos[1].r.aoToken(TOKEN_OK);
    await flush();
    expect(c.g.instancias[1].vivasAoCriar).toBe(0);
    c.g.carregar(1);
    c.g.terminar(1, { action: "cancel" });
    expect(mensagem(await p2)).toBe("Seleção cancelada.");
  });

  it("diagnóstico fora do formato seguro é omitido da mensagem", () => {
    expect(mensagemDeErro(new PickerFlowError("PICKER_NAO_ABRIU", `token=${TOKEN}`))).toBe("O seletor do Google não chegou a abrir. (código PICKER_NAO_ABRIU)");
  });

  it("ERROR do Picker encerra com código próprio e descarta a instância", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    c.g.carregar(0);
    c.g.erro(0);
    expect(mensagem(await p)).toMatch(/PICKER_ERRO/);
    expect(c.g.vivas()).toBe(0);
  });
});

describe("mensagens distintas para cada desfecho da autorização", () => {
  it.each([
    [{ janela: "popup_failed_to_open" }, "POPUP_BLOQUEADO"],
    [{ janela: "popup_closed" }, "JANELA_FECHADA"],
    [{ janela: "unknown" }, "AUTORIZACAO_FALHOU"],
    [{ token: { error: "access_denied" } }, "AUTORIZACAO_RECUSADA"],
    [{ token: { error: "invalid_scope" } }, "AUTORIZACAO_FALHOU"],
  ] as const)("%o → %s", async (resp, codigo) => {
    const c = cenario();
    const { p } = await c.abrir();
    const r = c.g.pedidos[0].r;
    if ("janela" in resp) r.aoErroJanela(resp.janela);
    else r.aoToken(resp.token);
    const m = mensagem(await p);
    expect(m).toContain(`código ${codigo}`);
    expect(m).not.toMatch(/cancelada ou negada/);
    expect(c.g.instancias).toHaveLength(0);
    expect(c.holder.current).toBeNull();
  });

  it("os textos são diferentes entre si", () => {
    const codigos = ["POPUP_BLOQUEADO", "JANELA_FECHADA", "AUTORIZACAO_RECUSADA", "AUTORIZACAO_FALHOU", "PICKER_NAO_ABRIU", "PICKER_ERRO"] as const;
    expect(new Set(codigos.map((k) => mensagemDeErro(new PickerFlowError(k)).split(" (código")[0])).size).toBe(codigos.length);
  });
});

describe("saída da página cancela a tentativa", () => {
  it("durante a autorização: token tardio não é guardado, Picker não abre, timers limpos", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.ex.cancelar();
    expect(await p).toEqual({ tipo: "ignorado" });
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    expect(c.holder.current).toBeNull();
    expect(c.g.instancias).toHaveLength(0);
    expect(c.timers.pendentes()).toBe(0);
    expect(c.ex.estado()).toBe("ocioso");
  });

  it("com o Picker aberto: instância descartada, escolha tardia não registra", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    c.g.carregar(0);
    c.ex.cancelar();
    expect(c.g.instancias[0].descartada).toBe(true);
    expect(c.holder.current).toBeNull();
    c.g.instancias[0].ev.aoTerminar({ action: "picked", ids: ["x"] });
    expect(await p).toEqual({ tipo: "ignorado" });
    await flush();
    expect(c.chamadas.registrar).toEqual([]);
    expect(c.timers.pendentes()).toBe(0);
  });

  it("durante o preparo: sessão que chega depois não deixa o botão 'pronto'", async () => {
    let liberar!: () => void;
    const c = cenario({ sessao: () => new Promise((r) => (liberar = () => r({ ok: true, config: { id: "c" }, ticket: TICKET }))) });
    const p = c.clicar();
    c.ex.cancelar();
    liberar();
    expect(await p).toEqual({ tipo: "ignorado" });
    expect(c.ex.estado()).toBe("ocioso");
  });
});

describe("demais desfechos", () => {
  it("reentrada durante preparo ou abertura é ignorada", async () => {
    const c = cenario();
    const p = c.clicar();
    expect(await c.clicar()).toEqual({ tipo: "ignorado" });
    await p;
    const a = c.clicar();
    expect(await c.clicar()).toEqual({ tipo: "ignorado" });
    expect(c.g.pedidos).toHaveLength(1);
    c.g.pedidos[0].r.aoErroJanela("popup_closed");
    await a;
  });

  it("janela esquecida aberta vence o prazo; resposta tardia é ignorada e o token não é guardado", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.passar(300_000);
    expect(mensagem(await p)).toMatch(/AUTORIZACAO_PRAZO/);
    c.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    expect(c.holder.current).toBeNull();
    expect(c.g.instancias).toHaveLength(0);
  });

  it("rejeições das server actions liberam o botão com mensagem e código, sem segredos", async () => {
    const s = cenario({ sessao: async () => { throw new Error(`falhou ${TICKET}`); } });
    const m1 = await s.clicar();
    expect(mensagem(m1)).toMatch(/SESSAO_FALHOU/);
    semSegredos(m1);
    expect(s.ex.estado()).toBe("ocioso");
    const r = cenario({ registrar: async () => { throw new Error(`falhou ${TOKEN}`); } });
    const { p } = await r.abrir();
    r.g.pedidos[0].r.aoToken(TOKEN_OK);
    await flush();
    r.g.carregar(0);
    r.g.terminar(0, { action: "picked", ids: ["a"] });
    const m2 = await p;
    expect(mensagem(m2)).toMatch(/REGISTRO_FALHOU/);
    semSegredos(m2);
    expect(r.holder.current).toBeNull();
    const neg = cenario({ sessao: async () => ({ ok: false, error: "Seletor do Google indisponível: falta GOOGLE_PICKER_API_KEY." }) });
    expect(mensagem(await neg.clicar())).toMatch(/falta GOOGLE_PICKER_API_KEY/);
  });

  it("falha ao carregar bibliotecas ou GIS quebrado: mensagem com código, sem ficar ocupado", async () => {
    const c = cenario({ carregarBibliotecas: async () => { throw new PickerFlowError("SCRIPT_FALHOU"); } });
    expect(mensagem(await c.clicar())).toMatch(/Falha ao carregar o Google.*SCRIPT_FALHOU/);
    expect(c.ex.estado()).toBe("ocioso");
    const g = cenario({ pedirToken: () => { throw new TypeError("google is undefined"); } });
    expect(mensagem(await (await g.abrir()).p)).toMatch(/GIS_INDISPONIVEL/);
    expect(g.timers.pendentes()).toBe(0);
  });

  it("permissão além de drive.file interrompe sem guardar o token nem abrir o Picker", async () => {
    const c = cenario();
    const { p } = await c.abrir();
    c.g.pedidos[0].r.aoToken({ access_token: TOKEN, scope: `${PICKER_TOKEN_SCOPE} https://www.googleapis.com/auth/drive` });
    const d = await p;
    expect(mensagem(d)).toMatch(/além de drive.file/);
    expect(c.g.instancias).toHaveLength(0);
    expect(c.holder.current).toBeNull();
    semSegredos(d);
  });
});

describe("pasta raiz na homologação [Drive LIGADO explicitamente]", () => {
  // Com o Drive desligado a recusa vem antes (contratos-drive-desligado-acoes-manuais); aqui, a regra de staging.
  driveLigadoExplicitamente();
  it("raiz de PRODUÇÃO é recusada em staging antes de qualquer acesso ao Google ou ao banco", async () => {
    const { HOMOLOG_ENV } = await import("./support/homolog-env");
    const antes = { ...process.env };
    Object.assign(process.env, HOMOLOG_ENV);
    try {
      const { configureDriveRoot } = await import("@/lib/contract-integrations/drive");
      const r = await configureDriveRoot("qualquer-pasta", "PRODUCTION", { userId: "u", email: "e@x" } as never);
      expect(r).toMatchObject({ ok: false });
      expect((r as { error: string }).error).toMatch(/HOMOLOGAÇÃO/);
    } finally {
      for (const k of Object.keys(HOMOLOG_ENV)) {
        if (antes[k] === undefined) delete process.env[k];
        else process.env[k] = antes[k];
      }
    }
  });

  it("o formulário da raiz começa vazio (sem a pasta do acervo real) e esconde produção em staging", async () => {
    const { readFileSync } = await import("fs");
    const painel = readFileSync("src/app/configuracoes/integracoes/google/google-panel.tsx", "utf8");
    expect(painel).not.toContain("19IXEfEbQWkVsTUsaGMuDSXi_Sta3KoNc");
    expect(painel).toContain('useState(root?.folderId ?? "")');
    expect(painel).toMatch(/\{!soHomologacao && <option value="PRODUCTION">/);
  });
});

vi.setConfig({ testTimeout: 120_000 }); // disco externo lento na primeira importação
