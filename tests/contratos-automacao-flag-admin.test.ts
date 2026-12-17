import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { prisma, createOwner, destroyOwner, runWithoutScope, type TestOwner } from "./support/db";
import { runWithPrincipal, type Principal } from "@/lib/auth/owner-scope";

/**
 * Administração da flag `contract_automation` pela tela (lacuna de produção de 30/10/2026).
 * Banco de testes local. Confere: recusa sem mutação, CAS/idempotência, auditoria na mesma transação
 * (rollback se a trilha falhar), concorrência, isolamento por workspace, principal humano na action e
 * que nada além da linha da flag muda (outras flags, Forms, fila, travas de Drive/financeiro/Clicksign).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

let falharAuditoria = false;
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      if (falharAuditoria) throw new Error("falha simulada da trilha");
      return real.auditUpdate(...a);
    },
  };
});

import { AUTOMATION_FLAG } from "@/lib/contract-automation/engine";
import { CONFIRMACAO, automationFlagStatus, setAutomationFlag } from "@/lib/contract-automation/flag-admin";
import { setContractAutomationFlagAction } from "@/lib/actions/contract-integrations";
import { contractFinanceEnabled } from "@/lib/contract-finance/config";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";
import { signatureEnvironmentAllowed } from "@/lib/clicksign/environment";

const donos: TestOwner[] = [];
afterAll(async () => {
  await runWithoutScope(async () => {
    for (const o of donos) {
      const ws = await prisma.workspace.findUnique({ where: { ownerId: o.id } });
      if (ws) {
        await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
        await prisma.workspace.delete({ where: { id: ws.id } });
      }
    }
  });
  for (const o of donos) await destroyOwner(o);
});
beforeEach(() => { falharAuditoria = false; });

async function cenario() {
  const o = await createOwner();
  donos.push(o);
  const ws = await runWithoutScope(async () => {
    const w = await prisma.workspace.create({ data: { name: "WS flag", ownerId: o.id } });
    await prisma.featureFlag.create({ data: { workspaceId: w.id, key: "ledger_enabled", enabled: false } });
    return w;
  });
  return { o, ws, actor: { id: o.id, email: o.email, origin: "UI" as const, ownerId: o.id } };
}
const flag = (wsId: string) => runWithoutScope(async () => prisma.featureFlag.findUnique({ where: { workspaceId_key: { workspaceId: wsId, key: AUTOMATION_FLAG } } }));
const trilha = (wsId: string) => runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "FeatureFlag", entityId: `${wsId}:${AUTOMATION_FLAG}` }, orderBy: { createdAt: "asc" } }));
const ligar = (extra: Partial<{ expectedEnabled: unknown; confirmation: unknown; reason: unknown }> = {}) => ({ enabled: true, expectedEnabled: false, confirmation: CONFIRMACAO.ligar, reason: "piloto do Forms contínuo", ...extra });

describe("flag contract_automation pela tela", () => {
  it("recusa sem mutação: confirmação errada, sem motivo, tipos inválidos ou ator não-UI", async () => {
    const { ws, actor } = await cenario();
    const casos = [
      setAutomationFlag(ligar({ confirmation: "ligar automação" }), actor),
      setAutomationFlag(ligar({ confirmation: CONFIRMACAO.desligar }), actor),
      setAutomationFlag(ligar({ reason: "  " }), actor),
      setAutomationFlag({ ...ligar(), enabled: "true" }, actor),
      setAutomationFlag(ligar({ expectedEnabled: "false" }), actor),
      setAutomationFlag(ligar(), { ...actor, origin: "API" as any }),
    ];
    for (const r of await Promise.all(casos)) expect(r).toMatchObject({ ok: false, code: "INVALID" });
    expect(await flag(ws.id)).toBeNull();
    expect(await trilha(ws.id)).toHaveLength(0);
  });

  it("liga e desliga com CAS, idempotência e uma linha de auditoria por troca real", async () => {
    const { ws, actor } = await cenario();
    expect(await setAutomationFlag(ligar(), actor)).toEqual({ ok: true, changed: true, enabled: true });
    expect((await flag(ws.id))?.enabled).toBe(true);
    // Pedido do estado que já vale: nada gravado.
    expect(await setAutomationFlag(ligar({ expectedEnabled: true }), actor)).toEqual({ ok: true, changed: false, enabled: true });
    // Estado lido desatualizado: conflito, nada muda.
    expect(await setAutomationFlag(ligar(), actor)).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(await setAutomationFlag({ enabled: false, expectedEnabled: true, confirmation: CONFIRMACAO.desligar, reason: "fim do piloto" }, actor)).toEqual({ ok: true, changed: true, enabled: false });
    const t = await trilha(ws.id);
    expect(t.map((l) => [l.field, l.oldValue, l.newValue, l.origin, l.actorId, l.reason])).toEqual([
      ["enabled", "false", "true", "UI", actor.id, "piloto do Forms contínuo"],
      ["enabled", "true", "false", "UI", actor.id, "fim do piloto"],
    ]);
    expect(await automationFlagStatus(actor.ownerId)).toMatchObject({ workspace: true, enabled: false });
  });

  it("rollback: se a trilha falha, a flag não muda (criação e atualização)", async () => {
    const { ws, actor } = await cenario();
    falharAuditoria = true;
    await expect(setAutomationFlag(ligar(), actor)).rejects.toThrow(/falha simulada/);
    expect(await flag(ws.id)).toBeNull();
    falharAuditoria = false;
    await setAutomationFlag(ligar(), actor);
    falharAuditoria = true;
    await expect(setAutomationFlag({ enabled: false, expectedEnabled: true, confirmation: CONFIRMACAO.desligar, reason: "teste de rollback" }, actor)).rejects.toThrow(/falha simulada/);
    expect((await flag(ws.id))?.enabled).toBe(true);
    expect(await trilha(ws.id)).toHaveLength(1);
  });

  it("concorrência: dois pedidos simultâneos de ligar — exatamente uma troca, o outro conflita", async () => {
    for (const comLinha of [false, true]) {
      const { ws, actor } = await cenario();
      if (comLinha) await runWithoutScope(async () => prisma.featureFlag.create({ data: { workspaceId: ws.id, key: AUTOMATION_FLAG, enabled: false } }));
      const rs = await Promise.all([setAutomationFlag(ligar(), actor), setAutomationFlag(ligar(), actor)]);
      expect(rs.filter((r) => r.ok && r.changed)).toHaveLength(1);
      expect(rs.filter((r) => !r.ok && r.code === "CONFLICT")).toHaveLength(1);
      expect((await flag(ws.id))?.enabled).toBe(true);
      expect(await trilha(ws.id)).toHaveLength(1);
    }
  });

  it("só a linha da flag muda: outras flags, outro workspace, Forms, fila e travas de Drive/financeiro/Clicksign preservados", async () => {
    const a = await cenario();
    const b = await cenario();
    const antes = await runWithoutScope(async () => ({
      outras: await prisma.featureFlag.findMany({ where: { key: { not: AUTOMATION_FLAG } }, select: { id: true, enabled: true, updatedAt: true }, orderBy: { id: "asc" } }),
      tarefas: await prisma.contractAutomationTask.count(),
      outbox: await prisma.contractIntegrationOutbox.count(),
      janelas: await prisma.contractFormSyncWindow.count(),
      conexoes: await prisma.contractFormConnection.findMany({ select: { id: true, cursorAt: true, state: true }, orderBy: { id: "asc" } }),
      envelopes: await prisma.contractSignatureEnvelope.count(),
    }));
    const travas = () => [contractFinanceEnabled(), contractDriveArchiveEnabled(), signatureEnvironmentAllowed("production")];
    const travasAntes = travas();
    await setAutomationFlag(ligar(), a.actor);
    const depois = await runWithoutScope(async () => ({
      outras: await prisma.featureFlag.findMany({ where: { key: { not: AUTOMATION_FLAG } }, select: { id: true, enabled: true, updatedAt: true }, orderBy: { id: "asc" } }),
      tarefas: await prisma.contractAutomationTask.count(),
      outbox: await prisma.contractIntegrationOutbox.count(),
      janelas: await prisma.contractFormSyncWindow.count(),
      conexoes: await prisma.contractFormConnection.findMany({ select: { id: true, cursorAt: true, state: true }, orderBy: { id: "asc" } }),
      envelopes: await prisma.contractSignatureEnvelope.count(),
    }));
    expect(depois).toEqual(antes);
    expect(travas()).toEqual(travasAntes);
    expect(await flag(b.ws.id)).toBeNull();
  });

  describe("action: só sessão humana com integracoes.gerenciar", () => {
    const usuario = (o: TestOwner, origin: "UI" | "API", role = "ADMIN"): Principal => ({ kind: "user", origin, user: { id: o.id, name: "Admin", email: o.email, role, permissions: [], workspaceOwnerId: null } });
    const pedido = { enabled: true, expectedEnabled: false, confirmation: CONFIRMACAO.ligar, reason: "piloto do Forms contínuo" };

    it("ADMIN delegado pela API, JOB e conta de serviço são recusados antes de qualquer mudança", async () => {
      const { o, ws } = await cenario();
      const principais: Principal[] = [
        usuario(o, "API"),
        { kind: "system", name: "cron", origin: "JOB" },
        { kind: "system", name: "n8n", origin: "API", serviceAccount: { id: "sa", name: "Agenda", scopes: ["contract_automation.tick"] } },
      ];
      for (const p of principais) {
        const r = await runWithPrincipal(o.id, p, () => setContractAutomationFlagAction(pedido));
        expect(r.ok).toBe(false);
      }
      expect(await flag(ws.id)).toBeNull();
      expect(await trilha(ws.id)).toHaveLength(0);
    });

    it("usuário da interface sem integracoes.gerenciar é recusado; ADMIN da interface liga", async () => {
      const { o, ws } = await cenario();
      expect((await runWithPrincipal(o.id, usuario(o, "UI", "FINANCEIRO"), () => setContractAutomationFlagAction(pedido))).ok).toBe(false);
      expect(await flag(ws.id)).toBeNull();
      const r = await runWithPrincipal(o.id, usuario(o, "UI"), () => setContractAutomationFlagAction(pedido));
      expect(r).toMatchObject({ ok: true, changed: true, enabled: true });
      expect((await flag(ws.id))?.enabled).toBe(true);
    });
  });
});
