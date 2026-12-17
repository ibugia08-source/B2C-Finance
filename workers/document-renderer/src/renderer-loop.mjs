import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { convertDocx } from "./convert.mjs";

/**
 * CONVERSOR SEM REDE (contêiner "renderer" do docker-compose, network_mode:
 * none). Lê jobs de SPOOL/in, converte com LibreOffice e escreve em SPOOL/out.
 * O gateway (server.mjs, RENDER_EXECUTOR=spool) é quem fala com a rede.
 */
const SPOOL = process.env.SPOOL_DIR ?? "/spool";
for (const d of ["in", "work", "out"]) mkdirSync(join(SPOOL, d), { recursive: true });

async function passo() {
  for (const id of readdirSync(join(SPOOL, "in")).filter((x) => /^rj_[a-f0-9]{32}$/.test(x))) {
    const work = join(SPOOL, "work", id);
    try {
      renameSync(join(SPOOL, "in", id), work); // reserva atômica
    } catch {
      continue;
    }
    const out = join(SPOOL, "out", id);
    mkdirSync(`${out}.tmp`, { recursive: true });
    try {
      const { fonts } = JSON.parse(readFileSync(join(work, "job.json"), "utf8"));
      const r = await convertDocx(readFileSync(join(work, "input.docx")), fonts ?? []);
      writeFileSync(join(`${out}.tmp`, "out.pdf"), r.pdf);
      const previews = r.previews.map((p) => {
        const file = `page-${p.page}.png`;
        writeFileSync(join(`${out}.tmp`, file), p.png);
        return { page: p.page, file };
      });
      writeFileSync(join(`${out}.tmp`, "done.json"), JSON.stringify({ previews, previewMode: r.previewMode, limitations: r.limitations, fonts: r.fonts }));
    } catch (e) {
      writeFileSync(join(`${out}.tmp`, "done.json"), JSON.stringify({ error: e?.code ?? "ENGINE_ERROR" }));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
    if (existsSync(out)) rmSync(out, { recursive: true, force: true });
    renameSync(`${out}.tmp`, out);
  }
}

for (;;) {
  await passo();
  await new Promise((r) => setTimeout(r, 400));
}
