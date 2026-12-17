import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";

/**
 * COFRE DE SEGREDOS DE INTEGRAÇÃO (Etapa 3) — AES-256-GCM.
 *
 * Usado para tokens OAuth do Google (e, depois, Clicksign). O texto cifrado
 * carrega o id da chave e um AAD (ex.: "conn:<id>:refresh"): copiar o valor
 * de uma linha para outra, ou de "access" para "refresh", não decifra.
 *
 * CHAVE — `CONTRACT_INTEGRATION_ENCRYPTION_KEY`: 32 bytes em base64/base64url
 * (gerar: node -e "console.log(require('crypto').randomBytes(32).toString('base64'))").
 * Sem ela (ou inválida) a conexão Google fica INDISPONÍVEL com mensagem
 * clara — não existe chave padrão nem queda para SESSION_SECRET.
 *
 * ROTAÇÃO: mover a chave atual para `CONTRACT_INTEGRATION_ENCRYPTION_KEY_PREVIOUS`
 * e definir a nova. Decifrar aceita as duas; cada renovação de token grava
 * de novo com a chave atual (needsReencrypt). Depois que nenhuma linha usar o
 * keyId antigo, remover a anterior.
 */

const VERSAO = "v1";

type Chave = { id: string; key: Buffer };

function lerChave(raw: string | undefined): Chave | null {
  if (!raw) return null;
  const s = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
  const key = Buffer.from(s, "base64");
  if (key.length !== 32) return null;
  return { id: createHash("sha256").update(key).digest("hex").slice(0, 12), key };
}

export class SecretBoxUnavailable extends Error {
  constructor() {
    super("CONTRACT_INTEGRATION_ENCRYPTION_KEY ausente ou inválida (32 bytes em base64).");
  }
}

function chaves(): { atual: Chave; anterior: Chave | null } {
  const atual = lerChave(process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY);
  if (!atual) throw new SecretBoxUnavailable();
  return { atual, anterior: lerChave(process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY_PREVIOUS) };
}

export function secretBoxConfigured(): boolean {
  return lerChave(process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY) !== null;
}

export function activeKeyId(): string {
  return chaves().atual.id;
}

const b64 = (b: Buffer) => b.toString("base64url");

export function seal(plaintext: string, aad: string): string {
  const { atual } = chaves();
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", atual.key, iv);
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plaintext, "utf8"), c.final()]);
  return [VERSAO, atual.id, b64(iv), b64(c.getAuthTag()), b64(ct)].join(".");
}

export function open(sealed: string, aad: string): string {
  const [v, keyId, iv, tag, ct] = sealed.split(".");
  if (v !== VERSAO || !keyId || !iv || !tag || ct === undefined) throw new Error("Segredo cifrado em formato desconhecido.");
  const { atual, anterior } = chaves();
  const chave = [atual, anterior].find((k) => k?.id === keyId);
  if (!chave) throw new Error("Segredo cifrado com chave que não está mais configurada.");
  const d = createDecipheriv("aes-256-gcm", chave.key, Buffer.from(iv, "base64url"));
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

/** O texto cifrado usa uma chave que não é a atual? (re-cifrar na próxima gravação) */
export function needsReencrypt(sealed: string): boolean {
  return sealed.split(".")[1] !== chaves().atual.id;
}
