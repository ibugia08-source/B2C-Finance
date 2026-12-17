import net from "node:net";

/**
 * Proxy TCP LOCAL com atraso, para reproduzir a latência por consulta da
 * homologação (~0,41–0,46 s pelo pooler, função em gru1 e banco em us-west-2)
 * contra o banco de testes local. Só 127.0.0.1 → 127.0.0.1; nada sai da máquina.
 *
 * O atraso vale para cada pedaço enviado do cliente ao banco (uma ida por
 * consulta) e pode ser ligado/desligado no meio do teste. A ordem dos bytes de
 * cada conexão é preservada (fila por conexão).
 */
export async function iniciarProxyComAtraso(p: { destinoPorta: number; porta: number }) {
  let atrasoMs = 0;
  let pedacos = 0;
  let cortado = false;
  const conexoes = new Set<net.Socket>();
  const servidor = net.createServer((cliente) => {
    if (cortado) return void cliente.destroy();
    const banco = net.connect({ host: "127.0.0.1", port: p.destinoPorta });
    conexoes.add(cliente);
    conexoes.add(banco);
    let fila = Promise.resolve();
    cliente.on("data", (b) => {
      if (cortado) return void cliente.destroy();
      pedacos++;
      const espera = atrasoMs;
      cliente.pause();
      fila = fila.then(
        () =>
          new Promise<void>((ok) =>
            setTimeout(() => {
              if (!banco.destroyed) banco.write(b);
              cliente.resume();
              ok();
            }, espera)
          )
      );
    });
    banco.on("data", (b) => {
      if (!cliente.destroyed) cliente.write(b);
    });
    const fechar = () => {
      cliente.destroy();
      banco.destroy();
      conexoes.delete(cliente);
      conexoes.delete(banco);
    };
    cliente.on("close", fechar).on("error", fechar);
    banco.on("close", fechar).on("error", fechar);
  });
  await new Promise<void>((ok, erro) => servidor.once("error", erro).listen(p.porta, "127.0.0.1", () => ok()));
  return {
    definirAtraso(ms: number) {
      atrasoMs = ms;
    },
    /** Banco "fora do ar": derruba as conexões e recusa novas até `restaurar`. */
    cortar() {
      cortado = true;
      for (const c of conexoes) c.destroy();
    },
    restaurar() {
      cortado = false;
    },
    zerarContagem() {
      pedacos = 0;
    },
    get pedacos() {
      return pedacos;
    },
    async fechar() {
      for (const c of conexoes) c.destroy();
      await new Promise<void>((ok) => servidor.close(() => ok()));
    },
  };
}
