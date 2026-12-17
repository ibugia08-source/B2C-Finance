import { createServer } from "node:http";
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guardDocx, GuardError } from "./guard.mjs";
import { convertDocx, engineInfo, fontReport, pageCount } from "./convert.mjs";

/**
 * WORKER PRIVADO DE RENDERIZAÇÃO — API (Etapa 4). Protocolo "1": ver
 * src/lib/contract-render/protocol.ts no Finance.
 *
 * Segurança:
 *  · toda rota /v1 exige Bearer RENDER_WORKER_TOKEN (comparação em tempo constante);
 *  · o callback vai SEMPRE para FINANCE_CALLBACK_URL (configurado aqui) —
 *    o pedido não escolhe destino (sem SSRF);
 *  · corpo limitado; DOCX conferido (guard) antes de entrar na fila;
 *  · jobs persistidos em DATA_DIR: reinício retoma a fila; resultados
 *    expiram (RESULT_TTL_HOURS).
 * Execução:
 *  · RENDER_EXECUTOR=local  → converte neste processo (com sandbox no macOS);
 *  · RENDER_EXECUTOR=spool  → entrega para o contêiner "renderer" SEM REDE
 *    por uma pasta compartilhada e espera o resultado (docker-compose).
 */

const PORT = Number(process.env.PORT ?? 8787);
const TOKEN = process.env.RENDER_WORKER_TOKEN ?? "";
const CALLBACK_URL = process.env.FINANCE_CALLBACK_URL ?? "";
const CALLBACK_SECRET = process.env.RENDER_CALLBACK_SECRET ?? "";
const DATA = process.env.DATA_DIR ?? join(process.cwd(), ".render-data");
const EXECUTOR = process.env.RENDER_EXECUTOR ?? "local";
const SPOOL = process.env.SPOOL_DIR ?? "/spool";
const TTL_H = Number(process.env.RESULT_TTL_HOURS ?? 24);
const MAX_BODY = 22 * 1024 * 1024;
const JOB_RE = /^rj_[a-f0-9]{32}$/;

if (TOKEN.length < 32) throw new Error("RENDER_WORKER_TOKEN ausente ou curto (≥ 32).");
if (CALLBACK_URL && CALLBACK_SECRET.length < 32) throw new Error("RENDER_CALLBACK_SECRET ausente ou curto (≥ 32).");

const sha = (b) => createHash("sha256").update(b).digest("hex");
const jobsDir = join(DATA, "jobs");
mkdirSync(jobsDir, { recursive: true });

const jobDir = (id) => join(jobsDir, id);
const metaPath = (id) => join(jobDir(id), "meta.json");
function readMeta(id) {
  return existsSync(metaPath(id)) ? JSON.parse(readFileSync(metaPath(id), "utf8")) : null;
}
function writeMeta(id, meta) {
  const tmp = `${metaPath(id)}.tmp`;
  writeFileSync(tmp, JSON.stringify(meta));
  renameSync(tmp, metaPath(id));
}
const log = (o) => console.log(JSON.stringify({ t: new Date().toISOString(), ...o })); // nunca conteúdo de documento

// ---------------------------------------------------------------------------
// Fila
// ---------------------------------------------------------------------------

const fila = [];
let rodando = 0;
const CONC = Math.max(1, Number(process.env.RENDER_CONCURRENCY ?? 1));

function enfileirar(id) {
  if (!fila.includes(id)) fila.push(id);
  setImmediate(proximo);
}

async function proximo() {
  if (rodando >= CONC || fila.length === 0) return;
  const id = fila.shift();
  rodando++;
  try {
    await processar(id);
  } finally {
    rodando--;
    setImmediate(proximo);
  }
}

