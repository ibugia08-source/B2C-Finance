import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { HOMOLOG_ENV } from "./support/homolog-env";
import { randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, createMrrClient, createBilling, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import type { Principal } from "@/lib/auth/owner-scope";

/**
 * ETAPA 8 — FINANCEIRO, RENOVAÇÃO E CONTRATOS EXISTENTES (aceite).
 * Banco de testes local, dados sintéticos. A assinatura é SIMULADA por
 * registro direto do envelope concluído (sem provedor) ou por declaração
 * legada — o encanamento financeiro é o mesmo da assinatura real.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { generateCaseDocument } from "@/lib/services/contract-generation";
import { buildSchedule } from "@/lib/contracts/terms";
import { buildProposal, confirmReconciliation, refreshProposal, financeSandboxMode, obligationKey } from "@/lib/contract-finance/reconciliation";
import { adjustObligation, cancelOpenBillings, endService, renewalPolicyStatus, serviceEndImpact, startExpressRenewal } from "@/lib/contract-finance/lifecycle";
import { decideLegacyContract, keepClientsSeparate, legacyInventory } from "@/lib/contract-finance/legacy";
import { enqueueTasks, claimSpecificTask } from "@/lib/contract-automation/engine";
import { executeOperation } from "@/lib/contract-automation/operations";

let A: TestOwner;
let B: TestOwner;
let modeloA: any;
let modeloB: any;
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const conciliador = (o: TestOwner) => ({ ...pessoa(o), canEdit: true, canBill: true });

async function gerar(o: TestOwner, clientId: string | null, terms = termosRegressao(), caseId: string | null = null) {
  const r = await asOwner(o, () => generateCaseDocument({ template: o === A ? modeloA : modeloB, name: `Contrato — Financeiro ${randomUUID().slice(0, 6)}`, clientId, parties: partesTeste(), terms, freeValues: {}, caseId, actor: { id: o.id, email: o.email } }));
  if (!r.ok) throw new Error(r.error);
  return r;
}

/** Assinatura SIMULADA: envelope concluído (produção ou sandbox) ou declaração legada. */
async function assinar(o: TestOwner, g: { caseId: string; versionId: string }, env: "production" | "sandbox" | "legacy" = "production") {
  await runWithoutScope(async () => {
    if (env === "legacy") {
      const v = await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: g.versionId } });
      await prisma.generatedContract.update({ where: { id: v.generatedContractId! }, data: { status: "SIGNED" } });
      await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } });
      return;
    }
    const a = await prisma.contractSendAuthorization.create({ data: { ownerId: o.id, caseId: g.caseId, versionId: g.versionId, approvalId: "simulado", state: "CONSUMED", pdfSha256: "0".repeat(64), planHash: "0".repeat(64), plan: {}, environment: env, authorizedById: o.id, authorizedByLabel: o.email } });
    await prisma.contractSignatureEnvelope.create({ data: { ownerId: o.id, caseId: g.caseId, versionId: g.versionId, authorizationId: a.id, connectionId: "simulado", environment: env, state: "COMPLETED", step: "DONE", marker: `B2C-${randomUUID().slice(0, 10).toUpperCase()}`, deadlineAt: new Date(Date.now() + 86400_000), completedAt: new Date(), closedEventAt: new Date() } });
    await prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { status: "SIGNED" } });
    await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "FULLY_SIGNED" } });
  });
  const r = await asOwner(o, () => refreshProposal(g.versionId));
  if (!r.ok) throw new Error(r.error);
  return r.id;
}
const proposta = (o: TestOwner, versionId: string) => asOwner(o, () => buildProposal(versionId));
async function confirmar(o: TestOwner, reconId: string, versionId: string, over: Record<string, unknown> = {}) {
  const { proposalHashOf } = await import("@/lib/contract-finance/reconciliation");
  const p = (await proposta(o, versionId))!;
  return asOwner(o, () => confirmReconciliation(reconId, { decision: p.recommended.decision, financialContractId: p.recommended.financialContractId, expectedProposalHash: proposalHashOf(p), ...over } as any, conciliador(o)));
}
const cobrancasDoCaso = (caseId: string) => runWithoutScope(async () => prisma.billing.findMany({ where: { contractObligationKey: { startsWith: `case:${caseId}:seq:` } }, orderBy: { installmentNumber: "asc" } }));
const competencias = (bs: { competenceYear: number; competenceMonth: number }[]) => bs.map((b) => `${b.competenceYear}-${String(b.competenceMonth).padStart(2, "0")}`);

