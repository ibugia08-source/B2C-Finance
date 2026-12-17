/**
 * Links da jornada de contratos usados fora da central (sem dependência de servidor: o header do cliente é
 * componente de cliente). A central `/contratos` não lê cliente na URL; quem lê é o contrato manual, que
 * repassa `?cliente=` ao preenchimento do modelo.
 */
export function novoContratoHref(clientId: string): string {
  return `/contratos/novo?cliente=${encodeURIComponent(clientId)}`;
}
