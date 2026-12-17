import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { randomBytes } from "crypto";

/**
 * PREPARAÇÃO SIMPLIFICADA — cenários de servidor da revisão Root R1 (04/11/2026). Banco de testes local, dados
 * SINTÉTICOS. Concorrência reproduzida de forma determinística: uma transação à parte segura as travas de linha
 * que cada operação pega primeiro e solta todas de uma vez, para as duas seguirem juntas.
 *  1. documento ao atualizar o cadastro: duas atualizações e criação × atualização do MESMO documento → um vencedor;
 *  2. geração presa à versão PUBLICADA que a tela conferiu (antes e durante a publicação de outra);
 *  3. criação de cliente pela ficha no contrato MANUAL (sem caso, sem comercial, deduplicada);
 *  4. rascunho de dossiê vinculado depois: obsoleto;
 *  5. RLS da tabela nova: papéis públicos não leem nem gravam (acesso negado de verdade, não só catálogo).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos, partesTeste, termosRegressao } from "./support/contracts";
import { loadDraft, saveDraft } from "@/lib/contracts/preparation-draft";
import { formFromTerms, type DraftData } from "@/lib/contracts/preparation";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { updateClientFromContract } from "@/lib/services/client-from-contract";
import { createClientForManualContract, createClientFromIntake } from "@/lib/services/contract-intake-client";

let A: TestOwner;
let modelo: any;
const ctxDomain = (o: TestOwner) => ({ ownerId: o.id, principal: { kind: "user", origin: "UI", user: { id: o.id, name: "Pessoa sintética", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } } }) as any;
const novoCliente = (data: Record<string, unknown>) => asOwner(A, async () => prisma.client.create({ data: { status: "PROSPECT", tags: [], ...data } as any, select: { id: true, name: true } }));
const rascunho = (over: Partial<DraftData> = {}): DraftData => ({
  v: 1, clientId: null, skipClient: false, parties: partesTeste() as any, form: formFromTerms(null, "MRR") as any, personalized: false, schedule: [], values: {}, clauseChoices: {}, name: "Contrato sintético", reason: "", ...over,
});
const publicada = async (t: any) => (await runWithoutScope(async () => prisma.contractTemplateVersion.findFirst({ where: { templateId: t.id, status: "PUBLISHED" }, select: { id: true } })))?.id ?? null;
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));
const docAleatorio = () => `9${randomBytes(7).readUIntBE(0, 6).toString().padStart(13, "0")}`.slice(0, 14);

/** Segura FOR UPDATE nas linhas dadas, dispara as operações, espera elas pararem nas travas e solta tudo junto. */
async function juntas<T>(travas: { tabela: "Client" | "ContractCase"; id: string }[], ops: (() => Promise<T>)[]): Promise<T[]> {
  let resultados: Promise<T[]> | null = null;
  await runWithoutScope(async () => prisma.$transaction(async (tx) => {
    for (const t of travas) await tx.$queryRawUnsafe(`SELECT "id" FROM "${t.tabela}" WHERE "id" = $1 FOR UPDATE`, t.id);
    resultados = Promise.all(ops.map((f) => f()));
    await espera(500);
  }, { timeout: 20_000 }));
  return resultados!;
}

/** Dossiê de ENTRADA do Forms sem cliente (como a sincronização deixa). */
async function entradaForms(o: TestOwner) {
  return runWithoutScope(async () => {
    const kase = await prisma.contractCase.create({ data: { ownerId: o.id, title: "Forms — sintético", origin: "FORM", documentState: "INTAKE" } });
    await prisma.contractSource.create({ data: { ownerId: o.id, caseId: kase.id, type: "FORM", label: "Google Forms — fictício", externalRef: `gforms:form-ficticio:${randomBytes(4).toString("hex")}`, contentHash: randomBytes(8).toString("hex"), payload: { answers: {} } } });
    return kase.id;
  });
}
const tentativa = () => `tentativa-${randomBytes(8).toString("hex")}`;
const entradaCliente = (over: Record<string, unknown> = {}) => ({
  attemptId: tentativa(), confirmed: true, name: "Empresa Sintética", legalName: "Empresa Sintética LTDA", document: null, email: "contato@sintetica.teste", phone: null, address: null, city: null, state: null,
  legalRepresentative: "Pessoa Sintética", modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null, paymentDay: null, startedAt: null, ...over,
}) as any;

