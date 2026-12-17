import { createHmac, timingSafeEqual } from "crypto";

/**
 * PROTOCOLO FINANCE ↔ WORKER DE RENDERIZAÇÃO (Etapa 4), versão "1".
 * Implementação do worker: workers/document-renderer (mesmo protocolo).
 *
 * Finance → worker (Bearer CONTRACT_RENDER_TOKEN):
 *   POST /v1/jobs                {protocolVersion, jobId, docxSha256, docxBase64}
 *        → 202/200 {jobId, state}; mesmo jobId + mesmo hash = mesmo job
 *          (idempotente); mesmo jobId + outro hash = 409.
 *   GET  /v1/jobs/{jobId}        → {jobId, state, docxSha256, failureCode?}
 *   GET  /v1/jobs/{jobId}/result → {jobId, docxSha256, pdfBase64, pdfSha256,
 *                                   pageCount, engine, fonts, previews[]}
 * Worker → Finance (HMAC-SHA256 com CONTRACT_RENDER_CALLBACK_SECRET):
 *   POST /api/webhooks/document-render/{CONTRACT_RENDER_CALLBACK_ID}
 *        headers X-B2C-Render-Timestamp e X-B2C-Render-Signature: v1=<hex>
 *        assinatura = HMAC(secret, `${timestamp}.${corpo bruto}`)
 *        corpo: {protocolVersion, jobId, docxSha256, state, failureCode?}
 *   O callback NÃO carrega o PDF (limite de corpo das funções): o Finance
 *   busca o resultado no worker e confere os hashes.
 */

export const RENDER_PROTOCOL = "1";
export const CALLBACK_TOLERANCE_SECONDS = 300;
export const MAX_PDF_BYTES = 25 * 1024 * 1024;
export const MAX_PREVIEWS = 20;

export type WorkerJobState = "QUEUED" | "RUNNING" | "SUCCEEDED" | "FAILED";

export type WorkerResult = {
  jobId: string;
  docxSha256: string;
  pdfBase64: string;
  pdfSha256: string;
  pageCount: number;
  engine: { name: string; version: string };
  /** `substitutes` (worker de 26/10/2026 em diante): fonte usada no lugar e se é equivalente métrico. */
  fonts: { fingerprint: string; missing: string[]; checked: boolean; substitutes?: { family: string; substitute: string | null; metricCompatible: boolean }[] };
  previews: { page: number; pngBase64: string; sha256: string }[];
  previewMode: string;
  limitations: string[];
};

export function signCallback(secret: string, timestamp: string, rawBody: string): string {
  return `v1=${createHmac("sha256", secret).update(`${timestamp}.${rawBody}`).digest("hex")}`;
}

export function verifyCallback(secret: string, timestamp: string | null, signature: string | null, rawBody: string, now = Date.now()): boolean {
  if (!timestamp || !signature || !/^\d{10}$/.test(timestamp)) return false;
  if (Math.abs(now / 1000 - Number(timestamp)) > CALLBACK_TOLERANCE_SECONDS) return false;
  const esperado = Buffer.from(signCallback(secret, timestamp, rawBody));
  const recebido = Buffer.from(signature);
  return esperado.length === recebido.length && timingSafeEqual(esperado, recebido);
}
