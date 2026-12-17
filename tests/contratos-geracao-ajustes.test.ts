import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * AJUSTES DA GERAÇÃO DE CONTRATOS (25/10/2026) — dados FICTÍCIOS, banco de testes local, sem provedores reais.
 *  1. cliente criado a partir da entrada do Forms: revisão + confirmação, ZERO efeito financeiro;
 *  2. término derivado de início + prazo (data civil, inclusivo), histórico preservado;
 *  3. texto fixo POR MODELO (foro): literal preservado, versão configurada manda, sem padrão global,
 *     {{Foro}} sem texto definido bloqueia; edição/retirada de cláusula não apaga o texto fixo;
 *  4. andamento da revisão: rota só de leitura e política de atualização limitada.
 * As comarcas abaixo são fictícias de teste; o código não escolhe nenhuma.
 */

const sessao = vi.hoisted(() => ({ viewer: null as any, falharAuditoria: "", semRegraDoForo: false }));
// Simula o estado ANTERIOR a esta entrega (sem a regra "{{Foro}} sem texto fixo bloqueia") só onde o teste liga.
vi.mock("@/lib/contracts/fields", async (orig) => {
  const real = await orig<typeof import("@/lib/contracts/fields")>();
  return { ...real, pendingFixedConfig: (v: Parameters<typeof real.pendingFixedConfig>[0]) => !sessao.semRegraDoForo && real.pendingFixedConfig(v) };
});
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));
// Sessão simulada para a ação (o módulo real usa `cache` do React de servidor, ausente na suíte); a permissão é conferida de verdade.
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  const tryPermission = async (p: string) => (sessao.viewer && hasPermission(sessao.viewer, p) ? sessao.viewer : null);
  return { can: (v: any, p: string) => !!v && hasPermission(v, p), tryPermission, getViewer: async () => sessao.viewer, requirePagePermission: async () => sessao.viewer, NO_PERMISSION: { ok: false, error: "Sem permissão." } };
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      if (sessao.falharAuditoria && a[1] === "ContractCase" && a[2] === sessao.falharAuditoria) {
        sessao.falharAuditoria = "";
        throw new Error("falha sintética na auditoria do vínculo");
      }
      return real.auditUpdate(...a);
    },
  };
});

import { createHash, randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, partesTeste, termosRegressao, limparArquivos, versaoLegada } from "./support/contracts";
import { createClientFromIntake, type IntakeClientInput } from "@/lib/services/contract-intake-client";
import { createClientFromIntakeAction } from "@/lib/actions/contract-intake";
import { applyChangeSets, carregarBase, restoreVersion } from "@/lib/contract-review/changes";
import { salvarCliente } from "@/lib/services/client-service";
import { draftFromParties } from "@/lib/contracts/intake-client-draft";
import { deriveEndDate, validateCommercialTerms, withDerivedEnd } from "@/lib/contracts/terms";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { createDraftFromPublished, createTemplateVersion, publishedVersion, publishTemplateVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { composeContract } from "@/lib/contracts/compose";
import { pendingFixedConfig } from "@/lib/contracts/fields";
import { nextDelay, snapshotSignature, stillMoving, stopReason, LIVE_MAX_POLLS, type LiveSnapshot } from "@/lib/contracts/live-refresh";
import { getFile, putFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";
import { GET as progresso } from "@/app/api/contratos/dossies/[caseId]/progresso/route";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
let A: TestOwner;
let B: TestOwner;
const user = (o: TestOwner) => ({ kind: "user" as const, origin: "UI" as const, user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } });
const ctx = (o: TestOwner) => ({ ownerId: o.id, principal: user(o) as any });
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });

/** Dossiê de ENTRADA do Forms (origem FORM, fonte FORM, resposta ligada), sem cliente — como a sincronização deixa. */
async function entradaForms(o: TestOwner, empresa = `Empresa Fictícia ${randomBytes(3).toString("hex")}`) {
  return runWithoutScope(async () => {
    const kase = await prisma.contractCase.create({ data: { ownerId: o.id, title: `Forms — ${empresa}`, origin: "FORM", documentState: "INTAKE" } });
    const src = await prisma.contractSource.create({ data: { ownerId: o.id, caseId: kase.id, type: "FORM", label: "Google Forms — fictício", externalRef: `gforms:form-ficticio:${randomBytes(4).toString("hex")}`, contentHash: randomBytes(8).toString("hex"), payload: { answers: {} } } });
    const conn = (await prisma.contractIntegrationConnection.findFirst({ where: { ownerId: o.id, provider: "GOOGLE" } })) ?? (await prisma.contractIntegrationConnection.create({ data: { ownerId: o.id, provider: "GOOGLE", state: "ACTIVE" } }));
    const fc = await prisma.contractFormConnection.create({ data: { ownerId: o.id, connectionId: conn.id, formId: `form-${randomBytes(4).toString("hex")}`, title: "Form fictício", state: "PAUSED" } });
    const sub = await prisma.contractFormSubmission.create({ data: { ownerId: o.id, formConnectionId: fc.id, responseId: `resp-${randomBytes(4).toString("hex")}`, revision: 1, contentHash: randomBytes(8).toString("hex"), createTime: new Date(), lastSubmittedTime: new Date(), answers: {}, mappingVersion: 1, mode: "HISTORY", state: "CASE_OPENED", caseId: kase.id, sourceId: src.id } });
    return { caseId: kase.id, submissionId: sub.id, empresa };
  });
}
const base = (caseId: string, over: Partial<IntakeClientInput> = {}): IntakeClientInput => ({
  caseId, confirmed: true, name: "Empresa Fictícia", legalName: "Empresa Fictícia LTDA", document: null, email: "contato@teste.b2c.local", phone: null,
  address: null, city: null, state: null, legalRepresentative: "Pessoa Fictícia", modality: null, monthlyValue: null, totalContractValue: null,
  contractMonths: null, paymentDay: null, startedAt: null, ...over,
});
const efeitosFinanceiros = (clientId: string) =>
  runWithoutScope(async () => ({
    contratos: await prisma.contract.count({ where: { clientId } }),
    cobrancas: await prisma.billing.count({ where: { clientId } }),
    termos: await prisma.commercialTerm.count({ where: { relationship: { clientId } } }),
    conciliacoes: await prisma.contractFinancialReconciliation.count({ where: { case: { clientId } } }),
    tarefasFinanceiras: await prisma.contractAutomationTask.count({ where: { kind: "finance_link_schedule", case: { clientId } } }),
  }));
