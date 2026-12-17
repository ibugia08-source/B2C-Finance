import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
vi.hoisted(() => {
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55439/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55439/b2c_finance_test";
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
import { createHash } from "crypto";
import { iniciarProxyComAtraso } from "./support/latency-proxy";
import { prisma, createOwner, destroyOwner, asOwner, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { collectRenderResult, renderJobId, RENDER_INGEST_TX, setRenderHttpForTests } from "@/lib/contract-render/finance";
let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>, owner: TestOwner;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const pdf = Buffer.from("%PDF-1.4\n% fixture local\n");
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfVIAAAAASUVORK5CYII=", "base64");
const timeout = RENDER_INGEST_TX.timeout;
beforeAll(async () => { proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55439 }); owner = await createOwner();
  process.env.CONTRACT_RENDER_URL = "http://127.0.0.1:9876"; process.env.CONTRACT_RENDER_TOKEN = "t".repeat(40); process.env.CONTRACT_RENDER_CALLBACK_SECRET = "s".repeat(40); process.env.CONTRACT_RENDER_CALLBACK_ID = "id-local-de-testes-render";
});
afterAll(async () => { proxy.definirAtraso(0); setRenderHttpForTests(null); RENDER_INGEST_TX.timeout = timeout; await destroyOwner(owner); await limparArquivos(); await prisma.$disconnect(); await proxy.fechar(); });
async function prepare() {
  const template = await criarModelo(owner);
  const g = await asOwner(owner, () => generateCaseDocument({ template, name: "Render com latência local", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, actor: { id: owner.id, email: owner.email } }));
  if (!g.ok) throw new Error(g.error);
  const v = await asOwner(owner, async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }));
  const job = await asOwner(owner, async () => prisma.contractRenderJob.create({ data: { ownerId: owner.id, versionId: v.id, jobId: renderJobId(v.id, 1), docxSha256: v.docxHash!, attempt: 1 } }));
  setRenderHttpForTests(async (u) => Response.json(u.endsWith("/result") ? { jobId: job.jobId, docxSha256: v.docxHash, pdfSha256: sha(pdf), pdfBase64: pdf.toString("base64"), pageCount: 20, engine: { name: "teste", version: "1" }, fonts: { checked: true, missing: [], fingerprint: "test" }, previews: Array.from({ length: 20 }, (_, n) => ({ page: n + 1, pngBase64: png.toString("base64"), sha256: sha(png) })), previewMode: "teste", limitations: [] } : { state: "SUCCEEDED", docxSha256: v.docxHash }));
  return { ...g, job };
}
describe("coleta em lote com banco lento", () => {
  it("20 prévias + PDF, 420 ms por ida, concorrência: um PDF, 20 PNG, nenhuma aprovação", async () => {
    const g = await prepare(); proxy.zerarContagem(); proxy.definirAtraso(420); const start = Date.now();
    let results; try { results = await Promise.all([1, 2].map(() => asOwner(owner, () => collectRenderResult(g.job.jobId)))); } finally { proxy.definirAtraso(0); }
    console.log(`RENDER_LENTO ${JSON.stringify({ ms: Date.now() - start, idas: proxy.pedacos, results })}`);
    expect(results!.map((r) => r.state).sort()).toEqual(["ALREADY", "SUCCEEDED"]);
    const counts = await asOwner(owner, async () => Promise.all([prisma.contractArtifact.count({ where: { versionId: g.versionId, format: "PDF" } }), prisma.contractArtifact.count({ where: { versionId: g.versionId, format: "PNG" } }), prisma.contractApproval.count({ where: { versionId: g.versionId } })]));
    expect(counts).toEqual([1, 20, 0]);
  }, 180000);
  it("expiração real desfaz tudo; retomada preserva os mesmos hashes e não reenvia DOCX", async () => {
    const g = await prepare(); RENDER_INGEST_TX.timeout = 1000; proxy.definirAtraso(420);
    try { await expect(asOwner(owner, () => collectRenderResult(g.job.jobId))).rejects.toMatchObject({ code: "P2028" }); }
    finally { proxy.definirAtraso(0); RENDER_INGEST_TX.timeout = timeout; }
    expect(await asOwner(owner, async () => prisma.contractArtifact.count({ where: { versionId: g.versionId } }))).toBe(0);
    expect((await asOwner(owner, async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }))).pdfHash).toBeNull();
    expect(await asOwner(owner, () => collectRenderResult(g.job.jobId))).toEqual({ state: "SUCCEEDED" });
    expect((await asOwner(owner, async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } }))).pdfHash).toBe(sha(pdf));
  }, 120000);
});
