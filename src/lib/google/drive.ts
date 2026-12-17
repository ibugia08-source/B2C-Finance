import { randomBytes } from "crypto";
import { GOOGLE_ENDPOINTS } from "./config";
import { googleFetch } from "./connection";

/**
 * GOOGLE DRIVE API v3 (Etapa 3) — com `drive.file`.
 * https://developers.google.com/workspace/drive/api/guides/api-specific-auth
 *
 * O que este módulo NUNCA faz: mover, excluir, enviar para a lixeira ou
 * alterar permissões de arquivos (não há função para isso). Criação usa ID
 * pré-alocado (files.generateIds) + appProperties do Finance, para conferir
 * depois de um timeout em vez de criar de novo.
 */

export const FOLDER_MIME = "application/vnd.google-apps.folder";
export const GOOGLE_DOC_MIME = "application/vnd.google-apps.document";
export const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const PDF_MIME = "application/pdf";

const FILE_FIELDS =
  "id,name,mimeType,parents,driveId,trashed,size,md5Checksum,sha256Checksum,modifiedTime,version,webViewLink,appProperties,capabilities(canAddChildren,canEdit,canListChildren)";

export type DriveFile = {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  driveId: string | null;
  trashed: boolean;
  size: number | null;
  md5Checksum: string | null;
  sha256Checksum: string | null;
  modifiedTime: string | null;
  version: string | null;
  webViewLink: string | null;
  appProperties: Record<string, string>;
  canAddChildren: boolean;
  canEdit: boolean;
  canListChildren: boolean;
};

function toFile(f: any): DriveFile {
  return {
    id: String(f.id),
    name: String(f.name ?? ""),
    mimeType: String(f.mimeType ?? ""),
    parents: Array.isArray(f.parents) ? f.parents.map(String) : [],
    driveId: f.driveId ?? null,
    trashed: !!f.trashed,
    size: f.size != null ? Number(f.size) : null,
    md5Checksum: f.md5Checksum ?? null,
    sha256Checksum: f.sha256Checksum ?? null,
    modifiedTime: f.modifiedTime ?? null,
    version: f.version != null ? String(f.version) : null,
    webViewLink: f.webViewLink ?? null,
    appProperties: f.appProperties ?? {},
    canAddChildren: !!f.capabilities?.canAddChildren,
    canEdit: !!f.capabilities?.canEdit,
    canListChildren: !!f.capabilities?.canListChildren,
  };
}

const enc = encodeURIComponent;
const qstr = (s: string) => `'${s.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

export function isDriveId(v: string): boolean {
  return /^[A-Za-z0-9_-]{10,120}$/.test(v);
}

/** Aceita o ID ou um link do Drive (pasta/arquivo). */
export function parseDriveReference(input: string): string | null {
  const v = input.trim();
  const m = /\/folders\/([A-Za-z0-9_-]{10,})/.exec(v) ?? /\/d\/([A-Za-z0-9_-]{10,})/.exec(v) ?? /[?&]id=([A-Za-z0-9_-]{10,})/.exec(v);
  const id = m ? m[1] : v;
  return isDriveId(id) ? id : null;
}

export async function getFile(id: string): Promise<DriveFile> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files/${enc(id)}?supportsAllDrives=true&fields=${enc(FILE_FIELDS)}`, { method: "GET", feature: "drive" });
  return toFile(await res.json());
}

/** Filhos VISÍVEIS ao app (com drive.file: os criados pelo Finance ou concedidos). */
export async function listChildren(p: { folderId: string; pageToken?: string | null; onlyFolders?: boolean; name?: string; pageSize?: number }) {
  const q = [`${qstr(p.folderId)} in parents`, "trashed = false"];
  if (p.onlyFolders) q.push(`mimeType = '${FOLDER_MIME}'`);
  if (p.name) q.push(`name = ${qstr(p.name)}`);
  const params = new URLSearchParams({
    q: q.join(" and "),
    fields: `nextPageToken,files(${FILE_FIELDS})`,
    pageSize: String(p.pageSize ?? 100),
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  if (p.pageToken) params.set("pageToken", p.pageToken);
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files?${params}`, { method: "GET", feature: "drive" });
  const j: any = await res.json();
  return { files: (j.files ?? []).map(toFile) as DriveFile[], nextPageToken: (j.nextPageToken as string | undefined) ?? null };
}

/** Arquivo do Finance já criado sob `parent` com a marca appProperties[key]=value. */
export async function findByAppProperty(parent: string, key: string, value: string): Promise<DriveFile[]> {
  const params = new URLSearchParams({
    q: `${qstr(parent)} in parents and trashed = false and appProperties has { key=${qstr(key)} and value=${qstr(value)} }`,
    fields: `files(${FILE_FIELDS})`,
    supportsAllDrives: "true",
    includeItemsFromAllDrives: "true",
  });
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files?${params}`, { method: "GET", feature: "drive" });
  return (((await res.json()) as any).files ?? []).map(toFile);
}

export async function generateId(): Promise<string> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files/generateIds?count=1&space=drive&type=files`, { method: "GET", feature: "drive" });
  const id = ((await res.json()) as any).ids?.[0];
  if (!id) throw new Error("generateIds sem id");
  return String(id);
}

export async function createFolder(p: { id: string; name: string; parent: string; appProperties: Record<string, string> }): Promise<DriveFile> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files?supportsAllDrives=true&fields=${enc(FILE_FIELDS)}`, {
    method: "POST",
    feature: "drive",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ id: p.id, name: p.name, mimeType: FOLDER_MIME, parents: [p.parent], appProperties: p.appProperties }),
  });
  return toFile(await res.json());
}