const cnpj = () => {
  // CNPJ sintético com dígitos verificadores válidos.
  const n = Array.from({ length: 12 }, () => Math.floor(Math.random() * 10));
  const dv = (arr: number[]) => { const p = arr.length === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2]; const s = arr.reduce((a, d, i) => a + d * p[i], 0) % 11; return s < 2 ? 0 : 11 - s; };
  const d1 = dv(n); const d2 = dv([...n, d1]);
  return [...n, d1, d2].join("");
};

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

// ===========================================================================
// 1. Cliente a partir do Forms
// ===========================================================================

describe("cliente a partir da entrada do Forms (revisão + confirmação, sem efeito financeiro)", () => {
  it("rascunho só com o que veio: sem cidade/UF inventadas, CPF do representante não vira documento, comercial vazio", () => {
    const p = partesTeste();
    p.company.city = "";
    p.company.state = "";
    p.company.documentNumber = "";
    const d = draftFromParties(p);
    expect(d).toMatchObject({ city: "", state: "", document: "", modality: "", monthlyValue: "", totalContractValue: "", contractMonths: "", paymentDay: "", startedAt: "" });
    expect(d.document).not.toBe(p.representative.cpf);
    expect(d.legalRepresentative).toBe(p.representative.name);
    expect(draftFromParties(null).name).toBe("");
  });

  it("sem confirmação nada é gravado", async () => {
    const x = await entradaForms(A);
    const antes = await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } }));
    expect(await createClientFromIntake(ctx(A), base(x.caseId, { confirmed: false }))).toMatchObject({ ok: false, code: "NAO_CONFIRMADO" });
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } }))).toBe(antes);
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).clientId).toBeNull();
  });

  for (const modalidade of ["MRR", "TCV"] as const) {
    it(`${modalidade}: cliente PROSPECT com os valores revisados, vinculado ao dossiê e à resposta — ZERO contrato/cobrança/termo/conciliação/tarefa financeira`, async () => {
      const x = await entradaForms(A);
      const doc = cnpj();
      const r = await createClientFromIntake(ctx(A), base(x.caseId, {
        name: x.empresa, document: doc, modality: modalidade,
        ...(modalidade === "MRR" ? { monthlyValue: 1800, paymentDay: 10, contractMonths: 3 } : { totalContractValue: 5400, contractMonths: 3, startedAt: "2026-10-26" }),
      }));
      expect(r).toMatchObject({ ok: true, alreadyLinked: false });
      const id = (r as any).clientId;
      const c = await runWithoutScope(async () => prisma.client.findUniqueOrThrow({ where: { id } }));
      expect(c).toMatchObject({ status: "PROSPECT", modality: modalidade, document: doc, ownerId: A.id });
      if (modalidade === "MRR") expect(Number(c.monthlyValue)).toBe(1800);
      else expect(Number(c.totalContractValue)).toBe(5400);
      expect(await efeitosFinanceiros(id)).toEqual({ contratos: 0, cobrancas: 0, termos: 0, conciliacoes: 0, tarefasFinanceiras: 0 });
      expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).clientId).toBe(id);
      expect((await runWithoutScope(async () => prisma.contractFormSubmission.findUniqueOrThrow({ where: { id: x.submissionId } }))).linkedClientId).toBe(id);
      // Relação/onboarding de sempre (sem preço).
      expect(await runWithoutScope(async () => prisma.clientAgencyRelationship.count({ where: { clientId: id } }))).toBeLessThanOrEqual(1);
      expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { entityId: x.caseId, reason: "INTAKE_CLIENT_CREATED_AND_LINKED" } }))).toBe(1);
    });
  }

  it("cadastro NORMAL de clientes continua criando contrato e cobranças com MRR (sem regressão)", async () => {
    const r = await salvarCliente(ctx(A), { name: `Normal ${randomBytes(3).toString("hex")}`, legalName: null, document: null, email: null, phone: null, nicheId: null, city: null, state: null, address: null, legalRepresentative: null, origin: null, salesOwnerId: null, opsOwner: null, paymentDay: 10, tags: [], status: "ACTIVE", modality: "MRR", monthlyValue: 1000, totalContractValue: null, contractMonths: 3, contractIndefinite: false, startedAt: new Date("2026-10-01T12:00:00-03:00"), notes: null });
    expect(r.ok).toBe(true);
    const f = await efeitosFinanceiros((r as any).id);
    expect(f.contratos).toBe(1);
    expect(f.cobrancas).toBeGreaterThan(0);
  });

  it("documento já cadastrado (normalizado, deste dono) → aponta o existente; nome igual pede confirmação; outro dono não colide", async () => {
    const doc = cnpj();
    const x1 = await entradaForms(A);
    expect((await createClientFromIntake(ctx(A), base(x1.caseId, { name: "Original Fictícia", document: doc }))).ok).toBe(true);
    const x2 = await entradaForms(A);
    const formatado = doc.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
    const dup = await createClientFromIntake(ctx(A), base(x2.caseId, { name: "Outra Fictícia", document: formatado }));
    expect(dup).toMatchObject({ ok: false, code: "DUPLICADO_DOCUMENTO", existing: { name: "Original Fictícia" } });
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x2.caseId } }))).clientId).toBeNull();
    const nome = await createClientFromIntake(ctx(A), base(x2.caseId, { name: "original  ficticia" }));
    expect(nome).toMatchObject({ ok: false, code: "DUPLICADO_NOME" });
    expect((await createClientFromIntake(ctx(A), base(x2.caseId, { name: "original  ficticia", permitirNomeRepetido: true }))).ok).toBe(true);
    // Outro dono com o mesmo documento: isolado.
    const xb = await entradaForms(B);
    expect((await createClientFromIntake(ctx(B), base(xb.caseId, { name: "Original Fictícia", document: doc }))).ok).toBe(true);
  });

  it("duplo clique simultâneo: um cliente só, os dois pedidos devolvem o mesmo; repetição depois também", async () => {
    const x = await entradaForms(A);
    const doc = cnpj();
    const [r1, r2] = await Promise.all([createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc })), createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc }))]);
    expect(r1.ok && r2.ok).toBe(true);
    expect((r1 as any).clientId).toBe((r2 as any).clientId);
    expect([(r1 as any).alreadyLinked, (r2 as any).alreadyLinked].sort()).toEqual([false, true]);
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(1);
  });

  it("dois contratos com o mesmo CNPJ ao mesmo tempo: um cria, o outro aponta o existente", async () => {
    const doc = cnpj();
    const [x1, x2] = [await entradaForms(A), await entradaForms(A)];
    const rs = await Promise.all([createClientFromIntake(ctx(A), base(x1.caseId, { name: "Concorrente Um", document: doc })), createClientFromIntake(ctx(A), base(x2.caseId, { name: "Concorrente Dois", document: doc }))]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.filter((r) => !r.ok && (r as any).code === "DUPLICADO_DOCUMENTO")).toHaveLength(1);
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(1);
  });

  it("falha no vínculo desfaz tudo: sem cliente órfão, dossiê sem cliente — e a falha volta como resultado seguro, não exceção", async () => {
    const x = await entradaForms(A);
    const doc = cnpj();
    sessao.falharAuditoria = x.caseId;
    const r = await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc }));
    expect(r).toMatchObject({ ok: false, code: "FALHA_SEM_GRAVAR", error: expect.stringMatching(/Nada foi gravado/) });
    expect((r as any).error).not.toMatch(/sintética|auditoria/);
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(0);
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).clientId).toBeNull();
    // Recuperação: a nova tentativa funciona.
    expect((await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc }))).ok).toBe(true);
  });

  it("origem/dono errados e caso já vinculado a outro cliente são recusados", async () => {
    const xb = await entradaForms(B);
    expect(await createClientFromIntake(ctx(A), base(xb.caseId))).toMatchObject({ ok: false, code: "CASO_INVALIDO" });
    const manual = await runWithoutScope(async () => prisma.contractCase.create({ data: { ownerId: A.id, title: "Manual fictício", origin: "INTERNAL", documentState: "INTAKE" } }));
    expect(await createClientFromIntake(ctx(A), base(manual.id))).toMatchObject({ ok: false, code: "CASO_INVALIDO" });
    const x = await entradaForms(A);
    expect((await createClientFromIntake(ctx(A), base(x.caseId, { name: "Primeira Fictícia" }))).ok).toBe(true);
    expect(await createClientFromIntake(ctx(A), base(x.caseId, { name: "Segunda Fictícia" }))).toMatchObject({ ok: false, code: "JA_VINCULADO" });
  });

  it("sucesso devolve o cadastro LIDO do banco (canônico); repetição devolve o existente, não o rascunho novo", async () => {
    const x = await entradaForms(A);
    const doc = cnpj();
    const r = await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc, address: "Rua Fictícia, 10 — CEP 40000000", modality: "TCV", totalContractValue: 5400.5, contractMonths: 3, startedAt: "2026-10-26" }));
    if (!r.ok) throw new Error(r.error);
    expect(r.client).toMatchObject({ id: r.clientId, name: x.empresa, document: doc, address: "Rua Fictícia, 10 — CEP 40000000", modality: "TCV", totalContractValue: 5400.5, contractMonths: 3, startedAt: "2026-10-26", monthlyValue: null });
    const de_novo = await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc, legalName: "Outra Razão Digitada", modality: null }));
    expect(de_novo).toMatchObject({ ok: true, alreadyLinked: true, clientId: r.clientId, client: { legalName: "Empresa Fictícia LTDA", modality: "TCV", totalContractValue: 5400.5 } });
  });

  it("erro DEPOIS do fim da transação (commit sem confirmação): RESULTADO_INCERTO, sem afirmar nada; retomada idempotente devolve o mesmo cliente", async () => {
    const x = await entradaForms(A);
    const doc = cnpj();
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...a: any[]) => {
      await (original as any)(...a);
      throw Object.assign(new Error("Connection terminated unexpectedly — SELECT * FROM \"Client\""), { code: "P1017" });
    }) as any);
    const r = await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc }));
    spy.mockRestore();
    expect(r).toMatchObject({ ok: false, code: "RESULTADO_INCERTO" });
    expect((r as any).error).not.toMatch(/Connection|SELECT|Client"|P1017/);
    expect((r as any).error).not.toMatch(/Nada foi gravado/);
    // Gravou de fato (o commit aconteceu): a nova tentativa reaproveita, sem duplicar.
    const r2 = await createClientFromIntake(ctx(A), base(x.caseId, { name: x.empresa, document: doc }));
    expect(r2).toMatchObject({ ok: true, alreadyLinked: true });
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(1);
  });

  it("dossiê aprovado, cancelado, enviado/assinado, com versão aprovada/assinada ou aprovação ativa: recusado sem criar nem vincular; v1 em revisão ainda cadastra", async () => {
    const t = await modelo(A, [...LIVRE_FORO]);
    const prepara = async () => {
      const x = await entradaForms(A);
      const g = await gerar(A, t, { caseId: x.caseId });
      if (!g.ok) throw new Error(g.error);
      return { ...x, versionId: g.versionId };
    };
    const cenarios: [string, (x: Awaited<ReturnType<typeof prepara>>) => Promise<unknown>][] = [
      ["documentState APPROVED", (x) => runWithoutScope(async () => prisma.contractCase.update({ where: { id: x.caseId }, data: { documentState: "APPROVED" } }))],
      ["documentState CANCELED", (x) => runWithoutScope(async () => prisma.contractCase.update({ where: { id: x.caseId }, data: { documentState: "CANCELED" } }))],
      ["signatureState SENT", (x) => runWithoutScope(async () => prisma.contractCase.update({ where: { id: x.caseId }, data: { signatureState: "SENT" } }))],
      ["signatureState FULLY_SIGNED", (x) => runWithoutScope(async () => prisma.contractCase.update({ where: { id: x.caseId }, data: { signatureState: "FULLY_SIGNED" } }))],
      ["versão SIGNED", (x) => runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: x.versionId }, data: { status: "SIGNED" } }))],
      ["versão APPROVED", (x) => runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: x.versionId }, data: { status: "APPROVED" } }))],
      ["aprovação ACTIVE", (x) => runWithoutScope(async () => {
        // Aprovação ativa precisa conferir com o PDF/DOCX da versão (trigger do banco): PDF fictício gravado antes.
        const v = await prisma.contractDocumentVersion.update({ where: { id: x.versionId }, data: { pdfPath: `contract-render/${A.id}/${x.versionId}/ficticio.pdf`, pdfHash: sha(`pdf ${x.versionId}`), renderer: "teste" } });
        return prisma.contractApproval.create({ data: { ownerId: A.id, caseId: x.caseId, versionId: x.versionId, pdfSha256: v.pdfHash!, docxSha256: v.docxHash!, termsSnapshotHash: "x", partiesSnapshotHash: "x", sourcesHash: "x", reviewFingerprint: "x", reviewRunIds: [], approvedById: A.id, approvedByLabel: "Admin fictício" } });
      })],
    ];
    for (const [nome, proteger] of cenarios) {
      const x = await prepara();
      await proteger(x);
      const antes = await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } }));
      const r = await createClientFromIntake(ctx(A), base(x.caseId, { name: `${x.empresa} ${nome}` }));
      expect(r, nome).toMatchObject({ ok: false, code: "CASO_PROTEGIDO" });
      expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id } })), nome).toBe(antes);
      expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).clientId, nome).toBeNull();
      expect((await runWithoutScope(async () => prisma.contractFormSubmission.findUniqueOrThrow({ where: { id: x.submissionId } }))).linkedClientId, nome).toBeNull();
    }
    // v1 gerada e EM REVISÃO (não aprovada, não enviada): ainda pode cadastrar o cliente.
    const emRevisao = await prepara();
    const kase = await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: emRevisao.caseId }, include: { versions: true } }));
    expect(kase.signatureState).toBe("NOT_SENT");
    expect(kase.versions.map((v) => v.status)).toEqual(["DRAFT"]);
    expect((await createClientFromIntake(ctx(A), base(emRevisao.caseId, { name: emRevisao.empresa }))).ok).toBe(true);
  });

  it("ação do servidor: permissão, falha antes do commit, erro após o commit e retomada — sempre resultado, nunca exceção nem texto do banco", async () => {
    const x = await entradaForms(A);
    const doc = cnpj();
    const entrada = { ...base(x.caseId, { name: x.empresa, document: doc }) };
    sessao.viewer = null;
    expect(await createClientFromIntakeAction(entrada)).toMatchObject({ ok: false });
    sessao.viewer = { id: A.id, name: "Admin", email: A.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    // Antes do commit (falha sintética dentro da transação).
    sessao.falharAuditoria = x.caseId;
    const r1 = await createClientFromIntakeAction(entrada);
    expect(r1).toMatchObject({ ok: false, code: "FALHA_SEM_GRAVAR" });
    expect(JSON.stringify(r1)).not.toMatch(/sintética|auditoria/);
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(0);
    // Depois do commit.
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...a: any[]) => {
      await (original as any)(...a);
      throw new Error("timeout after commit");
    }) as any);
    const r2 = await createClientFromIntakeAction(entrada);
    spy.mockRestore();
    expect(r2).toMatchObject({ ok: false, code: "RESULTADO_INCERTO" });
    expect(JSON.stringify(r2)).not.toMatch(/timeout after commit/);
    // Retomada (a pessoa clica de novo): o mesmo cliente, sem duplicar.
    const r3 = await createClientFromIntakeAction(entrada);
    expect(r3).toMatchObject({ ok: true, alreadyLinked: true, client: { document: doc } });
    expect(await runWithoutScope(async () => prisma.client.count({ where: { ownerId: A.id, document: doc } }))).toBe(1);
    sessao.viewer = null;
  });

  it("validação do cadastro: MRR sem valor/dia, TCV sem prazo/entrada e UF inválida recusados sem gravar", async () => {
    const x = await entradaForms(A);
    for (const over of [{ modality: "MRR" as const }, { modality: "TCV" as const, totalContractValue: 100 }, { state: "BAH" }]) {
      expect((await createClientFromIntake(ctx(A), base(x.caseId, over))).ok).toBe(false);
    }
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).clientId).toBeNull();
  });
});

