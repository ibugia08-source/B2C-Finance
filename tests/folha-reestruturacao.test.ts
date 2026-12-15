import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  asOwner, createOwner, destroyOwner,
  prisma, runWithoutScope, type TestOwner,
} from "./support/db";
import { parseDateBR } from "@/lib/format";
import { salarioVigente, salarioNaData } from "@/lib/folha-regras";

/**
 * FOLHA — REESTRUTURAÇÃO 2026-12 (plano §4.5, testes §10 item 9).
 *
 *  - editar item não pago (livre) e item pago (ajuste a pagar, despesa intacta);
 *  - data e forma do pagamento informadas valem para Payroll.paidAt,
 *    PayrollItem.settledAt e a despesa (com payrollId);
 *  - item em folha paga exige confirmação; "pagar itens pendentes" cria
 *    despesa vinculada com a descrição nova;
 *  - salário vigente na competência pelo histórico; reajuste;
 *  - remover item de comissão devolve a Commission para PENDING;
 *  - AuditLog gravado.
 *
 * Competências de 2037: exclusivas desta suíte (e cada teste tem dono próprio).
 */

vi.mock("@/lib/auth/viewer", () => {
  const v = { id: "teste-folha", name: "Teste", email: "teste-folha@b2c.local", role: "ADMIN", permissions: [], personId: null };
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
  revalidateCatalog: () => {}, revalidatePayroll: () => {},
}));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

const payroll = await import("@/lib/actions/payroll");

const form = (f: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(f)) fd.set(k, v);
  return fd;
};
const ANO = 2037;
const MES = 3;

let dono: TestOwner;
const como = <T,>(fn: () => Promise<T>) => asOwner(dono, fn);

beforeAll(async () => {
  dono = await createOwner();
});

afterAll(async () => {
  await runWithoutScope(async () => {
    await prisma.transaction.deleteMany({ where: { ownerId: dono.id } });
    await prisma.payrollItem.deleteMany({ where: { ownerId: dono.id } });
    await prisma.payroll.deleteMany({ where: { ownerId: dono.id } });
    await prisma.commission.deleteMany({ where: { ownerId: dono.id } });
    // Histórico tem FK Restrict para o colaborador: sai antes do destroyOwner.
    await prisma.employeeSalaryHistory.deleteMany({ where: { ownerId: dono.id } });
  });
  await destroyOwner(dono);
});

describe("salarioVigente (regra pura)", () => {
  const hist = [
    { baseSalary: 2000, validFrom: new Date(Date.UTC(ANO, 0, 1)) },
    { baseSalary: 3000, validFrom: new Date(Date.UTC(ANO, 5, 15)) },
  ];
  it("usa a vigência mais recente até o mês da competência", () => {
    expect(salarioVigente(hist, { month: 3, year: ANO }, 9999)).toBe(2000);
    expect(salarioVigente(hist, { month: 6, year: ANO }, 9999)).toBe(3000); // vigência no meio do mês vale para o mês
    expect(salarioVigente(hist, { month: 12, year: ANO }, 9999)).toBe(3000);
  });
  it("sem histórico (ou antes da primeira vigência) cai no baseSalary atual", () => {
    expect(salarioVigente([], { month: 3, year: ANO }, 1234)).toBe(1234);
    expect(salarioVigente(hist, { month: 12, year: ANO - 1 }, 1234)).toBe(1234);
  });
  it("empate na vigência: vale o registro mais novo", () => {
    const h = [
      { baseSalary: 100, validFrom: new Date(Date.UTC(ANO, 0, 1)), createdAt: new Date(1000) },
      { baseSalary: 200, validFrom: new Date(Date.UTC(ANO, 0, 1)), createdAt: new Date(2000) },
    ];
    expect(salarioVigente(h, { month: 1, year: ANO }, 0)).toBe(200);
    expect(salarioNaData(h, new Date(Date.UTC(ANO, 0, 1)))).toBe(200);
    expect(salarioNaData(h, new Date(Date.UTC(ANO - 1, 11, 31)))).toBeNull();
  });
});