beforeAll(async () => {
  // Integração ADIADA (contract-finance/config): esta suíte prova o comportamento quando ela é LIGADA.
  process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED = "true";
  A = await createOwner();
  B = await createOwner();
  modeloA = await criarModelo(A);
  modeloB = await criarModelo(B);
});
afterEach(() => {
  delete process.env.CONTRACT_FINANCE_SANDBOX_MODE;
});
afterAll(async () => {
  delete process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED;
  await runWithoutScope(async () => prisma.contractLegacyLink.deleteMany({ where: { ownerId: { in: [A.id, B.id] } } }));
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

// ===========================================================================

describe("vínculo e criação", () => {
  it("C10: três ciclos tocando quatro meses → acordo novo e exatamente 3 cobranças (out/nov/dez), nada em janeiro; assinatura ≠ pagamento", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    const p = (await proposta(A, g.versionId))!;
    expect(p.blockers).toEqual([]);
    expect(p.recommended.decision).toBe("CREATE_NEW");
    expect(p.items.map((i) => [i.sequence, i.competence, i.adjustedDueDate, i.amountCents, i.suggested.action])).toEqual([
      [1, "2026-10", "2026-10-25", 130000, "CREATE"], [2, "2026-11", "2026-11-25", 130000, "CREATE"], [3, "2026-12", "2026-12-25", 130000, "CREATE"],
    ]);
    // Antes da confirmação humana: nada no financeiro.
    expect(await runWithoutScope(async () => prisma.contract.count({ where: { clientId: c.id } }))).toBe(0);
    const r = await confirmar(A, rid, g.versionId);
    expect(r).toMatchObject({ ok: true });
    const bs = await cobrancasDoCaso(g.caseId);
    expect(competencias(bs)).toEqual(["2026-10", "2026-11", "2026-12"]);
    expect(bs.reduce((s, b) => s + Number(b.amount), 0)).toBe(3900);
    expect(bs.every((b) => b.status === "PENDING" && Number(b.paidTotal) === 0 && b.revenueType === "MRR" && !b.isTest)).toBe(true);
    const contrato = await runWithoutScope(async () => prisma.contract.findUniqueOrThrow({ where: { id: (r as any).financialContractId } }));
    expect(contrato).toMatchObject({ type: "MRR", autoRenew: false, isTest: false, clientId: c.id });
    expect(Number(contrato.totalValue)).toBe(3900);
    expect(contrato.endDate!.toISOString().slice(0, 10)).toBe("2027-01-14");
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }))).financialContractId).toBe(contrato.id);
    expect(await runWithoutScope(async () => prisma.payment.count({ where: { billing: { clientId: c.id } } }))).toBe(0);
    expect(await runWithoutScope(async () => prisma.income.count({ where: { clientId: c.id } }))).toBe(0);
    const itens = await runWithoutScope(async () => prisma.contractPaymentScheduleItem.findMany({ where: { termsId: p.termsId }, orderBy: { sequence: "asc" } }));
    expect(itens.map((i) => i.billingId)).toEqual(bs.map((b) => b.id));
  });

  it("contrato já cadastrado no financeiro: vincula acordo e cobranças existentes, sem criar outro", async () => {
    const c = await createMrrClient(A);
    const { salvarContrato } = await import("@/lib/services/contract-service");
    const { generateBillingsForContract } = await import("@/lib/services/contract-metrics");
    const adm: Principal = { kind: "user", origin: "UI", user: { id: A.id, name: "Adm", email: A.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } };
    const s = await salvarContrato({ ownerId: A.id, principal: adm }, { clientId: c.id, title: "Já existente", type: "MRR", status: "ACTIVE", recurrence: "MONTHLY", monthlyValue: 1300, totalValue: 0, setupFee: null, startDate: new Date(2026, 9, 15), endDate: new Date(2027, 0, 14), renewalDate: null, billingDay: 25, autoRenew: false, notes: null, services: [] } as any);
    expect(s.ok).toBe(true);
    await asOwner(A, () => generateBillingsForContract((s as any).id));
    const antes = await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }));
    expect(antes).toBe(3);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    const p = (await proposta(A, g.versionId))!;
    expect(p.recommended).toEqual({ decision: "LINK_EXISTING", financialContractId: (s as any).id });
    expect(p.contractCandidates[0].criteria).toEqual(expect.arrayContaining(["mesmo cliente (vínculo por id)", "mesma modalidade (MRR)", "mesmo total", "mesma mensalidade"]));
    expect(p.items.every((i) => i.suggested.action === "LINK")).toBe(true);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true, financialContractId: (s as any).id });
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }))).toBe(3);
    expect(await runWithoutScope(async () => prisma.contract.count({ where: { clientId: c.id } }))).toBe(1);
    expect((await cobrancasDoCaso(g.caseId)).length).toBe(3);
  });

  it("parcela já paga antes da assinatura (TCV antecipado): vincula e preserva o pagamento; nada é criado nem baixado", async () => {
    const c = await createMrrClient(A);
    const t = termosRegressao({ modality: "TCV", totalCents: 300000, monthlyCents: null, installmentCount: 1, upfrontPayment: true, schedule: buildSchedule({ totalCents: 300000, installmentCount: 1, firstDueDate: "2026-10-15", dueDay: 15 }) });
    const pago = await createBilling(A, c.id, { month: 10, year: 2026, amount: 3000, revenueType: "TCV", description: "TCV pago antecipado" });
    await runWithoutScope(async () => prisma.billing.update({ where: { id: pago.id }, data: { status: "PAID", paidTotal: 3000, paidAt: new Date("2026-10-01T12:00:00Z") } }));
    const g = await gerar(A, c.id, t);
    const rid = await assinar(A, g);
    const p = (await proposta(A, g.versionId))!;
    expect(p.items[0].suggested).toEqual({ action: "LINK", billingId: pago.id });
    expect(p.items[0].candidates[0].divergences.join(" ")).toMatch(/já paga .* pagamento preservado/);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    const b = await runWithoutScope(async () => prisma.billing.findUniqueOrThrow({ where: { id: pago.id } }));
    expect(b).toMatchObject({ status: "PAID", contractObligationKey: obligationKey(g.caseId, 1) });
    expect(Number(b.paidTotal)).toBe(3000);
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }))).toBe(1);
  });

  it("TCV antecipado sem pagamento: cobrança única EM ABERTO (assinatura não paga)", async () => {
    const c = await createMrrClient(A);
    const t = termosRegressao({ modality: "TCV", totalCents: 300000, monthlyCents: null, installmentCount: 1, upfrontPayment: true, schedule: buildSchedule({ totalCents: 300000, installmentCount: 1, firstDueDate: "2026-10-15", dueDay: 15 }) });
    const g = await gerar(A, c.id, t);
    const rid = await assinar(A, g);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    const bs = await cobrancasDoCaso(g.caseId);
    expect(bs).toHaveLength(1);
    expect(bs[0]).toMatchObject({ status: "PENDING", revenueType: "TCV", billingKind: "TCV" });
    expect(Number(bs[0].amount)).toBe(3000);
    expect(Number(bs[0].paidTotal)).toBe(0);
  });

  it("callback e confirmação repetidos: uma proposta, uma conciliação, nenhuma cobrança a mais; obrigação única no banco", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    // Evento/tarefa repetidos: mesma chave → uma tarefa, uma proposta.
    for (let i = 0; i < 3; i++) await asOwner(A, () => enqueueTasks(prisma as any, [{ ownerId: A.id, channel: "OPERATION", kind: "finance_link_schedule", caseId: g.caseId, versionId: g.versionId, businessKey: `fin_prop:${g.versionId}` }]));
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { kind: "finance_link_schedule", businessKey: `fin_prop:${g.versionId}` } }))).toBe(1);
    const t = (await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { kind: "finance_link_schedule", businessKey: `fin_prop:${g.versionId}` } })))!;
    const cl = (await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: "n8n-teste" })))!;
    expect((await asOwner(A, () => executeOperation({ taskId: cl.id, leaseToken: cl.leaseToken, actor: { label: "n8n", origin: "API" } }))).taskState).toBe("COMPLETED");
    expect((await asOwner(A, () => refreshProposal(g.versionId))) ).toMatchObject({ ok: true, id: rid });
    expect(await runWithoutScope(async () => prisma.contractFinancialReconciliation.count({ where: { versionId: g.versionId } }))).toBe(1);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: false, status: 409 });
    expect((await asOwner(A, () => refreshProposal(g.versionId)))).toMatchObject({ ok: true, state: "CONFIRMED" });
    expect((await cobrancasDoCaso(g.caseId)).length).toBe(3);
    await expect(runWithoutScope(async () => prisma.billing.create({ data: { ownerId: A.id, clientId: c.id, description: "duplicada", competenceMonth: 1, competenceYear: 2030, amount: 1, dueDate: new Date(), revenueType: "TCV", contractObligationKey: obligationKey(g.caseId, 1) } }))).rejects.toThrow();
  });

  it("dois usuários/workers confirmando ao mesmo tempo: uma confirmação, sem duplicar", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    const rs = await Promise.all([confirmar(A, rid, g.versionId), confirmar(A, rid, g.versionId), confirmar(A, rid, g.versionId)]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok).every((r: any) => r.status === 409)).toBe(true);
    expect((await cobrancasDoCaso(g.caseId)).length).toBe(3);
    expect(await runWithoutScope(async () => prisma.contract.count({ where: { clientId: c.id } }))).toBe(1);
  });

  it("proposta mudou entre a prévia e a confirmação → 409 (sem merge silencioso)", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    const { proposalHashOf } = await import("@/lib/contract-finance/reconciliation");
    const h = proposalHashOf((await proposta(A, g.versionId))!);
    await createBilling(A, c.id, { month: 11, year: 2026, amount: 1300, revenueType: "MRR" });
    expect(await asOwner(A, () => confirmReconciliation(rid, { decision: "CREATE_NEW", expectedProposalHash: h }, conciliador(A)))).toMatchObject({ ok: false, status: 409 });
  });

  it("agente, chat, n8n ou pessoa sem permissão não confirmam", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    for (const origin of ["API", "CHAT", "JOB"] as const) {
      expect(await asOwner(A, () => confirmReconciliation(rid, { decision: "CREATE_NEW", expectedProposalHash: "x" }, { ...conciliador(A), origin }))).toMatchObject({ ok: false, status: 403 });
    }
    expect(await asOwner(A, () => confirmReconciliation(rid, { decision: "CREATE_NEW", expectedProposalHash: "x" }, { ...conciliador(A), canBill: false }))).toMatchObject({ ok: false, status: 403 });
    expect(await runWithoutScope(async () => prisma.contract.count({ where: { clientId: c.id } }))).toBe(0);
  });
});

