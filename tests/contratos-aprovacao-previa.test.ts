import { beforeAll, afterAll, it, expect, vi } from "vitest";
const session = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return { can: hasPermission, requirePagePermission: async () => session.viewer, tryPermission: async () => session.viewer, getViewer: async () => session.viewer, NO_PERMISSION: { ok: false, error: "Sem permissão." } };
});
vi.mock("next/cache", () => ({ revalidatePath() {}, revalidateTag() {} }));
import { isValidElement, type ReactNode } from "react";
import { createHash } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, versaoLegada, limparArquivos } from "./support/contracts";
import { putFile, removeFile } from "@/lib/storage";
import { runDeterministicReview } from "@/lib/contract-review/runs";
import DossiePage from "@/app/contratos/dossies/[caseId]/page";
import { ApproveContract } from "@/app/contratos/dossies/[caseId]/approve-contract";
import { ApprovalPanel } from "@/app/contratos/dossies/[caseId]/dossier-panels";
import { SimplePreview } from "@/app/contratos/dossies/[caseId]/simple-preview";
import { approvalLiveStatus, snapshotSignature, stillMoving, stopReason, type LiveSnapshot } from "@/lib/contracts/live-refresh";
let A: TestOwner, g: Awaited<ReturnType<typeof gerarVersao>>, pdfPath: string;
function elements(n: ReactNode): any[] { if (Array.isArray(n)) return n.flatMap(elements); if (!isValidElement(n)) return []; const p = n.props as any; return [n, ...elements(p.children)]; }
beforeAll(async () => {
  A = await createOwner(); session.viewer = { ...A, role: "ADMIN", permissions: [] };
  g = await gerarVersao(A, await criarModelo(A));
  const b = Buffer.from("%PDF-1.4\n% sintético, teste de aprovação na prévia\n"); pdfPath = `test-approved-preview/${A.id}.pdf`; await putFile(pdfPath, b, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { pdfPath, pdfHash: createHash("sha256").update(b).digest("hex") } }));
  await asOwner(A, () => runDeterministicReview(g.versionId, { id: A.id, label: A.email, origin: "UI" }));
});
afterAll(async () => { await destroyOwner(A); await limparArquivos(); await removeFile(pdfPath); });
const page = (visao?: string) => asOwner(A, () => DossiePage({ params: Promise.resolve({ caseId: g.caseId }), searchParams: Promise.resolve({ etapa: "revisao", visao }) }));
it("prévia recebe uma confirmação elegível vinculada ao PDF atual, sem aprovação pela leitura", async () => {
  const e = elements(await page()), preview = e.find((x) => x.type === SimplePreview);
  expect(preview.props.approve.type).toBe(ApproveContract);
  expect(preview.props.approve.props).toMatchObject({ versionId: g.versionId, eligible: true, approvedBy: null });
  expect(preview.props.approve.props.signatureHref).toBe(`/contratos/dossies/${g.caseId}?etapa=assinatura`);
  expect(preview.props.approve.props.detailsHref).toBeUndefined();
  expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: g.caseId } }))).toBe(0);
});
it("link técnico antigo usa o mesmo botão; navegação principal e destino da aprovação deixam o modo completo", async () => {
  const e = elements(await page("completa"));
  expect(e.filter((x) => x.type === ApproveContract)).toHaveLength(1); expect(e.filter((x) => x.type === ApprovalPanel)).toHaveLength(0);
  expect(e.filter((x) => x.props.href === "#aprovacao")).toHaveLength(0);
  const nav = e.find((x) => x.type === "nav" && x.props["aria-label"] === "Etapas do contrato");
  const urls = elements(nav).map((x) => x.props.href).filter(Boolean); expect(urls).toHaveLength(3); expect(urls.every((x: string) => !x.includes("visao="))).toBe(true);
  expect(e.find((x) => x.type === ApproveContract).props.signatureHref).not.toContain("visao=");
});
it("acervo/edição externa preserva o painel de aprovação legado", async () => {
  await versaoLegada(g); const e = elements(await page("completa")); expect(e.filter((x) => x.type === ApprovalPanel)).toHaveLength(1); expect(e.filter((x) => x.type === ApproveContract)).toHaveLength(0);
});
it("aprovação que fica pronta depois do PDF provoca atualização na mesma página", () => {
  const status = (codes: string[]) => approvalLiveStatus({ eligible: false, activeApproval: null, reasons: codes.map((code) => ({ code })) });
  expect(status(["REVIEW_OUTDATED"])).toBe("WAITING"); expect(status(["DETERMINISTIC_NOT_RUN"])).toBe("WAITING"); expect(status(["INTEGRITY"])).toBe("BLOCKED");
  const snap: LiveSnapshot = { versionId: "v1", currentVersionId: "v1", hasPdf: true, pdfSha256: "hash", steps: [{ key: "pdf", state: "done" }], complete: true, approvalStatus: status(["REVIEW_OUTDATED"]) };
  expect(stillMoving(snap)).toBe(true); expect(stopReason({ snapshot: snap, openVersionId: "v1", errors: 0, polls: 1, elapsedMs: 1000 })).toBeNull();
  const ready = { ...snap, approvalStatus: approvalLiveStatus({ eligible: true, activeApproval: null, reasons: [] }) };
  expect(snapshotSignature(snap)).not.toBe(snapshotSignature(ready)); expect(stillMoving(ready)).toBe(false); expect(stopReason({ snapshot: ready, openVersionId: "v1", errors: 0, polls: 2, elapsedMs: 3000 })).toBe("COMPLETE");
  expect(approvalLiveStatus({ eligible: false, activeApproval: { id: "ap" }, reasons: [] })).toBe("APPROVED");
});