beforeAll(async () => {
  A = await createOwner();
  modelo = await criarModelo(A);
});
afterAll(async () => {
  await limparArquivos();
  await destroyOwner(A);
});

describe("documento único ao atualizar o cadastro (mesma trava da criação)", () => {
  it("duas atualizações simultâneas para o MESMO documento em clientes diferentes: um vencedor, o outro recebe conflito claro", async () => {
    const doc = docAleatorio();
    const c1 = await novoCliente({ name: "Concorrente Um", document: null });
    const c2 = await novoCliente({ name: "Concorrente Dois", document: null });
    const upd = (id: string) => () => asOwner(A, () => updateClientFromContract(ctxDomain(A), { clientId: id, changes: [{ field: "document", from: "", to: doc }] }));
    const r = await juntas([{ tabela: "Client", id: c1.id }, { tabela: "Client", id: c2.id }], [upd(c1.id), upd(c2.id)]);
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(r.find((x) => !x.ok)).toMatchObject({ ok: false, code: "DOCUMENTO_DE_OUTRO" });
    const comDoc = await asOwner(A, async () => prisma.client.count({ where: { document: doc } }));
    expect(comDoc).toBe(1);
  });

  it("criação pelo Forms × atualização do mesmo documento ao mesmo tempo: um só cliente fica com ele", async () => {
    const doc = "11444777000161";
    const caseId = await entradaForms(A);
    const c = await novoCliente({ name: "Atualizado Sintético", document: null });
    const r = await juntas<any>([{ tabela: "ContractCase", id: caseId }, { tabela: "Client", id: c.id }], [
      () => asOwner(A, () => createClientFromIntake(ctxDomain(A), { ...entradaCliente({ document: doc, name: "Criado Sintético" }), caseId })),
      () => asOwner(A, () => updateClientFromContract(ctxDomain(A), { clientId: c.id, changes: [{ field: "document", from: "", to: doc }] })),
    ]);
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(r.find((x) => !x.ok)?.code).toMatch(/DUPLICADO_DOCUMENTO|DOCUMENTO_DE_OUTRO/);
    const linhas = await asOwner(A, async () => prisma.$queryRaw<{ n: number }[]>`SELECT COUNT(*)::int AS n FROM "Client" WHERE "ownerId" = ${A.id} AND regexp_replace(COALESCE("document", ''), '[^0-9]', '', 'g') = ${doc}`);
    expect(linhas[0].n).toBe(1);
  });
});

