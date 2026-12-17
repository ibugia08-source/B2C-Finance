import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * PREPARAÇÃO SIMPLIFICADA — servidor (04/11/2026). Banco de testes local, dados SINTÉTICOS.
 *  1. clientes sob demanda: documento comparado NORMALIZADO (cadastro antigo com máscara), parcial/completo,
 *     candidato exato, sugestão por nome, dono, paginação e limites;
 *  2. rascunho: revisão otimista atômica (intercalação, outra aba), escopo por usuário e modelo, versão publicada,
 *     dossiê protegido/base nova, gravação serializada com a trava do dossiê;
 *  3. geração consome o rascunho NA MESMA transação; salvar atrasado não reabre; revisão velha não gera;
 *  4. atualizar cadastro: ação separada, lista fechada, conflito com edição alheia, documento de outro cliente.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos, partesTeste, termosRegressao } from "./support/contracts";
import { candidatesForParties, clientForContract, normalizeQuery, searchClients, SEARCH_PAGE } from "@/lib/contracts/client-lookup";
import { consumeDraftInTx, discardDraft, draftScopeKey, loadDraft, saveDraft } from "@/lib/contracts/preparation-draft";
import { formFromTerms, type DraftData } from "@/lib/contracts/preparation";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { updateClientFromContract } from "@/lib/services/client-from-contract";

let A: TestOwner;
let B: TestOwner;
let modelo: any;
let modelo2: any;
const U1 = "usuario-sintetico-1";
const U2 = "usuario-sintetico-2";

const novoCliente = (o: TestOwner, data: Record<string, unknown>) => asOwner(o, async () => prisma.client.create({ data: { status: "PROSPECT", tags: [], ...data } as any, select: { id: true, name: true } }));
const rascunho = (over: Partial<DraftData> = {}): DraftData => ({
  v: 1, clientId: null, skipClient: false, parties: partesTeste() as any, form: formFromTerms(null, "MRR") as any, personalized: false, schedule: [], values: {}, clauseChoices: {}, name: "Contrato sintético", reason: "", ...over,
});
const ctx = (over: Record<string, unknown> = {}) => ({ templateVersionId: null, templateVersion: null, caseVersionNumber: null, clientId: null, ...over }) as any;
const ctxDomain = (o: TestOwner) => ({ ownerId: o.id, principal: { kind: "user", origin: "UI", user: { id: o.id, name: "Pessoa sintética", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } } }) as any;
/** Versão PUBLICADA vigente do modelo (a geração cria a legada na 1ª vez): é o contexto real da tela. */
const publicada = async (t: any) => (await runWithoutScope(async () => prisma.contractTemplateVersion.findFirst({ where: { templateId: t.id, status: "PUBLISHED" }, orderBy: { version: "desc" }, select: { id: true } })))?.id ?? null;

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  modelo = await criarModelo(A);
  modelo2 = await criarModelo(A);
});
afterAll(async () => {
  await limparArquivos();
  await destroyOwner(A);
  await destroyOwner(B);
});

