import { beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

const mocks = vi.hoisted(() => ({
  viewer: null as any,
  findVersion: vi.fn(), findJob: vi.fn(), findTask: vi.fn(), enabled: vi.fn(), run: vi.fn(), collect: vi.fn(),
}));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => mocks.viewer }));
vi.mock("@/lib/prisma", () => ({ prisma: { contractDocumentVersion: { findFirst: mocks.findVersion }, contractRenderJob: { findFirst: mocks.findJob }, contractAutomationTask: { findFirst: mocks.findTask } } }));
vi.mock("@/lib/contract-automation/engine", () => ({ automationEnabled: mocks.enabled }));
vi.mock("@/lib/contract-integrations/run-now", () => ({ runOperationNow: mocks.run }));
vi.mock("@/lib/contract-render/finance", () => ({ collectRenderResult: mocks.collect, renderSubmitKey: (id: string) => `render_submit:${id}` }));
vi.mock("@/lib/contract-automation/operations", () => ({ safeErrorCode: () => "SAFE_TEST_ERROR" }));
import { advancePreview } from "@/lib/contract-render/advance";
import { POST } from "@/app/api/contratos/dossies/[caseId]/preparar-previa/route";
const actor = { userId: "user", email: "pessoa@example.test" };
const version = { id: "version123", ownerId: "owner", status: "DRAFT", pdfHash: null, case: { signatureState: "NOT_SENT" } };
const call = (body: unknown = { versionId: version.id }, origin = "http://local") => POST(new NextRequest("http://local/api/contratos/dossies/case123/preparar-previa", { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(body) }), { params: Promise.resolve({ caseId: "case123" }) });
beforeEach(() => {
  vi.resetAllMocks(); mocks.viewer = { id: "user", role: "ADMIN", email: actor.email, permissions: [] };
  mocks.findVersion.mockResolvedValue(version); mocks.enabled.mockResolvedValue(true); mocks.findJob.mockResolvedValue(null); mocks.findTask.mockResolvedValue({ id: "task" });
});
describe("prévia: apenas conversão existente e autorizada", () => {
  it("sessão/permissão/origem/entrada recusadas antes de banco ou efeito", async () => {
    mocks.viewer = null; expect((await call()).status).toBe(401);
    mocks.viewer = { id: "user", role: "VIEWER", permissions: [] }; expect((await call()).status).toBe(403);
    mocks.viewer = { id: "user", role: "ADMIN", permissions: [] }; expect((await call(undefined, "https://outro.test")).status).toBe(403);
    expect((await call({ versionId: version.id, taskId: "outro" })).status).toBe(400);
    expect(mocks.findVersion).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("PDF congelado (inclusive assinado) retorna pronto antes de qualquer operação", async () => {
    mocks.findVersion.mockResolvedValue({ ...version, status: "SIGNED", pdfHash: "hash" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "READY" });
    expect(mocks.findJob).not.toHaveBeenCalled(); expect(mocks.collect).not.toHaveBeenCalled(); expect(mocks.run).not.toHaveBeenCalled();
  });
  it.each(["SIGNED", "APPROVED", "SUPERSEDED"])("versão %s sem PDF não inicia conversão", async (status) => {
    mocks.findVersion.mockResolvedValue({ ...version, status });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled(); expect(mocks.findJob).not.toHaveBeenCalled();
  });
  it("envelope já em envio e versão antiga são preservados", async () => {
    mocks.findVersion.mockResolvedValueOnce({ ...version, case: { signatureState: "SENT" } });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    mocks.findVersion.mockResolvedValueOnce(version).mockResolvedValueOnce({ id: "newer" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.findJob).not.toHaveBeenCalled();
  });
  it("C47 desligado não inicia; coleta já solicitada conclui sem religar a flag", async () => {
    mocks.enabled.mockResolvedValue(false);
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.findJob.mockResolvedValue({ jobId: "job", state: "SUBMITTED" }); mocks.collect.mockResolvedValue({ state: "SUCCEEDED" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "READY" });
    expect(mocks.collect).toHaveBeenCalledTimes(1); expect(mocks.collect).toHaveBeenCalledWith("job"); expect(mocks.run).not.toHaveBeenCalled();
  });
  it("ALREADY de job obsoleto não afirma que há PDF", async () => {
    mocks.findJob.mockResolvedValue({ jobId: "job", state: "SUBMITTED" }); mocks.collect.mockResolvedValue({ state: "ALREADY" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it("UNKNOWN + worker sem o job (404): reenvia só pela tarefa viva e no prazo dela; com a flag desligada, para", async () => {
    mocks.findJob.mockResolvedValue({ jobId: "job", state: "UNKNOWN" }); mocks.collect.mockResolvedValue({ state: "FAILED", code: "WORKER_JOB_NOT_FOUND" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "PENDING" });
    expect(mocks.findTask.mock.calls[0][0].where).toMatchObject({ kind: "document_render_submit", versionId: version.id, businessKey: `render_submit:${version.id}`, state: { in: ["PENDING", "RETRY_SCHEDULED"] }, availableAt: { lte: expect.any(Date) } });
    expect(mocks.run).toHaveBeenCalledTimes(1); expect(mocks.run).toHaveBeenCalledWith("task", actor, 1);
    // Fora do prazo do recuo, mas tarefa viva: só acompanha.
    mocks.run.mockClear(); mocks.findTask.mockReset(); mocks.findTask.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: "task" });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "PENDING" });
    expect(mocks.run).not.toHaveBeenCalled();
    // Nenhuma tarefa viva (tentativas esgotadas/conciliação): para sem reenviar.
    mocks.findTask.mockReset(); mocks.findTask.mockResolvedValue(null);
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled();
    // Flag desligada: reenviar é efeito novo, então não acontece.
    mocks.findTask.mockResolvedValue({ id: "task" }); mocks.enabled.mockResolvedValue(false);
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled();
  });
  it.each([
    ["SUBMITTED", "WORKER_JOB_NOT_FOUND"],
    ["UNKNOWN", "RENDER_FAILED"],
    ["UNKNOWN", "WORKER_HASH_MISMATCH"],
  ])("job %s com falha %s continua parando sem reenviar", async (state, code) => {
    mocks.findJob.mockResolvedValue({ jobId: "job", state }); mocks.collect.mockResolvedValue({ state: "FAILED", code });
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "STOPPED" });
    expect(mocks.run).not.toHaveBeenCalled(); expect(mocks.findTask).not.toHaveBeenCalled();
  });
  it("executa somente uma tarefa de render já existente e respeita a disponibilidade", async () => {
    expect(await advancePreview("case123", version.id, actor)).toEqual({ state: "PENDING" });
    expect(mocks.findTask.mock.calls[0][0].where).toMatchObject({ kind: "document_render_submit", versionId: version.id, state: { in: ["PENDING", "RETRY_SCHEDULED"] }, availableAt: { lte: expect.any(Date) } });
    expect(mocks.run).toHaveBeenCalledTimes(1); expect(mocks.run).toHaveBeenCalledWith("task", actor, 1);
  });
  it("erro no servidor retorna 503 seguro; não inicia outra tentativa nesta requisição", async () => {
    mocks.run.mockRejectedValue(new Error("segredo do provedor")); const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try { const r = await call(); expect(r.status).toBe(503); expect(await r.text()).not.toContain("segredo"); expect(mocks.run).toHaveBeenCalledTimes(1); expect(log.mock.calls.flat().join()).not.toContain("segredo"); } finally { log.mockRestore(); }
  });
});