describe("documento único: a atualização respeita a trava que a criação segura", () => {
  it("criação no meio da transação (trava de documento segurada): a atualização espera e, depois, vê o criado e recusa", async () => {
    const doc = docAleatorio();
    const c = await novoCliente({ name: "Espera a Trava", document: null });
    let upd: Promise<any> | null = null;
    let resolveuCedo = false;
    await runWithoutScope(async () => prisma.$transaction(async (tx) => {
      // Exatamente o trecho crítico de createClientFromIntake: trava (dono + dígitos), confere, cria.
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`intake-client:${A.id}:${doc}`}))::text AS "ok"`;
      upd = asOwner(A, () => updateClientFromContract(ctxDomain(A), { clientId: c.id, changes: [{ field: "document", from: "", to: doc }] })).then((r) => r);
      upd.then(() => { resolveuCedo = true; });
      await espera(500);
      expect(resolveuCedo).toBe(false);
      await tx.client.create({ data: { ownerId: A.id, name: "Criado Com a Trava", document: doc, status: "PROSPECT", tags: [] } as any });
    }, { timeout: 20_000 }));
    expect(await upd).toMatchObject({ ok: false, code: "DOCUMENTO_DE_OUTRO" });
    expect(await asOwner(A, async () => prisma.client.count({ where: { document: doc } }))).toBe(1);
  });
});

describe("geração presa à versão publicada conferida pela tela", () => {
  async function publicarOutra(tx: any, atualId: string) {
    const v1 = await tx.contractTemplateVersion.findFirst({ where: { id: atualId } });
    await tx.contractTemplateVersion.update({ where: { id: v1.id }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    const { id: _i, createdAt: _c, updatedAt: _u, publishedAt: _p, archivedAt: _a, ...resto } = v1;
    const ultimo = await tx.contractTemplateVersion.findFirst({ where: { templateId: v1.templateId }, orderBy: { version: "desc" }, select: { version: true } });
    return tx.contractTemplateVersion.create({ data: { ...resto, version: ultimo.version + 1, status: "PUBLISHED", publishedAt: new Date() } });
  }
  const gerar = (caseId: string, baseId: string, expected: string | null) => asOwner(A, () => generateCaseDocument({
    template: modelo, name: "Contrato sintético", clientId: null, caseId, parties: partesTeste(), terms: termosRegressao(), freeValues: {},
    actor: { id: A.id, email: A.email }, expectedCurrentVersionId: baseId, expectedTemplateVersionId: expected,
  }));

  it("publicada outra depois da conferência: recusa e nada é gravado", async () => {
    const v = await gerarVersao(A, modelo);
    const tv1 = (await publicada(modelo))!;
    await runWithoutScope(async () => prisma.$transaction(async (tx) => publicarOutra(tx, tv1)));
    const r = await gerar(v.caseId, v.versionId, tv1);
    expect(r).toMatchObject({ ok: false, code: "CONFLICT" });
    expect((r as any).error).toMatch(/versão publicada nova/);
    expect(await asOwner(A, async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }))).toBe(1);
  });

  it("publicação em curso durante a geração: a geração espera e recusa (nunca gera com a versão que saiu)", async () => {
    const v = await gerarVersao(A, modelo);
    const tv = (await publicada(modelo))!;
    let geracao: Promise<any> | null = null;
    await runWithoutScope(async () => prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ContractTemplateVersion" WHERE "id" = ${tv} FOR UPDATE`;
      geracao = gerar(v.caseId, v.versionId, tv);
      await espera(700);
      await publicarOutra(tx, tv);
    }, { timeout: 20_000 }));
    expect(await geracao).toMatchObject({ ok: false, code: "CONFLICT" });
    expect(await asOwner(A, async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }))).toBe(1);
  });

  it("versão conferida ainda publicada: gera normalmente; sem o campo (restauração/edição internas) segue como antes", async () => {
    const v = await gerarVersao(A, modelo);
    const tv = (await publicada(modelo))!;
    expect((await gerar(v.caseId, v.versionId, tv)).ok).toBe(true);
    const v2 = await gerarVersao(A, modelo);
    expect((await gerar(v2.caseId, v2.versionId, null)).ok).toBe(true);
  });
});

describe("vínculo do dossiê mudado por outra aba/pessoa", () => {
  it("a tela viu o dossiê sem vínculo; outra aba vinculou B: a geração recusa e nada muda; com o vínculo atual conferido, gera", async () => {
    const v = await gerarVersao(A, modelo);
    const b = await novoCliente({ name: "Vinculado em Outra Aba" });
    await asOwner(A, async () => prisma.contractCase.updateMany({ where: { id: v.caseId }, data: { clientId: b.id } }));
    const gerar = (expected: string | null, clientId: string | null) => asOwner(A, () => generateCaseDocument({
      template: modelo, name: "Contrato sintético", clientId, caseId: v.caseId, parties: partesTeste(), terms: termosRegressao(), freeValues: {},
      actor: { id: A.id, email: A.email }, expectedCurrentVersionId: v.versionId, expectedCaseClientId: expected,
    }));
    const r = await gerar(null, null);
    expect(r).toMatchObject({ ok: false, code: "CONFLICT" });
    expect((r as any).error).toMatch(/vinculado a outro cliente/);
    expect(await asOwner(A, async () => prisma.contractDocumentVersion.count({ where: { caseId: v.caseId } }))).toBe(1);
    expect((await asOwner(A, async () => prisma.contractCase.findFirst({ where: { id: v.caseId }, select: { clientId: true } })))!.clientId).toBe(b.id);
    expect((await gerar(b.id, b.id)).ok).toBe(true);
  });
});

