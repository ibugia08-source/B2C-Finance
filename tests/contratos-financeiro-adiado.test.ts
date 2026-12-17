import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * INTEGRAÇÃO CONTRATOS ↔ FINANCEIRO ADIADA (21/10/2026).
 *
 * Com a configuração central desligada (padrão): a aba "Financeiro" e a tela
 * de legado não aparecem nem carregam; conciliação, vínculo, ajuste e
 * cancelamento de cobrança do contrato e decisões de legado são recusados no
 * servidor SEM gravar nada; tarefas financeiras antigas encerram sem efeito
 * e sem repetição; as travas das cobranças já vinculadas continuam.
 * Banco de testes local (tests/support/db), dados sintéticos.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
// Sessão simulada (o módulo real usa `cache` do React de servidor, ausente na suíte).
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return {
    can: (v: any, perm: string) => hasPermission(v, perm),
    requirePagePermission: async () => sessao.viewer,
    tryPermission: async () => sessao.viewer,
    getViewer: async () => sessao.viewer,
    NO_PERMISSION: { ok: false, error: "Sem permissão." },
  };
});
// Contadores das LEITURAS do painel financeiro e do legado (passam para a implementação real).
const leituras = vi.hoisted(() => ({ proposta: 0, impacto: 0, legado: 0 }));
vi.mock("@/lib/contract-finance/reconciliation", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-finance/reconciliation")>();
  return { ...real, buildProposal: (...a: Parameters<typeof real.buildProposal>) => (leituras.proposta++, real.buildProposal(...a)) };
});
vi.mock("@/lib/contract-finance/lifecycle", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-finance/lifecycle")>();
  return { ...real, serviceEndImpact: (...a: Parameters<typeof real.serviceEndImpact>) => (leituras.impacto++, real.serviceEndImpact(...a)) };
});
vi.mock("@/lib/contract-finance/legacy", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-finance/legacy")>();
  return { ...real, legacyInventory: (...a: Parameters<typeof real.legacyInventory>) => (leituras.legado++, real.legacyInventory(...a)) };
});

import * as React from "react";
import { isValidElement, type ReactNode } from "react";
import { randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, createMrrClient, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { CONTRACT_FINANCE_ENV, FINANCE_DISABLED_CODE, FINANCE_DISABLED_NOTICE, contractFinanceEnabled } from "@/lib/contract-finance/config";
import { buildProposal, confirmReconciliation, proposalHashOf, refreshProposal } from "@/lib/contract-finance/reconciliation";
import { adjustObligation, cancelOpenBillings } from "@/lib/contract-finance/lifecycle";
import { decideLegacyContract, keepClientsSeparate } from "@/lib/contract-finance/legacy";
import { OBLIGATION_EDIT_MESSAGE, obligationEditProblem } from "@/lib/contract-finance/billing-guard";
import { claimSpecificTask, enqueueTasks, recoverExpiredLeases } from "@/lib/contract-automation/engine";
import { executeOperation } from "@/lib/contract-automation/operations";
import * as acoes from "@/lib/actions/contract-finance";
import DossiePage from "@/app/contratos/dossies/[caseId]/page";
import LegadoFinanceiroPage from "@/app/contratos/legado-financeiro/page";
import { FinancePanel } from "@/app/contratos/dossies/[caseId]/finance-panel";
import { LegacyPanel } from "@/app/contratos/legado-financeiro/legacy-panel";

// O transform JSX da suíte é o clássico: os componentes de servidor chamados aqui usam `React` global.
(globalThis as { React?: unknown }).React = React;

let A: TestOwner;
let modelo: any;
const pessoa = () => ({ id: A.id, label: A.email, origin: "UI" as const });
const ligar = () => (process.env[CONTRACT_FINANCE_ENV] = "true");
const desligar = () => delete process.env[CONTRACT_FINANCE_ENV];

async function gerarAssinado(clientId: string | null) {
  const g = await asOwner(A, () => generateCaseDocument({ template: modelo, name: `Contrato — adiado ${randomUUID().slice(0, 6)}`, clientId, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!g.ok) throw new Error(g.error);
  // Assinatura SIMULADA (envelope concluído), como na suíte da Etapa 8.
  await runWithoutScope(async () => {
    const a = await prisma.contractSendAuthorization.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, approvalId: "simulado", state: "CONSUMED", pdfSha256: "0".repeat(64), planHash: "0".repeat(64), plan: {}, environment: "production", authorizedById: A.id, authorizedByLabel: A.email } });
    await prisma.contractSignatureEnvelope.create({ data: { ownerId: A.id, caseId: g.caseId, versionId: g.versionId, authorizationId: a.id, connectionId: "simulado", environment: "production", state: "COMPLETED", step: "DONE", marker: `B2C-${randomUUID().slice(0, 10).toUpperCase()}`, deadlineAt: new Date(Date.now() + 86400_000), completedAt: new Date(), closedEventAt: new Date() } });
    await prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { status: "SIGNED" } });
    await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "FULLY_SIGNED" } });
  });
  return g;
}

