import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "crypto";
import {
  prisma, runWithoutScope, createOwner, destroyOwner, asOwner, type TestOwner,
} from "./support/db";
import type { DomainContext } from "@/lib/engines/domain";
import type { Principal } from "@/lib/auth/owner-scope";
import { hojeCivil } from "@/lib/civil-date";

/**
 * CONTAS A PAGAR — Reestruturação 2026-12 (plano §4.4; testes §10 item 8).
 *
 *  · pagar grava data, valor (parcial acumula, status segue pendente) e forma;
 *  · a forma (`origin`) não é mais sobrescrita na edição;
 *  · "esta e as próximas" propaga categoria, fornecedor e forma;
 *  · encerrar recorrência / excluir todas / excluir NÃO apagam linha
 *    (contagem igual), cancelam com motivo e gravam AuditLog; vencidas não
 *    pagas nunca somem;
 *  · alterar vencimento grava AuditLog;
 *  · "Todas as vencidas" = parte vencida do Caixa (mesma função);
 *  · POST /expenses/{id}/pay sem corpo continua funcionando.
 */

vi.mock("next/cache", async (orig) => ({
  ...(await orig<any>()),
  revalidatePath: () => {},
  revalidateTag: () => {},
}));

import { criarIntegracao } from "@/lib/services/service-accounts";
import { API_SCOPES } from "@/lib/api/scopes";
import * as expensePay from "@/app/api/v1/expenses/[id]/pay/route";
import * as overdueRoute from "@/app/api/v1/expenses/overdue/route";
import * as cashSummary from "@/app/api/v1/cash/summary/route";

let A: TestOwner;
let token: string;
const TAG = randomUUID().slice(0, 6);

const admin = (o: TestOwner): Principal => ({
  kind: "user", origin: "UI",
  user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null },
});
const ctxDe = (o: TestOwner): DomainContext => ({ ownerId: o.id, principal: admin(o) });

async function comoAdmin<T>(fn: () => Promise<T>): Promise<T> {
  const { runWithPrincipal } = await import("@/lib/auth/owner-scope");
  return runWithPrincipal(A.id, admin(A), fn);
}

const DIA = 86_400_000;
/** Data civil N dias a partir de hoje, no formato que o formulário grava. */
function diaCivil(n: number): Date {
  const h = new Date(hojeCivil().getTime() + n * DIA);
  return new Date(h.getUTCFullYear(), h.getUTCMonth(), h.getUTCDate());
}
const iso = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

async function novaDespesa(data: Record<string, unknown>) {
  return asOwner(A, async () =>
    await prisma.transaction.create({
      data: {
        type: "despesa", belongsTo: "empresa", status: "pendente",
        description: `Despesa ${TAG}`, amount: 1000, date: diaCivil(-5), dueDate: diaCivil(-5),
        ...data,
      } as any,
    })
  );
}
const ler = (id: string) => runWithoutScope(async () => await prisma.transaction.findUniqueOrThrow({ where: { id } }));
const trilha = (id: string) =>
  runWithoutScope(async () => await prisma.auditLog.findMany({ where: { entity: "Transaction", entityId: id }, orderBy: { createdAt: "asc" } }));
const contar = () => runWithoutScope(async () => await prisma.transaction.count({ where: { ownerId: A.id } }));

beforeAll(async () => {
  A = await createOwner();
  const r = await criarIntegracao({ ownerId: A.id, principal: admin(A) }, { name: `pag-${TAG}`, scopes: API_SCOPES, expiresInDays: null });
  if (!r.ok) throw new Error(r.error);
  token = r.token;
});
afterAll(async () => {
  await runWithoutScope(async () => {
    await prisma.transaction.deleteMany({ where: { ownerId: A.id } });
    await prisma.category.deleteMany({ where: { name: { startsWith: `Cat ${TAG}` } } });
  });
  await destroyOwner(A);
});