describe("criação de cliente pela ficha no contrato manual", () => {
  it("cria PROSPECT sem comercial nem caso, com origem do contrato manual; mesmo documento → aponta o existente; nome repetido pede confirmação", async () => {
    const doc = "45723174000110";
    const r = await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Manual Sintético", document: doc })));
    expect(r).toMatchObject({ ok: true, alreadyLinked: false, client: { name: "Manual Sintético", document: doc, modality: null, monthlyValue: null } });
    const c = await asOwner(A, async () => prisma.client.findFirst({ where: { id: (r as any).clientId }, select: { status: true, origin: true } }));
    expect(c).toEqual({ status: "PROSPECT", origin: "Contrato manual" });
    expect(await asOwner(A, async () => prisma.contract.count({ where: { clientId: (r as any).clientId } }))).toBe(0);
    expect(await asOwner(A, async () => prisma.contractCase.count({ where: { clientId: (r as any).clientId } }))).toBe(0);
    expect(await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Outro Nome", document: "45.723.174/0001-10" })))).toMatchObject({ ok: false, code: "DUPLICADO_DOCUMENTO", existing: { id: (r as any).clientId } });
    expect(await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Manual Sintético" })))).toMatchObject({ ok: false, code: "DUPLICADO_NOME" });
    expect(await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ confirmed: false, name: "Sem Confirmar" })))).toMatchObject({ ok: false, code: "NAO_CONFIRMADO" });
  });

  it("duplo envio simultâneo com o mesmo documento (tentativas diferentes): um cliente só", async () => {
    const doc = "60701190000104";
    // Nomes diferentes: só a trava por DOCUMENTO serializa os dois.
    const r = await Promise.all(["Duplo Um Sintético", "Duplo Dois Sintético"].map((name) => asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name, document: doc })))));
    expect(r.filter((x) => x.ok)).toHaveLength(1);
    expect(await asOwner(A, async () => prisma.client.count({ where: { document: doc } }))).toBe(1);
  });

  it("sem documento e homônimo confirmado: a MESMA tentativa enviada duas vezes ao mesmo tempo cria um cliente só", async () => {
    await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Homônimo Sintético" })));
    const mesma = entradaCliente({ name: "Homônimo Sintético", permitirNomeRepetido: true });
    const r = await Promise.all([1, 2].map(() => asOwner(A, () => createClientForManualContract(ctxDomain(A), mesma))));
    expect(r.every((x) => x.ok)).toBe(true);
    expect(new Set(r.map((x: any) => x.clientId)).size).toBe(1);
    expect(r.filter((x: any) => x.alreadyLinked)).toHaveLength(1);
    expect(await asOwner(A, async () => prisma.client.count({ where: { name: "Homônimo Sintético" } }))).toBe(2); // o original + UM homônimo
  });

  it("retry da MESMA tentativa depois de commit sem resposta: devolve o cliente já criado, sem outro", async () => {
    const mesma = entradaCliente({ name: "Resposta Perdida Sintética", permitirNomeRepetido: true });
    const primeira = await asOwner(A, () => createClientForManualContract(ctxDomain(A), mesma)); // a resposta "se perdeu"
    expect(primeira).toMatchObject({ ok: true, alreadyLinked: false });
    const retry = await asOwner(A, () => createClientForManualContract(ctxDomain(A), { ...mesma, name: "Resposta Perdida Sintética" }));
    expect(retry).toMatchObject({ ok: true, alreadyLinked: true, clientId: (primeira as any).clientId });
    expect(await asOwner(A, async () => prisma.client.count({ where: { name: "Resposta Perdida Sintética" } }))).toBe(1);
  });

  it("homônimo confirmado em tentativa NOVA é outro cliente, de propósito (não há unicidade global por nome); tentativa inválida recusada", async () => {
    await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Duas Empresas Sintéticas" })));
    expect((await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ name: "Duas Empresas Sintéticas", permitirNomeRepetido: true })))).ok).toBe(true);
    expect(await asOwner(A, async () => prisma.client.count({ where: { name: "Duas Empresas Sintéticas" } }))).toBe(2);
    expect(await asOwner(A, () => createClientForManualContract(ctxDomain(A), entradaCliente({ attemptId: "x" })))).toMatchObject({ ok: false });
  });
});

describe("rascunho de dossiê que foi vinculado a um cliente depois", () => {
  it("rascunho salvo sem cliente não é retomado sobre o dossiê agora vinculado", async () => {
    const v = await gerarVersao(A, modelo);
    const tv = await publicada(modelo);
    const s = { caseId: v.caseId, templateId: modelo.id, userId: "usuario-vinculo-depois" };
    const ctx = { templateVersionId: tv, templateVersion: null, caseVersionNumber: 1, clientId: null };
    expect((await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho(), context: ctx }))).ok).toBe(true);
    const l = await asOwner(A, () => loadDraft(s, { ...ctx, clientId: "cliente-vinculado-depois" }));
    expect(l.draft?.stale.join()).toMatch(/vinculado a um cliente/);
  });
});

