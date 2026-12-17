import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos } from "./support/contracts";
import { retireCoveredFormFailures, retireObsoleteAiTasks } from "@/lib/contract-automation/engine";
import { retryAttentionTask } from "@/lib/contract-automation/attention";
import { buildAiContext } from "@/lib/contract-automation/ai";
import { hashLeaseToken } from "@/lib/contract-automation/lease";
import { sendMessage } from "@/lib/contract-chat/service";

vi.mock("next/cache", () => ({ revalidatePath: vi.fn(), revalidateTag: vi.fn() }));
let owner: TestOwner;
let template: Awaited<ReturnType<typeof criarModelo>>;
const actor = { origin: "JOB" as const, label: "teste-local" };
const scope = <T>(f: () => Promise<T>) => asOwner(owner, f);
beforeAll(async () => { owner = await createOwner(); template = await criarModelo(owner); });
afterAll(async () => { await destroyOwner(owner); await limparArquivos(); });
const task = (extra: Record<string, any> = {}) => prisma.contractAutomationTask.create({ data: {
  ownerId: owner.id, channel: "AI", kind: "editor", businessKey: randomUUID(), state: "NEEDS_ATTENTION",
  failureCode: "AI_BUDGET_EXCEEDED", failureClass: "DATA", input: { request: "pedido preservado" }, result: { preserved: true }, ...extra,
} });
async function replaced() {
  const old = await gerarVersao(owner, template);
  const current = await gerarVersao(owner, template, old.caseId);
  return { old, current };
}
async function forms() {
  const connection = await prisma.contractIntegrationConnection.upsert({ where: { ownerId_provider: { ownerId: owner.id, provider: "GOOGLE" } }, update: { state: "ACTIVE" }, create: { ownerId: owner.id, provider: "GOOGLE", state: "ACTIVE" } });
  const fc = await prisma.contractFormConnection.create({ data: { ownerId: owner.id, connectionId: connection.id, formId: randomUUID(), state: "ACTIVE", cutoffAt: new Date("2026-10-27T10:00Z"), cursorAt: new Date("2026-10-27T12:00Z") } });
  const w = await prisma.contractFormSyncWindow.create({ data: { id: `fsw_${randomUUID().replace(/-/g, "").slice(0, 24)}`, ownerId: owner.id, formConnectionId: fc.id, windowKey: randomUUID(), state: "FAILED", mode: "INCREMENTAL", startedAt: new Date("2026-10-27T12:30Z"), filterFrom: new Date("2026-10-27T11:50Z"), failureCode: "GOOGLE_TOKEN_REVOKED_OR_EXPIRED" } });
  const t = await task({ channel: "OPERATION", kind: "forms_sync_page", businessKey: `forms_sync_page:${w.id}:0`, failureClass: "AUTH", failureCode: w.failureCode });
  return { connection, fc, w, t };
}
async function coverage(f: Awaited<ReturnType<typeof forms>>, filterFrom = f.w.filterFrom) {
  await prisma.contractFormConnection.update({ where: { id: f.fc.id }, data: { cursorAt: new Date("2026-10-27T13:00Z") } });
  await prisma.contractFormSyncWindow.create({ data: { ownerId: owner.id, formConnectionId: f.fc.id, windowKey: randomUUID(), state: "COMPLETED", mode: "INCREMENTAL", startedAt: new Date("2026-10-27T13:00Z"), filterFrom, completedAt: new Date() } });
}

