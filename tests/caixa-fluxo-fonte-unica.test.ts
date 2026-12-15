import { afterAll, beforeAll, describe, expect, it } from "vitest";
import * as fs from "fs";
import {
  asOwner, createBilling, createMrrClient, createOwner, destroyOwner, prisma, runWithoutScope, type TestOwner,
} from "./support/db";
import { hojeCivil } from "@/lib/civil-date";
import { fluxoProjetado } from "@/lib/services/cash-flow";
import { getLiquidez, projecaoDeCaixa } from "@/lib/services/liquidity";
import { despesasVencidas } from "@/lib/services/despesas-vencidas";

/**
 * CAIXA × FLUXO — FONTE ÚNICA (Reestruturação 2026-12; plano §4.1, testes §10 item 3).
 *
 * O relatório de 05/12 mostrou Fluxo +R$ 9.692 e Caixa −R$ 78.645,53 para "a
 * mesma" projeção de 30 dias: o Caixa descontava as vencidas de qualquer mês
 * e os passivos; o Fluxo só via o que vencia na janela; as janelas diferiam.
 * E o Caixa contava a dívida renegociada duas vezes (original + parcelas).
 *
 * Aqui: a mesma massa de dados, as duas telas, o mesmo número — e as
 * vencidas antigas em linha própria.
 */

const DIA = 86_400_000;

