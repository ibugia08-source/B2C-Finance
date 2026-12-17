/**
 * Resultado de uma ação de painel do dossiê (aprovação, assinatura…). Exceção
 * (servidor fora, rede, erro inesperado) vira mensagem recuperável no próprio
 * painel — a página não cai e nada é repetido automaticamente. Como o
 * resultado de uma exceção é INCERTO, a mensagem manda conferir antes de repetir.
 */
export async function resultadoDaAcao(fn: () => Promise<any>, ok: (r: any) => string): Promise<{ ok: boolean; text: string }> {
  try {
    const r = await fn();
    return r?.ok ? { ok: true, text: ok(r) } : { ok: false, text: r?.error ?? "Falha." };
  } catch {
    return { ok: false, text: "Não foi possível concluir agora. Nada foi confirmado: atualize a página e confira o estado antes de tentar de novo." };
  }
}
