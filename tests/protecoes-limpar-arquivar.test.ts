import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import {
  prisma, runWithoutScope, createOwner, destroyOwner, createMrrClient, createBilling, asOwner,
  type TestOwner,
} from "./support/db";
import {
  ehProducao, limpezaDisponivel, verificarPedidoDeLimpeza,
} from "@/lib/limpar-sistema-guarda";
import { FRASE_DE_CONFIRMACAO } from "@/lib/limpar-sistema-meta";

/**
 * PROTEÇÕES (plano de reestruturação 4.6, 4.7 e item 11 do plano de testes).
 *
 *  - "Limpar o sistema": recusa com a flag desligada, recusa em produção
 *    mesmo com a flag ligada, recusa sem backup confirmado. A limpeza de
 *    verdade NUNCA roda aqui: o serviço é substituído por um espião que
 *    falha o teste se for chamado.
 *  - Exclusão de cliente com movimento é recusada e sugere arquivar.
 *  - Arquivar grava archivedAt + AuditLog e não apaga nada.
 *  - Remoção/restauração de cobrança e exclusão de entrada gravam AuditLog.
 */

const VIEWER = {
  id: "teste-protecoes", name: "Teste", email: "protecoes@b2c.local", role: "ADMIN",
  permissions: [], personId: null, workspaceOwnerId: null,
};
vi.mock("@/lib/auth/viewer", () => ({
  requirePermission: async () => VIEWER,
  tryPermission: async () => VIEWER,
  getViewer: async () => VIEWER,
  NO_PERMISSION: { ok: false, error: "Sem permissão." },
  can: () => true,
}));
vi.mock("@/lib/revalidate", () => ({
  revalidateAgency: () => {}, revalidateFinance: () => {}, revalidateClients: () => {},
  revalidateCatalog: () => {},
}));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

// Trava de segurança do próprio teste: a limpeza real nunca é executada.
const limparSpy = vi.fn(async () => ({ ok: false as const, error: "espião: não deveria ser chamado" }));
vi.mock("@/lib/services/limpar-sistema", async (orig) => ({
  ...(await orig<any>()),
  limparSistema: limparSpy,
}));

const FLAG = "acao.limpar_sistema";
let owner: TestOwner;
let workspaceId: string;
let workspaceName: string;

async function setFlag(enabled: boolean | null) {
  await runWithoutScope(async () => {
    await prisma.featureFlag.deleteMany({ where: { workspaceId, key: FLAG } });
    if (enabled !== null)
      await prisma.featureFlag.create({ data: { workspaceId, key: FLAG, enabled } });
  });
}

const trilha = (entity: string, entityId: string) =>
  runWithoutScope(async () =>
    prisma.auditLog.findMany({ where: { entity, entityId }, orderBy: { createdAt: "asc" } })
  );

beforeAll(async () => {
  owner = await createOwner();
  const { currentWorkspaceId } = await import("@/lib/services/workspace");
  workspaceId = await currentWorkspaceId();
  const w = await runWithoutScope(async () =>
    prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { name: true } })
  );
  workspaceName = w.name;
});
afterEach(() => {
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await setFlag(null); // flag ausente = padrão (desligada)
  await destroyOwner(owner);
});

