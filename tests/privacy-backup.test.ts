import { afterEach, expect, it } from "vitest";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { verifyBackup } from "../scripts/privacidade-verificar-backup.mjs";
const dirs: string[] = []; const now = new Date("2026-10-29T10:00:00Z");
afterEach(async () => { for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true }); });
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "b2c-privacy-test-")); dirs.push(dir);
  const content = "somente fixture fictícia"; const metadata = { bytes: Buffer.byteLength(content), sha256: createHash("sha256").update(content).digest("hex") };
  await writeFile(join(dir, "db.dump"), content); await writeFile(join(dir, "pdf.bin"), content);
  const manifest = { schemaVersion: 1, environment: "local-test", projectRef: "fixture", createdAt: now.toISOString(), database: { path: "db.dump", ...metadata }, expectedObjects: ["bucket/pdf"], objects: [{ objectKey: "bucket/pdf", path: "pdf.bin", ...metadata }] };
  const save = async () => { const path = join(dir, "manifest.json"); await writeFile(path, JSON.stringify(manifest)); return path; };
  return { dir, manifest, save };
}
it("confere banco+objetos sem confundir hash com restauração/produção pronta", async () => {
  const f = await fixture(); expect(await verifyBackup(await f.save(), now)).toMatchObject({ contentVerified: true, storageObjects: 1, restoreTested: false, productionReady: false });
});
it("recusa inventário com objeto faltando", async () => {
  const f = await fixture(); f.manifest.objects = []; await expect(verifyBackup(await f.save(), now)).rejects.toThrow("STORAGE_INCOMPLETE");
});
it("recusa bytes adulterados", async () => {
  const f = await fixture(); await writeFile(join(f.dir, "pdf.bin"), "outro conteúdo"); await expect(verifyBackup(await f.save(), now)).rejects.toThrow("CONTENT_MISMATCH");
});
it("recusa links simbólicos e caminho fora da cópia", async () => {
  const f = await fixture(); await symlink("pdf.bin", join(f.dir, "link.bin")); f.manifest.objects[0].path = "link.bin";
  await expect(verifyBackup(await f.save(), now)).rejects.toThrow("SYMLINK");
  f.manifest.objects[0].path = "../external"; await expect(verifyBackup(await f.save(), now)).rejects.toThrow("UNSAFE_PATH");
});
it("recusa backup mais velho que a janela ou com data futura", async () => {
  const f = await fixture(); f.manifest.createdAt = "2026-09-01T00:00:00Z"; await expect(verifyBackup(await f.save(), now)).rejects.toThrow("BACKUP_OUTSIDE_WINDOW");
  f.manifest.createdAt = "2027-01-01T00:00:00Z"; await expect(verifyBackup(await f.save(), now)).rejects.toThrow("BACKUP_OUTSIDE_WINDOW");
});