describe("alertas antigos, sem editar contratos nem repetir efeitos", () => {
  it("encerra uma vez em concorrência, preservando a falha e o contrato assinado", () => scope(async () => {
    const { old, current } = await replaced();
    await prisma.contractDocumentVersion.update({ where: { id: current.versionId }, data: { status: "SIGNED" } });
    await prisma.contractCase.update({ where: { id: old.caseId }, data: { signatureState: "FULLY_SIGNED" } });
    const t = await task({ caseId: old.caseId, versionId: old.versionId });
    const before = await prisma.contractCase.findUnique({ where: { id: old.caseId }, include: { versions: true } });
    expect((await Promise.all([retireObsoleteAiTasks(owner.id, actor), retireObsoleteAiTasks(owner.id, actor)])).reduce((a, b) => a + b)).toBe(1);
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: t.id } })).toMatchObject({ state: "STALE", failureCode: t.failureCode, input: t.input, result: t.result, attempt: t.attempt });
    expect(await prisma.auditLog.count({ where: { entityId: t.id, reason: "VERSION_SUPERSEDED" } })).toBe(1);
    expect(await prisma.contractCase.findUnique({ where: { id: old.caseId }, include: { versions: true } })).toEqual(before);
    expect(await retireObsoleteAiTasks(owner.id, actor)).toBe(0);
  }));
  it("não apaga alerta atual, lease ativo ou operação externa incerta", () => scope(async () => {
    const { old, current } = await replaced();
    const rows = await Promise.all([
      task({ versionId: current.versionId, caseId: current.caseId }),
      task({ versionId: old.versionId, caseId: old.caseId, state: "LEASED", leaseTokenHash: hashLeaseToken("ativo"), leaseExpiresAt: new Date(Date.now() + 60000) }),
      task({ versionId: old.versionId, caseId: old.caseId, channel: "OPERATION", kind: "clicksign_notify", state: "NEEDS_RECONCILIATION" }),
    ]);
    await retireObsoleteAiTasks(owner.id, actor);
    expect(await prisma.contractAutomationTask.findMany({ where: { id: { in: rows.map(t => t.id) } }, orderBy: { id: "asc" } })).toEqual([...rows].sort((a, b) => a.id.localeCompare(b.id)));
  }));
  it("recusa repetir uma edição substituída sem mudar o banco", () => scope(async () => {
    const { old } = await replaced();
    const t = await task({ versionId: old.versionId, caseId: old.caseId });
    expect(await retryAttentionTask(t.id, actor)).toMatchObject({ ok: false });
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: t.id } })).toEqual(t);
  }));
  it("não entrega contexto de IA para edição de contrato enviado", () => scope(async () => {
    const g = await gerarVersao(owner, template);
    await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "SENT" } });
    const t = await task({ caseId: g.caseId, versionId: g.versionId, state: "LEASED", leaseTokenHash: hashLeaseToken("token-local"), leaseExpiresAt: new Date(Date.now() + 60000) });
    await expect(buildAiContext({ taskId: t.id, leaseToken: "token-local", actor })).rejects.toMatchObject({ status: 409 });
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: t.id } })).toMatchObject({ state: "STALE", failureCode: "DOCUMENT_PROTECTED", contextIssuedAt: null });
  }));
  it("recusa novo pedido de edição no chat assinado antes de criar conversa ou tarefa", () => scope(async () => {
    const g = await gerarVersao(owner, template);
    await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "FULLY_SIGNED" } });
    const input = { baseVersionId: g.versionId, clientMessageId: randomUUID(), text: "Altere a cláusula primeira para outro texto." };
    await expect(sendMessage(g.caseId, input, { id: owner.id, label: owner.email, canEdit: true })).rejects.toMatchObject({ status: 409, code: "document_protected" });
    expect(await prisma.contractConversation.count({ where: { caseId: g.caseId } })).toBe(0);
    expect(await prisma.contractAutomationTask.count({ where: { caseId: g.caseId } })).toBe(0);
  }));
  it("reconectar não encerra falha sem sincronização concluída cobrindo o intervalo", () => scope(async () => {
    const f = await forms();
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(0);
    await prisma.contractFormConnection.update({ where: { id: f.fc.id }, data: { cursorAt: new Date("2026-10-27T13:00Z") } });
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(0);
    await coverage(f, new Date("2026-10-27T12:40Z"));
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(0);
    await coverage(f);
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(1);
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: f.t.id } })).toMatchObject({ state: "CANCELED", failureCode: f.t.failureCode, input: f.t.input });
    expect(await prisma.contractFormSyncWindow.findUnique({ where: { id: f.w.id } })).toEqual(f.w);
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(0);
    expect(await prisma.auditLog.count({ where: { entityId: f.t.id, reason: "FORMS_FAILURE_COVERED_BY_CURSOR" } })).toBe(1);
  }));
  it("sem conexão ativa mantém atenção e bloqueia tentativa sem alterar dados", () => scope(async () => {
    const f = await forms(); await coverage(f);
    await prisma.contractIntegrationConnection.update({ where: { id: f.connection.id }, data: { state: "NEEDS_RECONNECT" } });
    expect(await retireCoveredFormFailures(owner.id, actor)).toBe(0);
    expect(await retryAttentionTask(f.t.id, actor)).toMatchObject({ ok: false, error: expect.stringContaining("Reconecte") });
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: f.t.id } })).toEqual(f.t);
  }));
  it("janela encerrada não vira falso sucesso por nova tentativa", () => scope(async () => {
    const f = await forms();
    expect(await retryAttentionTask(f.t.id, actor)).toMatchObject({ ok: false, error: expect.stringContaining("encerrada") });
    expect(await prisma.contractAutomationTask.findUnique({ where: { id: f.t.id } })).toEqual(f.t);
  }));
});
