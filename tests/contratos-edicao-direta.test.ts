import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
const ctl = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => ctl.viewer }));
import { createHash, randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos } from "./support/contracts";
import { gerarPdf } from "./support/pdf-fixture";
import { getFile, putFile, removeFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { editView, saveEdit, type DirectEditInput } from "@/lib/contract-edit/service";
import { GET, POST } from "@/app/api/contratos/documentos/[versionId]/edicao/route";
import { approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { runDeterministicReview } from "@/lib/contract-review/runs";
let A: TestOwner, B: TestOwner;
const files: string[] = [];
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const actor = () => ({ id: A.id, email: A.email });
const dbVersion = (id: string) => runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id }, include: { terms: { include: { schedule: true } } } }));
const text = async (id: string) => partTexts(openDocx(await getFile((await dbVersion(id)).docxPath!)))[0].paragraphs;
async function fixture() {
  const model = await criarModelo(A, ["Customer: {{Representante legal}}.", "Payment due day {{Dia de vencimento}}.", "Services include campaigns."]);
  const g = await gerarVersao(A, model), lines = await text(g.versionId), pdf = gerarPdf([lines]);
  const path = `test-direct-edit/${A.id}/${g.versionId}.pdf`; files.push(path); await putFile(path, pdf, "application/pdf");
  await runWithoutScope(async () => {
    await prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { pdfPath: path, pdfHash: sha(pdf) } });
    await prisma.contractArtifact.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, role: "DRAFT", format: "PNG", fileName: "p1.png", mimeType: "image/png", sizeBytes: 1, sha256: "test", storagePath: `test-direct-edit/${g.versionId}.png`, visibility: "PRIVATE_ONLY", provenance: { page: 1 } } });
  });
  const v = await dbVersion(g.versionId);
  const input: DirectEditInput = { requestId: randomUUID(), expectedPdfHash: v.pdfHash!, expectedDocxHash: v.docxHash!, location: "corpo §3", before: lines[2], after: "Services include campaigns and reports." };
  return { ...g, model, lines, input };
}
const count = (caseId: string) => runWithoutScope(async () => ({ versions: await prisma.contractDocumentVersion.count({ where: { caseId } }), tasks: await prisma.contractAutomationTask.count({ where: { caseId } }), audit: await prisma.auditLog.count({ where: { correlationId: caseId } }) }));
const viewer = () => ({ ...A, name: "ADMIN", role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] });
const req = (id: string, input: unknown, origin = "http://local") => new NextRequest(`http://local/api/contratos/documentos/${id}/edicao`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify(input) });
beforeAll(async () => { A = await createOwner(); B = await createOwner(); });
afterAll(async () => { await destroyOwner(A); await destroyOwner(B); await limparArquivos(); for (const f of files) await removeFile(f).catch(() => {}); });
describe("edição humana no documento — PostgreSQL e PDF reais, sem IA/provedor", () => {
  it("extrai posições do PDF, associa o trecho exato e não expõe caminhos privados", async () => {
    const f = await fixture(), v = await asOwner(A, () => editView(f.versionId));
    expect(v.pages[0].boxes).toHaveLength(3);
    expect(v.pages[0].boxes[2]).toMatchObject({ location: "corpo §3", text: f.lines[2] });
    expect(v.pages[0].boxes[2].width).toBeGreaterThan(10);
    expect(JSON.stringify(v)).not.toContain("test-direct-edit/");
    expect(v.targets).toHaveLength(3);
  });
  it("salva o trecho, conserva a versão/modelo anteriores e não chama IA/assinatura/Drive/financeiro", async () => {
    const f = await fixture(), old = await dbVersion(f.versionId), before = await getFile(f.model.filePath);
    const r = await asOwner(A, () => saveEdit(f.versionId, f.input, actor()));
    expect(r.versionNumber).toBe(2); expect(await text(r.versionId)).toContain(f.input.after);
    expect(await text(f.versionId)).toContain(f.input.before);
    expect(await getFile(f.model.filePath)).toEqual(before);
    expect((await dbVersion(f.versionId)).pdfHash).toBe(old.pdfHash);
    const v = await dbVersion(r.versionId); expect(v.origin).toBe("PROPOSAL"); expect(v.status).toBe("DRAFT"); expect(v.pdfHash).toBeNull();
    const tasks = await runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { caseId: f.caseId } }));
    expect(tasks.filter((t) => ["AI", "CLICKSIGN", "DRIVE", "FINANCE"].includes(t.channel))).toEqual([]);
    expect(await runWithoutScope(async () => prisma.contractSignatureEnvelope.count({ where: { caseId: f.caseId } }))).toBe(0);
    expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: f.caseId } }))).toBe(0);
  });
  it("vencimento e nome atualizam a ficha e todas as ocorrências, preservando valores", async () => {
    const f = await fixture();
    const r = await asOwner(A, () => saveEdit(f.versionId, { ...f.input, location: "corpo §2", before: f.lines[1], after: "Payment due day 10." }, actor()));
    const v = await dbVersion(r.versionId); expect(v.terms.dueDay).toBe(10); expect(v.terms.schedule.every((s) => s.originalDueDate.getUTCDate() === 10)).toBe(true);
    expect(v.terms.totalCents).toBe((await dbVersion(f.versionId)).terms.totalCents);
    expect(await text(r.versionId)).toContain("Payment due day 10.");
    const f2 = await fixture();
    const r2 = await asOwner(A, () => saveEdit(f2.versionId, { ...f2.input, location: "corpo §1", before: f2.lines[0], after: "Customer: Maria Exemplo." }, actor()));
    expect(await text(r2.versionId)).toContain("Customer: Maria Exemplo.");
  });
  it("resposta perdida e dois salvamentos concorrentes geram uma só versão; requestId com outro texto é recusado", async () => {
    const f = await fixture(); const [a, b] = await Promise.all([asOwner(A, () => saveEdit(f.versionId, f.input, actor())), asOwner(A, () => saveEdit(f.versionId, f.input, actor()))]);
    expect(a.versionId).toBe(b.versionId);
    expect(await asOwner(A, () => saveEdit(f.versionId, f.input, actor()))).toEqual(a);
    expect((await count(f.caseId)).versions).toBe(2);
    await expect(asOwner(A, () => saveEdit(f.versionId, { ...f.input, after: "Another change." }, actor()))).rejects.toMatchObject({ status: 409, code: "REQUEST_CONFLICT" });
  });
  it("dois textos concorrentes: só um salva; o outro recebe conflito", async () => {
    const f = await fixture(); const rs = await Promise.allSettled([asOwner(A, () => saveEdit(f.versionId, f.input, actor())), asOwner(A, () => saveEdit(f.versionId, { ...f.input, requestId: randomUUID(), after: "Another change." }, actor()))]);
    expect(rs.filter((r) => r.status === "fulfilled")).toHaveLength(1); expect(rs.find((r) => r.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect((await count(f.caseId)).versions).toBe(2);
  });
  it("assinatura iniciada enquanto o salvamento espera a trava é revalidada, sem nova versão", async () => {
    const f = await fixture(), before = await count(f.caseId);
    let locked!: () => void, release!: () => void;
    const lockReady = new Promise<void>((r) => { locked = r; }), waitRelease = new Promise<void>((r) => { release = r; });
    const blocker = runWithoutScope(async () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${f.caseId} FOR UPDATE`;
      await tx.contractCase.update({ where: { id: f.caseId }, data: { signatureState: "SENT" } }); locked(); await waitRelease;
    }, { timeout: 20_000 }));
    await lockReady;
    const saving = asOwner(A, () => saveEdit(f.versionId, f.input, actor())); const checked = saving.catch((e) => e);
    try {
      let waiting = false;
      for (let i = 0; i < 400; i++) {
        const [{ n }] = await runWithoutScope(async () => prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'`);
        if (n > 0n) { waiting = true; break; }
        await new Promise((r) => setImmediate(r));
      }
      expect(waiting).toBe(true);
    } finally { release(); await blocker; }
    expect(await checked).toMatchObject({ status: 409 }); expect(await count(f.caseId)).toEqual(before);
  });
  it("PDF/DOCX/trecho defasado, campo inválido, outro dono e assinatura recusados sem escritas", async () => {
    const f = await fixture(), before = await count(f.caseId);
    for (const patch of [{ expectedPdfHash: "a".repeat(64) }, { expectedDocxHash: "b".repeat(64) }, { before: "Wrong paragraph" }, { after: "{{variable}}" }]) await expect(asOwner(A, () => saveEdit(f.versionId, { ...f.input, ...patch }, actor()))).rejects.toHaveProperty("status");
    await expect(asOwner(B, () => editView(f.versionId))).rejects.toMatchObject({ status: 404 });
    await expect(asOwner(B, () => saveEdit(f.versionId, f.input, actor()))).rejects.toMatchObject({ status: 404 });
    expect(await count(f.caseId)).toEqual(before);
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: f.caseId }, data: { signatureState: "SENT" } }));
    await expect(asOwner(A, () => saveEdit(f.versionId, f.input, actor()))).rejects.toMatchObject({ status: 409 });
    await expect(asOwner(A, () => editView(f.versionId))).rejects.toMatchObject({ status: 409 });
    expect(await count(f.caseId)).toEqual(before);
  });
  it("edição de versão aprovada revoga a aprovação e exige novo PDF/aprovação humana", async () => {
    const f = await fixture(); await asOwner(A, () => runDeterministicReview(f.versionId, { id: A.id, label: A.email, origin: "UI" }));
    const eligible = await asOwner(A, () => approvalEligibility(f.versionId)); expect(eligible?.eligible).toBe(true);
    const approval = await asOwner(A, () => approveVersion({ versionId: f.versionId, expectedPdfSha256: eligible!.pdfSha256!, expectedFingerprint: eligible!.fingerprint! }, { id: A.id, label: A.email, origin: "UI", canApprove: true })); expect(approval.ok).toBe(true);
    const r = await asOwner(A, () => saveEdit(f.versionId, f.input, actor()));
    expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: f.caseId, revokedAt: null } }))).toBe(0);
    expect((await asOwner(A, () => approvalEligibility(r.versionId)))?.eligible).toBe(false);
  });
  it("rota exige sessão/permissão/origem e valida payload, sem escrita", async () => {
    const f = await fixture(), params = { params: Promise.resolve({ versionId: f.versionId }) }, before = await count(f.caseId);
    ctl.viewer = null; expect((await asOwner(A, () => GET(req(f.versionId, {}), params))).status).toBe(401);
    ctl.viewer = { ...viewer(), role: "VIEWER" }; expect((await asOwner(A, () => POST(req(f.versionId, f.input), params))).status).toBe(403);
    ctl.viewer = viewer(); expect((await asOwner(A, () => POST(req(f.versionId, f.input, "http://attacker"), params))).status).toBe(403);
    expect((await asOwner(A, () => POST(req(f.versionId, { ...f.input, actorId: A.id }), params))).status).toBe(400);
    expect((await asOwner(B, () => POST(req(f.versionId, f.input), params))).status).toBe(404);
    expect(await count(f.caseId)).toEqual(before);
  });
});