describe("Caixa e Fluxo leem a mesma projeção", () => {
  let dono: TestOwner;
  const HOJE = hojeCivil();
  const em = (d: number) => new Date(HOJE.getTime() + d * DIA);
  const diaKey = (d: Date) => d.toISOString().slice(0, 10);
  const mesPassado = new Date(Date.UTC(HOJE.getUTCFullYear(), HOJE.getUTCMonth() - 1, 3));

  beforeAll(async () => {
    dono = await createOwner();
    const c1 = await createMrrClient(dono, { name: "Cliente em dia" });
    const c2 = await createMrrClient(dono, { name: "Cliente renegociado" });
    const c3 = await createMrrClient(dono, { name: "Parcela 1" });
    const c4 = await createMrrClient(dono, { name: "Parcela 2" });
    const ano = HOJE.getUTCFullYear();
    const mes = HOJE.getUTCMonth() + 1;

    await asOwner(dono, async () => {
      const conta = await prisma.account.create({ data: { name: "Conta", type: "corrente", balance: 20_000 } });

      // ENTRADAS: 1.000 normal; a RENEGOCIADA (5.000) NÃO entra; as parcelas (2 × 2.500) entram.
      const b1 = await createBilling(dono, c1.id, { month: mes, year: ano, amount: 1000 });
      await prisma.billing.update({ where: { id: b1.id }, data: { dueDate: em(4) } });
      const orig = await createBilling(dono, c2.id, { month: mes, year: ano, amount: 5000 });
      await prisma.billing.update({ where: { id: orig.id }, data: { dueDate: em(6), status: "RENEGOTIATED" } });
      const p1 = await createBilling(dono, c3.id, { month: mes, year: ano, amount: 2500 });
      await prisma.billing.update({ where: { id: p1.id }, data: { dueDate: em(8) } });
      const p2 = await createBilling(dono, c4.id, { month: mes, year: ano, amount: 2500 });
      await prisma.billing.update({ where: { id: p2.id }, data: { dueDate: em(20) } });

      // SAÍDAS: vencida de mês ANTERIOR (sumia no Fluxo), vencida ontem,
      // da janela, parcial (conta o saldo), paga e cancelada (fora).
      await prisma.transaction.createMany({
        data: [
          { type: "despesa", status: "pendente", description: "Aluguel de mês passado", amount: 3000, date: mesPassado, dueDate: mesPassado, accountId: conta.id },
          { type: "despesa", status: "pendente", description: "Vencida ontem", amount: 400, date: em(-1), dueDate: em(-1) },
          { type: "despesa", status: "pendente", description: "Energia", amount: 600, date: em(3), dueDate: em(3) },
          { type: "despesa", status: "pendente", description: "Parcial", amount: 1000, paidAmount: 250, date: em(10), dueDate: em(10) },
          { type: "despesa", status: "pago", description: "Já paga", amount: 999, date: em(5), dueDate: em(5) },
          { type: "despesa", status: "cancelado", description: "Cancelada", amount: 777, date: em(5), dueDate: em(5) },
        ],
      });

      // Cartão: a fatura entra (800 − 100), a compra dela não.
      const cartao = await prisma.creditCard.create({ data: { name: "Cartão", limitTotal: 10000, closingDay: 1, dueDay: 9 } });
      const fatura = await prisma.creditCardInvoice.create({
        data: { cardId: cartao.id, referenceMonth: mes, referenceYear: ano, closingDate: em(2), dueDate: em(9), total: 800, paid: 100, status: "fechada" },
      });
      await prisma.transaction.create({
        data: { type: "despesa", status: "pendente", description: "Compra no cartão", amount: 800, date: em(9), dueDate: em(9), cardId: cartao.id, invoiceId: fatura.id },
      });

      // Passivo financiado: parcela de 300.
      await prisma.liability.create({ data: { name: "Empréstimo", totalValue: 3000, remainingValue: 3000, monthlyPayment: 300 } });
    });
  });

  afterAll(async () => {
    await runWithoutScope(async () => {
      await prisma.transaction.deleteMany({ where: { ownerId: dono.id } });
      await prisma.creditCardInvoice.deleteMany({ where: { ownerId: dono.id } });
      await prisma.creditCard.deleteMany({ where: { ownerId: dono.id } });
      await prisma.liability.deleteMany({ where: { ownerId: dono.id } });
      await prisma.account.deleteMany({ where: { ownerId: dono.id } });
    });
    await destroyOwner(dono);
  });

  it("mesma janela (30 dias), mesmo número: projeção do Caixa = saldo final do Fluxo", async () => {
    const caixa = await asOwner(dono, async () => projecaoDeCaixa(30));
    const fluxo = await asOwner(dono, async () => fluxoProjetado({ de: HOJE, ate: em(29) }));
    const liq = await asOwner(dono, async () => getLiquidez(new Date().toISOString()));

    expect(fluxo.dias).toHaveLength(30);
    expect(fluxo.saldoFinal).toBe(caixa.projecao);
    expect(liq.projecao30d).toBe(caixa.projecao);
    expect(fluxo.resumo).toEqual(caixa);
    expect(fluxo.totalEntradas).toBe(caixa.aReceber);
    expect(fluxo.totalSaidas).toBeCloseTo(caixa.aPagar + caixa.passivoFinanciado, 2);

    // A conta, à mão: 20.000 + 6.000 − (3.000 + 400 + 600 + 750 + 700) − 300.
    expect(caixa.partida).toBe(20_000);
    expect(caixa.aReceber).toBe(6_000);
    expect(caixa.despesasNaJanela).toBe(1_350);
    expect(caixa.faturasDeCartao).toBe(700);
    expect(caixa.passivoFinanciado).toBe(300);
    expect(caixa.despesasVencidasMesesAnteriores + caixa.despesasVencidasNoMes).toBe(3_400);
    expect(caixa.projecao).toBe(20_000 + 6_000 - 3_400 - 1_350 - 700 - caixa.folhaAprovada - 300);
  });

  it("a cobrança RENEGOCIADA não é contada junto com as parcelas", async () => {
    const caixa = await asOwner(dono, async () => projecaoDeCaixa(30));
    // 1.000 + 2.500 + 2.500. Com a original seriam 11.000.
    expect(caixa.aReceber).toBe(6_000);
    const fluxo = await asOwner(dono, async () => fluxoProjetado({ de: HOJE, ate: em(29) }));
    const descricoes = fluxo.dias.flatMap((d) => d.lancamentos.map((l) => l.descricao));
    expect(descricoes.some((d) => d.startsWith("Cliente renegociado"))).toBe(false);
  });

  it("as vencidas antigas aparecem em LINHA PRÓPRIA no primeiro dia do Fluxo", async () => {
    const fluxo = await asOwner(dono, async () => fluxoProjetado({ de: HOJE, ate: em(29) }));
    const primeiro = fluxo.dias[0];
    expect(primeiro.dia).toBe(diaKey(HOJE));
    const antigas = primeiro.lancamentos.find((l) => l.id === "vencidas-meses-anteriores");
    expect(antigas).toMatchObject({ tipo: "DESPESA_VENCIDA", atrasada: true });
    expect(antigas!.valor).toBe(-fluxo.resumo.despesasVencidasMesesAnteriores);
    expect(fluxo.resumo.despesasVencidasMesesAnteriores).toBeGreaterThanOrEqual(3_000);
    // A despesa vencida não aparece de novo, solta, em outro dia.
    const soltas = fluxo.dias.flatMap((d) => d.lancamentos).filter((l) => l.descricao === "Aluguel de mês passado");
    expect(soltas).toHaveLength(0);
  });

  it("a linha de vencidas é a mesma da visão 'Todas as vencidas' de Contas a Pagar", async () => {
    const v = await asOwner(dono, async () => despesasVencidas());
    const caixa = await asOwner(dono, async () => projecaoDeCaixa(30));
    expect(caixa.despesasVencidasMesesAnteriores + caixa.despesasVencidasNoMes).toBeCloseTo(v.total, 2);
    expect(caixa.despesasVencidasMesesAnteriores).toBe(v.mesesAnteriores.total);
    expect(v.itens.map((i) => i.description)).not.toContain("Cancelada");
    expect(v.itens.map((i) => i.description)).not.toContain("Compra no cartão");
  });

  it("o compromisso do Caixa usa as vencidas de qualquer mês + a janela curta", async () => {
    const liq = await asOwner(dono, async () => getLiquidez(new Date().toISOString()));
    // 3.400 vencidos + Energia (dia 3) com a janela padrão de 7 dias; a
    // parcial (dia 10, saldo 750) só entra com janela maior. (A janela é do
    // workspace e outro arquivo de teste pode mexer nela em paralelo.)
    const j = liq.janelaDias;
    const esperado = 3_400 + (j > 3 ? 600 : 0) + (j > 10 ? 750 : 0);
    expect(liq.compromissos).toBe(esperado);
    expect(liq.vencidas.total).toBe(3_400);
    expect(liq.itens.find((i) => i.tipo === "compromisso")?.label).toBe(
      j === 0 ? "Contas vencidas" : `Contas vencidas + vencendo em ${j} ${j === 1 ? "dia" : "dias"}`
    );
  });

  it("estrutura: cash-flow não consulta o banco por conta própria — lê a composição de liquidity", () => {
    const fonte = fs.readFileSync("src/lib/services/cash-flow.ts", "utf8");
    expect(fonte).toContain("composicaoDaProjecao");
    expect(fonte).not.toMatch(/prisma\./);
  });
});