// ---------------------------------------------------------------------------
describe("Limpar o sistema — guardas puras", () => {
  const confirmacaoOk = () => ({
    frase: FRASE_DE_CONFIRMACAO, nomeWorkspace: "Agência X",
    backupConfirmado: true, backupData: "2026-12-14",
  });
  const hoje = new Date(2026, 11, 15);

  it("detecta produção por APP_ENV, VERCEL_ENV ou URL remota do banco", () => {
    const local = "postgres://u:p@127.0.0.1:55432/b2c_finance_test";
    expect(ehProducao({ APP_ENV: "local", POSTGRES_PRISMA_URL: local })).toBe(false);
    expect(ehProducao({ APP_ENV: "production", POSTGRES_PRISMA_URL: local })).toBe(true);
    expect(ehProducao({ VERCEL_ENV: "production", POSTGRES_PRISMA_URL: local })).toBe(true);
    expect(ehProducao({ APP_ENV: "local", POSTGRES_PRISMA_URL: "postgres://u:p@db.supabase.co:5432/postgres" })).toBe(true);
    expect(ehProducao({ APP_ENV: "staging", POSTGRES_PRISMA_URL: "postgres://u:p@127.0.0.1:55432/b2c_finance_staging" })).toBe(false);
  });

  it("produção recusa mesmo com a flag ligada e confirmação completa", () => {
    const r = verificarPedidoDeLimpeza({
      producao: true, flagLigada: true, nomeWorkspaceCadastrado: "Agência X",
      confirmacao: confirmacaoOk(), hoje,
    });
    expect(r).toMatchObject({ ok: false, motivo: "PRODUCAO" });
  });

  it("flag desligada recusa", () => {
    expect(limpezaDisponivel({ producao: false, flagLigada: false })).toMatchObject({ ok: false, motivo: "FLAG_DESLIGADA" });
  });

  it("sem backup confirmado (ou sem data, ou data futura) recusa", () => {
    const base = { producao: false, flagLigada: true, nomeWorkspaceCadastrado: "Agência X", hoje };
    expect(verificarPedidoDeLimpeza({ ...base, confirmacao: { ...confirmacaoOk(), backupConfirmado: false } }))
      .toMatchObject({ ok: false, motivo: "BACKUP" });
    expect(verificarPedidoDeLimpeza({ ...base, confirmacao: { ...confirmacaoOk(), backupData: "" } }))
      .toMatchObject({ ok: false, motivo: "BACKUP" });
    expect(verificarPedidoDeLimpeza({ ...base, confirmacao: { ...confirmacaoOk(), backupData: "2026-12-31" } }))
      .toMatchObject({ ok: false, motivo: "BACKUP" });
  });

  it("frase ou nome do workspace errados recusam", () => {
    const base = { producao: false, flagLigada: true, nomeWorkspaceCadastrado: "Agência X", hoje };
    expect(verificarPedidoDeLimpeza({ ...base, confirmacao: { ...confirmacaoOk(), frase: "apagar tudo" } }))
      .toMatchObject({ ok: false, motivo: "FRASE" });
    expect(verificarPedidoDeLimpeza({ ...base, confirmacao: { ...confirmacaoOk(), nomeWorkspace: "Outra" } }))
      .toMatchObject({ ok: false, motivo: "WORKSPACE" });
  });

  it("com tudo certo, fora de produção e flag ligada, libera e devolve a data do backup", () => {
    const r = verificarPedidoDeLimpeza({
      producao: false, flagLigada: true, nomeWorkspaceCadastrado: "Agência X",
      confirmacao: confirmacaoOk(), hoje,
    });
    expect(r).toEqual({ ok: true, backupData: "2026-12-14" });
  });
});

// ---------------------------------------------------------------------------
describe("Limpar o sistema — action recusa e não apaga nada", () => {
  const confirmacao = () => ({
    frase: FRASE_DE_CONFIRMACAO, nomeWorkspace: workspaceName,
    backupConfirmado: true, backupData: "2026-01-01",
  });

  it("flag ausente: recusa, prévia também recusa, nada é apagado", async () => {
    await setFlag(null);
    const cliente = await createMrrClient(owner, { name: "Sobrevive à limpeza" });
    const { limparSistemaAction, previaLimpezaAction } = await import("@/lib/actions/limpar-sistema");
    const r = await asOwner(owner, () => limparSistemaAction(confirmacao()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/desativado/);
    const p = await asOwner(owner, () => previaLimpezaAction());
    expect(p.ok).toBe(false);
    expect(limparSpy).not.toHaveBeenCalled();
    const ainda = await runWithoutScope(async () => prisma.client.count({ where: { id: cliente.id } }));
    expect(ainda).toBe(1);
  });

  it("flag desligada explicitamente: recusa", async () => {
    await setFlag(false);
    const { limparSistemaAction } = await import("@/lib/actions/limpar-sistema");
    const r = await asOwner(owner, () => limparSistemaAction(confirmacao()));
    expect(r).toMatchObject({ ok: false });
    expect(limparSpy).not.toHaveBeenCalled();
  });

  it("produção recusa mesmo com a flag ligada", async () => {
    await setFlag(true);
    vi.stubEnv("APP_ENV", "production");
    const { limparSistemaAction, previaLimpezaAction } = await import("@/lib/actions/limpar-sistema");
    const r = await asOwner(owner, () => limparSistemaAction(confirmacao()));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/produção/);
    expect((await asOwner(owner, () => previaLimpezaAction())).ok).toBe(false);
    vi.stubEnv("APP_ENV", "local");
    vi.stubEnv("VERCEL_ENV", "production");
    const r2 = await asOwner(owner, () => limparSistemaAction(confirmacao()));
    expect(r2.ok).toBe(false);
    expect(limparSpy).not.toHaveBeenCalled();
  });

  it("flag ligada fora de produção, sem backup confirmado: recusa", async () => {
    await setFlag(true);
    const { limparSistemaAction } = await import("@/lib/actions/limpar-sistema");
    const r = await asOwner(owner, () =>
      limparSistemaAction({ ...confirmacao(), backupConfirmado: false })
    );
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/backup/);
    const r2 = await asOwner(owner, () =>
      limparSistemaAction({ ...confirmacao(), nomeWorkspace: `${workspaceName} errado` })
    );
    expect(r2.ok).toBe(false);
    expect(limparSpy).not.toHaveBeenCalled();
  });

  it("flag ligada fora de produção: a prévia mostra as contagens por tabela", async () => {
    await setFlag(true);
    const { previaLimpezaAction } = await import("@/lib/actions/limpar-sistema");
    const p = await asOwner(owner, () => previaLimpezaAction());
    expect(p.ok).toBe(true);
    if (!p.ok) return;
    expect(p.nomeWorkspace).toBe(workspaceName);
    expect(p.apagar.some((t) => t.tabela === "Client" && t.registros > 0)).toBe(true);
    expect(p.manter.some((t) => t.tabela === "Workspace")).toBe(true);
    await setFlag(null);
  });

  it("helper de flag: ausente = padrão do código", async () => {
    const { isFeatureEnabled } = await import("@/lib/feature-flags");
    await setFlag(null);
    expect(await isFeatureEnabled(FLAG)).toBe(false);
    expect(await isFeatureEnabled("flag.que.nao.existe", { padrao: true })).toBe(true);
    await setFlag(true);
    expect(await isFeatureEnabled(FLAG)).toBe(true);
    await setFlag(null);
  });
});