// ===========================================================================
// 2. Término automático
// ===========================================================================

describe("término derivado de início + prazo", () => {
  it("bordas: inclusivo, fim de mês, bissexto, dias, inválidos", () => {
    expect(deriveEndDate("2026-10-26", "3", "MONTH")).toBe("2027-01-25");
    expect(deriveEndDate("2026-01-31", "1", "MONTH")).toBe("2026-02-28");
    expect(deriveEndDate("2028-01-31", "1", "MONTH")).toBe("2028-02-29");
    expect(deriveEndDate("2028-02-29", "12", "MONTH")).toBe("2029-02-28");
    expect(deriveEndDate("2026-10-26", "30", "DAY")).toBe("2026-11-24");
    for (const [s, n] of [["", "3"], ["2026-10-26", ""], ["2026-10-26", "0"], ["2026-13-01", "3"], ["2026-10-26", "3,5"], ["2026-10-26", "-1"]]) expect(deriveEndDate(s, n, "MONTH")).toBe("");
  });
  it("muda só com início/prazo/unidade; abrir a ficha gravada (sem mudança) e trocar modalidade preservam o término", () => {
    const gravada: { startDate: string; durationValue: string; durationUnit: "MONTH" | "DAY"; endDate: string; modality: string } = { startDate: "2026-10-26", durationValue: "3", durationUnit: "MONTH", endDate: "2027-01-20", modality: "MRR" };
    expect(withDerivedEnd(gravada, {}).endDate).toBe("2027-01-20");
    expect(withDerivedEnd(gravada, { modality: "TCV" }).endDate).toBe("2027-01-20");
    expect(withDerivedEnd(gravada, { durationValue: "3" }).endDate).toBe("2027-01-25"); // "Recalcular"
    expect(withDerivedEnd(gravada, { durationUnit: "DAY" }).endDate).toBe("2026-10-28");
    expect(withDerivedEnd(gravada, { startDate: "" }).endDate).toBe("");
  });
  it("servidor continua recusando término incoerente com o prazo", () => {
    const t = termosRegressao({ startDate: "2026-10-26", durationValue: 3, durationUnit: "MONTH", endDate: "2027-01-20" });
    expect(validateCommercialTerms(t).some((i) => i.field === "endDate" && i.severity === "BLOCKER")).toBe(true);
  });
});

