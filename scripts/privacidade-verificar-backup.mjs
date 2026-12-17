/** Offline: não copia, restaura, remove nem acessa rede. */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
async function checkedPath(root, path) {
  if (typeof path !== "string" || !path || isAbsolute(path) || path.split(/[\\/]/).some((p) => !p || p === "." || p === "..")) throw new Error("UNSAFE_PATH");
  const full = resolve(root, path); const rel = relative(root, await realpath(full));
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error("UNSAFE_PATH");
  let cursor = full;
  while (cursor !== root) { if ((await lstat(cursor)).isSymbolicLink()) throw new Error("SYMLINK"); cursor = dirname(cursor); }
  if (!(await lstat(full)).isFile()) throw new Error("NOT_FILE");
  return full;
}
async function digest(path) {
  const hash = createHash("sha256"); for await (const chunk of createReadStream(path)) hash.update(chunk); return hash.digest("hex");
}
export async function verifyBackup(manifestPath, now = new Date()) {
  const root = await realpath(dirname(resolve(manifestPath)));
  const m = JSON.parse(await readFile(manifestPath, "utf8"));
  if (m.schemaVersion !== 1 || !["staging", "production", "local-test"].includes(m.environment) || typeof m.projectRef !== "string" || !m.projectRef) throw new Error("MANIFEST_INVALID");
  const created = new Date(m.createdAt);
  if (!Number.isFinite(created.getTime()) || created > now || now - created > 30 * 86_400_000) throw new Error("BACKUP_OUTSIDE_WINDOW");
  if (!Array.isArray(m.objects) || !Array.isArray(m.expectedObjects) || m.expectedObjects.some((k) => typeof k !== "string" || !k)) throw new Error("INVENTORY_REQUIRED");
  const expected = new Set(m.expectedObjects); const found = new Set(m.objects.map((o) => o?.objectKey));
  if (expected.size !== m.expectedObjects.length || found.size !== m.objects.length || expected.size !== found.size || [...expected].some((k) => !found.has(k))) throw new Error("STORAGE_INCOMPLETE");
  const files = [m.database, ...m.objects]; const paths = new Set();
  for (const f of files) {
    if (!f || !Number.isSafeInteger(f.bytes) || f.bytes < 1 || !/^[a-f0-9]{64}$/.test(f.sha256) || paths.has(f.path)) throw new Error("FILE_METADATA_INVALID");
    paths.add(f.path); const path = await checkedPath(root, f.path);
    if ((await lstat(path)).size !== f.bytes || await digest(path) !== f.sha256) throw new Error("CONTENT_MISMATCH");
  }
  return { contentVerified: true, environment: m.environment, databaseFiles: 1, storageObjects: m.objects.length,
    restoreTested: false, productionReady: false,
    note: "Inventário fornecido conferido. Exige cotejo com a origem, criptografia, rotação e ensaio separado de restauração." };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error("USAGE");
    console.log(JSON.stringify(await verifyBackup(process.argv[2]), null, 2));
  } catch { console.error("PRIVACY_BACKUP_NOT_VERIFIED: inventário, prazo ou integridade inválidos; nenhuma alteração realizada."); process.exitCode = 1; }
}
