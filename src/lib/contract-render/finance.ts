import { createHash } from "crypto";
import type { ContractRenderJob, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { getFile, putFile } from "@/lib/storage";
import { auditUpdate } from "@/lib/audit";
import { enqueueTasks, isVersionCurrent, type Db } from "@/lib/contract-automation/engine";
import type { OperationContext, OperationOutcome } from "@/lib/contract-automation/adapters";
import { receiveProviderEvent } from "@/lib/contract-automation/inbox";
import { activeContent, assertZipWithinLimits, openDocx, DocxSafetyError } from "@/lib/docx/ooxml";
import { renderConfig } from "./config";
import { MAX_PDF_BYTES, MAX_PREVIEWS, RENDER_PROTOCOL, verifyCallback, type WorkerJobState, type WorkerResult } from "./protocol";

/**
 * RENDERIZAÇÃO DOCX → PDF NO FINANCE (Etapa 4).
 *
 * Fluxo, todo pela fila da Etapa 2:
 *   1. versão criada → tarefa document_render_submit (render_submit:<versão>);
 *   2. submit: confere hash e limites do DOCX, cria o ContractRenderJob
 *      (jobId determinístico por versão+tentativa) e envia ao worker →
 *      WAITING_EXTERNAL. Timeout: reenviar com o MESMO jobId é seguro (o
 *      worker é idempotente por jobId+hash), então o adaptador confere/reenvia;
 *   3. worker termina → callback HMAC (só metadados) → o Finance BUSCA o
 *      resultado, confere jobId, hash do DOCX, hash e assinatura do PDF, e
 *      guarda PDF e previews no storage PRIVADO;
 *   4. sem callback (perdido), o tick cria document_render_collect, que faz
 *      a mesma coleta.
 * Resultado de versão substituída → STALE: nada é aplicado à versão atual.
 * PDF registrado numa versão nunca é trocado (gatilho): nada de regeneração
 * silenciosa. Nenhum PDF é aprovado aqui — aprovação é humana (Etapa 7).
 */

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");

// Até sete idas na gravação final (inclusive auditoria), ~0,45 s cada no banco da homologação.
// Previews entram em lote; chamadas HTTP/Storage continuam fora desta transação.
export const RENDER_INGEST_TX = { timeout: 15_000, maxWait: 10_000 };

type Http = (url: string, init: RequestInit) => Promise<Response>;
let httpTeste: Http | null = null;
const http: Http = (url, init) => (httpTeste ?? ((u, i) => fetch(u, { ...i, signal: AbortSignal.timeout(30_000), cache: "no-store" })))(url, init);
export function setRenderHttpForTests(h: Http | null) {
  if (process.env.NODE_ENV === "production" || !process.env.VITEST) throw new Error("Só na suíte de testes.");
  httpTeste = h;
}

export const renderSubmitKey = (versionId: string) => `render_submit:${versionId}`;
export const renderCollectKey = (jobId: string) => `render_collect:${jobId}`;
export const renderJobId = (versionId: string, attempt: number) => `rj_${sha(`${versionId}:${attempt}`).slice(0, 32)}`;

/** Enfileira a renderização da versão (se o worker estiver configurado). */
export async function enqueueRenderIfConfigured(db: Db, p: { ownerId: string; caseId: string; versionId: string }): Promise<boolean> {
  if (!renderConfig().ok) return false;
  await enqueueTasks(db, [{ ownerId: p.ownerId, channel: "OPERATION", kind: "document_render_submit", caseId: p.caseId, versionId: p.versionId, businessKey: renderSubmitKey(p.versionId) }]);
  return true;
}

/** Pedido manual (tela): enfileira se ainda não houver tarefa; devolve o id. */
export async function requestRender(versionId: string): Promise<{ ok: true; taskId: string } | { ok: false; error: string }> {
  const cfg = renderConfig();
  if (!cfg.ok) return { ok: false, error: `Worker de renderização não configurado (${cfg.missing.join(", ")}).` };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { id: true, ownerId: true, caseId: true, status: true, pdfHash: true } });
  if (!v) return { ok: false, error: "Versão não encontrada." };
  if (v.status === "SUPERSEDED") return { ok: false, error: "Versão substituída — renderize a versão atual." };
  if (v.pdfHash) return { ok: false, error: "Esta versão já tem PDF registrado (congelado)." };
  await enqueueTasks(prisma, [{ ownerId: v.ownerId, channel: "OPERATION", kind: "document_render_submit", caseId: v.caseId, versionId: v.id, businessKey: renderSubmitKey(v.id) }]);
  const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "document_render_submit", businessKey: renderSubmitKey(v.id) }, select: { id: true } });
  return { ok: true, taskId: t!.id };
}