describe("versões, ajustes e prazos", () => {
  it("total alterado em rascunho: só a versão ASSINADA vira obrigação", async () => {
    const c = await createMrrClient(A);
    const v1 = await gerar(A, c.id); // rascunho R$ 3.900, nunca assinado
    const t2 = termosRegressao({ totalCents: 300000, monthlyCents: 100000, schedule: buildSchedule({ totalCents: 300000, installmentCount: 3, firstDueDate: "2026-10-25", dueDay: 25 }) });
    const v2 = await gerar(A, c.id, t2, v1.caseId);
    expect((await proposta(A, v1.versionId))!.blockers.join(" ")).toMatch(/sem assinatura/);
    const rid = await assinar(A, v2);
    expect(await confirmar(A, rid, v2.versionId)).toMatchObject({ ok: true });
    const bs = await cobrancasDoCaso(v1.caseId);
    expect(bs.map((b) => Number(b.amount))).toEqual([1000, 1000, 1000]);
  });

  it("contrato assinado: nova versão só por aditivo; obrigações reaproveitadas (sem duplicar); divergência no financeiro exige ajuste explícito", async () => {
    const c = await createMrrClient(A);
    const v1 = await gerar(A, c.id);
    const r1 = await assinar(A, v1);
    expect(await confirmar(A, r1, v1.versionId)).toMatchObject({ ok: true });
    const antes = await cobrancasDoCaso(v1.caseId);
    // Nova versão documental de contrato assinado: recusada (aditivo explícito), nenhuma obrigação nova.
    const nova = await asOwner(A, () => generateCaseDocument({ template: modeloA, name: "x", clientId: c.id, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: v1.caseId, actor: { id: A.id, email: A.email } }));
    expect(nova).toMatchObject({ ok: false, error: expect.stringMatching(/aditivo/) });
    // A proposta da versão assinada só REAPROVEITA as obrigações.
    let p = (await proposta(A, v1.versionId))!;
    expect(p.items.map((i) => i.suggested.action)).toEqual(["KEEP", "KEEP", "KEEP"]);
    expect(p.items.map((i) => i.existing!.billingId)).toEqual(antes.map((b) => b.id));
    // Alguém mudou a cobrança no financeiro: divergência mostrada, nada é alterado sozinho.
    // (Etapa 9A: edição direta é recusada pelo banco; a divergência vem de um ajuste REGISTRADO.)
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: antes[2].id }, data: { amount: 1000 } }))).rejects.toThrow(/contrato assinado/);
    const { ajustarCobranca } = await import("@/lib/services/billing-adjustment");
    expect(await asOwner(A, () => ajustarCobranca({ billingId: antes[2].id, type: "DISCOUNT", amount: 300, reason: "Desconto pontual registrado" }))).toMatchObject({ ok: true });
    p = (await proposta(A, v1.versionId))!;
    expect(p.items[2].divergences.join(" ")).toMatch(/exige ajuste explícito/);
    expect(Number((await cobrancasDoCaso(v1.caseId))[2].amount)).toBe(1000);
    // Ajuste explícito: só em aberto, sem pagamento, competência aberta; volta ao valor ASSINADO.
    expect(await asOwner(A, () => adjustObligation(v1.caseId, 3, "curta", { ...pessoa(A), canEditBilling: true }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => adjustObligation(v1.caseId, 3, "Corrige para o valor da versão assinada.", { ...pessoa(A), canEditBilling: false }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => adjustObligation(v1.caseId, 3, "Corrige para o valor da versão assinada.", { ...pessoa(A), canEditBilling: true }))).toEqual({ ok: true });
    expect(Number((await cobrancasDoCaso(v1.caseId))[2].amount)).toBe(1300);
    // Parcela paga não é ajustada por alteração direta.
    await runWithoutScope(async () => prisma.billing.update({ where: { id: antes[0].id }, data: { status: "PAID", paidTotal: 1300 } }));
    expect(await asOwner(A, () => adjustObligation(v1.caseId, 1, "Tentativa de ajustar parcela paga.", { ...pessoa(A), canEditBilling: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/renegociação\/aditivo/) });
    expect((await cobrancasDoCaso(v1.caseId)).length).toBe(3);
  });

  it("contrato de um mês sem renovação: uma cobrança, termina sem novo ciclo", async () => {
    const c = await createMrrClient(A);
    const t = termosRegressao({ totalCents: 130000, monthlyCents: 130000, installmentCount: 1, durationValue: 1, endDate: "2026-11-14", renewalPolicy: "NONE", schedule: buildSchedule({ totalCents: 130000, installmentCount: 1, firstDueDate: "2026-10-25", dueDay: 25 }) });
    const g = await gerar(A, c.id, t);
    const rid = await assinar(A, g);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    expect(competencias(await cobrancasDoCaso(g.caseId))).toEqual(["2026-10"]);
    expect(renewalPolicyStatus("NONE").note).toMatch(/sem gerar novo ciclo/);
    expect(renewalPolicyStatus("AUTOMATIC")).toMatchObject({ operating: false });
    expect(await runWithoutScope(async () => prisma.contractCase.count({ where: { renewalOfCaseId: g.caseId } }))).toBe(0);
    expect((await runWithoutScope(async () => prisma.contract.findFirstOrThrow({ where: { clientId: c.id } }))).autoRenew).toBe(false);
  });

  it("vencimento posterior ao término, quando contratado: preservado no cronograma explícito", async () => {
    const c = await createMrrClient(A);
    const sched = buildSchedule({ totalCents: 200000, installmentCount: 2, firstDueDate: "2026-10-25", dueDay: 25 });
    sched[1] = { ...sched[1], originalDueDate: "2026-12-25", adjustedDueDate: "2026-12-25" };
    const t = termosRegressao({ modality: "TCV", totalCents: 200000, monthlyCents: null, installmentCount: 2, durationValue: 1, endDate: "2026-11-14", schedule: sched });
    const g = await gerar(A, c.id, t);
    const rid = await assinar(A, g);
    const p = (await proposta(A, g.versionId))!;
    expect(p.items[1].divergences.join(" ")).toMatch(/depois do término.*mantido/);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    expect((await cobrancasDoCaso(g.caseId)).map((b) => b.dueDate.toISOString().slice(0, 10))).toEqual(["2026-10-25", "2026-12-25"]);
  });

  it("renovação expressa: novo dossiê vinculado, ciclo seguinte, sem cobrança; na conciliação, novo acordo ligado ao anterior", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id, termosRegressao({ renewalPolicy: "EXPRESS" }));
    const rid = await assinar(A, g);
    const r1 = await confirmar(A, rid, g.versionId);
    expect(r1).toMatchObject({ ok: true });
    expect(await asOwner(A, () => startExpressRenewal(g.caseId, "curto", { ...pessoa(A), canEdit: true }))).toMatchObject({ ok: false });
    const rn = await asOwner(A, () => startExpressRenewal(g.caseId, "Cliente renovou por mais 3 meses nas mesmas condições.", { ...pessoa(A), canEdit: true }));
    expect(rn).toMatchObject({ ok: true });
    expect(await asOwner(A, () => startExpressRenewal(g.caseId, "Cliente renovou por mais 3 meses nas mesmas condições.", { ...pessoa(A), canEdit: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/já existe/i) });
    const nv = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: (rn as any).versionId }, include: { terms: { include: { schedule: { orderBy: { sequence: "asc" } } } }, case: true } }));
    expect(nv.case.renewalOfCaseId).toBe(g.caseId);
    expect(nv.terms.startDate.toISOString().slice(0, 10)).toBe("2027-01-15");
    expect(nv.terms.schedule.map((s) => s.originalDueDate.toISOString().slice(0, 10))).toEqual(["2027-01-25", "2027-02-25", "2027-03-25"]);
    expect((await cobrancasDoCaso(nv.caseId)).length).toBe(0); // nada cobrado antes de assinar e conciliar
    const r2 = await assinar(A, { caseId: nv.caseId, versionId: nv.id });
    const c2 = await confirmar(A, r2, nv.id, { decision: "CREATE_NEW", financialContractId: null });
    expect(c2).toMatchObject({ ok: true });
    const novo = await runWithoutScope(async () => prisma.contract.findUniqueOrThrow({ where: { id: (c2 as any).financialContractId } }));
    expect(novo.renewalOfContractId).toBe((r1 as any).financialContractId);
    expect(competencias(await cobrancasDoCaso(nv.caseId))).toEqual(["2027-01", "2027-02", "2027-03"]);
  });
});