/** Tudo o que a integração poderia gravar, do dono A (comparado antes/depois). */
async function retrato() {
  return runWithoutScope(async () => {
    const w = { ownerId: A.id };
    const [recon, billings, contratos, legado, ajustes, tarefas, operacoes, auditoria, casos] = await Promise.all([
      prisma.contractFinancialReconciliation.findMany({ where: w, orderBy: { id: "asc" } }),
      prisma.billing.findMany({ where: w, orderBy: { id: "asc" } }),
      prisma.contract.findMany({ where: w, orderBy: { id: "asc" } }),
      prisma.contractLegacyLink.findMany({ where: w, orderBy: { id: "asc" } }),
      prisma.billingAdjustment.count({ where: w }),
      prisma.contractAutomationTask.findMany({ where: w, orderBy: { id: "asc" } }),
      prisma.contractProviderOperation.count({ where: w }),
      prisma.auditLog.count({ where: w }),
      prisma.contractCase.findMany({ where: w, orderBy: { id: "asc" } }),
    ]);
    return JSON.parse(JSON.stringify({ recon, billings, contratos, legado, ajustes, tarefas, operacoes, auditoria, casos }));
  });
}

/** Percorre a árvore devolvida pelo componente de servidor (sem renderizar os filhos). */
function elementos(n: ReactNode, out: any[] = []): any[] {
  if (Array.isArray(n)) n.forEach((x) => elementos(x, out));
  else if (isValidElement(n)) {
    out.push(n);
    elementos((n.props as { children?: ReactNode }).children, out);
  }
  return out;
}
const textos = (els: any[]) => els.flatMap((e) => [e.props.children].flat().filter((x: unknown) => typeof x === "string"));

let assinado: Awaited<ReturnType<typeof gerarAssinado>>;
let semProposta: Awaited<ReturnType<typeof gerarAssinado>>;
let reconAberta = "";
let cobrancaVinculada = "";

beforeAll(async () => {
  A = await createOwner();
  sessao.viewer = { id: A.id, email: A.email, name: "Admin", role: "ADMIN", permissions: [], workspaceOwnerId: null };
  modelo = await criarModelo(A);
  const cliente = await createMrrClient(A);
  // Situação construída COM a integração ligada (como estaria antes do adiamento): proposta
  // confirmada com cobranças vinculadas num dossiê; proposta aberta em outro; um terceiro sem proposta.
  ligar();
  try {
    const conf = await gerarAssinado(cliente.id);
    const r = await asOwner(A, () => refreshProposal(conf.versionId));
    if (!r.ok) throw new Error(r.error);
    const p = (await asOwner(A, () => buildProposal(conf.versionId)))!;
    const c = await asOwner(A, () => confirmReconciliation(r.id, { decision: p.recommended.decision, financialContractId: p.recommended.financialContractId, expectedProposalHash: proposalHashOf(p) } as any, { ...pessoa(), canEdit: true, canBill: true }));
    if (!c.ok) throw new Error(c.error);
    cobrancaVinculada = (await runWithoutScope(async () => prisma.billing.findFirstOrThrow({ where: { contractObligationKey: { startsWith: `case:${conf.caseId}:seq:` } } }))).id;
    assinado = await gerarAssinado(cliente.id);
    const aberta = await asOwner(A, () => refreshProposal(assinado.versionId));
    if (!aberta.ok) throw new Error(aberta.error);
    reconAberta = aberta.id;
    semProposta = await gerarAssinado(cliente.id);
  } finally {
    desligar();
  }
}, 180_000);
afterEach(() => {
  desligar();
  leituras.proposta = leituras.impacto = leituras.legado = 0;
});
afterAll(async () => {
  desligar();
  await runWithoutScope(async () => prisma.contractLegacyLink.deleteMany({ where: { ownerId: A.id } }));
  await destroyOwner(A);
  await limparArquivos();
});