describe("RLS da tabela nova (F1.12): papéis públicos sem acesso", () => {
  const sentinela = new Error("ROLLBACK_SENTINELA");
  async function comoPapel<T>(papel: "anon" | "authenticated", fn: (tx: any) => Promise<T>, simularGrantDoSupabase = false): Promise<T> {
    let saida: T | undefined;
    try {
      await runWithoutScope(async () => prisma.$transaction(async (tx) => {
        if (simularGrantDoSupabase) {
          // Os privilégios padrão do Supabase dão GRANT às roles públicas em toda tabela nova: o RLS é a barreira.
          await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${papel}`);
          await tx.$executeRawUnsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON "ContractPreparationDraft" TO ${papel}`);
        }
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${papel}`);
        saida = await fn(tx);
        throw sentinela; // tudo desfeito (inclusive os GRANTs simulados)
      }));
    } catch (e) {
      if (e !== sentinela) throw e;
    }
    return saida as T;
  }

  it("RLS ligado, zero policies e nenhum GRANT para anon/authenticated (catálogo)", async () => {
    const [t] = await runWithoutScope(async () => prisma.$queryRaw<{ rls: boolean }[]>`SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'ContractPreparationDraft'`);
    expect(t.rls).toBe(true);
    expect(await runWithoutScope(async () => prisma.$queryRaw<unknown[]>`SELECT 1 FROM pg_policies WHERE tablename = 'ContractPreparationDraft'`)).toEqual([]);
    expect(await runWithoutScope(async () => prisma.$queryRaw<unknown[]>`SELECT grantee FROM information_schema.role_table_grants WHERE table_name = 'ContractPreparationDraft' AND grantee IN ('anon', 'authenticated', 'PUBLIC')`)).toEqual([]);
  });

  it("acesso real negado: sem GRANT nada; com o GRANT padrão do Supabase, o RLS esconde as linhas e recusa gravar", async () => {
    const v = await gerarVersao(A, modelo);
    const s = { caseId: v.caseId, templateId: modelo.id, userId: "usuario-rls" };
    const ctxRls = { templateVersionId: await publicada(modelo), templateVersion: null, caseVersionNumber: 1, clientId: null };
    expect((await asOwner(A, () => saveDraft(s, { expectedRevision: 0, data: rascunho({ name: "PII sintética" }), context: ctxRls }))).ok).toBe(true);
    for (const papel of ["anon", "authenticated"] as const) {
      await expect(comoPapel(papel, (tx) => tx.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "ContractPreparationDraft"`))).rejects.toThrow(/permission denied/);
      const visto = await comoPapel(papel, async (tx) => {
        const [{ n }] = await tx.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "ContractPreparationDraft"`);
        const alterou = await tx.$executeRawUnsafe(`UPDATE "ContractPreparationDraft" SET "data" = NULL`);
        const apagou = await tx.$executeRawUnsafe(`DELETE FROM "ContractPreparationDraft"`);
        let inseriu = "sim";
        try {
          await tx.$executeRawUnsafe(`SAVEPOINT tentativa`);
          await tx.$executeRawUnsafe(`INSERT INTO "ContractPreparationDraft" ("id","ownerId","scopeKey","templateId","userId","revision","updatedAt") VALUES ('x-rls','${A.id}','rls:x','${modelo.id}','u',1,NOW())`);
        } catch (e) {
          inseriu = /row-level security/.test(String((e as Error).message)) ? "recusado pelo RLS" : String((e as Error).message);
        }
        return { n, alterou, apagou, inseriu };
      }, true);
      expect(visto, papel).toEqual({ n: 0, alterou: 0, apagou: 0, inseriu: "recusado pelo RLS" });
    }
    // O app (dono da tabela) continua lendo normalmente, e nada foi alterado pelas tentativas.
    expect((await asOwner(A, () => loadDraft(s, ctxRls))).draft?.data.name).toBe("PII sintética");
    expect(await runWithoutScope(async () => prisma.$queryRaw<unknown[]>`SELECT grantee FROM information_schema.role_table_grants WHERE table_name = 'ContractPreparationDraft' AND grantee IN ('anon', 'authenticated')`)).toEqual([]);
  });
});