describe("geração da folha usa o salário vigente na competência", () => {
  it("histórico define o valor da linha SALARY; sem histórico usa o cadastro", async () => {
    await como(async () => {
      const comHist = await prisma.employee.create({
        data: { name: "Com histórico", type: "PJ", baseSalary: 3000, active: true },
      });
      const semHist = await prisma.employee.create({
        data: { name: "Sem histórico", type: "PJ", baseSalary: 1500, active: true },
      });
      await prisma.employeeSalaryHistory.createMany({
        data: [
          { employeeId: comHist.id, baseSalary: 2000, validFrom: new Date(Date.UTC(ANO, 0, 1)) },
          { employeeId: comHist.id, baseSalary: 3000, validFrom: new Date(Date.UTC(ANO, 5, 1)) },
        ],
      });

      const r1 = await payroll.ensurePayroll(4, ANO);
      expect(r1.ok).toBe(true);
      const r2 = await payroll.ensurePayroll(7, ANO);
      expect(r2.ok).toBe(true);
      const sal = async (month: number, employeeId: string) =>
        Number(
          (await prisma.payrollItem.findFirstOrThrow({
            where: { kind: "SALARY", employeeId, payroll: { month, year: ANO } },
          })).amount
        );
      expect(await sal(4, comHist.id)).toBe(2000);
      expect(await sal(7, comHist.id)).toBe(3000);
      expect(await sal(4, semHist.id)).toBe(1500);

      // Os dois ficam desativados para não poluir as outras folhas da suíte.
      await prisma.employee.updateMany({
        where: { id: { in: [comHist.id, semHist.id] } },
        data: { active: false },
      });
    });
  });
});

describe("registrar reajuste", () => {
  it("grava histórico, preserva o valor anterior, atualiza o cache só se vigente e audita", async () => {
    await como(async () => {
      const emp = await prisma.employee.create({
        data: {
          name: "Reajustado", type: "CLT", baseSalary: 1000, active: false,
          startedAt: new Date(2025, 0, 1),
        },
      });
      const r = await payroll.registrarReajuste(
        form({ employeeId: emp.id, baseSalary: "1.500,00", validFrom: "2026-01-15", reason: "Reajuste anual" })
      );
      expect(r.ok).toBe(true);
      const hist = await prisma.employeeSalaryHistory.findMany({
        where: { employeeId: emp.id },
        orderBy: { validFrom: "asc" },
      });
      expect(hist.map((h) => Number(h.baseSalary))).toEqual([1000, 1500]);
      expect(hist[1].reason).toBe("Reajuste anual");
      expect(hist[1].createdBy).toBe("teste-folha@b2c.local");
      expect(Number((await prisma.employee.findUniqueOrThrow({ where: { id: emp.id } })).baseSalary)).toBe(1500);

      // Vigência futura: registra, mas o cadastro continua com o valor atual.
      const f = await payroll.registrarReajuste(
        form({ employeeId: emp.id, baseSalary: "1800", validFrom: "2099-03-01", reason: "Promoção combinada" })
      );
      expect(f.ok).toBe(true);
      expect(Number((await prisma.employee.findUniqueOrThrow({ where: { id: emp.id } })).baseSalary)).toBe(1500);
      const todos = await prisma.employeeSalaryHistory.findMany({ where: { employeeId: emp.id } });
      expect(salarioVigente(todos, { month: 4, year: 2099 }, 0)).toBe(1800);
      expect(salarioVigente(todos, { month: 6, year: 2025 }, 0)).toBe(1000);

      // Motivo é obrigatório.
      const semMotivo = await payroll.registrarReajuste(
        form({ employeeId: emp.id, baseSalary: "2000", validFrom: "2026-02-01" })
      );
      expect(semMotivo.ok).toBe(false);

      const trilha = await prisma.auditLog.findMany({ where: { entity: "EmployeeSalaryHistory" } });
      expect(trilha.length).toBeGreaterThanOrEqual(3); // anterior + 2 reajustes
      const cache = await prisma.auditLog.findFirst({
        where: { entity: "Employee", entityId: emp.id, field: "baseSalary" },
      });
      expect(cache?.oldValue).toBe("1000");
      expect(cache?.newValue).toBe("1500");
    });
  });
});

describe("backfill B1 (histórico inicial) — idempotente", () => {
  it("simulação não grava; aplicar insere só onde não há linha; segunda vez não faz nada", async () => {
    const { backfillSalarioInicial, MOTIVO_B1 } = await import("@/lib/services/salary-history-backfill");
    const emp = await como(async () =>
      prisma.employee.create({
        data: { name: "Sem linha B1", type: "PJ", baseSalary: 2500, active: false, startedAt: new Date(2024, 4, 2) },
      })
    );
    const linhas = () => runWithoutScope(async () => prisma.employeeSalaryHistory.findMany({ where: { employeeId: emp.id } }));

    const simulado = await runWithoutScope(async () => backfillSalarioInicial(prisma as any, { ownerId: dono.id }));
    expect(simulado.aInserir.map((l) => l.employeeId)).toContain(emp.id);
    expect(simulado.inseridas).toBe(0);
    expect(await linhas()).toHaveLength(0);

    const r1 = await runWithoutScope(async () => backfillSalarioInicial(prisma as any, { ownerId: dono.id, aplicar: true }));
    expect(r1.inseridas).toBe(r1.aInserir.length);
    const depois = await linhas();
    expect(depois).toHaveLength(1);
    expect(Number(depois[0].baseSalary)).toBe(2500);
    expect(depois[0].reason).toBe(MOTIVO_B1);
    expect(depois[0].ownerId).toBe(dono.id);
    expect(depois[0].validFrom.toISOString().slice(0, 10)).toBe("2024-05-02");

    const r2 = await runWithoutScope(async () => backfillSalarioInicial(prisma as any, { ownerId: dono.id, aplicar: true }));
    expect(r2.aInserir).toHaveLength(0);
    expect(r2.inseridas).toBe(0);
    expect(await linhas()).toHaveLength(1);
  });
});