// ---------------------------------------------------------------------------
describe("Cliente: exclusão vira arquivamento", () => {
  it("excluir cliente com cobrança é recusado, sugere arquivar e não apaga nada", async () => {
    const { deleteClient, bulkDeleteClients } = await import("@/lib/actions/clients");
    const c = await createMrrClient(owner, { name: "Com movimento" });
    await createBilling(owner, c.id, { month: 3, year: 2026 });
    const r = await asOwner(owner, () => deleteClient(c.id));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Arquivar/);
    const r2 = await asOwner(owner, () => bulkDeleteClients([c.id]));
    expect(r2.ok).toBe(false);
    const [clientes, cobrancas] = await runWithoutScope(async () =>
      Promise.all([
        prisma.client.count({ where: { id: c.id } }),
        prisma.billing.count({ where: { clientId: c.id } }),
      ])
    );
    expect(clientes).toBe(1);
    expect(cobrancas).toBe(1);
  });

  it("cliente sem nenhum movimento pode ser excluído, com retrato no AuditLog", async () => {
    const { deleteClient } = await import("@/lib/actions/clients");
    const c = await createMrrClient(owner, { name: "Sem movimento" });
    const r = await asOwner(owner, () => deleteClient(c.id));
    expect(r.ok).toBe(true);
    const t = await trilha("Client", c.id);
    const del = t.find((l) => l.action === "DELETE");
    expect(del).toBeTruthy();
    expect(del?.oldValue).toContain("Sem movimento");
    expect(del?.actorEmail).toBe(VIEWER.email);
  });

  it("arquivar grava archivedAt + AuditLog e não apaga cobranças; desarquivar volta", async () => {
    const { archiveClients } = await import("@/lib/actions/clients");
    const c = await createMrrClient(owner, { name: "Arquivável" });
    await createBilling(owner, c.id, { month: 4, year: 2026, amount: 700 });
    const r = await asOwner(owner, () => archiveClients([c.id], true));
    expect(r.ok).toBe(true);
    const depois = await runWithoutScope(async () =>
      prisma.client.findUniqueOrThrow({ where: { id: c.id }, select: { archivedAt: true } })
    );
    expect(depois.archivedAt).not.toBeNull();
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }))).toBe(1);
    let t = await trilha("Client", c.id);
    expect(t.some((l) => l.action === "UPDATE" && l.field === "archivedAt" && l.oldValue === null && l.newValue)).toBe(true);

    // Arquivar de novo: recusa sem mexer.
    expect((await asOwner(owner, () => archiveClients([c.id], true))).ok).toBe(false);

    const r2 = await asOwner(owner, () => archiveClients([c.id], false));
    expect(r2.ok).toBe(true);
    const volta = await runWithoutScope(async () =>
      prisma.client.findUniqueOrThrow({ where: { id: c.id }, select: { archivedAt: true } })
    );
    expect(volta.archivedAt).toBeNull();
    t = await trilha("Client", c.id);
    expect(t.filter((l) => l.field === "archivedAt")).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------