describe("clientes sob demanda", () => {
  let mascarado = "";
  beforeAll(async () => {
    mascarado = (await novoCliente(A, { name: "Cliente Mascarado Sintético", legalName: "Mascarado LTDA", document: "12.345.678/0001-90", email: "contato@mascarado.teste" })).id;
    await novoCliente(B, { name: "Outro Dono Sintético", document: "12.345.678/0001-90" });
    for (let i = 0; i < 12; i++) await novoCliente(A, { name: `Busca Paginada Sintética ${String(i).padStart(2, "0")}` });
  });

  it("consulta normalizada: mínimo de caracteres; só dígitos vira busca por documento", () => {
    expect(normalizeQuery("a")).toBeNull();
    expect(normalizeQuery("12")).toBeNull();
    expect(normalizeQuery("12.345.678/0001-90")).toEqual({ text: "", digits: "12345678000190" });
    expect(normalizeQuery("Ótica  Teste")).toEqual({ text: "Ótica Teste", digits: "" });
  });

  it("documento com máscara no cadastro: encontrado por parcial e completo (com ou sem máscara na busca); outro dono não", async () => {
    for (const q of ["000190", "12345678000190", "12.345.678/0001-90", "345.678"]) {
      const r = await asOwner(A, () => searchClients(q, 0));
      expect("items" in r && r.items.map((x) => x.id), q).toEqual([mascarado]);
    }
    const b = await asOwner(B, () => searchClients("12345678000190", 0));
    expect("items" in b && b.items.map((x) => x.name)).toEqual(["Outro Dono Sintético"]);
    // Resultado só identifica: sem e-mail/telefone/endereço.
    const r = await asOwner(A, () => searchClients("000190", 0));
    expect(Object.keys(("items" in r && r.items[0]) || {}).sort()).toEqual(["city", "document", "id", "legalName", "name", "state"]);
  });

  it("paginação limitada e estável; página acima do teto é limitada", async () => {
    const p0 = await asOwner(A, () => searchClients("Busca Paginada Sintética", 0));
    const p1 = await asOwner(A, () => searchClients("Busca Paginada Sintética", 1));
    if (!("items" in p0) || !("items" in p1)) throw new Error("busca falhou");
    expect(p0.items).toHaveLength(SEARCH_PAGE);
    expect(p0.hasMore).toBe(true);
    expect(p1.items).toHaveLength(2);
    expect(p1.hasMore).toBe(false);
    expect(new Set([...p0.items, ...p1.items].map((x) => x.id)).size).toBe(12);
    const alto = await asOwner(A, () => searchClients("Busca Paginada Sintética", 999));
    expect("items" in alto && alto.page).toBe(4);
  });

  it("candidatos: documento exato (mesmo mascarado) é forte; nome igual é só sugestão; outro dono nunca", async () => {
    const p = partesTeste();
    p.company.documentNumber = "12345678000190";
    const c = await asOwner(A, () => candidatesForParties(p));
    expect(c.map((x) => [x.id, x.by])).toEqual([[mascarado, "document"]]);
    const p2 = partesTeste();
    p2.company.documentNumber = "";
    p2.company.tradeName = "Cliente Mascarado Sintético";
    const s = await asOwner(A, () => candidatesForParties(p2));
    expect(s.map((x) => x.by)).toEqual(["name"]);
    expect((await asOwner(B, () => candidatesForParties(p2))).map((x) => x.id)).not.toContain(mascarado);
    expect(await asOwner(B, () => clientForContract(mascarado))).toBeNull();
  });
});