async function chamar(h: any, method: string, path: string, body?: unknown, params?: Record<string, string>) {
  const headers: Record<string, string> = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  if (method !== "GET") headers["idempotency-key"] = `t-${randomUUID()}`;
  const res = await h(
    new Request(`http://localhost/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }),
    params ? { params } : undefined
  );
  return { status: res.status, body: await res.json() };
}

describe("pagar despesa: data, valor parcial e forma", () => {
  it("parcial mantém pendente e mostra o saldo; o segundo pagamento quita e soma", async () => {
    const { pagarDespesa } = await import("@/lib/engines/expense-engine");
    const d = await novaDespesa({ origin: "boleto" });
    const dataPg = diaCivil(-2);

    const r1 = await comoAdmin(() => pagarDespesa(d.id, { paidAt: dataPg, paidAmount: 400, method: "pix" }));
    expect(r1.ok, (r1 as any).error).toBe(true);
    expect(r1).toMatchObject({ quitada: false, paidAmount: 400, saldo: 600 });
    let t = await ler(d.id);
    expect(t.status).toBe("pendente");
    expect(Number(t.paidAmount)).toBe(400);
    expect(iso(t.paidAt!)).toBe(iso(dataPg));
    expect(t.origin).toBe("pix");

    // O saldo (600), não o valor cheio, é o que aparece como vencido.
    const { despesasVencidas } = await import("@/lib/services/despesas-vencidas");
    const v = await asOwner(A, async () => await despesasVencidas());
    expect(v.itens.find((i) => i.id === d.id)?.saldo).toBe(600);

    // Sem valor e sem forma: paga o saldo e MANTÉM a forma gravada.
    const r2 = await comoAdmin(() => pagarDespesa(d.id, {}));
    expect(r2).toMatchObject({ ok: true, quitada: true, paidAmount: 1000, saldo: 0 });
    t = await ler(d.id);
    expect(t.status).toBe("pago");
    expect(Number(t.paidAmount)).toBe(1000);
    expect(t.origin).toBe("pix");

    const log = await trilha(d.id);
    expect(log.some((l) => l.field === "status" && l.newValue === "pago")).toBe(true);
    expect(log.some((l) => l.field === "paidAmount" && l.newValue === "400")).toBe(true);
    expect(log.some((l) => l.field === "origin" && l.oldValue === "boleto" && l.newValue === "pix")).toBe(true);
  });

  it("recusa valor acima do saldo, data futura e despesa cancelada", async () => {
    const { pagarDespesa } = await import("@/lib/engines/expense-engine");
    const d = await novaDespesa({});
    expect((await comoAdmin(() => pagarDespesa(d.id, { paidAmount: 1000.5 }))).ok).toBe(false);
    expect((await comoAdmin(() => pagarDespesa(d.id, { paidAt: diaCivil(3) }))).ok).toBe(false);
    const c = await novaDespesa({ status: "cancelado" });
    expect((await comoAdmin(() => pagarDespesa(c.id, {}))).ok).toBe(false);
    expect((await ler(d.id)).status).toBe("pendente");
  });

  it("setExpenseStatus(pago) — o clique antigo — grava a data de hoje e o valor cheio", async () => {
    const { setExpenseStatus } = await import("@/lib/engines/expense-engine");
    const { hojeCivil } = await import("@/lib/civil-date");
    const d = await novaDespesa({ origin: "boleto" });
    expect((await comoAdmin(() => setExpenseStatus(d.id, "pago"))).ok).toBe(true);
    const t = await ler(d.id);
    expect(t.status).toBe("pago");
    expect(Number(t.paidAmount)).toBe(1000);
    expect(t.paidAt!.getUTCDate()).toBe(hojeCivil().getUTCDate());
    expect(t.origin).toBe("boleto");
  });
});

describe("forma de pagamento (origin) não é mais sobrescrita", () => {
  it("edição sem forma mantém a da importação; criação usa a informada ou o padrão", async () => {
    const { salvarDespesa } = await import("@/lib/services/expense-service");
    const d = await novaDespesa({ origin: "pix" });
    const base = {
      notes: null, amount: 1200, dueDate: diaCivil(10), recurrence: "NONE" as const, recurrenceInterval: null,
      status: "pendente" as const, expenseType: "OTHER" as const, cardId: null, cardInvoiceMonth: null, cardInvoiceYear: null,
    };
    const r = await salvarDespesa(ctxDe(A), { ...base, id: d.id, description: `Editada ${TAG}` });
    expect(r.ok).toBe(true);
    expect((await ler(d.id)).origin).toBe("pix");
    // Edição auditada (antes não havia trilha no cadastro).
    expect((await trilha(d.id)).find((l) => l.field === "amount")?.newValue).toBe("1200");

    const comForma = await salvarDespesa(ctxDe(A), { ...base, description: `Boleto ${TAG}`, origin: "boleto", supplier: "Contador X" });
    const semForma = await salvarDespesa(ctxDe(A), { ...base, description: `Padrão ${TAG}` });
    const t1 = await ler((comForma as any).id);
    expect(t1.origin).toBe("boleto");
    expect(t1.supplier).toBe("Contador X");
    expect((await ler((semForma as any).id)).origin).toBe("debito");
    expect((await trilha((comForma as any).id)).some((l) => l.action === "CREATE")).toBe(true);
  });

  it("'esta e as próximas' propaga categoria, fornecedor e forma (e não mexe na paga)", async () => {
    const { salvarDespesa } = await import("@/lib/services/expense-service");
    const cat = await runWithoutScope(async () => await prisma.category.create({ data: { name: `Cat ${TAG}`, kind: "despesa" } }));
    const base = {
      description: `Serie ${TAG}`, notes: null, amount: 100, dueDate: diaCivil(1), recurrence: "MONTHLY" as const,
      recurrenceInterval: null, status: "pendente" as const, expenseType: "FIXED" as const, categoryId: null,
      cardId: null, cardInvoiceMonth: null, cardInvoiceYear: null,
    };
    const r = await salvarDespesa(ctxDe(A), base);
    const grupo = (r as any).id as string;
    const serie = await runWithoutScope(async () =>
      await prisma.transaction.findMany({ where: { recurrenceGroupId: grupo }, orderBy: { dueDate: "asc" } })
    );
    // A 3ª ocorrência já paga não deve ser alterada.
    await runWithoutScope(async () => await prisma.transaction.update({ where: { id: serie[2].id }, data: { status: "pago" } }));

    const alvo = serie[1];
    const e = await salvarDespesa(ctxDe(A), {
      ...base, id: alvo.id, dueDate: alvo.dueDate!, scope: "future",
      categoryId: cat.id, supplier: "Imobiliária", origin: "boleto",
    });
    expect(e.ok).toBe(true);
    const depois = await runWithoutScope(async () =>
      await prisma.transaction.findMany({ where: { recurrenceGroupId: grupo }, orderBy: { dueDate: "asc" } })
    );
    expect(depois[0].categoryId).toBeNull(); // anterior: intacta
    expect(depois[1]).toMatchObject({ categoryId: cat.id, supplier: "Imobiliária", origin: "boleto" });
    expect(depois[3]).toMatchObject({ categoryId: cat.id, supplier: "Imobiliária", origin: "boleto" });
    expect(depois[2].categoryId).toBeNull(); // paga: intacta
    expect((await trilha(depois[3].id)).some((l) => l.field === "supplier" && l.newValue === "Imobiliária")).toBe(true);
  });
});

describe("nada é apagado: cancelamento com motivo e AuditLog", () => {
  async function serie(desc: string) {
    const { salvarDespesa } = await import("@/lib/services/expense-service");
    // Começa há 2 meses: as 2 primeiras ocorrências já venceram (não pagas).
    const h = diaCivil(0);
    const inicio = new Date(h.getFullYear(), h.getMonth() - 2, Math.min(h.getDate(), 28));
    const r = await salvarDespesa(ctxDe(A), {
      description: desc, notes: null, amount: 50, dueDate: inicio, recurrence: "MONTHLY", recurrenceInterval: null,
      status: "pendente", expenseType: "FIXED", categoryId: null, cardId: null, cardInvoiceMonth: null, cardInvoiceYear: null,
    });
    return (r as any).id as string;
  }

  it("encerrar recorrência: contagem igual, futuras canceladas, vencidas mantidas, trilha gravada", async () => {
    const { encerrarRecorrencia } = await import("@/lib/services/expense-service");
    const grupo = await serie(`Encerrar ${TAG}`);
    const antes = await contar();
    const r = await encerrarRecorrencia(ctxDe(A), grupo);
    expect(r.ok).toBe(true);
    expect(await contar()).toBe(antes);

    const linhas = await runWithoutScope(async () => await prisma.transaction.findMany({ where: { recurrenceGroupId: grupo } }));
    const { hojeCivil } = await import("@/lib/civil-date");
    const hoje = hojeCivil();
    const vencidas = linhas.filter((l) => l.dueDate! < hoje);
    expect(vencidas.length).toBeGreaterThanOrEqual(2);
    expect(vencidas.every((l) => l.status === "pendente")).toBe(true);
    const canceladas = linhas.filter((l) => l.status === "cancelado");
    expect(canceladas.length).toBe((r as any).canceladas);
    expect(canceladas.length).toBeGreaterThan(5);
    expect(canceladas.every((l) => /Cancelada em .*Recorrência encerrada/.test(l.notes ?? ""))).toBe(true);
    const log = await trilha(canceladas[0].id);
    expect(log.some((l) => l.field === "status" && l.newValue === "cancelado" && l.reason === "Recorrência encerrada")).toBe(true);
  });

  it("excluir todas: contagem igual, vencidas não pagas nunca somem; excluir uma: cancela com trilha", async () => {
    const { cancelarDespesa } = await import("@/lib/services/expense-service");
    const grupo = await serie(`Excluir ${TAG}`);
    const antes = await contar();
    const r = await cancelarDespesa(ctxDe(A), grupo, "group");
    expect(r.ok).toBe(true);
    expect((r as any).vencidasMantidas).toBeGreaterThanOrEqual(2);
    expect(await contar()).toBe(antes);
    const linhas = await runWithoutScope(async () => await prisma.transaction.findMany({ where: { recurrenceGroupId: grupo } }));
    const { hojeCivil } = await import("@/lib/civil-date");
    expect(linhas.filter((l) => l.dueDate! < hojeCivil()).every((l) => l.status === "pendente")).toBe(true);
    expect(linhas.filter((l) => l.dueDate! >= hojeCivil()).every((l) => l.status === "cancelado")).toBe(true);

    const uma = await novaDespesa({ description: `Uma ${TAG}` });
    const r1 = await cancelarDespesa(ctxDe(A), uma.id, "one");
    expect(r1.ok).toBe(true);
    expect(await contar()).toBe(antes + 1);
    expect((await ler(uma.id)).status).toBe("cancelado");
    expect((await trilha(uma.id)).some((l) => l.field === "status" && l.newValue === "cancelado")).toBe(true);
  });

  it("cancelada sai da lista padrão e dos totais da API", async () => {
    const { listarDespesasApi } = await import("@/lib/api/v1/expenses");
    const d = await novaDespesa({ description: `Cancelada API ${TAG}`, status: "cancelado", date: diaCivil(0), dueDate: diaCivil(0) });
    const h = diaCivil(0);
    const periodo = { gte: new Date(h.getFullYear(), h.getMonth(), 1), lt: new Date(h.getFullYear(), h.getMonth() + 1, 1) };
    const padrao = await asOwner(A, async () => await listarDespesasApi({ periodo, page: 1, pageSize: 200 }));
    expect(padrao.itens.map((i) => i.id)).not.toContain(d.id);
    const so = await asOwner(A, async () => await listarDespesasApi({ periodo, status: "cancelado", page: 1, pageSize: 200 }));
    expect(so.itens.map((i) => i.id)).toContain(d.id);
  });

  it("alterar vencimento grava AuditLog com o valor antigo", async () => {
    const { alterarVencimento } = await import("@/lib/services/expense-service");
    const d = await novaDespesa({ description: `Venc ${TAG}` });
    const r = await alterarVencimento(ctxDe(A), d.id, diaCivil(15));
    expect(r.ok).toBe(true);
    const log = (await trilha(d.id)).find((l) => l.field === "dueDate");
    expect(log?.oldValue).toBe(d.dueDate!.toISOString());
    expect(log?.reason).toBe("Vencimento alterado");
  });
});

describe("'Todas as vencidas' = vencido do Caixa (mesma função)", () => {
  it("lista, Caixa (getLiquidez) e API devolvem o mesmo total", async () => {
    // Vencida de mês anterior + parcial: o saldo é que conta.
    const h = diaCivil(0);
    const mesPassado = new Date(h.getFullYear(), h.getMonth() - 1, 3);
    await novaDespesa({ description: `Antiga ${TAG}`, amount: 700, date: mesPassado, dueDate: mesPassado });
    await novaDespesa({ description: `Parcial ${TAG}`, amount: 300, paidAmount: 100, date: mesPassado, dueDate: mesPassado });

    const { despesasVencidas } = await import("@/lib/services/despesas-vencidas");
    const { getLiquidez } = await import("@/lib/services/liquidity");
    const v = await asOwner(A, async () => await despesasVencidas());
    const l = await asOwner(A, async () => await getLiquidez(new Date().toISOString()));
    expect(v.total).toBeGreaterThan(0);
    expect(v.mesesAnteriores.quantidade).toBeGreaterThanOrEqual(2);
    expect(l.vencidas.total).toBe(v.total);
    expect(l.vencidas.quantidade).toBe(v.quantidade);
    expect(l.vencidas.mesesAnteriores.total).toBe(v.mesesAnteriores.total);
    expect(l.projecao.despesasVencidasMesesAnteriores + l.projecao.despesasVencidasNoMes).toBeCloseTo(v.total, 2);
    expect(v.itens.find((i) => i.description === `Parcial ${TAG}`)?.saldo).toBe(200);

    // Rotina do dia (fase 4, pendência 3a): mesma função, mesmo total e contagem.
    const { montarRotinaDoDia } = await import("@/lib/services/daily-routine");
    const rot = await montarRotinaDoDia(ctxDe(A));
    expect(rot.payVencidos.length).toBe(v.quantidade);
    expect(rot.pagVencidosTotal).toBeCloseTo(v.total, 2);

    const api = await chamar(overdueRoute.GET, "GET", "/expenses/overdue?pageSize=200");
    expect(api.status, JSON.stringify(api.body)).toBe(200);
    expect(api.body.meta.totals.openAmount).toBe(v.total);
    expect(api.body.meta.totals.count).toBe(v.quantidade);
    const caixa = await chamar(cashSummary.GET, "GET", "/cash/summary");
    expect(caixa.status).toBe(200);
    expect(caixa.body.data.overdueExpenses.amount).toBe(v.total);
    expect(caixa.body.data.commitmentLabel).toMatch(/^Contas vencidas \+ vencendo em \d+ dias?$/);
    // Campos antigos continuam lá.
    expect(caixa.body.data).toHaveProperty("commitments");
    expect(caixa.body.data.projection).toHaveProperty("payable");
  });
});

describe("API: POST /expenses/{id}/pay", () => {
  it("sem corpo continua funcionando (paga o saldo hoje, mantém a forma)", async () => {
    const d = await novaDespesa({ description: `API sem corpo ${TAG}`, origin: "boleto" });
    const r = await chamar(expensePay.POST, "POST", `/expenses/${d.id}/pay`, undefined, { id: d.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({ alreadyPaid: false, fullyPaid: true, expense: { status: "pago", paymentMethod: "boleto", paidAmount: 1000, openAmount: 0 } });
    expect(r.body.data.expense.paidAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const de_novo = await chamar(expensePay.POST, "POST", `/expenses/${d.id}/pay`, {}, { id: d.id });
    expect(de_novo.body.data.alreadyPaid).toBe(true);
  });

  it("aceita paidAt, paidAmount (parcial) e method opcionais; recusa campo desconhecido", async () => {
    const d = await novaDespesa({ description: `API parcial ${TAG}` });
    const ontem = iso(diaCivil(-1));
    const r = await chamar(expensePay.POST, "POST", `/expenses/${d.id}/pay`, { paidAt: ontem, paidAmount: 250, method: "pix" }, { id: d.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body.data).toMatchObject({
      alreadyPaid: false, fullyPaid: false,
      expense: { rawStatus: "pendente", paidAt: ontem, paidAmount: 250, openAmount: 750, partiallyPaid: true, paymentMethod: "pix" },
    });
    const acima = await chamar(expensePay.POST, "POST", `/expenses/${d.id}/pay`, { paidAmount: 5000 }, { id: d.id });
    expect(acima.status).toBe(422);
    const estranho = await chamar(expensePay.POST, "POST", `/expenses/${d.id}/pay`, { valor: 1 }, { id: d.id });
    expect(estranho.status).toBe(400);
  });
});