async function workerJson(path: string, init: RequestInit = {}): Promise<{ status: number; body: any }> {
  const cfg = renderConfig();
  if (!cfg.ok) throw new Error("RENDER_NOT_CONFIGURED");
  const res = await http(`${cfg.config.url}${path}`, {
    ...init,
    headers: { authorization: `Bearer ${cfg.config.token}`, "content-type": "application/json", ...(init.headers as Record<string, string>) },
  });
  let body: any = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

// ---------------------------------------------------------------------------
// Adaptador document_render_submit
// ---------------------------------------------------------------------------

export async function runRenderSubmit(ctx: OperationContext): Promise<OperationOutcome> {
  if (!renderConfig().ok) return { type: "FAILED", failureClass: "PERMANENT", code: "RENDER_NOT_CONFIGURED" };
  const versionId = ctx.task.versionId;
  if (!versionId) return { type: "FAILED", failureClass: "DATA", code: "RENDER_WITHOUT_VERSION" };
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId } });
  if (!v?.docxPath || !v.docxHash) return { type: "FAILED", failureClass: "DATA", code: "VERSION_WITHOUT_DOCX" };
  if (v.pdfHash) return { type: "SUCCEEDED", checkpoint: { alreadyRendered: true } };
  const docx = await getFile(v.docxPath);
  if (sha(docx) !== v.docxHash) return { type: "FAILED", failureClass: "DATA", code: "DOCX_HASH_MISMATCH" };
  try {
    assertZipWithinLimits(docx);
    if (activeContent(openDocx(docx)).length) return { type: "FAILED", failureClass: "DATA", code: "DOCX_ACTIVE_CONTENT" };
  } catch (e) {
    return { type: "FAILED", failureClass: "DATA", code: e instanceof DocxSafetyError ? e.code : "DOCX_INVALID" };
  }
  // Tentativa = 1 + jobs FAILED anteriores; reenvio após timeout reusa o mesmo job.
  let job = await prisma.contractRenderJob.findFirst({ where: { versionId, state: { in: ["SUBMITTED", "UNKNOWN"] } }, orderBy: { attempt: "desc" } });
  if (!job) {
    const ult = await prisma.contractRenderJob.findFirst({ where: { versionId }, orderBy: { attempt: "desc" }, select: { attempt: true, state: true } });
    if (ult?.state === "SUCCEEDED") return { type: "SUCCEEDED", checkpoint: { alreadyRendered: true } };
    const attempt = (ult?.attempt ?? 0) + 1;
    job = await prisma.contractRenderJob.create({ data: { ownerId: v.ownerId, versionId, attempt, jobId: renderJobId(versionId, attempt), docxSha256: v.docxHash } });
  }
  try {
    const r = await workerJson("/v1/jobs", {
      method: "POST",
      body: JSON.stringify({ protocolVersion: RENDER_PROTOCOL, jobId: job.jobId, docxSha256: v.docxHash, docxBase64: docx.toString("base64") }),
    });
    if (r.status === 200 || r.status === 202) {
      await prisma.contractRenderJob.update({ where: { id: job.id }, data: { state: "SUBMITTED" } });
      const st = r.body?.state as WorkerJobState | undefined;
      if (st === "SUCCEEDED") {
        // Já pronto (ex.: reenvio): coleta na hora.
        const c = await collectRenderResult(job.jobId);
        if (c.state === "SUCCEEDED") return { type: "SUCCEEDED", externalId: job.jobId, checkpoint: { jobId: job.jobId } };
      }
      return { type: "WAITING_EXTERNAL", externalRef: job.jobId, checkpoint: { jobId: job.jobId } };
    }
    if (r.status === 409) return { type: "FAILED", failureClass: "DATA", code: "RENDER_JOB_HASH_CONFLICT" };
    if (r.status === 401 || r.status === 403) return { type: "FAILED", failureClass: "AUTH", code: "RENDER_WORKER_AUTH" };
    if (r.status === 413 || r.status === 422 || r.status === 400) return { type: "FAILED", failureClass: "DATA", code: `RENDER_REJECTED:${String(r.body?.error ?? r.status).slice(0, 40)}` };
    if (r.status === 429 || r.status === 503) return { type: "FAILED", failureClass: "TRANSIENT", code: "RENDER_WORKER_BUSY" };
    await prisma.contractRenderJob.update({ where: { id: job.id }, data: { state: "UNKNOWN" } });
    return { type: "AMBIGUOUS", code: `RENDER_WORKER_HTTP_${r.status}` };
  } catch {
    // Sem resposta: o job pode existir. Próxima tentativa reenvia o MESMO jobId (idempotente).
    await prisma.contractRenderJob.update({ where: { id: job.id }, data: { state: "UNKNOWN" } });
    return { type: "AMBIGUOUS", code: "RENDER_WORKER_TIMEOUT" };
  }
}