describe("configuração central", () => {
  it("desligada por padrão; só liga com o valor exato \"true\"", () => {
    expect(contractFinanceEnabled({})).toBe(false);
    for (const x of ["", "false", "1", "TRUE", "on", "yes"]) expect(contractFinanceEnabled({ [CONTRACT_FINANCE_ENV]: x })).toBe(false);
    expect(contractFinanceEnabled({ [CONTRACT_FINANCE_ENV]: "true" })).toBe(true);
    expect(contractFinanceEnabled()).toBe(false); // ambiente da suíte: padrão
  });
});

describe("aba Financeiro e tela de legado", () => {
  const abrir = (aba: string) => asOwner(A, () => DossiePage({ params: Promise.resolve({ caseId: assinado.caseId }), searchParams: Promise.resolve({ aba }) }));

  it("desligada: a aba não aparece e o acesso direto (?aba=financeiro) não carrega o painel nem lê o financeiro", async () => {
    const resumo = elementos(await abrir("resumo"));
    expect(resumo.some((e) => typeof e.props.href === "string" && /aba=financeiro|secao=financeiro/.test(e.props.href))).toBe(false);
    expect(textos(resumo)).not.toContain("Financeiro");
    expect(textos(resumo)).toContain("Assinatura"); // as outras abas continuam

    const direto = elementos(await abrir("financeiro"));
    expect(direto.some((e) => e.type === FinancePanel)).toBe(false);
    expect(textos(direto)).toContain(FINANCE_DISABLED_NOTICE);
    expect(leituras).toMatchObject({ proposta: 0, impacto: 0 });
  });

  it("ligada (controle): a aba aparece e o painel carrega", async () => {
    ligar();
    // Jornada em três etapas (25/10/2026): o financeiro é uma seção de "Dados e modelo" (link `secao=financeiro`);
    // o link antigo `?aba=financeiro` continua abrindo o painel.
    const resumo = elementos(await abrir("resumo"));
    expect(resumo.some((e) => typeof e.props.href === "string" && e.props.href.includes("secao=financeiro"))).toBe(true);
    const els = elementos(await abrir("financeiro"));
    expect(els.some((e) => e.type === FinancePanel)).toBe(true);
    expect(leituras.proposta).toBeGreaterThan(0);
  });

  it("legado desligado: a tela não carrega o inventário; ligada (controle), carrega", async () => {
    const off = elementos(await asOwner(A, () => LegadoFinanceiroPage()));
    expect(off.some((e) => e.type === LegacyPanel)).toBe(false);
    expect(textos(off)).toContain(FINANCE_DISABLED_NOTICE);
    expect(leituras.legado).toBe(0);
    ligar();
    const on = elementos(await asOwner(A, () => LegadoFinanceiroPage()));
    expect(on.some((e) => e.type === LegacyPanel)).toBe(true);
    expect(leituras.legado).toBe(1);
  });
});

