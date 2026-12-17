/**
 * CICLO DE VIDA DO TOKEN DO PICKER NO NAVEGADOR (Etapa 3, corrigido na Etapa 5).
 *
 * Puro (sem React, sem servidor): usado pelo botão do seletor e pelos testes.
 *
 * Regras:
 *  · o token fica SÓ em memória (um objeto em ref do componente) — nada de
 *    URL, localStorage, log ou analytics;
 *  · ao encerrar a seleção (escolheu, cancelou, fechou ou deu erro) o token é
 *    DESCARTADO da memória. Ele NÃO é revogado: segundo a documentação do
 *    Google Identity Services, `google.accounts.oauth2.revoke` revoga TODAS
 *    as permissões que o usuário deu ao aplicativo — inclusive as usadas pela
 *    conexão de servidor do Finance (Forms/Drive). Revogar como rotina
 *    derrubaria a conexão sem ninguém ter pedido;
 *  · permissões além de `drive.file` interrompem o fluxo: o token é
 *    descartado e a pessoa recebe a explicação. Nenhuma revogação silenciosa;
 *  · revogação só existe na ação explícita "Desconectar", que explica o
 *    alcance antes de confirmar (lib/google/connection.ts → disconnectGoogle).
 */

export const PICKER_TOKEN_SCOPE = "https://www.googleapis.com/auth/drive.file";

export type PickerTokenHolder = { current: string | null };

export function newPickerTokenHolder(): PickerTokenHolder {
  return { current: null };
}

/** O token devolvido pelo Google tem SÓ drive.file? */
export function pickerTokenScopesOk(scope: string | null | undefined): boolean {
  const s = (scope ?? "").split(/\s+/).filter(Boolean);
  return s.length > 0 && s.every((x) => x === PICKER_TOKEN_SCOPE);
}

export type TokenResponseLike = { access_token?: string; scope?: string; error?: string } | null | undefined;

export type AcceptResult =
  | { ok: true }
  | { ok: false; reason: "DENIED" | "NO_TOKEN" | "UNEXPECTED_SCOPES"; message: string };

export const UNEXPECTED_SCOPES_MESSAGE =
  "O Google devolveu permissões além de drive.file. A seleção foi interrompida e o token foi descartado da memória, " +
  "sem revogar a autorização (revogar desfaria também a conexão do Finance com o Google). " +
  "Se não reconhece essas permissões, revise em myaccount.google.com/permissions ou use \"Desconectar\" nas Integrações.";

/** Recebe a resposta do token client. Só guarda o token se ele for exatamente o esperado. */
export function acceptPickerToken(holder: PickerTokenHolder, resp: TokenResponseLike): AcceptResult {
  discardPickerToken(holder);
  if (!resp || resp.error) return { ok: false, reason: "DENIED", message: "Autorização do seletor cancelada ou negada." };
  if (!resp.access_token) return { ok: false, reason: "NO_TOKEN", message: "O Google não devolveu o acesso do seletor." };
  if (!pickerTokenScopesOk(resp.scope)) return { ok: false, reason: "UNEXPECTED_SCOPES", message: UNEXPECTED_SCOPES_MESSAGE };
  holder.current = resp.access_token;
  return { ok: true };
}

/** Encerra a seleção: esquece o token. Não chama o Google (nada de revoke). */
export function discardPickerToken(holder: PickerTokenHolder): void {
  holder.current = null;
}