// ===========================================================================
// 3. Texto fixo por modelo (foro)
// ===========================================================================

const LIVRE_FORO = ["CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, representada por {{Representante legal}}, CPF {{CPF}}.", "Prestação de {{Data de início}} a {{Data de término}}. Preço total R$ {{Valor total}}."];
/** `publicadaAntesDaRegra`: simula versão PUBLICADA antes da regra "{{Foro}} sem texto fixo não publica" (legado). */
async function modelo(o: TestOwner, paragrafos: string[], varsPatch?: (v: any[]) => any[], opts: { publicadaAntesDaRegra?: boolean } = {}) {
  const buf = docx(paragrafos);
  const path = `test-contract-templates/${o.id}/${randomBytes(6).toString("hex")}.docx`;
  await putFile(path, buf, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  const t = await asOwner(o, async () => prisma.contractTemplate.create({ data: { name: `Modelo ${randomBytes(2).toString("hex")}`, status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "docx", fileSize: buf.length, fileHash: sha(buf), variables: [] } }));
  const v = await asOwner(o, () => createTemplateVersion({ template: t, buffer: buf, fileName: "m.docx", actor: actor(o) }));
  if (!v.ok) throw new Error(v.error);
  if (varsPatch) {
    const row = await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: v.versionId } }));
    const r = await asOwner(o, () => updateTemplateVersionDraft(v.versionId, { variables: varsPatch(row.variables as any[]) }, actor(o)));
    if (!r.ok) throw new Error(r.error);
  }
  if (opts.publicadaAntesDaRegra) sessao.semRegraDoForo = true;
  const pub = await asOwner(o, () => publishTemplateVersion(v.versionId, actor(o))).finally(() => { sessao.semRegraDoForo = false; });
  if (!pub.ok) throw new Error(JSON.stringify(pub));
  return asOwner(o, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }));
}
const gerar = (o: TestOwner, template: any, extra: Record<string, unknown> = {}) =>
  asOwner(o, () => generateCaseDocument({ template, name: "Contrato fictício", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: actor(o), ...extra } as any));