// ---------------------------------------------------------------------------
// Coleta (callback ou tarefa document_render_collect)
// ---------------------------------------------------------------------------

export type CollectState = "SUCCEEDED" | "FAILED" | "PENDING" | "STALE" | "ALREADY";

/** Busca o resultado no worker, confere e guarda. Idempotente. */
export async function collectRenderResult(jobId: string): Promise<{ state: CollectState; code?: string }> {
  const job = await prisma.contractRenderJob.findFirst({ where: { jobId } });
  if (!job) return { state: "FAILED", code: "JOB_NOT_FOUND" };
  if (job.state === "SUCCEEDED" || job.state === "STALE") return { state: "ALREADY" };
  if (job.state === "FAILED") return { state: "FAILED", code: job.failureCode ?? "RENDER_FAILED" };
  const st = await workerJson(`/v1/jobs/${encodeURIComponent(jobId)}`);
  if (st.status === 404) return { state: "FAILED", code: "WORKER_JOB_NOT_FOUND" };
  if (st.status !== 200) return { state: "PENDING", code: `WORKER_HTTP_${st.status}` };
  if (st.body?.docxSha256 !== job.docxSha256) return failJob(job, "WORKER_HASH_MISMATCH");
  if (st.body?.state === "FAILED") return failJob(job, String(st.body?.failureCode ?? "RENDER_FAILED").slice(0, 80));
  if (st.body?.state !== "SUCCEEDED") return { state: "PENDING" };
  const r = await workerJson(`/v1/jobs/${encodeURIComponent(jobId)}/result`);
  if (r.status !== 200 || !r.body) return { state: "PENDING", code: `WORKER_RESULT_HTTP_${r.status}` };
  return ingestResult(job, r.body as WorkerResult);
}

async function failJob(job: ContractRenderJob, code: string): Promise<{ state: CollectState; code: string }> {
  await prisma.contractRenderJob.updateMany({ where: { id: job.id, state: { in: ["SUBMITTED", "UNKNOWN"] } }, data: { state: "FAILED", failureCode: code, completedAt: new Date() } });
  return { state: "FAILED", code };
}

