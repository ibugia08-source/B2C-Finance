import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import {
  prisma, runWithoutScope, createOwner, destroyOwner, createMrrClient, asOwner, type TestOwner,
} from "./support/db";
import { mesCivilAtual } from "@/lib/civil-date";

/**
 * F3 (fase 4 da reestruturação) — as mutações que antes não gravavam
 * AuditLog agora gravam: cadastro/edição de cliente, despesa, cobrança,
 * receita e campos inline da carteira.
 */

vi.mock("@/lib/auth/viewer", () => {
  const v = { id: "teste-f3", name: "Teste", email: "f3@b2c.local", role: "ADMIN", permissions: [], personId: null };
  return {
    requirePermission: async () => v,
    tryPermission: async () => v,
    getViewer: async () => v,
    NO_PERMISSION: { ok: false, error: "Sem permissão." },
    can: () => true,
  };
});
vi.mock("@/lib/revalidate", () => ({
  revalidateAgency: () => {}, revalidateFinance: () => {}, revalidateClients: () => {},
  revalidateCatalog: () => {},
}));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

let owner: TestOwner;
beforeAll(async () => {
  owner = await createOwner();
});
afterAll(async () => {
  await destroyOwner(owner);
});

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

const trilha = (entity: string, entityId: string) =>
  runWithoutScope(async () =>
    prisma.auditLog.findMany({ where: { entity, entityId }, orderBy: { createdAt: "asc" } })
  );

const hoje = mesCivilAtual();
const mm = String(hoje.month).padStart(2, "0");

describe("F3 — cobertura do AuditLog", () => {
  it("cliente: criação grava CREATE; edição grava só os campos que mudaram", async () => {
    const acoes = await import("@/lib/actions/clients");
    const r = await asOwner(owner, async () =>
      acoes.saveClient(form({ name: "Cliente Trilha F3", status: "PROSPECT", city: "Salvador" }))
    );
    expect(r.ok, (r as any).error).toBe(true);
    const id = (r as any).id as string;
    let linhas = await trilha("Client", id);
    expect(linhas.map((l) => l.action)).toEqual(["CREATE"]);
    expect(linhas[0].actorEmail).toBe("f3@b2c.local");

    const e = await asOwner(owner, async () =>
      acoes.saveClient(form({ id, name: "Cliente Trilha F3", status: "PROSPECT", city: "Feira de Santana" }))
    );
    expect(e.ok, (e as any).error).toBe(true);
    linhas = await trilha("Client", id);
    const updates = linhas.filter((l) => l.action === "UPDATE");
    expect(updates.map((l) => l.field)).toEqual(["city"]);
    expect(updates[0]).toMatchObject({ oldValue: "Salvador", newValue: "Feira de Santana" });

    // Campo inline da carteira também entra.
    await asOwner(owner, async () => acoes.setClientQuickNotes(id, "anotação"));
    expect((await trilha("Client", id)).some((l) => l.field === "notes" && l.newValue === "anotação")).toBe(true);
  });

  it("despesa: criação e edição gravam trilha", async () => {
    const { saveExpense } = await import("@/lib/actions/expenses");
    const r = await asOwner(owner, async () =>
      saveExpense(form({ description: "Despesa Trilha F3", amount: "150,00", dueDate: `10/${mm}/${hoje.year}` }))
    );
    expect(r.ok, (r as any).error).toBe(true);
    const d = await asOwner(owner, async () =>
      prisma.transaction.findFirstOrThrow({ where: { description: "Despesa Trilha F3" }, select: { id: true } })
    );
    expect((await trilha("Transaction", d.id)).map((l) => l.action)).toContain("CREATE");

    const e = await asOwner(owner, async () =>
      saveExpense(form({ id: d.id, description: "Despesa Trilha F3", amount: "175,00", dueDate: `10/${mm}/${hoje.year}` }))
    );
    expect(e.ok, (e as any).error).toBe(true);
    const upd = (await trilha("Transaction", d.id)).find((l) => l.action === "UPDATE" && l.field === "amount");
    expect(upd).toMatchObject({ oldValue: "150", newValue: "175" });
  });

  it("cobrança: criação manual, edição e reagendamento gravam trilha", async () => {
    const c = await createMrrClient(owner, { name: "Cliente Cobrança F3" });
    const { saveBilling, rescheduleBilling } = await import("@/lib/actions/billings");
    const base = {
      clientId: c.id, description: "Avulsa F3", competence: `${hoje.year}-${mm}`,
      amount: "300,00", dueDate: `20/${mm}/${hoje.year}`, revenueType: "ONE_TIME",
    };
    const r = await asOwner(owner, async () => saveBilling(form(base)));
    expect(r.ok, (r as any).error).toBe(true);
    const id = (r as any).id as string;
    expect((await trilha("Billing", id)).map((l) => l.action)).toEqual(["CREATE"]);

    const e = await asOwner(owner, async () => saveBilling(form({ ...base, id, amount: "320,00" })));
    expect(e.ok, (e as any).error).toBe(true);
    expect((await trilha("Billing", id)).find((l) => l.field === "amount")).toMatchObject({
      oldValue: "300", newValue: "320",
    });

    const g = await asOwner(owner, async () => rescheduleBilling(id, form({ dueDate: `25/${mm}/${hoje.year}` })));
    expect(g.ok, (g as any).error).toBe(true);
    expect((await trilha("Billing", id)).filter((l) => l.field === "dueDate").length).toBeGreaterThanOrEqual(1);
  });

  it("receita avulsa: lançamento grava CREATE", async () => {
    const { saveIncome } = await import("@/lib/actions/incomes");
    const r = await asOwner(owner, async () =>
      saveIncome(form({ description: "Receita Trilha F3", amount: "90,00", receivedAt: `05/${mm}/${hoje.year}` }))
    );
    expect(r.ok, (r as any).error).toBe(true);
    const inc = await asOwner(owner, async () =>
      prisma.income.findFirstOrThrow({ where: { description: "Receita Trilha F3" }, select: { id: true } })
    );
    expect((await trilha("Income", inc.id)).map((l) => l.action)).toEqual(["CREATE"]);
  });
});