describe("encerramento, competência e isolamento", () => {
  it("encerrar a prestação preserva histórico; cancelamento de cobrança é explícito, uma a uma, e nunca da paga", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    await confirmar(A, rid, g.versionId);
    const bs = await cobrancasDoCaso(g.caseId);
    await runWithoutScope(async () => prisma.billing.update({ where: { id: bs[0].id }, data: { status: "PAID", paidTotal: 1300 } }));
    const imp = (await asOwner(A, () => serviceEndImpact(g.caseId, "2026-11-14")))!;
    expect(imp.lines.find((l) => l.billingId === bs[0].id)!.impact).toMatch(/paga — preservada/);
    expect(imp.lines.find((l) => l.billingId === bs[2].id)!.impact).toMatch(/cronograma contratado/);
    expect(await asOwner(A, () => endService(g.caseId, { kind: "TERMINATED", endDate: "2026-11-14", note: "Rescisão pedida pelo cliente." }, { ...pessoa(A), canEdit: true }))).toEqual({ ok: true });
    const depois = await cobrancasDoCaso(g.caseId);
    expect(depois.map((b) => b.status)).toEqual(["PAID", "PENDING", "PENDING"]); // nada apagado nem baixado
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }))).serviceState).toBe("TERMINATED");
    const cx = await asOwner(A, () => cancelOpenBillings(g.caseId, [bs[0].id, bs[2].id], "Rescisão: parcela de dezembro não é devida (decisão registrada)."));
    expect(cx.results.find((x) => x.billingId === bs[0].id)!.ok).toBe(false);
    expect(cx.results.find((x) => x.billingId === bs[2].id)!.ok).toBe(true);
    const fim = await cobrancasDoCaso(g.caseId);
    expect(fim.map((b) => b.status)).toEqual(["PAID", "PENDING", "CANCELED"]);
    expect(fim[2].cancelReason).toMatch(/Rescisão/);
  });

  it("competência fechada: não cria cobrança nela (bloqueio explícito)", async () => {
    const { currentWorkspaceId } = await import("@/lib/services/workspace");
    const ws = await currentWorkspaceId();
    try {
      // Competência FECHADA (registro de fechamento direto, sem fotografia — fotografia é imutável).
      await runWithoutScope(async () => prisma.closingPeriod.create({ data: { workspaceId: ws, competence: "2025-03", state: "CLOSED", closedAt: new Date(), closedBy: "teste" } as any }));
      const c = await createMrrClient(A);
      const t = termosRegressao({ modality: "TCV", totalCents: 100000, monthlyCents: null, installmentCount: 1, signatureDate: "2025-03-01", startDate: "2025-03-10", endDate: "2025-04-09", durationValue: 1, schedule: buildSchedule({ totalCents: 100000, installmentCount: 1, firstDueDate: "2025-03-20", dueDay: 20 }) });
      const g = await gerar(A, c.id, t);
      const rid = await assinar(A, g);
      const p = (await proposta(A, g.versionId))!;
      expect(p.blockers.join(" ")).toMatch(/2025-03 fechada/);
      expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: false, status: 422 });
      expect((await cobrancasDoCaso(g.caseId)).length).toBe(0);
    } finally {
      await runWithoutScope(async () => prisma.closingPeriod.deleteMany({ where: { workspaceId: ws, competence: "2025-03" } }));
    }
  });

  it("isolamento entre proprietários: outro dono não vê, não confirma e não é candidato", async () => {
    const ca = await createMrrClient(A, { name: "Mesmo Nome" });
    const cb = await createMrrClient(B, { name: "Mesmo Nome" });
    await createBilling(B, cb.id, { month: 10, year: 2026, amount: 1300 });
    const g = await gerar(A, ca.id);
    const rid = await assinar(A, g);
    expect(await proposta(B, g.versionId)).toBeNull();
    expect(await asOwner(B, () => confirmReconciliation(rid, { decision: "CREATE_NEW", expectedProposalHash: "x" }, conciliador(B)))).toMatchObject({ ok: false, status: 404 });
    const p = (await proposta(A, g.versionId))!;
    expect(p.items.every((i) => i.candidates.length === 0)).toBe(true);
  });

  it("sandbox: só prévia (nada no financeiro); em banco isolado, sintético marcado como teste que não vira real", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g, "sandbox");
    expect(financeSandboxMode({})).toBe("preview");
    const p = (await proposta(A, g.versionId))!;
    expect(p.environment).toBe("sandbox");
    expect(p.blockers.join(" ")).toMatch(/SANDBOX: só prévia/);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: false, status: 422 });
    expect(await runWithoutScope(async () => prisma.contract.count({ where: { clientId: c.id } }))).toBe(0);
    // Banco local isolado + modo sintético.
    process.env.CONTRACT_FINANCE_SANDBOX_MODE = "synthetic";
    expect(financeSandboxMode()).toBe("synthetic");
    await asOwner(A, () => refreshProposal(g.versionId));
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    const k = await runWithoutScope(async () => prisma.contract.findFirstOrThrow({ where: { clientId: c.id } }));
    expect(k.isTest).toBe(true);
    expect(k.title).toMatch(/\[TESTE\]/);
    const bs = await cobrancasDoCaso(g.caseId);
    expect(bs.every((b) => b.isTest)).toBe(true);
    await expect(runWithoutScope(async () => prisma.contract.update({ where: { id: k.id }, data: { isTest: false } }))).rejects.toThrow(/teste/);
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: bs[0].id }, data: { isTest: false } }))).rejects.toThrow(/teste/);
    // Cobrança real não entra em acordo de teste.
    await expect(runWithoutScope(async () => prisma.billing.create({ data: { ownerId: A.id, clientId: c.id, contractId: k.id, description: "real em acordo de teste", competenceMonth: 5, competenceYear: 2031, amount: 1, dueDate: new Date(), revenueType: "TCV" } }))).rejects.toThrow(/ambos de teste/);
    expect(financeSandboxMode({ CONTRACT_FINANCE_SANDBOX_MODE: "synthetic", NODE_ENV: "production", POSTGRES_PRISMA_URL: "postgres://x@127.0.0.1:5432/db" })).toBe("preview");
    expect(financeSandboxMode({ CONTRACT_FINANCE_SANDBOX_MODE: "synthetic", POSTGRES_PRISMA_URL: "postgres://x@db.remoto.com:5432/db" })).toBe("preview");
    // Homologação AUTORIZADA (configuração explícita, 9B.1): sintético permitido; só o nome não basta; produção nunca.
    expect(financeSandboxMode({ ...HOMOLOG_ENV, CONTRACT_FINANCE_SANDBOX_MODE: "synthetic" })).toBe("synthetic");
    expect(financeSandboxMode({ CONTRACT_FINANCE_SANDBOX_MODE: "synthetic", APP_ENV: "staging", NODE_ENV: "production", POSTGRES_PRISMA_URL: "postgres://x@db-homolog.exemplo.com:5432/b2c_homolog" })).toBe("preview");
    expect(financeSandboxMode({ CONTRACT_FINANCE_SANDBOX_MODE: "synthetic", APP_ENV: "staging", POSTGRES_PRISMA_URL: "postgres://x@db.exemplo.com:5432/b2c_prod" })).toBe("preview");
  });
});