async function textoDe(versionId: string) {
  const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId } }));
  return partTexts(openDocx(await getFile(v.docxPath!))).find((p) => p.part === "word/document.xml")!.paragraphs.join("\n");
}
const fixo = (valor: string) => (vars: any[]) => vars.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: valor } : v));

describe("foro: o texto do MODELO escolhido manda", () => {
  it("dois modelos com foros distintos: literal preservado no A; fixo da versão no B, ignorando valor de fora", async () => {
    const literal = await modelo(A, [...LIVRE_FORO, "Fica eleito o foro da Comarca de Cidade Fictícia Alfa/BA."]);
    const gA = await gerar(A, literal);
    if (!gA.ok) throw new Error(gA.error);
    expect(await textoDe(gA.versionId)).toContain("Fica eleito o foro da Comarca de Cidade Fictícia Alfa/BA.");
    const configurado = await modelo(A, [...LIVRE_FORO, "Fica eleito o foro da {{Foro}}."], fixo("Comarca de Cidade Fictícia Beta/PE"));
    const gB = await gerar(A, configurado, { freeValues: { Foro: "Comarca adulterada/XX" } });
    if (!gB.ok) throw new Error(gB.error);
    const tB = await textoDe(gB.versionId);
    expect(tB).toContain("Fica eleito o foro da Comarca de Cidade Fictícia Beta/PE.");
    expect(tB).not.toContain("adulterada");
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: gB.versionId } }))).filledVariables).toMatchObject({ Foro: "Comarca de Cidade Fictícia Beta/PE" });
  });

  it("{{Foro}} sem texto definido: configuração pendente do MODELO bloqueia a geração (inclusive por chamada direta com Foro), sem padrão", async () => {
    // Publicar com {{Foro}} sem texto fixo é recusado hoje…
    await expect(modelo(A, [...LIVRE_FORO, "Fica eleito o foro da {{Foro}}."])).rejects.toThrow(/texto fixo do modelo/);
    // …e uma versão LEGADA já publicada assim continua sem gerar.
    const pendente = await modelo(A, [...LIVRE_FORO, "Fica eleito o foro da {{Foro}}."], undefined, { publicadaAntesDaRegra: true });
    const pub = await asOwner(A, () => publishedVersion(pendente));
    expect((pub!.variables as any[]).filter((v) => pendingFixedConfig(v)).map((v) => v.rawName)).toEqual(["Foro"]);
    for (const freeValues of [{}, { Foro: "Comarca digitada/BA" }]) {
      const r = await gerar(A, pendente, { freeValues });
      expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/texto fixo do modelo/) });
    }
    // A composição pura (prévia do assistente) acusa o mesmo, sem preencher nada.
    const c = composeContract(pub!.variables as any, partesTeste(), termosRegressao(), { Foro: "Comarca digitada/BA" });
    expect(c.issues.find((i) => i.code === "TEMPLATE_FIXED_TEXT_PENDING")).toBeTruthy();
    expect(await runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { templateId: pendente.id } }))).toBe(0);
  });

  it("configuração versionada: rascunho a partir da publicada (mesmo arquivo), texto fixo validado; publicada e documentos antigos intactos", async () => {
    const t = await modelo(A, [...LIVRE_FORO, "Fica eleito o foro da {{Foro}}."], fixo("Comarca de Cidade Fictícia Gama/SP"));
    const g1 = await gerar(A, t);
    if (!g1.ok) throw new Error(g1.error);
    const v1 = await asOwner(A, () => publishedVersion(t));
    const d = await asOwner(A, () => createDraftFromPublished({ template: t, actor: actor(A) }));
    if (!d.ok) throw new Error(d.error);
    const rascunho = await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: d.versionId } }));
    expect(rascunho).toMatchObject({ status: "DRAFT", fileHash: v1!.fileHash, filePath: v1!.filePath });
    expect(await asOwner(A, () => createDraftFromPublished({ template: t, actor: actor(A) }))).toMatchObject({ ok: false });
    // Validação do texto fixo: variável da ficha não aceita; vazio volta a ser pendência.
    const vars = rascunho.variables as any[];
    expect(await asOwner(A, () => updateTemplateVersionDraft(d.versionId, { variables: vars.map((v) => (v.rawName === "Razão social" ? { ...v, fixedValue: "X" } : v)) }, actor(A)))).toMatchObject({ ok: false });
    expect((await asOwner(A, () => updateTemplateVersionDraft(d.versionId, { variables: vars.map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: "  Comarca de Cidade Fictícia Delta/RJ  " } : v)) }, actor(A)))).ok).toBe(true);
    expect(((await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: d.versionId } }))).variables as any[]).find((v) => v.rawName === "Foro").fixedValue).toBe("Comarca de Cidade Fictícia Delta/RJ");
    // Antes de publicar, a publicada continua mandando.
    const g2 = await gerar(A, t);
    if (!g2.ok) throw new Error(g2.error);
    expect(await textoDe(g2.versionId)).toContain("Gama/SP");
    expect((await asOwner(A, () => publishTemplateVersion(d.versionId, actor(A)))).ok).toBe(true);
    const g3 = await gerar(A, await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: t.id } })));
    if (!g3.ok) throw new Error(g3.error);
    expect(await textoDe(g3.versionId)).toContain("Delta/RJ");
    // Documento gerado antes: intacto.
    expect(await textoDe(g1.versionId)).toContain("Gama/SP");
    expect((await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: v1!.id } }))).status).toBe("ARCHIVED");
  });

  // 26/10/2026 (fluxo "modelo aprovado", pedido do usuário): ajuste literal PEDIDO EXPRESSAMENTE ao contrato
  // gerado vale para este contrato — o texto fixo do modelo de origem não muda. A proteção antiga continua no
  // fluxo LEGADO (ver "proteção ANTECIPADA" abaixo, sobre versão importada de edição externa).
  it("edição expressa de parágrafo troca (ou apaga) o texto vindo do modelo só neste contrato; o modelo de origem não muda", async () => {
    const t = await modelo(A, [...LIVRE_FORO, "Cláusula de teste editável.", "Fica eleito o foro da {{Foro}}."], fixo("Comarca de Cidade Fictícia Épsilon/MG"));
    const g = await gerar(A, t);
    if (!g.ok) throw new Error(g.error);
    const paras = (await textoDe(g.versionId)).split("\n");
    const iForo = paras.findIndex((p) => p.includes("Épsilon"));
    const iOutra = paras.findIndex((p) => p === "Cláusula de teste editável.");
    const local = (i: number) => `corpo §${i + 1}`;
    const trocar = await gerar(A, t, { caseId: g.caseId, textOverrides: [{ location: local(iForo), clause: null, before: paras[iForo], after: "Fica eleito o foro da Comarca de Outra Cidade/XX." }] });
    if (!trocar.ok) throw new Error(trocar.error);
    expect(await textoDe(trocar.versionId)).toContain("Comarca de Outra Cidade/XX.");
    const apagar = await gerar(A, t, { caseId: g.caseId, textOverrides: [{ location: local(iForo), clause: null, before: paras[iForo], after: "" }] });
    if (!apagar.ok) throw new Error(apagar.error);
    expect(await textoDe(apagar.versionId)).not.toContain("Épsilon");
    const tv = await runWithoutScope(async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { templateId: t.id, status: "PUBLISHED" } }));
    expect((tv.variables as any[]).find((v) => v.rawName === "Foro").fixedValue).toBe("Comarca de Cidade Fictícia Épsilon/MG");
    const outra = await gerar(A, t, { caseId: g.caseId, textOverrides: [{ location: local(iOutra), clause: null, before: paras[iOutra], after: "Cláusula de teste editada legitimamente." }] });
    if (!outra.ok) throw new Error(outra.error);
    const tx = await textoDe(outra.versionId);
    expect(tx).toContain("Cláusula de teste editada legitimamente.");
    expect(tx).toContain("Épsilon/MG");
  });

  it("restauração fiel de versão HISTÓRICA com {{Foro}} livre: reproduz o texto exato; geração nova segue bloqueada; chamada adulterada com fidelidade não passa", async () => {
    const t = await modelo(A, [...LIVRE_FORO, "Fica eleito o foro da {{Foro}}."], undefined, { publicadaAntesDaRegra: true });
    const tv = await runWithoutScope(async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { templateId: t.id, status: "PUBLISHED" } }));
    const vars = tv.variables as any[];
    expect(vars.find((v) => v.rawName === "Foro")).toMatchObject({ key: "foro" });
    expect(await gerar(A, t, { freeValues: { Foro: "Comarca de Cidade Fictícia Ômega/AM" } })).toMatchObject({ ok: false, error: expect.stringMatching(/texto fixo do modelo/) });
    // Estado ANTERIOR a esta entrega (simulado): a MESMA versão publicada, com {{Foro}} livre, gerava normalmente.
    // A versão publicada é imutável no banco; o que se desliga é só a regra nova, durante a geração da v1.
    sessao.semRegraDoForo = true;
    const v1 = await gerar(A, t, { freeValues: { Foro: "Comarca de Cidade Fictícia Ômega/AM" } }).finally(() => { sessao.semRegraDoForo = false; });
    if (!v1.ok) throw new Error(v1.error);
    const textoV1 = await textoDe(v1.versionId);
    expect(textoV1).toContain("Comarca de Cidade Fictícia Ômega/AM");
    const hashV1 = (await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: v1.versionId } }))).docxHash;
    // Hoje, com o mesmo modelo legado: geração nova (sem fidelidade) bloqueada.
    expect(await gerar(A, t, { caseId: v1.caseId, freeValues: { Foro: "Comarca de Cidade Fictícia Ômega/AM" } })).toMatchObject({ ok: false, error: expect.stringMatching(/texto fixo do modelo/) });
    // Restauração fiel pela ação real: nova versão com o MESMO texto; a v1 não muda.
    const pessoa = { id: A.id, label: A.email, origin: "UI" as const };
    const r = await asOwner(A, () => restoreVersion(v1.versionId, "Restaura a versão histórica fictícia", pessoa, v1.versionId));
    if (!r.ok) throw new Error(r.error);
    expect(r.versionId).not.toBe(v1.versionId);
    expect(await textoDe(r.versionId)).toBe(textoV1);
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: v1.versionId } }))).docxHash).toBe(hashV1);
    // Chamada direta adulterada: "fidelidade" à v1 com outro foro → o texto não confere → bloqueada, nada gravado.
    const antes = await runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId: v1.caseId } }));
    const adulterada = await gerar(A, t, { caseId: v1.caseId, freeValues: { Foro: "Comarca Adulterada/XX" }, templateVersionId: tv.id, fidelityToVersionId: v1.versionId });
    expect(adulterada).toMatchObject({ ok: false, error: expect.stringMatching(/não reproduziu exatamente/) });
    expect(await runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId: v1.caseId } }))).toBe(antes);
  });

  it("LEGADO (edição externa): proteção ANTECIPADA na aplicação de propostas (PARAGRAPH) — trocar/apagar o foro é recusado antes de gerar; editar outra cláusula passa; dois modelos com foros distintos preservados", async () => {
    const paragrafos = [...LIVRE_FORO, "Cláusula editável fictícia.", "Fica eleito o foro da {{Foro}}."];
    const tA = await modelo(A, paragrafos, fixo("Comarca de Cidade Fictícia Kappa/PR"));
    const tB = await modelo(A, paragrafos, fixo("Comarca de Cidade Fictícia Lambda/SE"));
    const gA0 = await gerar(A, tA);
    const gB = await gerar(A, tB);
    if (!gA0.ok || !gB.ok) throw new Error("geração base falhou");
    // Base LEGADA: versão importada de edição externa (a proteção do texto fixo vale nesse fluxo).
    const gA = { ...gA0, versionId: await versaoLegada(gA0) };
    const b = await asOwner(A, () => carregarBase(gA.versionId, A.id, gA.caseId));
    const achar = (re: RegExp) => [...b.paragraphs.entries()].find(([, p]) => re.test(p.text))!;
    const [locForo, pForo] = achar(/Kappa/);
    const [locOutra, pOutra] = achar(/^Cláusula editável fictícia\.$/);
    const run = await runWithoutScope(async () => prisma.contractReviewRun.create({ data: { ownerId: A.id, caseId: gA.caseId, versionId: gA.versionId, kind: "AGENT", profile: "drafter", state: "COMPLETED", inputHash: "x" } }));
    const proposta = (loc: string, before: string, operation: "replace" | "remove", after: string | null) =>
      runWithoutScope(async () => prisma.contractChangeSet.create({ data: { ownerId: A.id, caseId: gA.caseId, baseVersionId: gA.versionId, runId: run.id, agent: "drafter", targetType: "PARAGRAPH", targetId: `paragraph:${loc}`, operation, beforeValue: before, afterValue: after, reason: "teste fictício", materialImpact: "text" } }));
    const pessoa = { id: A.id, label: A.email, origin: "UI" as const };
    const versoes = () => runWithoutScope(async () => prisma.contractDocumentVersion.count({ where: { caseId: gA.caseId } }));
    const n0 = await versoes();
    const trocar = await proposta(locForo, pForo.masked, "replace", "Fica eleito o foro da Comarca de Outra Cidade/XX.");
    const r1 = await asOwner(A, () => applyChangeSets([trocar.id], "Decisão fictícia de teste", pessoa));
    // Mensagem da checagem ANTECIPADA (montar), não a da geração.
    expect(r1).toMatchObject({ ok: false, error: expect.stringMatching(/^Edição de .+ apagaria ou trocaria o texto fixo do modelo \(/) });
    const apagar = await proposta(locForo, pForo.masked, "remove", null);
    expect(await asOwner(A, () => applyChangeSets([apagar.id], "Decisão fictícia de teste", pessoa))).toMatchObject({ ok: false, error: expect.stringMatching(/^Edição de .+ texto fixo do modelo/) });
    expect(await versoes()).toBe(n0);
    const legitima = await proposta(locOutra, pOutra.masked, "replace", "Cláusula editada legitimamente.");
    const r3 = await asOwner(A, () => applyChangeSets([legitima.id], "Decisão fictícia de teste", pessoa));
    if (!r3.ok) throw new Error(r3.error);
    const txA = await textoDe(r3.versionId);
    expect(txA).toContain("Cláusula editada legitimamente.");
    expect(txA).toContain("Comarca de Cidade Fictícia Kappa/PR");
    expect(txA).not.toContain("Lambda");
    const txB = await textoDe(gB.versionId);
    expect(txB).toContain("Comarca de Cidade Fictícia Lambda/SE");
    expect(txB).not.toContain("Kappa");
  });

  // 26/10/2026: retirar a cláusula manual do foro é escolha expressa para ESTE contrato (o modelo não muda).
  it("retirar a cláusula (bloco manual) que contém o foro vale só para este contrato; retirar outra cláusula segue normal", async () => {
    const paragrafos = [...LIVRE_FORO, "{{#bloco:extra}}", "Cláusula opcional sem foro.", "{{/bloco:extra}}", "{{#bloco:foro}}", "Fica eleito o foro da {{Foro}}.", "{{/bloco:foro}}"];
    const buf = docx(paragrafos);
    const path = `test-contract-templates/${A.id}/${randomBytes(6).toString("hex")}.docx`;
    await putFile(path, buf, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    const t0 = await asOwner(A, async () => prisma.contractTemplate.create({ data: { name: "Modelo blocos", status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "docx", fileSize: buf.length, fileHash: sha(buf), variables: [] } }));
    const v = await asOwner(A, () => createTemplateVersion({ template: t0, buffer: buf, fileName: "m.docx", actor: actor(A) }));
    if (!v.ok) throw new Error(v.error);
    const row = await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: v.versionId } }));
    const blocks = (row.blocks as any[]).map((b) => ({ ...b, condition: { type: "MANUAL", defaultIncluded: true }, confirmed: true }));
    expect((await asOwner(A, () => updateTemplateVersionDraft(v.versionId, { blocks, variables: fixo("Comarca de Cidade Fictícia Zeta/RS")(row.variables as any[]) }, actor(A)))).ok).toBe(true);
    expect((await asOwner(A, () => publishTemplateVersion(v.versionId, actor(A)))).ok).toBe(true);
    const t = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: t0.id } }));
    const semForo = await gerar(A, t, { clauseChoices: { foro: false } });
    if (!semForo.ok) throw new Error(semForo.error);
    expect(await textoDe(semForo.versionId)).not.toContain("Zeta/RS");
    const ok = await gerar(A, t, { clauseChoices: { extra: false } });
    if (!ok.ok) throw new Error(ok.error);
    const tx = await textoDe(ok.versionId);
    expect(tx).not.toContain("Cláusula opcional sem foro.");
    expect(tx).toContain("Zeta/RS");
  });
});