describe("ações financeiras recusadas no servidor, sem alterar o banco", () => {
  it("ações de tela (server actions) e funções de domínio: todas recusadas com o código da integração adiada", async () => {
    const antes = await retrato();
    const recusada = (r: any) => {
      expect(r.ok).toBe(false);
      expect(r.code).toBe(FINANCE_DISABLED_CODE);
    };
    const p = (await asOwner(A, () => buildProposal(assinado.versionId)))!; // leitura pura (prévia), sem efeito
    const confirmacao = { decision: p.recommended.decision, financialContractId: p.recommended.financialContractId, expectedProposalHash: proposalHashOf(p) } as any;
    const conf = await runWithoutScope(async () => prisma.contractFinancialReconciliation.findFirstOrThrow({ where: { ownerId: A.id, state: "CONFIRMED" } }));
    const nota = "Teste da integração adiada: não deve gravar nada.";

    // Telas (o que o navegador chamaria).
    recusada(await asOwner(A, () => acoes.refreshFinanceProposalAction(semProposta.caseId, semProposta.versionId)));
    recusada(await asOwner(A, () => acoes.confirmFinanceAction(assinado.caseId, reconAberta, confirmacao)));
    recusada(await asOwner(A, () => acoes.adjustObligationAction(conf.caseId, 1, nota)));
    recusada(await asOwner(A, () => acoes.cancelOpenBillingsAction(conf.caseId, [cobrancaVinculada], nota)));
    recusada(await asOwner(A, () => acoes.decideLegacyContractAction("qualquer", { decision: "NO_DOCUMENT", note: nota })));
    recusada(await asOwner(A, () => acoes.keepClientsSeparateAction("a", "b", nota)));
    // Domínio (qualquer outro chamador, inclusive a fila).
    recusada(await asOwner(A, () => refreshProposal(semProposta.versionId)));
    recusada(await asOwner(A, () => confirmReconciliation(reconAberta, confirmacao, { ...pessoa(), canEdit: true, canBill: true })));
    recusada(await asOwner(A, () => adjustObligation(conf.caseId, 1, nota, { ...pessoa(), canEditBilling: true })));
    recusada(await asOwner(A, () => cancelOpenBillings(conf.caseId, [cobrancaVinculada], nota)));
    recusada(await asOwner(A, () => decideLegacyContract("qualquer", { decision: "NO_DOCUMENT", note: nota }, { ...pessoa(), canEdit: true })));
    recusada(await asOwner(A, () => keepClientsSeparate("a", "b", nota, { ...pessoa(), canEdit: true })));

    expect(await retrato()).toEqual(antes);
    expect(leituras.legado).toBe(0); // decisão de legado nem consultou o inventário
  });

  it("dados já existentes ficam intactos e as travas das cobranças vinculadas continuam valendo", async () => {
    const b = await runWithoutScope(async () => prisma.billing.findUniqueOrThrow({ where: { id: cobrancaVinculada } }));
    expect(b.contractObligationKey).toMatch(/^case:/);
    // Guarda de aplicação (edição pela tela do financeiro) e gatilho do banco: independem da integração.
    expect(await runWithoutScope(() => obligationEditProblem(b.id, { amount: Number(b.amount) + 10 }))).toBe(OBLIGATION_EDIT_MESSAGE);
    await expect(runWithoutScope(async () => prisma.billing.update({ where: { id: b.id }, data: { amount: Number(b.amount) + 10 } }))).rejects.toThrow();
    expect((await runWithoutScope(async () => prisma.billing.findUniqueOrThrow({ where: { id: b.id } }))).amount.toString()).toBe(b.amount.toString());
    // Correção de cadastro continua liberada.
    expect(await runWithoutScope(() => obligationEditProblem(b.id, { description: "Correção de descrição" }))).toBeNull();
  });
});

describe("tarefas financeiras antigas (finance_link_schedule)", () => {
  const ATOR = { label: "teste", origin: "JOB" as const };
  async function antiga(estado: "PENDING" | "RETRY_SCHEDULED") {
    const businessKey = `fin_prop:${semProposta.versionId}:${randomUUID().slice(0, 6)}`;
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind: "finance_link_schedule", caseId: semProposta.caseId, versionId: semProposta.versionId, businessKey }]));
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { ownerId: A.id, businessKey } }));
    if (estado === "RETRY_SCHEDULED") await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { state: "RETRY_SCHEDULED", attempt: 1, availableAt: new Date(Date.now() - 1000), failureCode: "FINANCE_PROPOSAL_FAILED" } }));
    return t;
  }
  const reconDoSemProposta = () => runWithoutScope(async () => prisma.contractFinancialReconciliation.count({ where: { versionId: semProposta.versionId } }));

  for (const estado of ["PENDING", "RETRY_SCHEDULED"] as const) {
    it(`${estado}: ao executar, encerra CANCELED sem efeito (nenhuma operação, nenhuma proposta) e não volta para a fila`, async () => {
      const t = await antiga(estado);
      const c = await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `e-${randomUUID()}` }));
      expect(c).toBeTruthy();
      const r = await asOwner(A, () => executeOperation({ taskId: c!.id, leaseToken: c!.leaseToken, actor: ATOR }));
      expect(r.taskState).toBe("CANCELED");
      const depois = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }));
      expect(depois).toMatchObject({ state: "CANCELED", failureCode: FINANCE_DISABLED_CODE, leaseTokenHash: null });
      expect(await runWithoutScope(async () => prisma.contractProviderOperation.count({ where: { taskId: t.id } }))).toBe(0);
      expect(await reconDoSemProposta()).toBe(0);
      expect(await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `e-${randomUUID()}` }))).toBeNull();
    });
  }

  it("reserva vencida de tarefa financeira: a agenda encerra (CANCELED), sem RETRY_SCHEDULED", async () => {
    const t = await antiga("PENDING");
    const c = await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `e-${randomUUID()}` }));
    expect(c).toBeTruthy();
    await asOwner(A, () => recoverExpiredLeases(A.id, new Date(Date.now() + 60 * 60_000), ATOR));
    const depois = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }));
    expect(depois).toMatchObject({ state: "CANCELED", failureCode: FINANCE_DISABLED_CODE });
    expect(await reconDoSemProposta()).toBe(0);
  });
});