async function executar(id, docx, fonts) {
  if (EXECUTOR !== "spool") return convertDocx(docx, fonts);
  // Entrega ao contêiner sem rede e espera o resultado.
  const inDir = join(SPOOL, "in", id);
  mkdirSync(join(SPOOL, "in"), { recursive: true });
  mkdirSync(`${inDir}.tmp`, { recursive: true });
  writeFileSync(join(`${inDir}.tmp`, "input.docx"), docx);
  writeFileSync(join(`${inDir}.tmp`, "job.json"), JSON.stringify({ fonts }));
  renameSync(`${inDir}.tmp`, inDir);
  const outDir = join(SPOOL, "out", id);
  const limite = Date.now() + Number(process.env.RENDER_TIMEOUT_MS ?? 90_000) + 60_000;
  while (Date.now() < limite) {
    if (existsSync(join(outDir, "done.json"))) {
      const done = JSON.parse(readFileSync(join(outDir, "done.json"), "utf8"));
      try {
        if (done.error) throw Object.assign(new Error(done.error), { code: done.error });
        const previews = (done.previews ?? []).map((p) => ({ page: p.page, png: readFileSync(join(outDir, p.file)) }));
        return { pdf: readFileSync(join(outDir, "out.pdf")), previews, previewMode: done.previewMode, limitations: done.limitations ?? [], fonts: done.fonts };
      } finally {
        rmSync(outDir, { recursive: true, force: true });
      }
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw Object.assign(new Error("spool timeout"), { code: "RENDER_TIMEOUT" });
}

async function processar(id) {
  const meta = readMeta(id);
  if (!meta || meta.state === "SUCCEEDED" || meta.state === "FAILED") return;
  writeMeta(id, { ...meta, state: "RUNNING", startedAt: new Date().toISOString() });
  const docx = readFileSync(join(jobDir(id), "input.docx"));
  const t0 = Date.now();
  try {
    const r = await executar(id, docx, meta.fonts ?? []);
    writeFileSync(join(jobDir(id), "out.pdf"), r.pdf);
    const previews = [];
    for (const p of r.previews) {
      const f = `page-${p.page}.png`;
      writeFileSync(join(jobDir(id), f), p.png);
      previews.push({ page: p.page, file: f, sha256: sha(p.png) });
    }
    writeMeta(id, {
      ...meta, state: "SUCCEEDED", completedAt: new Date().toISOString(), pdfSha256: sha(r.pdf), pageCount: pageCount(r.pdf),
      engine: engineInfo(), fonts: r.fonts ?? fontReport(meta.fonts ?? []), previews, previewMode: r.previewMode, limitations: r.limitations ?? [],
    });
    log({ ev: "job_done", jobId: id, ms: Date.now() - t0, pages: pageCount(r.pdf) });
  } catch (e) {
    writeMeta(id, { ...meta, state: "FAILED", failureCode: e?.code ?? "ENGINE_ERROR", completedAt: new Date().toISOString() });
    log({ ev: "job_failed", jobId: id, code: e?.code ?? "ENGINE_ERROR", ms: Date.now() - t0 });
  }
  // Fora da vaga da fila: novas tentativas de callback não atrasam o próximo job.
  void avisar(id);
}

async function avisar(id) {
  if (!CALLBACK_URL) return;
  const m = readMeta(id);
  const body = JSON.stringify({ protocolVersion: "1", jobId: id, docxSha256: m.docxSha256, state: m.state, failureCode: m.failureCode ?? null });
  for (let i = 0; i < 5; i++) {
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = `v1=${createHmac("sha256", CALLBACK_SECRET).update(`${ts}.${body}`).digest("hex")}`;
    try {
      // O retorno inclui coleta, Storage e commit no Finance; 20 s interrompia a resposta mesmo com
      // o PDF gravado. Prazo só desta chamada (fila de conversão já está livre); repetição é pelo jobId.
      const res = await fetch(CALLBACK_URL, { method: "POST", headers: { "content-type": "application/json", "x-b2c-render-timestamp": ts, "x-b2c-render-signature": sig }, body, signal: AbortSignal.timeout(60_000) });
      if (res.status < 500) {
        log({ ev: "callback", jobId: id, status: res.status });
        return;
      }
    } catch {
      /* tenta de novo */
    }
    await new Promise((r) => setTimeout(r, 2000 * 2 ** i));
  }
  log({ ev: "callback_gave_up", jobId: id }); // o Finance coleta pela fila
}

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------

function autorizado(req) {
  const h = req.headers.authorization ?? "";
  const a = Buffer.from(h);
  const b = Buffer.from(`Bearer ${TOKEN}`);
  return a.length === b.length && timingSafeEqual(a, b);
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function corpo(req) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let n = 0;
    req.on("data", (c) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(Object.assign(new Error("grande"), { status: 413 }));
        req.destroy();
      } else parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

const estado = (m) => ({ jobId: m.jobId, state: m.state, docxSha256: m.docxSha256, failureCode: m.failureCode ?? null, createdAt: m.createdAt, completedAt: m.completedAt ?? null });

export const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://worker");
    if (req.method === "GET" && url.pathname === "/healthz") return json(res, 200, { ok: true, engine: engineInfo(), executor: EXECUTOR, queued: fila.length, running: rodando });
    if (!url.pathname.startsWith("/v1/")) return json(res, 404, { error: "not_found" });
    if (!autorizado(req)) return json(res, 401, { error: "unauthorized" });

    // Diagnóstico autenticado, sem caminho de arquivo e sem texto de contrato. As famílias são fixas:
    // não recebe comandos/nomes arbitrários do cliente nem instala fontes.
    if (req.method === "GET" && url.pathname === "/v1/fonts") {
      return json(res, 200, fontReport(["Arial", "Calibri", "Noto Sans Symbols"]));
    }

    if (req.method === "POST" && url.pathname === "/v1/jobs") {
      if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return json(res, 413, { error: "too_large" });
      let b;
      try {
        b = JSON.parse((await corpo(req)).toString("utf8"));
      } catch (e) {
        return json(res, e?.status ?? 400, { error: e?.status === 413 ? "too_large" : "invalid_json" });
      }
      if (b?.protocolVersion !== "1" || !JOB_RE.test(String(b?.jobId)) || !/^[a-f0-9]{64}$/.test(String(b?.docxSha256)) || typeof b?.docxBase64 !== "string") {
        return json(res, 400, { error: "invalid_request" });
      }
      const docx = Buffer.from(b.docxBase64, "base64");
      if (sha(docx) !== b.docxSha256) return json(res, 422, { error: "hash_mismatch" });
      const existente = readMeta(b.jobId);
      if (existente) {
        if (existente.docxSha256 !== b.docxSha256) return json(res, 409, { error: "job_id_reused" });
        return json(res, 200, estado(existente)); // idempotente
      }
      let fonts;
      try {
        ({ fonts } = guardDocx(docx));
      } catch (e) {
        return json(res, 422, { error: e instanceof GuardError ? e.code : "invalid_docx" });
      }
      mkdirSync(jobDir(b.jobId), { recursive: true });
      writeFileSync(join(jobDir(b.jobId), "input.docx"), docx);
      const meta = { jobId: b.jobId, docxSha256: b.docxSha256, state: "QUEUED", fonts, createdAt: new Date().toISOString() };
      writeMeta(b.jobId, meta);
      enfileirar(b.jobId);
      log({ ev: "job_queued", jobId: b.jobId, bytes: docx.length });
      return json(res, 202, estado(meta));
    }

    const m = /^\/v1\/jobs\/(rj_[a-f0-9]{32})(\/result)?$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const meta = readMeta(m[1]);
      if (!meta) return json(res, 404, { error: "not_found" });
      if (!m[2]) return json(res, 200, estado(meta));
      if (meta.state !== "SUCCEEDED") return json(res, 409, { error: "not_ready", state: meta.state });
      return json(res, 200, {
        jobId: meta.jobId, docxSha256: meta.docxSha256, pdfSha256: meta.pdfSha256, pageCount: meta.pageCount, engine: meta.engine, fonts: meta.fonts,
        pdfBase64: readFileSync(join(jobDir(meta.jobId), "out.pdf")).toString("base64"),
        previews: (meta.previews ?? []).map((p) => ({ page: p.page, sha256: p.sha256, pngBase64: readFileSync(join(jobDir(meta.jobId), p.file)).toString("base64") })),
        previewMode: meta.previewMode, limitations: meta.limitations ?? [],
      });
    }
    return json(res, 404, { error: "not_found" });
  } catch (e) {
    log({ ev: "http_error", code: e?.code ?? "internal" });
    return json(res, 500, { error: "internal" });
  }
});

// Retomada: jobs que não terminaram voltam para a fila; resultados vencidos saem.
function manutencao() {
  for (const id of readdirSync(jobsDir)) {
    const meta = readMeta(id);
    if (!meta) continue;
    if (meta.state === "QUEUED" || meta.state === "RUNNING") enfileirar(id);
    else if (Date.now() - statSync(metaPath(id)).mtimeMs > TTL_H * 3_600_000) rmSync(jobDir(id), { recursive: true, force: true });
  }
}

if (process.argv[1] && process.argv[1].endsWith("server.mjs")) {
  for (const id of readdirSync(jobsDir)) {
    const meta = readMeta(id);
    if (meta?.state === "RUNNING") writeMeta(id, { ...meta, state: "QUEUED" });
  }
  manutencao();
  setInterval(manutencao, 3_600_000).unref();
  server.listen(PORT, process.env.HOST ?? "127.0.0.1", () => log({ ev: "listening", port: PORT, executor: EXECUTOR, engine: engineInfo() }));
}
