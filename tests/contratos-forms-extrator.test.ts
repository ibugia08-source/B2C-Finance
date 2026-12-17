import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * EXTRATOR DE IA NÃO RODA NA CHEGADA DO FORMULÁRIO (25/10/2026).
 * Fonte FORM estruturada já entra pelo mapeamento determinístico; dados de cliente só vão à IA depois da
 * escolha do modelo (geração → revisores). Banco de testes local, dados fictícios; nenhuma chamada a IA.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos, versaoLegada } from "./support/contracts";
import { dispatchOutbox } from "@/lib/contract-automation/engine";
import { createCaseFromFormSubmission, generateCaseDocument } from "@/lib/services/contract-generation";

let A: TestOwner;
let B: TestOwner;

async function casoComFonte(o: TestOwner, type: "FORM" | "PROPOSAL" | "MEETING") {
  return runWithoutScope(async () => {
    const kase = await prisma.contractCase.create({ data: { ownerId: o.id, title: `Caso ${type} fictício`, origin: type === "FORM" ? "FORM" : "INTERNAL", documentState: "INTAKE" } });
    const src = await prisma.contractSource.create({ data: { ownerId: o.id, caseId: kase.id, type, label: "Formulário (rótulo qualquer)", externalRef: type === "FORM" ? `gforms:form-ficticio:${randomBytes(4).toString("hex")}` : null, contentHash: randomBytes(8).toString("hex"), payload: { answers: { q: ["Empresa Fictícia"] } } } });
    return { caseId: kase.id, sourceId: src.id };
  });
}
const fato = (o: TestOwner, caseId: string, sourceId: string, dedupe = `intake_received:${sourceId}`) =>
  runWithoutScope(async () => prisma.contractIntegrationOutbox.create({ data: { ownerId: o.id, eventType: "contract.intake_received", caseId, dedupeKey: dedupe, payload: { sourceId } } }));
const extratores = (o: TestOwner, caseId: string) => runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { ownerId: o.id, kind: "extractor", caseId } }));
const despachar = (o: TestOwner) => asOwner(o, () => dispatchOutbox(o.id, new Date()));

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
});

describe("chegada da entrada", () => {
  it("fonte FORM (Google Forms): fato despachado e mantido, ZERO extrator; repetir não muda nada", async () => {
    const x = await casoComFonte(A, "FORM");
    const ev = await fato(A, x.caseId, x.sourceId);
    expect(await despachar(A)).toBe(0);
    expect(await extratores(A, x.caseId)).toBe(0);
    expect((await runWithoutScope(async () => prisma.contractIntegrationOutbox.findUniqueOrThrow({ where: { id: ev.id } }))).state).toBe("DISPATCHED");
    expect(await despachar(A)).toBe(0);
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { ownerId: A.id, caseId: x.caseId, channel: "AI" } }))).toBe(0);
    // O mesmo fato (mesma chave) não entra duas vezes.
    await expect(fato(A, x.caseId, x.sourceId)).rejects.toMatchObject({ code: "P2002" });
  });

  it("formulário público por link (também FORM estruturado): entrada, fonte e evidências criadas; ZERO extrator", async () => {
    const modelo = await criarModelo(A);
    const link = await runWithoutScope(async () => prisma.contractFormLink.create({ data: { token: `tok-ficticio-${randomBytes(6).toString("hex")}`, templateId: modelo.id, ownerId: A.id } }));
    const r = await asOwner(A, () => createCaseFromFormSubmission({ template: modelo, formLinkId: link.id, clientId: null, answers: { "Razão social": "Empresa Fictícia LTDA" }, client: null }));
    if (!r.ok) throw new Error(r.error);
    const caseId = r.caseId;
    expect(await runWithoutScope(async () => prisma.contractSource.count({ where: { caseId, type: "FORM" } }))).toBe(1);
    expect(await runWithoutScope(async () => prisma.contractIntegrationOutbox.count({ where: { caseId, eventType: "contract.intake_received" } }))).toBe(1);
    await despachar(A);
    expect(await extratores(A, caseId)).toBe(0);
  });

  it("origem não-FORM mantém a extração automática, uma vez por fonte (repetição do fato não duplica)", async () => {
    for (const tipo of ["PROPOSAL", "MEETING"] as const) {
      const x = await casoComFonte(A, tipo);
      await fato(A, x.caseId, x.sourceId);
      expect(await despachar(A)).toBe(1);
      expect(await extratores(A, x.caseId)).toBe(1);
      // Outro fato para a MESMA fonte (chave diferente): a tarefa é a mesma.
      await fato(A, x.caseId, x.sourceId, `intake_received:${x.sourceId}:repetido`);
      expect(await despachar(A)).toBe(0);
      expect(await extratores(A, x.caseId)).toBe(1);
    }
  });

  it("isolamento: fato que aponta para fonte de outro dono ou de outro dossiê não enfileira nada", async () => {
    const deB = await casoComFonte(B, "PROPOSAL");
    const meu = await casoComFonte(A, "PROPOSAL");
    const outroCaso = await casoComFonte(A, "PROPOSAL");
    await fato(A, meu.caseId, deB.sourceId);
    await fato(A, meu.caseId, outroCaso.sourceId, `intake_received:cruzado:${outroCaso.sourceId}`);
    await despachar(A);
    expect(await extratores(A, meu.caseId)).toBe(0);
    expect(await extratores(B, deB.caseId)).toBe(0);
  });
});

describe("depois da escolha do modelo", () => {
  // 26/10/2026 (fluxo "modelo aprovado"): versão gerada de modelo da biblioteca NÃO enfileira revisores; a
  // versão LEGADA (importada de edição externa) continua enfileirando — as duas pelo mesmo despacho.
  it("gerar a versão pelo fluxo existente: modelo aprovado sem revisores; versão legada (edição externa) continua enfileirando (sem chamada real)", async () => {
    const x = await casoComFonte(A, "FORM");
    await fato(A, x.caseId, x.sourceId);
    await despachar(A);
    const modelo = await criarModelo(A);
    const g = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — Empresa Fictícia", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: x.caseId, actor: { id: A.id, email: A.email } }));
    if (!g.ok) throw new Error(g.error);
    await despachar(A);
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { versionId: g.versionId, channel: "AI" } }))).toBe(0);
    const legada = await versaoLegada(g);
    await despachar(A);
    const revisores = await runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { versionId: legada, channel: "AI" }, select: { kind: true, state: true } }));
    expect(revisores.map((t) => t.kind).sort()).toEqual(["commercial_reviewer", "risk_reviewer"]);
    expect(revisores.every((t) => t.state === "PENDING")).toBe(true);
    expect(await extratores(A, x.caseId)).toBe(0);
  });
});