describe("Remover do mês / restaurar / excluir entrada gravam AuditLog", () => {
  it("cancelBilling e restoreBilling", async () => {
    const { cancelBilling, restoreBilling } = await import("@/lib/actions/billings");
    const c = await createMrrClient(owner);
    const b = await createBilling(owner, c.id, { month: 5, year: 2026 });
    expect((await asOwner(owner, () => cancelBilling(b.id, "teste"))).ok).toBe(true);
    let t = await trilha("Billing", b.id);
    expect(t.some((l) => l.field === "status" && l.newValue === "CANCELED" && l.actorEmail === VIEWER.email)).toBe(true);

    expect((await asOwner(owner, () => restoreBilling(b.id))).ok).toBe(true);
    t = await trilha("Billing", b.id);
    expect(t.some((l) => l.field === "status" && l.oldValue === "CANCELED")).toBe(true);
    expect(t.some((l) => l.reason?.includes("Restaurada"))).toBe(true);
    // Soft delete: a cobrança continua existindo.
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { id: b.id } }))).toBe(1);
  });

  it("cancelBillingsBulk", async () => {
    const { cancelBillingsBulk } = await import("@/lib/actions/billings");
    const c = await createMrrClient(owner);
    const b1 = await createBilling(owner, c.id, { month: 6, year: 2026 });
    const b2 = await createBilling(owner, c.id, { month: 7, year: 2026 });
    expect((await asOwner(owner, () => cancelBillingsBulk([b1.id, b2.id], "lote"))).ok).toBe(true);
    const [t1, t2] = await Promise.all([trilha("Billing", b1.id), trilha("Billing", b2.id)]);
    const l1 = t1.find((l) => l.field === "status");
    const l2 = t2.find((l) => l.field === "status");
    expect(l1?.newValue).toBe("CANCELED");
    expect(l1?.correlationId).toBeTruthy();
    expect(l1?.correlationId).toBe(l2?.correlationId);
  });

  it("bulkRemoveClientsFromList (botão Remover do mês): cobrança e marcador", async () => {
    const { bulkRemoveClientsFromList } = await import("@/lib/actions/receivables-inline");
    const comCobranca = await createMrrClient(owner);
    const b = await createBilling(owner, comCobranca.id, { month: 8, year: 2026 });
    const semCobranca = await createMrrClient(owner);
    const r = await asOwner(owner, () =>
      bulkRemoveClientsFromList(
        [{ clientId: comCobranca.id, billingId: b.id }, { clientId: semCobranca.id, billingId: null }],
        8, 2026, "motivo de teste"
      )
    );
    expect(r.ok).toBe(true);
    const t = await trilha("Billing", b.id);
    expect(t.some((l) => l.field === "status" && l.newValue === "CANCELED")).toBe(true);
    const marcador = await runWithoutScope(async () =>
      prisma.billing.findFirstOrThrow({ where: { clientId: semCobranca.id, competenceMonth: 8, competenceYear: 2026 } })
    );
    expect(marcador.status).toBe("CANCELED");
    const tm = await trilha("Billing", marcador.id);
    expect(tm.some((l) => l.action === "CREATE" && l.newValue?.includes("CANCELED"))).toBe(true);
    expect(tm[0]?.correlationId).toBe(t.find((l) => l.field === "status")?.correlationId);
  });

  it("estorno de pagamento guarda o retrato do Payment apagado na linha REVERSE", async () => {
    const { settleBillingPayment, revertBillingPayment } = await import("@/lib/services/payment-accounting");
    const c = await createMrrClient(owner);
    const b = await createBilling(owner, c.id, { month: 9, year: 2026, amount: 450 });
    const pago = await asOwner(owner, async () =>
      settleBillingPayment({ billingId: b.id, amount: 450, paidAt: new Date(2026, 8, 5), method: "BOLETO", accountId: null, notes: null })
    );
    expect(pago.ok).toBe(true);
    if (!pago.ok) return;
    const r = await asOwner(owner, () => revertBillingPayment(pago.paymentId));
    expect(r.ok).toBe(true);
    const t = await trilha("Payment", pago.paymentId);
    const rev = t.find((l) => l.action === "REVERSE");
    expect(rev?.oldValue).toContain("BOLETO");
    expect(rev?.oldValue).toContain("450");
  });

  it("deleteIncome grava o retrato da entrada antes de apagar", async () => {
    const { deleteIncome } = await import("@/lib/actions/incomes");
    const inc = await asOwner(owner, async () =>
      prisma.income.create({
        data: { description: "Entrada avulsa de teste", amount: 321.45, incomeType: "OTHER" },
        select: { id: true },
      })
    );
    const r = await asOwner(owner, () => deleteIncome(inc.id));
    expect(r.ok).toBe(true);
    expect(await runWithoutScope(async () => prisma.income.count({ where: { id: inc.id } }))).toBe(0);
    const t = await trilha("Income", inc.id);
    expect(t).toHaveLength(1);
    expect(t[0].action).toBe("DELETE");
    expect(t[0].oldValue).toContain("321.45");
    expect(t[0].oldValue).toContain("Entrada avulsa de teste");
  });
});