// ===========================================================================
// 4. Andamento da revisão
// ===========================================================================

describe("andamento da revisão: rota só de leitura e atualização limitada", () => {
  const snap = (over: Partial<LiveSnapshot> = {}): LiveSnapshot => ({ versionId: "v1", currentVersionId: "v1", hasPdf: false, pdfSha256: null, steps: [{ key: "pdf", state: "running" }], complete: false, ...over });
  it("política: só com etapa em andamento; intervalos crescentes com teto; para ao concluir, ocioso, troca de versão, erros e limite", () => {
    expect(stillMoving(snap())).toBe(true);
    expect(stillMoving(snap({ steps: [{ key: "pdf", state: "problem" }] }))).toBe(false);
    expect([0, 1, 2, 3, 4, 5, 50].map(nextDelay)).toEqual([3000, 5000, 8000, 13000, 20000, 30000, 30000]);
    const p = { openVersionId: "v1", errors: 0, polls: 1, elapsedMs: 1000 };
    expect(stopReason({ ...p, snapshot: snap() })).toBeNull();
    expect(stopReason({ ...p, snapshot: snap({ complete: true }) })).toBe("COMPLETE");
    expect(stopReason({ ...p, snapshot: snap({ steps: [{ key: "pdf", state: "done" }, { key: "commercial_reviewer", state: "problem" }] }) })).toBe("IDLE");
    expect(stopReason({ ...p, snapshot: snap({ currentVersionId: "v2" }) })).toBe("VERSION_CHANGED");
    expect(stopReason({ ...p, snapshot: null, errors: 3 })).toBe("ERRORS");
    expect(stopReason({ ...p, snapshot: snap(), polls: LIVE_MAX_POLLS })).toBe("TIME_LIMIT");
    expect(stopReason({ ...p, snapshot: snap(), elapsedMs: 10 * 60_000 })).toBe("TIME_LIMIT");
    expect(snapshotSignature(snap())).not.toBe(snapshotSignature(snap({ hasPdf: true, pdfSha256: "abc" })));
  });

  it("rota: PDF ausente → pronto com o hash certo, sem gerar/enfileirar nada; dono, dossiê e sessão conferidos", async () => {
    const t = await modelo(A, [...LIVRE_FORO]);
    const g = await gerar(A, t);
    if (!g.ok) throw new Error(g.error);
    const ler = (o: TestOwner, caseId: string, v: string) => asOwner(o, () => progresso(new NextRequest(`http://local/api/contratos/dossies/${caseId}/progresso?v=${v}`), { params: Promise.resolve({ caseId }) }));
    const fotografia = () => runWithoutScope(async () => ({
      tarefas: await prisma.contractAutomationTask.count({ where: { caseId: g.caseId } }),
      jobs: await prisma.contractRenderJob.count({ where: { versionId: g.versionId } }),
      versoes: await prisma.contractDocumentVersion.count({ where: { caseId: g.caseId } }),
      caso: (await prisma.contractCase.findUniqueOrThrow({ where: { id: g.caseId } })).documentState,
    }));
    sessao.viewer = { id: A.id, name: "Admin", email: A.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    const antes = await fotografia();
    const r1 = await ler(A, g.caseId, g.versionId);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("cache-control")).toBe("private, no-store");
    const b1 = await r1.json();
    expect(b1).toMatchObject({ versionId: g.versionId, hasPdf: false, pdfSha256: null, complete: false });
    // O PDF chega (como o worker gravaria); a rota passa a dizer "pronto" com o hash da versão.
    const pdf = Buffer.from(`%PDF-1.4\n% fictício ${g.versionId}\n`);
    const caminho = `contract-render/${A.id}/${g.versionId}/teste.pdf`;
    await putFile(caminho, pdf, "application/pdf");
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
    const b2 = await (await ler(A, g.caseId, g.versionId)).json();
    expect(b2).toMatchObject({ hasPdf: true, pdfSha256: sha(pdf) });
    expect(snapshotSignature(b2)).not.toBe(snapshotSignature(b1));
    expect(b2.steps.find((s: any) => s.key === "pdf").state).toBe("done");
    expect(await fotografia()).toEqual(antes);
    // Versão de outro dossiê, outro dono e sem sessão.
    const outro = await gerar(A, t);
    if (!outro.ok) throw new Error(outro.error);
    expect((await ler(A, g.caseId, outro.versionId)).status).toBe(404);
    sessao.viewer = { ...sessao.viewer, id: B.id, email: B.email };
    expect((await ler(B, g.caseId, g.versionId)).status).toBe(404);
    sessao.viewer = null;
    expect((await ler(A, g.caseId, g.versionId)).status).toBe(401);
  });
});