describe("rascunho da preparação", () => {
  const escopo = (over: Partial<{ caseId: string | null; templateId: string; userId: string }> = {}) => ({ caseId: null, templateId: modelo.id, userId: U1, ...over });

  it("revisão otimista: grava, outra aba com revisão velha recebe CONFLITO e a revisão atual — sem adotar nada", async () => {
    const s = escopo();
    const r1 = await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ name: "aba 1" }), context: ctx() }));
    expect(r1).toMatchObject({ ok: true, revision: 1 });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ name: "aba 2 atrasada" }), context: ctx() }))).toMatchObject({ ok: false, code: "CONFLICT", revision: 1 });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 1, data: rascunho({ name: "aba 1, de novo" }), context: ctx() }))).toMatchObject({ ok: true, revision: 2 });
    const l = await asOwner(A, () => loadDraft(s, ctx()));
    expect(l.revision).toBe(2);
    expect(l.draft?.data.name).toBe("aba 1, de novo");
  });

  it("intercalação: duas gravações com a MESMA revisão ao mesmo tempo — uma vence; a resposta é a da própria alteração", async () => {
    const s = escopo({ userId: "usuario-intercalado" });
    await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ name: "base" }), context: ctx() }));
    const [x, y] = await Promise.all(["X", "Y"].map((n) => asOwner(A, () => saveDraft(s, { expectedRevision: 1, data: rascunho({ name: `gravação ${n}` }), context: ctx() }))));
    const ok = [x, y].filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    expect([x, y].filter((r) => !r.ok)[0]).toMatchObject({ code: "CONFLICT" });
    const venceu = x.ok ? "gravação X" : "gravação Y";
    const l = await asOwner(A, () => loadDraft(s, ctx()));
    expect(l.revision).toBe((ok[0] as any).revision);
    expect(l.draft?.data.name).toBe(venceu);
  });

  it("descartar é atômico e com revisão: velha → conflito; certa → some; aba antiga não recria", async () => {
    const s = escopo({ userId: "usuario-descarta" });
    await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx() }));
    expect(await asOwner(A, () => discardDraft(s, 0))).toMatchObject({ ok: false, code: "CONFLICT", revision: 1 });
    expect(await asOwner(A, () => discardDraft(s, 1))).toEqual({ ok: true, revision: 2 });
    expect((await asOwner(A, () => loadDraft(s, ctx()))).draft).toBeNull();
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 1, data: rascunho(), context: ctx() }))).toMatchObject({ ok: false, code: "CONFLICT" });
  });

  it("escopo por usuário e modelo: outro usuário e outro modelo não veem nem restauram; outro dono não vê", async () => {
    const s = escopo({ userId: "usuario-escopo" });
    await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ name: "do modelo 1" }), context: ctx() }));
    expect((await asOwner(A, () => loadDraft({ ...s, userId: U2 }, ctx()))).draft).toBeNull();
    expect((await asOwner(A, () => loadDraft({ ...s, templateId: modelo2.id }, ctx()))).draft).toBeNull();
    expect((await asOwner(B, () => loadDraft(s, ctx()))).draft).toBeNull();
    expect(draftScopeKey({ caseId: "c1", templateId: "t1", userId: "u1" })).toBe("case:c1:template:t1:user:u1");
  });

  it("versão publicada do modelo: contexto com outra versão é recusado ao salvar e marcado como obsoleto ao ler", async () => {
    const s = escopo({ userId: "usuario-versao" });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx({ templateVersionId: "versao-inexistente" }) }))).toMatchObject({ ok: false, code: "STALE_BASE" });
    await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx() }));
    const l = await asOwner(A, () => loadDraft(s, ctx({ templateVersionId: "versao-nova-publicada", templateVersion: 2 })));
    expect(l.draft?.stale.join()).toMatch(/modelo mudou de versão publicada/);
  });

  it("dados validados: campos desconhecidos/tamanho/tipo; cliente de outro dono recusado", async () => {
    const s = escopo({ userId: "usuario-valida" });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: { ...rascunho(), name: "x".repeat(300) }, context: ctx() }))).toMatchObject({ ok: false, code: "INVALID" });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: { ...rascunho(), values: { a: "x".repeat(70_000) } }, context: ctx() }))).toMatchObject({ ok: false, code: "TOO_LARGE" });
    const deB = await novoCliente(B, { name: "Cliente de B" });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ clientId: deB.id }), context: ctx() }))).toMatchObject({ ok: false, code: "NOT_FOUND" });
  });

  it("dossiê: base nova e dossiê protegido recusados; salvar depois de aprovado (com a trava) é recusado", async () => {
    const v = await gerarVersao(A, modelo);
    const s = escopo({ caseId: v.caseId, userId: "usuario-dossie" });
    const tv = await publicada(modelo);
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx({ caseVersionNumber: 0, templateVersionId: tv }) }))).toMatchObject({ ok: false, code: "STALE_BASE" });
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx({ caseVersionNumber: 1, templateVersionId: tv }) }))).toMatchObject({ ok: true, revision: 1 });
    // Quem aprova segura a trava do dossiê; a gravação espera e, depois, vê o dossiê aprovado.
    let salvar: Promise<any> | null = null;
    await runWithoutScope(async () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${v.caseId} FOR UPDATE`;
      salvar = asOwner(A, () => saveDraft(s, { expectedRevision: 1, data: rascunho({ name: "depois da aprovação" }), context: ctx({ caseVersionNumber: 1, templateVersionId: tv }) }));
      await new Promise((r) => setTimeout(r, 400));
      await tx.contractCase.update({ where: { id: v.caseId }, data: { documentState: "APPROVED" } });
    }));
    expect(await salvar).toMatchObject({ ok: false, code: "PROTECTED" });
    expect((await asOwner(A, () => loadDraft(s, ctx({ caseVersionNumber: 1, templateVersionId: tv })))).draft?.data.name).not.toBe("depois da aprovação");
  });

  it("geração consome o rascunho na MESMA transação; salvar atrasado não reabre; revisão velha não gera", async () => {
    const v = await gerarVersao(A, modelo);
    const s = escopo({ caseId: v.caseId, userId: "usuario-gera" });
    const tv = await publicada(modelo);
    await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx({ caseVersionNumber: 1, templateVersionId: tv }) }));
    await asOwner(A, () => saveDraft(s, { expectedRevision: 1, data: rascunho({ name: "rev 2" }), context: ctx({ caseVersionNumber: 1, templateVersionId: tv }) }));
    const gerar = (rev: number) => asOwner(A, () => generateCaseDocument({
      template: modelo, name: "Contrato sintético", clientId: null, caseId: v.caseId, parties: partesTeste(), terms: termosRegressao(), freeValues: {},
      actor: { id: A.id, email: A.email }, expectedCurrentVersionId: v.versionId, preparationDraft: { scope: s, expectedRevision: rev },
    }));
    const velha = await gerar(1);
    expect(velha).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(await asOwner(A, async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }))).toBe(1);
    const ok = await gerar(2);
    expect(ok.ok).toBe(true);
    expect((await asOwner(A, () => loadDraft(s, ctx({ caseVersionNumber: 2, templateVersionId: tv })))).draft).toBeNull();
    // Salvamento atrasado da tela (revisão 2, base v1): conflito/base — nunca reabre o consumido.
    expect((await asOwner(A, () => saveDraft(s, { expectedRevision: 2, data: rascunho({ name: "atrasado" }), context: ctx({ caseVersionNumber: 1, templateVersionId: tv }) }))).ok).toBe(false);
    expect((await asOwner(A, () => saveDraft(s, { expectedRevision: 2, data: rascunho({ name: "atrasado" }), context: ctx({ caseVersionNumber: 2, templateVersionId: tv }) }))).ok).toBe(false);
    expect((await asOwner(A, () => loadDraft(s, ctx({ caseVersionNumber: 2, templateVersionId: tv })))).draft).toBeNull();
  });

  it("contrato manual sem rascunho salvo: geração grava o consumido; salvar atrasado com revisão 0 não recria", async () => {
    const s = escopo({ userId: "usuario-manual-gera" });
    const r = await asOwner(A, () => generateCaseDocument({
      template: modelo, name: "Contrato manual sintético", clientId: null, caseId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {},
      actor: { id: A.id, email: A.email }, preparationDraft: { scope: s, expectedRevision: 0 },
    }));
    expect(r.ok).toBe(true);
    const tvm = await publicada(modelo);
    expect(await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx({ templateVersionId: tvm }) }))).toMatchObject({ ok: false, code: "CONFLICT" });
    // Consumo repetido pela mesma revisão: conflito (nunca gera duas vezes pelo mesmo rascunho).
    await expect(runWithoutScope(async () => prisma.$transaction(async (tx) => consumeDraftInTx(tx as any, A.id, s, 0, (r as any).caseId)))).rejects.toThrow("PREPARATION_DRAFT_CONFLICT");
  });
});

describe("atualizar o cadastro a partir da ficha (ação separada)", () => {
  it("lista fechada; conflito com edição alheia não grava; documento de outro cliente (mascarado) recusado; sucesso audita", async () => {
    const c = await novoCliente(A, { name: "Cadastro Atualizável", legalName: "Antiga LTDA", email: "antigo@teste.local", document: null });
    await novoCliente(A, { name: "Dono do Documento", document: "98.765.432/0001-10" });
    const upd = (changes: any[]) => asOwner(A, () => updateClientFromContract(ctxDomain(A), { clientId: c.id, changes }));
    expect(await upd([{ field: "status", from: "", to: "ACTIVE" }])).toMatchObject({ ok: false, code: "INVALIDO" });
    // Outra pessoa mudou o e-mail depois que a tela abriu.
    await asOwner(A, async () => prisma.client.updateMany({ where: { id: c.id }, data: { email: "outra.pessoa@teste.local" } }));
    const conflito = await upd([{ field: "email", from: "antigo@teste.local", to: "novo@teste.local" }, { field: "legalName", from: "Antiga LTDA", to: "Nova LTDA" }]);
    expect(conflito).toMatchObject({ ok: false, code: "CONFLITO", current: { email: "outra.pessoa@teste.local" } });
    expect((await asOwner(A, () => clientForContract(c.id)))!.legalName).toBe("Antiga LTDA");
    expect(await upd([{ field: "document", from: "", to: "98765432000110" }])).toMatchObject({ ok: false, code: "DOCUMENTO_DE_OUTRO" });
    expect(await upd([{ field: "legalName", from: "Antiga LTDA", to: "Nova LTDA" }])).toMatchObject({ ok: true, changed: ["legalName"] });
    expect((await asOwner(A, () => clientForContract(c.id)))!.legalName).toBe("Nova LTDA");
    const log = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "Client", entityId: c.id, field: "legalName" } }));
    expect(log.length).toBeGreaterThan(0);
    // Outro dono não encontra o cliente.
    expect(await asOwner(B, () => updateClientFromContract(ctxDomain(B), { clientId: c.id, changes: [{ field: "legalName", from: "Nova LTDA", to: "Invasão" }] }))).toMatchObject({ ok: false, code: "NAO_ENCONTRADO" });
  });
});
