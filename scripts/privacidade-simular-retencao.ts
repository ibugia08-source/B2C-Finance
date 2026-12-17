/** Entrada: inventário mínimo autorizado. Sem banco, rede ou executor de exclusão. */
import { readFileSync } from "node:fs";
import { z } from "zod";
import { PRIVACY_POLICY, retentionReview } from "../src/lib/privacy/policy";
const row = z.object({
  category: z.enum(["FORM", "DRAFT", "CHAT", "CONTRACT", "LOG", "ACCESS", "DIAGNOSTIC", "TEMPORARY", "BACKUP", "TEST"]),
  startsAt: z.iso.datetime().nullable(), signed: z.boolean(), hasApproval: z.boolean(),
  hasEnvelope: z.boolean(), legalHold: z.boolean(), relationshipsVerified: z.boolean(),
}).strict();
try {
  if (process.argv.length !== 3) throw new Error("USAGE");
  const records = z.array(row).max(100_000).parse(JSON.parse(readFileSync(process.argv[2], "utf8")));
  const counts: Record<string, number> = {};
  for (const entry of records) {
    const { status } = retentionReview({ ...entry, startsAt: entry.startsAt ? new Date(entry.startsAt) : null });
    counts[status] = (counts[status] ?? 0) + 1;
  }
  console.log(JSON.stringify({ revision: PRIVACY_POLICY.revision, mode: PRIVACY_POLICY.mode, canDelete: false, records: records.length, counts }, null, 2));
} catch {
  console.error("PRIVACY_INVENTORY_INVALID: use um arquivo JSON com os metadados previstos na documentação.");
  process.exitCode = 1;
}