async function ingestResult(job: ContractRenderJob, res: WorkerResult): Promise<{ state: CollectState; code?: string }> {
  if (res.jobId !== job.jobId || res.docxSha256 !== job.docxSha256) return failJob(job, "RESULT_NOT_FOR_THIS_JOB");
  const pdf = Buffer.from(String(res.pdfBase64 ?? ""), "base64");
  if (pdf.length === 0 || pdf.length > MAX_PDF_BYTES) return failJob(job, "PDF_SIZE_INVALID");
  if (pdf.subarray(0, 5).toString("latin1") !== "%PDF-") return failJob(job, "PDF_INVALID");
  const pdfHash = sha(pdf);
  if (pdfHash !== res.pdfSha256) return failJob(job, "PDF_HASH_MISMATCH");
  if (process.env.NODE_ENV === "production" && res.engine?.name !== "libreoffice") return failJob(job, "ENGINE_NOT_ALLOWED");
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: job.versionId } });
  if (!v || v.docxHash !== job.docxSha256) return failJob(job, "VERSION_HASH_MISMATCH");
  if (!(await isVersionCurrent(prisma, { versionId: v.id, caseId: v.caseId }))) {
    // Versão obsoleta: resultado não é aplicado (nem guardado na versão atual).
    await prisma.contractRenderJob.updateMany({ where: { id: job.id }, data: { state: "STALE", failureCode: "VERSION_SUPERSEDED", completedAt: new Date() } });
    return { state: "STALE" };
  }
  if (v.pdfHash && v.pdfHash !== pdfHash) return failJob(job, "PDF_ALREADY_FROZEN");

  const base = `contract-render/${job.ownerId}/${v.id}/${job.jobId}`;
  await putFile(`${base}/documento.pdf`, pdf, "application/pdf");
  const previews = (res.previews ?? []).slice(0, MAX_PREVIEWS).map((p) => ({ page: Number(p.page), buf: Buffer.from(String(p.pngBase64 ?? ""), "base64") }))
    .filter((p) => p.buf.subarray(1, 4).toString("latin1") === "PNG" && p.buf.length < 3 * 1024 * 1024);
  // Até quatro uploads por vez: preserva as prévias sem somar a latência de cada página.
  for (let i = 0; i < previews.length; i += 4) {
    await Promise.all(previews.slice(i, i + 4).map((p) => putFile(`${base}/pagina-${p.page}.png`, p.buf, "image/png")));
  }

  const kase = await prisma.contractCase.findFirst({ where: { id: v.caseId }, select: { clientId: true, title: true } });
  const nomeBase = `CONTRATO - v${String(v.versionNumber).padStart(3, "0")}`;
  const done = await prisma.$transaction(async (tx) => {
    const ok = await tx.contractRenderJob.updateMany({ where: { id: job.id, state: { in: ["SUBMITTED", "UNKNOWN"] } }, data: { state: "SUCCEEDED" } });
    if (ok.count !== 1) return false; // outra coleta concorrente chegou antes
    const art = await tx.contractArtifact.create({
      data: {
        ownerId: job.ownerId, caseId: v.caseId, versionId: v.id, clientId: kase?.clientId ?? null, role: "DRAFT", format: "PDF",
        fileName: `${nomeBase}.pdf`, mimeType: "application/pdf", sizeBytes: pdf.length, sha256: pdfHash, storagePath: `${base}/documento.pdf`, renderJobId: job.id,
        provenance: { source: "render_worker", jobId: job.jobId, engine: res.engine, fonts: res.fonts, docxSha256: job.docxSha256, limitations: res.limitations ?? [] } as Prisma.InputJsonValue,
      },
    });
    if (previews.length) {
      await tx.contractArtifact.createMany({
        data: previews.map((p) => ({
          ownerId: job.ownerId, caseId: v.caseId, versionId: v.id, clientId: kase?.clientId ?? null, role: "DRAFT", format: "PNG", visibility: "PRIVATE_ONLY",
          fileName: `${nomeBase} - pagina ${p.page}.png`, mimeType: "image/png", sizeBytes: p.buf.length, sha256: sha(p.buf), storagePath: `${base}/pagina-${p.page}.png`, renderJobId: job.id,
          provenance: { source: "render_worker_preview", jobId: job.jobId, page: p.page, mode: res.previewMode } as Prisma.InputJsonValue,
        })),
      });
    }
    await tx.contractRenderJob.update({
      where: { id: job.id },
      data: {
        engine: res.engine?.name ?? null, engineVersion: res.engine?.version ?? null, fontsFingerprint: res.fonts?.fingerprint ?? null,
        fontsMissing: fontesAusentes(res.fonts) as Prisma.InputJsonValue, pageCount: res.pageCount ?? null, pdfSha256: pdfHash,
        pdfArtifactId: art.id, previewCount: previews.length, completedAt: new Date(),
      },
    });
    if (!v.pdfHash) {
      await tx.contractDocumentVersion.update({
        where: { id: v.id },
        data: { pdfPath: `${base}/documento.pdf`, pdfHash, renderer: `${res.engine?.name ?? "?"} ${res.engine?.version ?? ""}`.trim().slice(0, 120) },
      });
    }
    await auditUpdate(tx as any, "ContractDocumentVersion", v.id, { pdfHash: v.pdfHash }, { pdfHash }, { origin: "JOB", reason: `RENDERED:${job.jobId}`, correlationId: v.caseId });
    return true;
  }, RENDER_INGEST_TX);
  if (!done) return { state: "ALREADY" };
  // Conclui a tarefa de envio que esperava o worker (deduplicado pela inbox).
  const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "document_render_submit", businessKey: renderSubmitKey(v.id) }, select: { id: true } });
  if (t) {
    await receiveProviderEvent(
      { ownerId: job.ownerId, provider: "document_render", environment: process.env.NODE_ENV === "production" ? "production" : "test", externalEventId: `${job.jobId}:SUCCEEDED`, eventType: "render.succeeded", taskId: t.id, versionId: v.id, payload: { jobId: job.jobId, pdfSha256: pdfHash } },
      { label: "worker:document-render", origin: "JOB" }
    );
  }
  // PDF novo → as regras determinísticas rodam de novo sobre o documento integral (Etapa 5).
  const { runDeterministicReviewSafe } = await import("@/lib/contract-review/runs");
  await runDeterministicReviewSafe(v.id, { id: null, label: "worker:document-render", origin: "JOB" });
  return { state: "SUCCEEDED" };
}