describe("folha: editar, pagar com data, itens em folha paga", () => {
  let empId = "";
  let runId = "";
  let salarioId = "";

  it("gera a folha e audita", async () => {
    await como(async () => {
      const emp = await prisma.employee.create({
        data: { name: "Colaborador Folha", type: "PJ", baseSalary: 1000, active: true },
      });
      empId = emp.id;
      const r = await payroll.ensurePayroll(MES, ANO);
      expect(r.ok).toBe(true);
      runId = r.runId!;
      const item = await prisma.payrollItem.findFirstOrThrow({ where: { payrollId: runId, employeeId: empId } });
      salarioId = item.id;
      expect(Number(item.amount)).toBe(1000);
      const criada = await prisma.auditLog.findFirst({ where: { entity: "Payroll", entityId: runId, action: "CREATE" } });
      expect(criada).not.toBeNull();
    });
  });

  it("edita item NÃO pago livremente (updatedAt + AuditLog com valor antigo/novo)", async () => {
    await como(async () => {
      const r = await payroll.updatePayrollItem(form({ id: salarioId, amount: "1.200,00", notes: "Salário corrigido" }));
      expect(r.ok).toBe(true);
      const item = await prisma.payrollItem.findUniqueOrThrow({ where: { id: salarioId } });
      expect(Number(item.amount)).toBe(1200);
      expect(item.notes).toBe("Salário corrigido");
      expect(item.updatedAt).not.toBeNull();
      const log = await prisma.auditLog.findFirst({
        where: { entity: "PayrollItem", entityId: salarioId, field: "amount" },
      });
      expect(log?.oldValue).toBe("1000");
      expect(log?.newValue).toBe("1200");
    });
  });

  it("remover item de comissão devolve a Commission para PENDING (com AuditLog)", async () => {
    await como(async () => {
      const s = await payroll.saveCommission(
        form({ employeeId: empId, competencia: `${ANO}-0${MES}`, amount: "300" })
      );
      expect(s.ok).toBe(true);
      await payroll.ensurePayroll(MES, ANO);
      const comissao = await prisma.commission.findFirstOrThrow({ where: { employeeId: empId, month: MES, year: ANO } });
      expect(comissao.status).toBe("APPROVED");
      const item = await prisma.payrollItem.findFirstOrThrow({ where: { payrollId: runId, kind: "COMMISSION" } });

      const d = await payroll.deletePayrollItem(item.id);
      expect(d.ok).toBe(true);
      expect((await prisma.commission.findUniqueOrThrow({ where: { id: comissao.id } })).status).toBe("PENDING");
      const logItem = await prisma.auditLog.findFirst({ where: { entity: "PayrollItem", entityId: item.id, action: "DELETE" } });
      expect(logItem?.reason).toBeTruthy();
      const logCom = await prisma.auditLog.findFirst({ where: { entity: "Commission", entityId: comissao.id, field: "status" } });
      expect(logCom?.oldValue).toBe("APPROVED");
      expect(logCom?.newValue).toBe("PENDING");

      // Exclui a comissão pendente para ela não voltar à folha (também auditado).
      const x = await payroll.deleteCommission(comissao.id);
      expect(x.ok).toBe(true);
      expect(await prisma.auditLog.count({ where: { entity: "Commission", entityId: comissao.id, action: "DELETE" } })).toBe(1);
    });
  });

  it("data e forma informadas valem para paidAt, settledAt e a despesa (com payrollId)", async () => {
    await como(async () => {
      const futuro = await payroll.setPayrollStatus(runId, "PAID", { pagoEm: "2099-01-01" });
      expect(futuro.ok).toBe(false);
      const forma = await payroll.setPayrollStatus(runId, "PAID", { pagoEm: "2026-12-04", formaPagamento: "cheque" });
      expect(forma.ok).toBe(false);

      expect((await payroll.setPayrollStatus(runId, "APPROVED")).ok).toBe(true);
      const r = await payroll.setPayrollStatus(runId, "PAID", { pagoEm: "2026-12-04", formaPagamento: "boleto" });
      expect(r.ok).toBe(true);

      const data = parseDateBR("2026-12-04")!.getTime();
      const run = await prisma.payroll.findUniqueOrThrow({ where: { id: runId }, include: { items: true } });
      expect(run.status).toBe("PAID");
      expect(run.paidAt?.getTime()).toBe(data);
      expect(run.items.every((i) => i.settledAt?.getTime() === data)).toBe(true);

      const despesas = await prisma.transaction.findMany({ where: { payrollId: runId } });
      expect(despesas).toHaveLength(1);
      expect(despesas[0].date.getTime()).toBe(data);
      expect(despesas[0].paidAt?.getTime()).toBe(data);
      expect(despesas[0].origin).toBe("boleto");
      expect(Number(despesas[0].amount)).toBe(1200);
      expect(despesas[0].description).toBe(`Folha de pagamento 0${MES}/${ANO}`);

      const log = await prisma.auditLog.findFirst({ where: { entity: "Payroll", entityId: runId, field: "status", newValue: "PAID" } });
      expect(log?.reason).toContain("04/12/2026");
    });
  });

  it("editar item PAGO exige motivo, não mexe no item nem na despesa e gera ajuste a pagar", async () => {
    await como(async () => {
      const semMotivo = await payroll.updatePayrollItem(form({ id: salarioId, amount: "1000" }));
      expect(semMotivo.ok).toBe(false);

      const r = await payroll.updatePayrollItem(
        form({ id: salarioId, amount: "1000", notes: "Salário corrigido", reason: "Valor combinado era 1000" })
      );
      expect(r.ok).toBe(true);

      const item = await prisma.payrollItem.findUniqueOrThrow({ where: { id: salarioId } });
      expect(Number(item.amount)).toBe(1200); // o que foi pago não muda
      expect(item.settledAt).not.toBeNull();

      const ajuste = await prisma.payrollItem.findFirstOrThrow({
        where: { payrollId: runId, notes: { startsWith: "Ajuste de Salário" } },
      });
      expect(ajuste.kind).toBe("DEDUCTION");
      expect(Number(ajuste.amount)).toBe(200);
      expect(ajuste.settledAt).toBeNull();

      const despesas = await prisma.transaction.findMany({ where: { payrollId: runId } });
      expect(despesas).toHaveLength(1);
      expect(Number(despesas[0].amount)).toBe(1200);

      const log = await prisma.auditLog.findFirst({
        where: { entity: "PayrollItem", entityId: salarioId, field: "amount", newValue: "1000" },
      });
      expect(log?.oldValue).toBe("1200");
      expect(log?.reason).toContain("Valor combinado era 1000");
    });
  });

  it("item em folha paga exige confirmação explícita e fica a pagar (auditado)", async () => {
    await como(async () => {
      const base = { payrollId: runId, employeeId: empId, kind: "BONUS", amount: "500", notes: "Bônus de meta" };
      const sem = await payroll.addPayrollItem(form(base));
      expect(sem.ok).toBe(false);
      const com = await payroll.addPayrollItem(form({ ...base, confirmarFolhaPaga: "sim" }));
      expect(com.ok).toBe(true);
      const bonus = await prisma.payrollItem.findFirstOrThrow({ where: { payrollId: runId, kind: "BONUS" } });
      expect(bonus.settledAt).toBeNull();
      const log = await prisma.auditLog.findFirst({ where: { entity: "PayrollItem", entityId: bonus.id, action: "CREATE" } });
      expect(log?.reason).toContain("a pagar");
    });
  });

  it("pagar itens pendentes cria despesa vinculada na data informada", async () => {
    await como(async () => {
      const r = await payroll.payPayrollComplement(runId, { pagoEm: "2026-12-10", formaPagamento: "pix" });
      expect(r.ok).toBe(true);
      const data = parseDateBR("2026-12-10")!.getTime();

      const despesas = await prisma.transaction.findMany({ where: { payrollId: runId }, orderBy: { date: "asc" } });
      expect(despesas).toHaveLength(2);
      const nova = despesas[1];
      expect(nova.description).toBe(`Folha 0${MES}/${ANO} — itens pagos em 10/12`);
      expect(Number(nova.amount)).toBe(300); // bônus 500 − ajuste 200
      expect(nova.date.getTime()).toBe(data);
      expect(nova.paidAt?.getTime()).toBe(data);
      expect(nova.origin).toBe("pix");
      expect(Number(despesas[0].amount)).toBe(1200); // a original não muda

      const pendentes = await prisma.payrollItem.count({ where: { payrollId: runId, settledAt: null } });
      expect(pendentes).toBe(0);
      const carimbados = await prisma.payrollItem.count({ where: { payrollId: runId, settledAt: new Date(data) } });
      expect(carimbados).toBe(2);
      expect(await prisma.auditLog.count({ where: { entity: "Transaction", entityId: nova.id } })).toBe(1);
    });
  });
});