describe("legado", () => {
  it("inventário com candidatos explicados; vínculo por decisão humana; declaração legada sem evidência inventada; nada enviado ou cobrado", async () => {
    const c = await createMrrClient(A, { name: "Ótica Legado" });
    const adm: Principal = { kind: "user", origin: "UI", user: { id: A.id, name: "Adm", email: A.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } };
    const { salvarContrato } = await import("@/lib/services/contract-service");
    const s = await salvarContrato({ ownerId: A.id, principal: adm }, { clientId: c.id, title: "Acordo antigo", type: "MRR", status: "ACTIVE", recurrence: "MONTHLY", monthlyValue: 1300, totalValue: 0, setupFee: null, startDate: new Date(2026, 9, 15), endDate: new Date(2027, 0, 14), renewalDate: null, billingDay: 25, autoRenew: true, notes: null, services: [] } as any);
    const doc1 = await runWithoutScope(async () => prisma.generatedContract.create({ data: { ownerId: A.id, clientId: c.id, name: "CONTRATO ÓTICA LEGADO assinado.docx", commercialType: "MRR", amount: 1300, startDate: new Date(2026, 9, 15), filledVariables: {}, generatedFileName: "a.docx", generatedFilePath: "x/a.docx", status: "SIGNED" } }));
    const doc2 = await runWithoutScope(async () => prisma.generatedContract.create({ data: { ownerId: A.id, clientId: c.id, name: "Minuta antiga.docx", commercialType: "TCV", amount: 9000, startDate: new Date(2025, 0, 1), filledVariables: {}, generatedFileName: "b.docx", generatedFilePath: "x/b.docx" } }));
    const billsAntes = await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }));
    const inv = await asOwner(A, () => legacyInventory());
    const item = inv.contracts.find((x) => x.contract.id === (s as any).id)!;
    expect(item.needsChoice).toBe(true); // dois documentos possíveis → escolha humana
    const c1 = item.candidates.find((x) => x.id === doc1.id)!;
    expect(c1.criteria).toEqual(expect.arrayContaining(["mesmo cliente (vínculo por id)", "mesma modalidade (MRR)", "valor igual (R$ 1.300,00)"]));
    expect(item.candidates.find((x) => x.id === doc2.id)!.mismatches.length).toBeGreaterThan(0);
    expect(inv.legacyDeclarations.find((d) => d.id === doc1.id)).toMatchObject({ evidence: "LEGACY_DECLARATION" });
    expect(await asOwner(A, () => decideLegacyContract((s as any).id, { decision: "LINKED", generatedContractId: doc1.id, note: "curta" }, { ...pessoa(A), canEdit: true }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => decideLegacyContract((s as any).id, { decision: "LINKED", generatedContractId: doc1.id, note: "Documento assinado do acordo antigo (conferido)." }, { ...pessoa(A), origin: "API", canEdit: true }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => decideLegacyContract((s as any).id, { decision: "LINKED", generatedContractId: doc1.id, note: "Documento assinado do acordo antigo (conferido)." }, { ...pessoa(A), canEdit: true }))).toEqual({ ok: true });
    const l = await runWithoutScope(async () => prisma.contractLegacyLink.findFirstOrThrow({ where: { financialContractId: (s as any).id } }));
    expect(l).toMatchObject({ decision: "LINKED", generatedContractId: doc1.id, signatureEvidence: "LEGACY_DECLARATION" });
    expect(await asOwner(A, () => decideLegacyContract((s as any).id, { decision: "NO_DOCUMENT", note: "Tentar decidir de novo." }, { ...pessoa(A), canEdit: true }))).toMatchObject({ ok: false });
    await expect(runWithoutScope(async () => prisma.contractLegacyLink.update({ where: { id: l.id }, data: { decision: "NO_DOCUMENT" } }))).rejects.toThrow(/imutável/);
    // Nada enviado, cobrado, renovado; nenhum ID do Clicksign inventado.
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { clientId: c.id } }))).toBe(billsAntes);
    expect(await runWithoutScope(async () => prisma.contractSignatureEnvelope.count({ where: { ownerId: A.id, case: { clientId: c.id } } }))).toBe(0);
    expect((await runWithoutScope(async () => prisma.generatedContract.findUniqueOrThrow({ where: { id: doc1.id } }))).status).toBe("SIGNED");
    // Duplicidade de cliente: só decisão explícita (nunca mescla).
    await createMrrClient(A, { name: "Ótica Legado LTDA" });
    const dup = (await asOwner(A, () => legacyInventory())).duplicates.find((d) => [d.a.id, d.b.id].includes(c.id))!;
    expect(dup.reasons).toContain("mesmo nome (normalizado)");
    expect(await asOwner(A, () => keepClientsSeparate(dup.a.id, dup.b.id, "São lojas diferentes do mesmo grupo.", { ...pessoa(A), canEdit: true }))).toEqual({ ok: true });
    expect((await asOwner(A, () => legacyInventory())).duplicates.find((d) => [d.a.id, d.b.id].includes(c.id))).toBeUndefined();
  });

  it("declaração legada concilia como LEGADO, sem virar confirmação do provedor", async () => {
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g, "legacy");
    const p = (await proposta(A, g.versionId))!;
    expect(p).toMatchObject({ source: "LEGACY_DECLARATION", environment: "legacy", isTest: false });
    expect(p.warnings.join(" ")).toMatch(/DECLARAÇÃO LEGADA/);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } }))).signatureState).toBe("NEEDS_RECONCILIATION");
  });
});

