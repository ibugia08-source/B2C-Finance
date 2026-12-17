import { createHmac, randomBytes, timingSafeEqual } from "crypto";
import { prisma } from "@/lib/prisma";
import { GOOGLE_SCOPES, googleConfig } from "./config";

/**
 * GOOGLE PICKER — lado servidor (complemento da Etapa 3).
 *
 * O seletor oficial exige um ACCESS TOKEN no navegador (documentação do
 * Google). Regras deste projeto:
 *  · o token do Picker é obtido NO NAVEGADOR pelo Google Identity Services
 *    (token model) só com `drive.file` e `include_granted_scopes: false` —
 *    nunca carrega Forms nem outra permissão; o componente confere o `scope`
 *    devolvido e descarta o token se vier qualquer outro;
 *  · fica só em memória (variável do componente) e é DESCARTADO ao encerrar
 *    a seleção, sem revogar (revoke do Google desfaz todas as permissões do
 *    app, inclusive a conexão de servidor). Não vai para URL, localStorage,
 *    log nem analytics. Ver lib/google/picker-token.ts;
 *  · o servidor NUNCA entrega refresh token, segredo OAuth ou chave de
 *    criptografia. Daqui só saem dados públicos de configuração (client id,
 *    chave de API restrita e número do projeto) e um TÍQUETE assinado;
 *  · os IDs escolhidos voltam ao servidor com o tíquete e são revalidados
 *    com a conexão do próprio Finance (mesma conta: o drive.file concedido
 *    pelo Picker vale para o mesmo cliente OAuth e usuário). ID que o
 *    servidor não enxerga é recusado.
 * Selecionar uma pasta NÃO é tratado como acesso recursivo ao conteúdo.
 */

export const PICKER_SCOPE = GOOGLE_SCOPES.driveFile;
export type PickerPurpose = "root" | "client_folder" | "legacy";
const TICKET_TTL_MS = 10 * 60_000;

export type PickerConfig =
  | { ready: true; clientId: string; apiKey: string; appId: string; scope: string; loginHint: string | null; rootFolderId: string | null }
  | { ready: false; missing: string[] };

/** Só dados públicos. A chave de API deve estar restrita (referrer + Picker API) no Google Cloud. */
export async function pickerConfig(env: Record<string, string | undefined> = process.env): Promise<PickerConfig> {
  const missing: string[] = [];
  const cfg = googleConfig(env);
  if (!cfg.ok) missing.push(...cfg.missing);
  const apiKey = env.GOOGLE_PICKER_API_KEY?.trim();
  const appId = env.GOOGLE_CLOUD_PROJECT_NUMBER?.trim();
  if (!apiKey) missing.push("GOOGLE_PICKER_API_KEY");
  if (!appId || !/^\d{6,20}$/.test(appId)) missing.push("GOOGLE_CLOUD_PROJECT_NUMBER");
  const conn = await prisma.contractIntegrationConnection.findFirst({ where: { provider: "GOOGLE" }, select: { state: true, accountEmail: true } });
  if (!conn || conn.state === "DISCONNECTED" || conn.state === "NEEDS_RECONNECT") missing.push("conexão Google ativa");
  if (missing.length || !cfg.ok) return { ready: false, missing };
  const root = await prisma.contractDriveRoot.findFirst({ select: { folderId: true } });
  return { ready: true, clientId: cfg.config.clientId, apiKey: apiKey!, appId: appId!, scope: PICKER_SCOPE, loginHint: conn!.accountEmail, rootFolderId: root?.folderId ?? null };
}

/** O token devolvido pelo Google para o Picker tem SÓ drive.file? (mesma regra do navegador). */
export { pickerTokenScopesOk } from "./picker-token";

// ---------------------------------------------------------------------------
// Tíquete: liga a seleção ao usuário, ao dono, à finalidade e ao prazo
// ---------------------------------------------------------------------------

type TicketBody = { u: string; o: string; p: PickerPurpose; c: string | null; e: string | null; x: number; n: string };

function secret(): string {
  const s = process.env.SESSION_SECRET;
  if (!s || s.length < 32) throw new Error("SESSION_SECRET ausente.");
  return `picker:${s}`;
}

export function issuePickerTicket(p: { userId: string; ownerId: string; purpose: PickerPurpose; clientId?: string | null; environment?: string | null; now?: number }): string {
  const body: TicketBody = { u: p.userId, o: p.ownerId, p: p.purpose, c: p.clientId ?? null, e: p.environment ?? null, x: (p.now ?? Date.now()) + TICKET_TTL_MS, n: randomBytes(8).toString("hex") };
  const b = Buffer.from(JSON.stringify(body)).toString("base64url");
  return `${b}.${createHmac("sha256", secret()).update(b).digest("base64url")}`;
}

export function readPickerTicket(ticket: string, expect: { userId: string; ownerId: string }, now = Date.now()): TicketBody | null {
  const [b, sig] = String(ticket ?? "").split(".");
  if (!b || !sig) return null;
  const esperado = Buffer.from(createHmac("sha256", secret()).update(b).digest("base64url"));
  const recebido = Buffer.from(sig);
  if (esperado.length !== recebido.length || !timingSafeEqual(esperado, recebido)) return null;
  try {
    const t = JSON.parse(Buffer.from(b, "base64url").toString("utf8")) as TicketBody;
    if (t.u !== expect.userId || t.o !== expect.ownerId || t.x < now) return null;
    return t;
  } catch {
    return null;
  }
}