/** Adaptador document_render_collect: mesma coleta, quando o callback não veio. */
export async function runRenderCollect(ctx: OperationContext): Promise<OperationOutcome> {
  const m = /^render_collect:(rj_[a-f0-9]{32})$/.exec(ctx.task.businessKey);
  if (!m) return { type: "FAILED", failureClass: "DATA", code: "RENDER_BAD_TASK_KEY" };
  try {
    const r = await collectRenderResult(m[1]);
    if (r.state === "SUCCEEDED" || r.state === "ALREADY" || r.state === "STALE") return { type: "SUCCEEDED", checkpoint: { collect: r.state } };
    if (r.state === "PENDING") return { type: "FAILED", failureClass: "TRANSIENT", code: r.code ?? "RENDER_STILL_RUNNING" };
    return { type: "FAILED", failureClass: "DATA", code: r.code ?? "RENDER_FAILED" };
  } catch {
    return { type: "FAILED", failureClass: "TRANSIENT", code: "RENDER_WORKER_UNREACHABLE" };
  }
}

/** Tick: job sem resposta há mais de 3 min ganha uma tarefa de coleta (uma por job). */
export async function tickRender(ownerId: string, now: Date): Promise<number> {
  const jobs = await prisma.contractRenderJob.findMany({
    where: { ownerId, state: { in: ["SUBMITTED", "UNKNOWN"] }, submittedAt: { lt: new Date(now.getTime() - 3 * 60_000) } },
    select: { jobId: true, versionId: true, version: { select: { caseId: true } } },
    take: 50,
  });
  if (!jobs.length) return 0;
  return enqueueTasks(
    prisma,
    jobs.map((j) => ({ ownerId, channel: "OPERATION" as const, kind: "document_render_collect", caseId: j.version.caseId, versionId: j.versionId, businessKey: renderCollectKey(j.jobId), maxAttempts: 6 }))
  );
}

// ---------------------------------------------------------------------------
// Callback do worker
// ---------------------------------------------------------------------------