describe("Etapa 9A — cobrança de contrato assinado", () => {
  it("edição não muda condição assinada; ajuste operacional explícito passa; correção de cadastro segue livre", async () => {
    const { ajustarCobranca } = await import("@/lib/services/billing-adjustment");
    const { allowObligationChange, obligationEditProblem } = await import("@/lib/contract-finance/billing-guard");
    const c = await createMrrClient(A);
    const g = await gerar(A, c.id);
    const rid = await assinar(A, g);
    expect(await confirmar(A, rid, g.versionId)).toMatchObject({ ok: true });
    const [b1, b2] = await cobrancasDoCaso(g.caseId);
    // 1) Correção de cadastro: livre.
    await runWithoutScope(async () => prisma.billing.update({ where: { id: b1.id }, data: { description: "Mensalidade outubro (descrição corrigida)" } }));
    // Edição direta de valor/vencimento/competência: o banco recusa.
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: b1.id }, data: { amount: 1000 } }))).rejects.toThrow(/contrato assinado/);
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: b1.id }, data: { dueDate: new Date("2026-10-30T00:00:00Z") } }))).rejects.toThrow(/contrato assinado/);
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: b1.id }, data: { competenceMonth: 11 } }))).rejects.toThrow(/contrato assinado/);
    expect(await asOwner(A, () => obligationEditProblem(b1.id, { amount: 1000 }))).toMatch(/contrato ASSINADO/);
    expect(await asOwner(A, () => obligationEditProblem(b1.id, { description: "x" }))).toBeNull();
    // Cliente/acordo nunca mudam, nem com a marca de ajuste.
    const outro = await createMrrClient(A);
    await expect(runWithoutScope(async () => prisma.$transaction(async (tx) => { await allowObligationChange(tx as any); await tx.billing.update({ where: { id: b1.id }, data: { clientId: outro.id } }); }))).rejects.toThrow(/cliente e acordo/);
    // 2) Ajuste operacional explícito (prorrogação): só com a marca da transação; auditável.
    await runWithoutScope(async () => prisma.$transaction(async (tx) => { await allowObligationChange(tx as any); await tx.billing.update({ where: { id: b1.id }, data: { dueDate: new Date("2026-10-30T00:00:00Z") } }); }));
    // Ajuste registrado: desconto passa (valor original preservado); CORRECTION é recusada.
    expect(await asOwner(A, () => ajustarCobranca({ billingId: b2.id, type: "CORRECTION", amount: 900, reason: "Valor errado" }))).toMatchObject({ ok: false, error: expect.stringMatching(/contrato ASSINADO/) });
    const d = await asOwner(A, () => ajustarCobranca({ billingId: b2.id, type: "DISCOUNT", amount: 100, reason: "Desconto pontual concedido" }));
    expect(d).toMatchObject({ ok: true, de: 1300, para: 1200 });
    // Pagamento (status/valor pago) segue o fluxo normal.
    await runWithoutScope(async () => prisma.billing.update({ where: { id: b1.id }, data: { status: "PAID", paidTotal: 1300 } }));
    // O cronograma ASSINADO não mudou.
    const itens = await runWithoutScope(async () => prisma.contractPaymentScheduleItem.findMany({ where: { billingId: { in: [b1.id, b2.id] } }, orderBy: { sequence: "asc" } }));
    expect(itens.map((i) => [i.amountCents, i.adjustedDueDate.toISOString().slice(0, 10)])).toEqual([[130000, "2026-10-25"], [130000, "2026-11-25"]]);
  });
});
