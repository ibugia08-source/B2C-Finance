import { describe, expect, it } from "vitest";
import { criarGravadorDeTexto, cronometroDoChat, PERSISTENCIA_STREAM } from "@/lib/contract-chat/service";

/**
 * Chat — medição por etapa e gravação COALESCIDA do streaming (21/10/2026).
 *
 * Ensaio real (versão anterior): 163 tokens, 159 deltas, 159 gravações
 * AGUARDADAS somando 153,9 s num envioAteFim de 156,2 s — cada fragmento
 * esperava um UPDATE (~1 s na homologação) antes do próximo.
 * Aqui: relógio e agendador falsos; "banco" que leva 450 ms por gravação.
 */

function relogioFalso() {
  let agora = 0;
  let seq = 0;
  const fila: { em: number; fn: () => void; id: number }[] = [];
  return {
    agora: () => agora,
    agendar: (fn: () => void, ms: number) => {
      const id = ++seq;
      fila.push({ em: agora + ms, fn, id });
      return id;
    },
    cancelar: (h: unknown) => {
      const i = fila.findIndex((x) => x.id === h);
      if (i >= 0) fila.splice(i, 1);
    },
    pendentes: () => fila.length,
    /** Avança o tempo executando timers e deixando promessas resolverem. */
    async avancar(ms: number) {
      const alvo = agora + ms;
      for (;;) {
        fila.sort((a, b) => a.em - b.em);
        const prox = fila[0];
        if (!prox || prox.em > alvo) break;
        fila.shift();
        agora = prox.em;
        prox.fn();
        for (let i = 0; i < 5; i++) await Promise.resolve();
      }
      agora = alvo;
      for (let i = 0; i < 5; i++) await Promise.resolve();
    },
  };
}

/** "Banco" lento: cada gravação termina 450 ms depois (pelo relógio falso). */
function bancoLento(r: ReturnType<typeof relogioFalso>, opts: { falharEm?: number[] } = {}) {
  const gravacoes: string[] = [];
  let n = 0;
  return {
    gravacoes,
    gravar: (texto: string) =>
      new Promise<void>((ok, erro) => {
        const minha = ++n;
        r.agendar(() => {
          if (opts.falharEm?.includes(minha)) return erro(new Error("banco"));
          gravacoes.push(texto);
          ok();
        }, 450);
      }),
  };
}

describe("gravador coalescido do streaming", () => {
  it("muitos deltas (banco lento): emissão nunca espera, gravações limitadas, snapshots em ordem e prefixos do texto final", async () => {
    const r = relogioFalso();
    const db = bancoLento(r);
    const g = criarGravadorDeTexto({ gravar: db.gravar, agora: r.agora, agendar: r.agendar, cancelar: r.cancelar });
    let final = "";
    // 600 deltas a cada 20 ms (12 s de geração).
    for (let i = 0; i < 600; i++) {
      const t = `t${i} `;
      final += t;
      const antes = r.agora();
      g.acrescentar(t); // síncrono: não há await aqui
      expect(r.agora()).toBe(antes);
      await r.avancar(20);
    }
    const fim = g.encerrar(); // espera a gravação em voo (que termina no relógio falso)
    await r.avancar(1_000);
    await fim;
    expect(r.pendentes()).toBe(0); // nada agendado depois do encerramento
    // ≤ 1 gravação por intervalo (+1 de borda), em vez de 600.
    expect(db.gravacoes.length).toBeLessThanOrEqual(Math.ceil(12_000 / PERSISTENCIA_STREAM.intervaloMs) + 1);
    expect(db.gravacoes.length).toBeGreaterThan(3);
    for (let i = 0; i < db.gravacoes.length; i++) {
      expect(final.startsWith(db.gravacoes[i])).toBe(true); // prefixo do final
      if (i > 0) expect(db.gravacoes[i].length).toBeGreaterThan(db.gravacoes[i - 1].length); // nunca regride
    }
  });

  it("encerrar espera a gravação em voo e cancela a agendada: nenhuma gravação tardia depois do registro final", async () => {
    const r = relogioFalso();
    const db = bancoLento(r);
    const g = criarGravadorDeTexto({ gravar: db.gravar, agora: r.agora, agendar: r.agendar, cancelar: r.cancelar });
    g.acrescentar("abc ");
    await r.avancar(1); // primeira gravação sai (em voo por 450 ms)
    g.acrescentar("def ");
    let encerrou = false;
    const fim = g.encerrar().then(() => (encerrou = true));
    await r.avancar(100);
    expect(encerrou).toBe(false); // ainda em voo
    await r.avancar(400);
    await fim;
    expect(db.gravacoes).toEqual(["abc "]); // "def " fica para o registro FINAL (texto inteiro), não para uma gravação tardia
    await r.avancar(10_000);
    expect(db.gravacoes).toEqual(["abc "]);
    expect(g.gravado).toBe("abc ");
  });

  it("falha numa gravação intermediária não derruba a resposta; a seguinte leva o texto mais novo", async () => {
    const r = relogioFalso();
    const db = bancoLento(r, { falharEm: [1] });
    const g = criarGravadorDeTexto({ gravar: db.gravar, agora: r.agora, agendar: r.agendar, cancelar: r.cancelar });
    g.acrescentar("um ");
    await r.avancar(1);
    g.acrescentar("dois ");
    await r.avancar(3_000);
    g.acrescentar("tres ");
    await r.avancar(3_000);
    const fim = g.encerrar();
    await r.avancar(1_000);
    await fim;
    expect(db.gravacoes.at(-1)).toBe("um dois tres ");
    expect(db.gravacoes.every((x) => "um dois tres ".startsWith(x))).toBe(true);
  });
});

describe("cronômetro da resposta do chat", () => {
  it("gravações em segundo plano não entram na espera do laço; só o esvaziamento final é espera bloqueante", async () => {
    let agora = 1_000;
    const c = cronometroDoChat(() => agora);
    agora += 11_750; // preparação
    c.enviado();
    agora += 2_300;
    for (let i = 0; i < 159; i++) {
      c.emitir(() => undefined);
      if (i % 20 === 0) c.gravacao(450); // em segundo plano: não avança o relógio do laço
      agora += 10;
    }
    await c.aguardar(async () => {
      agora += 300; // esvaziamento antes do registro final
    });
    const t = c.resumo({ raciocinioTokens: 0, contextoChars: 21_403 });
    expect(t).toMatchObject({ preparacaoMs: 11_750, primeiroDeltaMs: 2_300, deltas: 159, gravacoes: 8, persistenciaMs: 3_600, esperaGravacaoMs: 300, envioAteFimMs: 2_300 + 1_590 + 300 });
    expect(t.esperaProvedorMs).toBe(2_300 + 1_590); // estimativa por subtração
  });

  it("falha antes do envio: sem envio não há espera do provedor inventada", () => {
    let agora = 0;
    const c = cronometroDoChat(() => agora);
    agora += 700;
    expect(c.resumo()).toMatchObject({ preparacaoMs: 0, primeiroDeltaMs: null, esperaProvedorMs: null, envioAteFimMs: null, deltas: 0 });
  });

  it("espera bloqueante que falha ainda conta o tempo e propaga o erro", async () => {
    let agora = 0;
    const c = cronometroDoChat(() => agora);
    c.enviado();
    await expect(
      c.aguardar(async () => {
        agora += 300;
        throw new Error("banco");
      })
    ).rejects.toThrow("banco");
    expect(c.resumo()).toMatchObject({ esperaGravacaoMs: 300 });
  });
});