export async function handleRenderCallback(p: { callbackId: string; rawBody: string; timestamp: string | null; signature: string | null }): Promise<{ status: number; body: Record<string, unknown> }> {
  const cfg = renderConfig();
  if (!cfg.ok) return { status: 404, body: { error: "not_found" } };
  if (p.callbackId !== cfg.config.callbackId) return { status: 404, body: { error: "not_found" } };
  if (p.rawBody.length > 16 * 1024) return { status: 413, body: { error: "too_large" } };
  if (!verifyCallback(cfg.config.callbackSecret, p.timestamp, p.signature, p.rawBody)) return { status: 401, body: { error: "invalid_signature" } };
  let ev: any;
  try {
    ev = JSON.parse(p.rawBody);
  } catch {
    return { status: 400, body: { error: "invalid_json" } };
  }
  if (ev?.protocolVersion !== RENDER_PROTOCOL || typeof ev?.jobId !== "string" || !/^rj_[a-f0-9]{32}$/.test(ev.jobId)) return { status: 400, body: { error: "invalid_event" } };
  const { runWithOwner, runWithoutScope } = await import("@/lib/auth/owner-scope");
  // O dono vem do job gravado pelo próprio Finance, nunca do corpo.
  const job = await runWithoutScope(async () => prisma.contractRenderJob.findUnique({ where: { jobId: ev.jobId }, select: { ownerId: true, docxSha256: true } }));
  if (!job) return { status: 200, body: { ok: true, ignored: "unknown_job" } };
  if (ev.docxSha256 !== job.docxSha256) return { status: 200, body: { ok: true, ignored: "hash_mismatch" } };
  const r = await runWithOwner(job.ownerId, async () => {
    try {
      return await collectRenderResult(ev.jobId);
    } catch (e) {
      const { safeErrorCode } = await import("@/lib/contract-automation/operations");
      console.error(`[render/callback] coleta pendente (jobId=${ev.jobId}, code=${safeErrorCode(e)})`);
      return { state: "PENDING" as const, code: "COLLECT_ERROR" };
    }
  });
  // Não confirmar um retorno cuja coleta não foi concluída. O worker repete o MESMO callback HMAC;
  // idempotência/CAS cobrem a queda depois do commit. A agenda continua como recuperação adicional.
  return { status: r.state === "PENDING" ? 503 : 200, body: { ok: r.state !== "PENDING", state: r.state } };
}

// ---------------------------------------------------------------------------
// PDF congelado (garantia para o envio futuro — Etapa 7)
// ---------------------------------------------------------------------------

/**
 * Bytes EXATOS do PDF registrado na versão, conferidos pelo hash. O envio
 * para assinatura (Etapa 7) deve usar só isto — nunca renderizar de novo.
 * `expectedSha256` = hash que a pessoa aprovou.
 */
export async function frozenPdf(versionId: string, expectedSha256?: string): Promise<{ ok: true; pdf: Buffer; sha256: string } | { ok: false; error: string }> {
  const v = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId }, select: { pdfPath: true, pdfHash: true } });
  if (!v?.pdfPath || !v.pdfHash) return { ok: false, error: "Versão sem PDF registrado." };
  if (expectedSha256 && expectedSha256 !== v.pdfHash) return { ok: false, error: "O PDF aprovado não é o PDF registrado nesta versão." };
  const pdf = await getFile(v.pdfPath);
  if (sha(pdf) !== v.pdfHash) return { ok: false, error: "Integridade: o arquivo guardado não confere com o hash registrado." };
  return { ok: true, pdf, sha256: v.pdfHash };
}

/**
 * Lista gravada em `fontsMissing` (sem migração): o NOME de cada fonte ausente e, quando o worker informa,
 * a fonte usada no lugar — "Arial → Liberation Sans (mesmas métricas)". A ausência nunca é escondida.
 */
export function fontesAusentes(f: { missing?: string[]; substitutes?: { family: string; substitute: string | null; metricCompatible: boolean }[] } | null | undefined): string[] {
  const subs = new Map((f?.substitutes ?? []).map((s) => [s.family, s]));
  return (f?.missing ?? []).map((name) => {
    const s = subs.get(name);
    return s?.substitute ? `${name} → ${s.substitute}${s.metricCompatible ? " (mesmas métricas)" : " (substituta sem equivalência de métricas)"}` : name;
  });
}