/**
 * Upload multipart (≤ 5 MB) de arquivo BINÁRIO com ID pré-alocado — sem
 * conversão para Google Docs (ID pré-alocado não vale para conversão).
 */
export async function uploadFile(p: { id: string; name: string; parent: string; mimeType: string; data: Buffer; appProperties: Record<string, string> }): Promise<DriveFile> {
  if (p.data.length > 5 * 1024 * 1024) throw new Error("Arquivo acima de 5 MB exige upload retomável (não usado nesta etapa).");
  const boundary = `b2c${randomBytes(12).toString("hex")}`;
  const meta = JSON.stringify({ id: p.id, name: p.name, parents: [p.parent], mimeType: p.mimeType, appProperties: p.appProperties });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${p.mimeType}\r\n\r\n`),
    p.data,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.driveUpload}/files?uploadType=multipart&supportsAllDrives=true&fields=${enc(FILE_FIELDS)}`, {
    method: "POST",
    feature: "drive",
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body: new Uint8Array(body),
  });
  return toFile(await res.json());
}

export type DrivePermission = { role: string; type: string; who: string; inherited: boolean };

/**
 * Permissões EFETIVAS (não inferidas do campo `shared`). E-mails são
 * reduzidos ao domínio + inicial: a tela mostra quem enxerga, sem expor a lista.
 */
export async function listPermissions(fileId: string): Promise<DrivePermission[]> {
  const out: DrivePermission[] = [];
  let pageToken: string | null = null;
  for (let i = 0; i < 10; i++) {
    const params = new URLSearchParams({
      supportsAllDrives: "true",
      pageSize: "100",
      fields: "nextPageToken,permissions(role,type,emailAddress,domain,permissionDetails(inherited))",
    });
    if (pageToken) params.set("pageToken", pageToken);
    const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files/${enc(fileId)}/permissions?${params}`, { method: "GET", feature: "drive" });
    const j: any = await res.json();
    for (const p of j.permissions ?? []) {
      const email = String(p.emailAddress ?? "");
      const who =
        p.type === "anyone" ? "qualquer pessoa com o link" : p.type === "domain" ? `domínio ${p.domain}` : email ? `${email[0]}…@${email.split("@")[1] ?? ""}` : p.type;
      out.push({ role: String(p.role), type: String(p.type), who, inherited: (p.permissionDetails ?? []).some((d: any) => d?.inherited) });
    }
    pageToken = j.nextPageToken ?? null;
    if (!pageToken) break;
  }
  return out;
}

export async function downloadContent(fileId: string, maxBytes: number): Promise<Buffer> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files/${enc(fileId)}?alt=media&supportsAllDrives=true`, { method: "GET", feature: "drive" });
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Arquivo maior que o limite de leitura.");
  return buf;
}

/** Exportação de Google Docs (limite do Google: 10 MB). */
export async function exportFile(fileId: string, mimeType: string): Promise<Buffer> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.drive}/files/${enc(fileId)}/export?mimeType=${enc(mimeType)}`, { method: "GET", feature: "drive" });
  return Buffer.from(await res.arrayBuffer());
}

/**
 * Upload com CONVERSÃO para Google Docs (cópia editável). O Google não aceita
 * ID pré-alocado em conversão: a retomada procura pela marca appProperties.
 */
export async function uploadConverted(p: { name: string; parent: string; sourceMimeType: string; data: Buffer; appProperties: Record<string, string> }): Promise<DriveFile> {
  if (p.data.length > 5 * 1024 * 1024) throw new Error("Arquivo acima de 5 MB exige upload retomável (não usado nesta etapa).");
  const boundary = `b2c${randomBytes(12).toString("hex")}`;
  const meta = JSON.stringify({ name: p.name, parents: [p.parent], mimeType: GOOGLE_DOC_MIME, appProperties: p.appProperties });
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${p.sourceMimeType}\r\n\r\n`),
    p.data,
    Buffer.from(`\r\n--${boundary}--`),
  ]);
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.driveUpload}/files?uploadType=multipart&supportsAllDrives=true&fields=${enc(FILE_FIELDS)}`, {
    method: "POST",
    feature: "drive",
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body: new Uint8Array(body),
  });
  return toFile(await res.json());
}
