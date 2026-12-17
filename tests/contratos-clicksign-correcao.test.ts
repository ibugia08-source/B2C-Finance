import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ENVIO CLICKSIGN — CADASTRO DE SIGNATÁRIO RECUSADO E CORREÇÃO NO MESMO
 * ENVELOPE (incidente do sandbox, 22/10/2026).
 *
 * Homologação: a Clicksign recusou o NOME do 2º signatário (“Representante
 * fictício da B2C” — número em “B2C”) depois de o envelope, o PDF e o 1º
 * signatário com 2 requisitos existirem. Aqui o incidente é refeito no banco
 * de testes LOCAL (tests/support/db) com a Clicksign SIMULADA
 * (tests/support/fake-clicksign: só as duas regras documentadas do nome) —
 * NÃO é a Clicksign real. Nada da homologação é tocado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
// A tela é renderizada com os dados do servidor (sem as actions: são do Next).
vi.mock("@/lib/actions/clicksign", () => new Proxy({}, { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : vi.fn()) }));

import { createHash, randomBytes, randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";
import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { advanceEnvelope, authorizeSend, csKey, saveConnection, saveSignatureSettings, suggestedPlan } from "@/lib/clicksign/send";
import { authorizeSignerCorrection, signerCorrectionPreview } from "@/lib/clicksign/signer-correction";
import { correcaoDoSignatario } from "@/lib/clicksign/signer-correction-core";
import { planHash, type SendPlan } from "@/lib/clicksign/plan";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion, revokeApprovals } from "@/lib/contract-review/approval";
import { enqueueTasks } from "@/lib/contract-automation/engine";
import { putFile } from "@/lib/storage";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const NOME_RECUSADO = "Representante fictício da B2C";
const NOME_CORRIGIDO = "Representante Fictício da Agência";
const EMAIL_B2C = "ibugia08@teste.b2c.local"; // equivalente fictício do e-mail do incidente
const SIG = { providerSignerName: "Signatário Agência Teste", providerSignerEmail: "assinatura@teste.b2c.local", providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: null };

let A: TestOwner;
let B: TestOwner;
let modelo: any;
let fake: FakeClicksign;
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const enviador = (o: TestOwner) => ({ ...pessoa(o), canSend: true });

async function ligarAutomacao(o: TestOwner, enabled: boolean) {
  await runWithoutScope(async () => {
    const ws = (await prisma.workspace.findUnique({ where: { ownerId: o.id } })) ?? (await prisma.workspace.create({ data: { name: `WS ${o.email}`, ownerId: o.id } }));
    await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled }, update: { enabled } });
  });
}

async function aprovada(o: TestOwner = A) {
  const r = await asOwner(o, () => generateCaseDocument({ template: modelo, name: "Google Forms — Cliente Teste Incremental", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: o.id, email: o.email } }));
  if (!r.ok) throw new Error(r.error);
  const pdf = Buffer.from(`%PDF-1.4\n% correcao ${r.versionId}\n`);
  const caminho = `contract-render/${o.id}/${r.versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: r.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(o, () => runDeterministicReview(r.versionId, pessoa(o)));
  const e0 = await asOwner(o, () => approvalEligibility(r.versionId));
  for (const f of e0!.findings.filter((x) => x.policy === "ACCEPT_WITH_JUSTIFICATION" && x.status === "OPEN")) {
    await asOwner(o, () => decideFinding(f.id, { status: "WAIVED", note: `Conferido: ${f.code} não impede este contrato.` }, pessoa(o)));
  }
  const e = (await asOwner(o, () => approvalEligibility(r.versionId)))!;
  expect(await asOwner(o, () => approveVersion({ versionId: r.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, { ...pessoa(o), canApprove: true }))).toMatchObject({ ok: true });
  return { caseId: r.caseId, versionId: r.versionId, pdfSha: sha(pdf) };
}

/**
 * Autorização LEGADA (gravada pelo código anterior à validação do nome — a do incidente): mesmo formato
 * de authorizeSend (plano, hash, envelope, signatários, tarefa), com o nome que a Clicksign recusa.
 */
async function autorizacaoLegada(o: TestOwner = A) {
  const g = await aprovada(o);
  const p = (await asOwner(o, () => suggestedPlan(g.versionId)))!;
  const plan: SendPlan = {
    ...p,
    remindInterval: null,
    signers: [
      { ...p.signers[0], name: "Representante Fictício de Homologação", email: "cliente.sintetico@teste.b2c.local" },
      { ...p.signers[1], name: NOME_RECUSADO, email: EMAIL_B2C },
    ],
  };
  const ids = await runWithoutScope(async () => {
    const conn = await prisma.contractIntegrationConnection.findFirstOrThrow({ where: { ownerId: o.id, provider: "CLICKSIGN_SANDBOX" } });
    const ap = await prisma.contractApproval.findFirstOrThrow({ where: { caseId: g.caseId, state: "ACTIVE" } });
    const auth = await prisma.contractSendAuthorization.create({ data: { ownerId: o.id, caseId: g.caseId, versionId: g.versionId, approvalId: ap.id, pdfSha256: g.pdfSha, planHash: planHash(plan, g.versionId, g.pdfSha), plan: plan as any, environment: "sandbox", authorizedById: o.id, authorizedByLabel: o.email } });
    const env = await prisma.contractSignatureEnvelope.create({ data: { ownerId: o.id, caseId: g.caseId, versionId: g.versionId, authorizationId: auth.id, connectionId: conn.id, environment: "sandbox", marker: `B2C-${auth.id.slice(-10).toUpperCase()}`, deadlineAt: new Date(plan.deadlineAt), partialPolicy: "canceled" } });
    await prisma.contractSignatureSigner.createMany({ data: plan.signers.map((s) => ({ ownerId: o.id, envelopeId: env.id, partyRole: s.partyRole, qualification: s.qualification, auth: s.auth, name: s.name, email: s.email, groupOrder: s.group, required: true })) });
    await prisma.contractCase.update({ where: { id: g.caseId }, data: { signatureState: "QUEUED" } });
    await enqueueTasks(prisma, [{ ownerId: o.id, channel: "OPERATION", kind: "clicksign_create_envelope", caseId: g.caseId, versionId: g.versionId, businessKey: csKey.create(env.id) }]);
    return { authorizationId: auth.id, approvalId: ap.id, envelopeId: env.id };
  });
  return { ...g, plan, ...ids };
}

const avancar = (o: TestOwner, envelopeId: string) => asOwner(o, () => advanceEnvelope(envelopeId, { userId: o.id, email: o.email }));
/** Signatários em ordem ESTÁVEL: [contratante, B2C] (createMany grava os dois no mesmo instante). */
const envelope = async (id: string) => {
  const e = await runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id }, include: { signers: true, authorization: true } }));
  return { ...e, signers: [...e.signers].sort((a, b) => (a.email === EMAIL_B2C ? 1 : 0) - (b.email === EMAIL_B2C ? 1 : 0)) };
};
const tarefaDoSegundo = async (envelopeId: string) => {
  const e = await envelope(envelopeId);
  return runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: csKey.signer(envelopeId, e.signers[1].id) } }));
};
const correcoes = (envelopeId: string) => runWithoutScope(async () => prisma.contractSignerCorrection.findMany({ where: { envelopeId } }));
const posts = (re: RegExp) => fake.chamadas.filter((c) => c.method === "POST" && re.test(c.path)).length;

/** O incidente: envelope, PDF, 1º signatário e seus 2 requisitos; 2º signatário parado (DATA). */
async function incidente(o: TestOwner = A, opts: { codigoDoProvedor?: boolean } = {}) {
  const x = await autorizacaoLegada(o);
  await avancar(o, x.envelopeId); // envelope → PDF → 1º signatário → 2º PARA
  await avancar(o, x.envelopeId); // requisitos do 1º concluem DEPOIS da falha do 2º (como na homologação)
  if (opts.codigoDoProvedor) {
    // Estado gravado pelo código publicado (que chamou a Clicksign e recebeu o 422).
    const t = await tarefaDoSegundo(x.envelopeId);
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { failureCode: "CLICKSIGN_VALIDATION:name não está em um formato válido" } }));
  }
  const e = await envelope(x.envelopeId);
  return { ...x, e };
}
const entrada = (x: { envelopeId: string; e: Awaited<ReturnType<typeof envelope>> }, over: Partial<Parameters<typeof authorizeSignerCorrection>[1]> = {}) => ({
  envelopeId: x.envelopeId, signerId: x.e.signers[1].id, expectedBeforeName: NOME_RECUSADO, expectedPlanHash: x.e.authorization.planHash, newName: NOME_CORRIGIDO, consent: true, ...over,
});
const corrigir = (x: Parameters<typeof entrada>[0] & { caseId: string }, over: Parameters<typeof entrada>[1] = {}, o: TestOwner = A, ator: any = enviador(A)) =>
  asOwner(o, () => authorizeSignerCorrection(x.caseId, entrada(x, over), ator));

beforeAll(async () => {
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  delete process.env.CLICKSIGN_INITIAL_INVITE; // modo inicial NÃO verificado (o da homologação)
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  B = await createOwner();
  modelo = await criarModelo(A);
  for (const o of [A, B]) {
    await ligarAutomacao(o, true);
    const c = await asOwner(o, () => saveConnection({ environment: "sandbox", token: "tok_sandbox_valido_1234567890", webhookSecret: "segredo-hmac-webhook-teste-123456", accountKey: "conta-sandbox-teste" }, { ...pessoa(o), ownerId: o.id }));
    if (!c.ok) throw new Error(c.error);
    expect(await asOwner(o, () => saveSignatureSettings(SIG, { ...pessoa(o), ownerId: o.id }))).toEqual({ ok: true });
  }
}, 120_000);
beforeEach(() => fake.limparFalhas());
afterEach(async () => {
  await ligarAutomacao(A, true);
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: { in: [A.id, B.id] }, state: { in: ["PENDING", "RETRY_SCHEDULED"] } }, data: { state: "CANCELED" } }));
});
afterAll(async () => {
  await runWithoutScope(async () => {
    for (const o of [A, B]) {
      const ws = await prisma.workspace.findUnique({ where: { ownerId: o.id } });
      if (ws) {
        await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
        await prisma.workspace.delete({ where: { id: ws.id } });
      }
    }
  });
  setClicksignHttpForTests(null);
  delete process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
  delete process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS;
  await destroyOwner(A);
  await destroyOwner(B);
  await limparArquivos();
}, 120_000);

describe("validação ANTES de qualquer escrita", () => {
  it("autorização com o nome do incidente: 422 por signatário, nada gravado e nenhuma chamada à Clicksign", async () => {
    const g = await aprovada();
    const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
    const plan = { ...p, signers: [{ ...p.signers[0], name: "Representante Fictício de Homologação", email: "cliente.sintetico@teste.b2c.local" }, { ...p.signers[1], name: NOME_RECUSADO }] };
    const chamadas = fake.chamadas.length;
    const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan }, enviador(A)));
    expect(r).toMatchObject({ ok: false, status: 422 });
    expect((r as any).signerErrors).toEqual([{ index: 1, partyRole: "CONTRATADA", email: plan.signers[1].email, problems: [expect.stringMatching(/números/)] }]);
    expect(await runWithoutScope(async () => ({
      a: await prisma.contractSendAuthorization.count({ where: { caseId: g.caseId } }),
      e: await prisma.contractSignatureEnvelope.count({ where: { caseId: g.caseId } }),
      t: await prisma.contractAutomationTask.count({ where: { caseId: g.caseId, kind: { startsWith: "clicksign_" } } }),
    }))).toEqual({ a: 0, e: 0, t: 0 });
    expect(fake.chamadas.length).toBe(chamadas);
    // Nome de uma palavra também.
    expect(await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: { ...plan, signers: [plan.signers[0], { ...plan.signers[1], name: "Representante" }] } }, enviador(A)))).toMatchObject({ ok: false, status: 422 });
  }, 120_000);

  it("configuração: nome inválido recusado ao salvar; configuração LEGADA inválida fica pendente, bloqueia envio e não é reescrita", async () => {
    expect(await asOwner(A, () => saveSignatureSettings({ ...SIG, providerSignerName: NOME_RECUSADO }, { ...pessoa(A), ownerId: A.id }))).toMatchObject({ ok: false, field: "providerSignerName" });
    expect((await runWithoutScope(async () => prisma.contractSignatureSettings.findUniqueOrThrow({ where: { ownerId: A.id } }))).providerSignerName).toBe(SIG.providerSignerName);
    try {
      // Gravada antes da validação existir (como na homologação).
      await runWithoutScope(async () => prisma.contractSignatureSettings.update({ where: { ownerId: A.id }, data: { providerSignerName: NOME_RECUSADO } }));
      const g = await aprovada();
      const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
      expect(p.signers[1].name).toBe(NOME_RECUSADO); // mostrado como está, não "consertado"
      const plan = { ...p, signers: [{ ...p.signers[0], name: "Cliente Sintético", email: "cliente.sintetico@teste.b2c.local" }, p.signers[1]] };
      expect(await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan }, enviador(A)))).toMatchObject({ ok: false, status: 422 });
      expect((await runWithoutScope(async () => prisma.contractSignatureSettings.findUniqueOrThrow({ where: { ownerId: A.id } }))).providerSignerName).toBe(NOME_RECUSADO);
    } finally {
      expect(await asOwner(A, () => saveSignatureSettings(SIG, { ...pessoa(A), ownerId: A.id }))).toEqual({ ok: true });
    }
  }, 120_000);
});

describe("incidente: 2º cadastro parado por dados", () => {
  it("1 envelope, 1 PDF, 1º signatário com 2 requisitos; 2º parado (DATA) sem POST; requisitos que concluem depois NÃO apagam o bloqueio", async () => {
    const x = await incidente();
    expect(x.e.externalEnvelopeId).toBeTruthy();
    expect(x.e.externalDocumentId).toBeTruthy();
    expect(x.e.signers[0]).toMatchObject({ externalSignerId: expect.any(String), qualificationRequirementId: expect.any(String), authRequirementId: expect.any(String) });
    expect(x.e.signers[1].externalSignerId).toBeNull();
    const t = await tarefaDoSegundo(x.envelopeId);
    expect(t).toMatchObject({ state: "NEEDS_ATTENTION", failureClass: "DATA" });
    expect(t.failureCode).toMatch(/^SIGNER_NAME_INVALID:/);
    // Nome inválido já é parado aqui: nenhum POST do 2º cadastro (nada de repetir o mesmo 422).
    expect(fake.chamadas.filter((c) => c.method === "POST" && c.path === `/api/v3/envelopes/${x.e.externalEnvelopeId}/signers` && c.body?.data?.attributes?.email === EMAIL_B2C)).toHaveLength(0);
    // Estado agregado: continua pedindo atenção, com o motivo.
    expect(x.e.state).toBe("NEEDS_ATTENTION");
    expect(x.e.attentionReason).toMatch(/cadastrar signatário/);
    expect(x.e.activatedAt).toBeNull();
    const prev = (await asOwner(A, () => signerCorrectionPreview(x.envelopeId)))!;
    expect(prev.blocked).toEqual([expect.objectContaining({ email: EMAIL_B2C, name: NOME_RECUSADO, correctable: true, activeCorrection: null })]);
    expect(prev.preserved).toEqual([{ email: "cliente.sintetico@teste.b2c.local", externalSignerId: x.e.signers[0].externalSignerId, requirements: 2 }]);
  }, 120_000);
});

describe("correção: recusas (nada é gravado)", () => {
  async function nadaGravado(x: { envelopeId: string }) {
    expect(await correcoes(x.envelopeId)).toEqual([]);
    expect((await tarefaDoSegundo(x.envelopeId)).state).toBe("NEEDS_ATTENTION");
  }

  it("sem consentimento, sem permissão, pela API/n8n, de outro dono, nome inválido ou visão desatualizada", async () => {
    const x = await incidente();
    expect(await corrigir(x, { consent: false })).toMatchObject({ ok: false, code: "CONSENT_REQUIRED" });
    expect(await corrigir(x, {}, A, { ...pessoa(A), canSend: false })).toMatchObject({ ok: false, status: 403 });
    expect(await corrigir(x, {}, A, { ...pessoa(A), origin: "API", canSend: true })).toMatchObject({ ok: false, status: 403 });
    expect(await corrigir(x, {}, A, { id: null, label: "n8n", origin: "JOB", canSend: true })).toMatchObject({ ok: false, status: 403 });
    expect(await corrigir(x, {}, B, enviador(B))).toMatchObject({ ok: false, status: 404 });
    expect(await corrigir(x, { newName: "Representante da B2C" })).toMatchObject({ ok: false, code: "SIGNER_NAME_INVALID" });
    expect(await corrigir(x, { newName: "Representante" })).toMatchObject({ ok: false, code: "SIGNER_NAME_INVALID" });
    expect(await corrigir(x, { expectedBeforeName: "Outro Nome" })).toMatchObject({ ok: false, code: "STALE_VIEW" });
    expect(await corrigir(x, { expectedPlanHash: "0".repeat(64) })).toMatchObject({ ok: false, code: "STALE_VIEW" });
    await nadaGravado(x);
  }, 120_000);

  it("aprovação revogada, versão substituída e C47 desligada: recusado", async () => {
    const a = await incidente();
    await runWithoutScope(() => prisma.$transaction((tx) => revokeApprovals(tx as any, a.caseId, "MANUAL", "teste")));
    expect(await corrigir(a)).toMatchObject({ ok: false, code: "AUTHORIZATION_NOT_ACTIVE" }); // a revogação derruba a autorização junto
    const b = await incidente();
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: b.versionId }, data: { status: "SUPERSEDED", supersededAt: new Date() } }));
    expect(await corrigir(b)).toMatchObject({ ok: false, code: "VERSION_SUPERSEDED" });
    const c = await incidente();
    await ligarAutomacao(A, false);
    expect(await corrigir(c)).toMatchObject({ ok: false, status: 423 });
    await ligarAutomacao(A, true);
    for (const x of [a, b, c]) expect(await correcoes(x.envelopeId)).toEqual([]);
  }, 300_000);

  it("envelope ativo (local ou na Clicksign), cadastro já existente ou conferência inconclusiva: recusado", async () => {
    const x = await incidente();
    const ext = x.e.externalEnvelopeId!;
    fake.envelopes.get(ext)!.attributes.status = "running";
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "PROVIDER_ENVELOPE_NOT_DRAFT" });
    fake.envelopes.get(ext)!.attributes.status = "draft";
    fake.envelopes.get(ext)!.signers.push({ id: "ja-existe", attributes: { name: "Alguém Cadastrado", email: EMAIL_B2C } });
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "PROVIDER_SIGNER_EXISTS" });
    fake.envelopes.get(ext)!.signers.push({ id: "ja-existe-2", attributes: { name: "Outro Cadastro", email: EMAIL_B2C } });
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "PROVIDER_SIGNER_DUPLICATED" });
    fake.envelopes.get(ext)!.signers = fake.envelopes.get(ext)!.signers.filter((s: any) => s.attributes.email !== EMAIL_B2C);
    fake.falhar("list_signers", { status: 503 });
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "PROVIDER_CHECK_INCONCLUSIVE" });
    await runWithoutScope(async () => prisma.contractSignatureEnvelope.update({ where: { id: x.envelopeId }, data: { activatedAt: new Date() } }));
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "ENVELOPE_NOT_DRAFT" });
    await nadaGravado(x);
  }, 120_000);
});

describe("correção: consentimento", () => {
  it("preserva plano original, aprovação, signatário gravado; audita; só a tarefa bloqueada volta à fila", async () => {
    const x = await incidente(A, { codigoDoProvedor: true }); // falha gravada como na homologação
    const antes = await envelope(x.envelopeId);
    const tarefas0 = await runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { businessKey: { contains: x.envelopeId } }, orderBy: { id: "asc" } }));
    const r = await corrigir(x);
    expect(r).toMatchObject({ ok: true });
    const depois = await envelope(x.envelopeId);
    expect(depois.authorization).toMatchObject({ id: antes.authorization.id, state: "ACTIVE", planHash: antes.authorization.planHash });
    expect(depois.authorization.plan).toEqual(antes.authorization.plan); // consentimento original intacto
    expect(depois.signers[1].name).toBe(NOME_RECUSADO); // linha do signatário imutável (histórico)
    expect(await runWithoutScope(async () => prisma.contractApproval.findUniqueOrThrow({ where: { id: x.approvalId } }))).toMatchObject({ state: "ACTIVE" });
    const [c] = await correcoes(x.envelopeId);
    expect(c).toMatchObject({ state: "ACTIVE", field: "name", beforeValue: NOME_RECUSADO, afterValue: NOME_CORRIGIDO, authorizationId: x.authorizationId, approvalId: x.approvalId, consentedById: A.id, appliedAt: null, externalEnvelopeId: antes.externalEnvelopeId, externalDocumentId: antes.externalDocumentId });
    expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { entity: "ContractSignerCorrection", entityId: c.id } }))).toBe(1);
    const tarefas1 = await runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { businessKey: { contains: x.envelopeId } }, orderBy: { id: "asc" } }));
    const mudaram = tarefas1.filter((t) => tarefas0.find((u) => u.id === t.id)!.state !== t.state);
    expect(mudaram.map((t) => [t.kind, t.state])).toEqual([["clicksign_add_signer", "PENDING"]]);
    // O conteúdo da correção é imutável no banco.
    await expect(runWithoutScope(async () => prisma.contractSignerCorrection.update({ where: { id: c.id }, data: { afterValue: "Outro Nome Qualquer" } }))).rejects.toThrow();
  }, 120_000);

  it("dois cliques simultâneos: uma correção; a outra recusada", async () => {
    const x = await incidente();
    const rs = await Promise.all([corrigir(x), corrigir(x)]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.find((r) => !r.ok)).toMatchObject({ ok: false, status: 409 });
    expect(await correcoes(x.envelopeId)).toHaveLength(1);
  }, 120_000);

  it("revogação COMMITADA por quem segurava a trava enquanto a correção esperava: relê e recusa", async () => {
    const x = await incidente();
    let soltar!: () => void;
    const solto = new Promise<void>((ok) => (soltar = ok));
    let travou!: () => void;
    const travado = new Promise<void>((ok) => (travou = ok));
    const revogacao = runWithoutScope(() =>
      prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${x.caseId} FOR UPDATE`;
        travou();
        await solto;
        await revokeApprovals(tx as any, x.caseId, "MANUAL", "teste de concorrência");
      }, { timeout: 60_000 })
    );
    await travado;
    const pedido = corrigir(x);
    let esperando = false;
    try {
      for (let i = 0; i < 2000 && !esperando; i++) {
        const [{ n }] = await runWithoutScope(async () => prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
        esperando = n > 0n;
        if (!esperando) await new Promise((ok) => setImmediate(ok));
      }
    } finally {
      soltar(); // sempre solta a trava (senão a suíte inteira fica presa)
    }
    await revogacao;
    expect(esperando).toBe(true);
    expect(await pedido).toMatchObject({ ok: false, code: "APPROVAL_REVOKED" });
    expect(await correcoes(x.envelopeId)).toEqual([]);
  }, 120_000);
});

describe("retomada no MESMO envelope", () => {
  it("reutiliza envelope, documento, 1º signatário e requisitos: 1 envelope, 1 documento, 2 signatários, 4 requisitos; sem POST /envelopes; convite UNVERIFIED sem notificação separada", async () => {
    const x = await incidente(A, { codigoDoProvedor: true });
    const ext = x.e.externalEnvelopeId!;
    const [envAntes, notifAntes] = [posts(/^\/api\/v3\/envelopes$/), posts(/\/notifications$/)];
    expect((await corrigir(x)).ok).toBe(true);
    await avancar(A, x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(posts(/^\/api\/v3\/envelopes$/)).toBe(envAntes); // nenhum envelope novo
    const p = fake.envelopes.get(ext)!;
    expect(p.documents).toHaveLength(1);
    expect(p.signers).toHaveLength(2);
    expect(p.requirements).toHaveLength(4);
    expect(p.signers.find((s: any) => s.attributes.email === EMAIL_B2C).attributes.name).toBe(NOME_CORRIGIDO);
    expect(e).toMatchObject({ externalEnvelopeId: ext, externalDocumentId: x.e.externalDocumentId, state: "SENT" });
    expect(e.signers[0]).toMatchObject({ externalSignerId: x.e.signers[0].externalSignerId, qualificationRequirementId: x.e.signers[0].qualificationRequirementId, authRequirementId: x.e.signers[0].authRequirementId });
    expect(e.signers[1].externalSignerId).toBeTruthy();
    expect((await correcoes(x.envelopeId))[0]).toMatchObject({ appliedExternalSignerId: e.signers[1].externalSignerId, appliedAt: expect.any(Date) });
    // Modo inicial NÃO verificado: nenhuma notificação separada; lembretes null preservados no envelope criado antes.
    expect(posts(/\/notifications$/)).toBe(notifAntes);
    expect(p.attributes.remind_interval).toBeNull();
    // Avançar de novo não repete nada.
    const total = fake.chamadas.filter((c) => c.method !== "GET").length;
    await avancar(A, x.envelopeId);
    expect(fake.chamadas.filter((c) => c.method !== "GET").length).toBe(total);
  }, 120_000);

  it("queda DEPOIS de criar o 2º signatário e antes de gravar o ID: consulta e reutiliza, sem novo cadastro", async () => {
    const x = await incidente();
    expect((await corrigir(x)).ok).toBe(true);
    fake.falhar("add_signer", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    const t = await tarefaDoSegundo(x.envelopeId);
    expect(t.state).toBe("RETRY_SCHEDULED"); // efeito incerto: confere antes de criar
    expect((await envelope(x.envelopeId)).signers[1].externalSignerId).toBeNull();
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { id: t.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
    await avancar(A, x.envelopeId);
    const p = fake.envelopes.get(x.e.externalEnvelopeId!)!;
    expect(p.signers.filter((s: any) => s.attributes.email === EMAIL_B2C)).toHaveLength(1);
    // Só neste envelope (o registro de chamadas do simulador é da suíte inteira).
    expect(fake.chamadas.filter((c) => c.method === "POST" && c.path === `/api/v3/envelopes/${x.e.externalEnvelopeId}/signers` && c.body?.data?.attributes?.email === EMAIL_B2C)).toHaveLength(1);
    expect((await envelope(x.envelopeId)).signers[1].externalSignerId).toBe(p.signers.find((s: any) => s.attributes.email === EMAIL_B2C).id);
  }, 120_000);

  it("ativação incerta: confere o status, não ativa de novo às cegas e não manda convite separado", async () => {
    const x = await incidente();
    expect((await corrigir(x)).ok).toBe(true);
    fake.falhar("patch_envelope", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    const ativar = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: csKey.activate(x.envelopeId) } }));
    expect(ativar.state).toBe("RETRY_SCHEDULED");
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: ativar.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
    const patches = fake.chamadas.filter((c) => c.method === "PATCH").length;
    await avancar(A, x.envelopeId);
    expect(fake.chamadas.filter((c) => c.method === "PATCH").length).toBe(patches); // já "running": sem novo PATCH
    expect((await envelope(x.envelopeId)).state).toBe("SENT");
    expect(posts(/\/notifications$/)).toBe(0);
  }, 120_000);

  it("correção adulterada (fora do vínculo) não é usada: falha de dados, nada enviado", async () => {
    const x = await incidente();
    expect((await corrigir(x)).ok).toBe(true);
    const [c] = await correcoes(x.envelopeId);
    // Simula vínculo quebrado: autorização original revogada depois do consentimento.
    await runWithoutScope(async () => prisma.contractSendAuthorization.update({ where: { id: x.authorizationId }, data: { state: "REVOKED", revokedAt: new Date(), revokedReason: "teste" } }));
    const antes = fake.chamadas.filter((k) => k.method === "POST" && k.path.endsWith("/signers")).length;
    await avancar(A, x.envelopeId);
    expect(fake.chamadas.filter((k) => k.method === "POST" && k.path.endsWith("/signers")).length).toBe(antes);
    expect((await correcoes(x.envelopeId))[0]).toMatchObject({ id: c.id, appliedAt: null });
  }, 120_000);

  it("conferência da correção no passo: qualquer item fora do vínculo (envelope, documento, plano, aprovação, nome anterior, hash) → inválida", async () => {
    const x = await incidente();
    expect((await corrigir(x)).ok).toBe(true);
    const e = await envelope(x.envelopeId);
    const s = e.signers[1];
    const ref = { id: e.id, ownerId: e.ownerId, caseId: e.caseId, authorizationId: e.authorizationId, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, authorization: { approvalId: e.authorization.approvalId, planHash: e.authorization.planHash } };
    const conferir = (r: typeof ref, sg: typeof s = s) => runWithoutScope(() => correcaoDoSignatario(prisma as any, r, sg));
    expect(await conferir(ref)).toMatchObject({ ok: true, correction: { afterValue: NOME_CORRIGIDO } });
    for (const alterado of [
      { ...ref, externalDocumentId: "outro-documento" },
      { ...ref, externalEnvelopeId: "outro-envelope" },
      { ...ref, authorization: { ...ref.authorization, planHash: "0".repeat(64) } },
      { ...ref, authorization: { ...ref.authorization, approvalId: "outra-aprovacao" } },
      { ...ref, authorizationId: "outra-autorizacao" },
    ]) expect(await conferir(alterado)).toEqual({ ok: false, code: "SIGNER_CORRECTION_INVALID" });
    expect(await conferir(ref, { ...s, name: "Nome Diferente Gravado" })).toEqual({ ok: false, code: "SIGNER_CORRECTION_INVALID" });
    expect(await conferir(ref, { ...s, partyRole: "TESTEMUNHA" })).toEqual({ ok: false, code: "SIGNER_CORRECTION_INVALID" }); // muda o conteúdo → hash não confere
  }, 120_000);
});

/**
 * Revisão de 22/10/2026 — listagem de signatários INCONCLUSIVA não prova ausência.
 * Antes: `data` ausente/nulo/objeto (ou 200 com JSON ilegível) virava lista vazia e o passo fazia um
 * novo POST — duplicando o cadastro se uma tentativa anterior o criou e perdeu a resposta.
 */
describe("listagem inconclusiva: nem correção, nem POST", () => {
  const INCONCLUSIVAS: [string, string][] = [
    ["200 com JSON ilegível", "<html>gateway</html>"],
    ["{}", "{}"],
    ["data: null", '{"data":null}'],
    ["data objeto", '{"data":{"id":"x","type":"signers","attributes":{"email":"x@y.com","name":"A B"}}}'],
    ["entrada sem id", JSON.stringify({ data: [{ type: "signers", attributes: { email: EMAIL_B2C, name: NOME_CORRIGIDO } }] })],
    ["entrada sem e-mail", JSON.stringify({ data: [{ id: "s-sem-email", type: "signers", attributes: { name: NOME_CORRIGIDO } }] })],
    ["total declarado maior que o lido", JSON.stringify({ data: [], meta: { record_count: 1 } })],
  ];
  /** Só agenda (teste): libera a tarefa para a próxima rodada e zera as tentativas consumidas pelos ensaios. */
  const liberar = (taskId: string) => runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: taskId }, data: { availableAt: new Date(Date.now() - 1000), attempt: 0 } }));
  const postsDoSegundo = (ext: string) => fake.chamadas.filter((c) => c.method === "POST" && c.path === `/api/v3/envelopes/${ext}/signers` && c.body?.data?.attributes?.email === EMAIL_B2C).length;

  it("autorizar a correção: cada resposta inconclusiva → recusa específica e NADA gravado (correção, tarefa, envelope)", async () => {
    const x = await incidente(A, { codigoDoProvedor: true });
    const ext = x.e.externalEnvelopeId!;
    const antes = await envelope(x.envelopeId);
    const t0 = await tarefaDoSegundo(x.envelopeId);
    const auditoria0 = await runWithoutScope(async () => prisma.auditLog.count({ where: { entity: "ContractSignerCorrection" } }));
    for (const [nome, corpo] of INCONCLUSIVAS) {
      fake.falhar("list_signers", { corpo });
      const r = await corrigir(x);
      expect(r, nome).toMatchObject({ ok: false, status: 503, code: "PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE" });
      expect((r as any).error, nome).toMatch(/Nada foi gravado/);
    }
    // Paginada e incompleta (a próxima página "some"): o 2º signatário de outro e-mail na Clicksign fica de fora.
    fake.envelopes.get(ext)!.signers.push({ id: "terceiro-ficticio", attributes: { name: "Terceiro Fictício Teste", email: "terceiro@teste.b2c.local" } });
    fake.paginarSignatarios(1, { semNext: true });
    expect(await corrigir(x)).toMatchObject({ ok: false, code: "PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE" });
    expect(await correcoes(x.envelopeId)).toEqual([]);
    const t1 = await tarefaDoSegundo(x.envelopeId);
    expect({ state: t1.state, failureCode: t1.failureCode, attempt: t1.attempt }).toEqual({ state: t0.state, failureCode: t0.failureCode, attempt: t0.attempt });
    const depois = await envelope(x.envelopeId);
    expect({ state: depois.state, step: depois.step, attentionReason: depois.attentionReason }).toEqual({ state: antes.state, step: antes.step, attentionReason: antes.attentionReason });
    expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { entity: "ContractSignerCorrection" } }))).toBe(auditoria0);
    expect(postsDoSegundo(ext)).toBe(0);
    // Paginada e COMPLETA (segue o links.next): prova a ausência e a correção é aceita.
    fake.paginarSignatarios(1);
    expect(await corrigir(x)).toMatchObject({ ok: true });
  }, 300_000);

  it("retomada de correção JÁ autorizada: resposta inconclusiva não faz POST nem conclui; lista válida e completa vazia → UM único POST", async () => {
    const x = await incidente();
    const ext = x.e.externalEnvelopeId!;
    expect((await corrigir(x)).ok).toBe(true);
    const t = await tarefaDoSegundo(x.envelopeId);
    for (const [nome, corpo] of [...INCONCLUSIVAS, ["paginada sem a próxima página", null] as const]) {
      if (corpo === null) {
        fake.envelopes.get(ext)!.signers.push({ id: `terceiro-${randomUUID()}`, attributes: { name: "Terceiro Fictício Teste", email: "terceiro@teste.b2c.local" } });
        fake.paginarSignatarios(1, { semNext: true });
      } else fake.falhar("list_signers", { corpo });
      await liberar(t.id);
      await avancar(A, x.envelopeId);
      const tt = await tarefaDoSegundo(x.envelopeId);
      expect({ state: tt.state, code: tt.failureCode?.split(":")[0], cls: tt.failureClass }, nome).toEqual({ state: "RETRY_SCHEDULED", code: "SIGNER_LOOKUP_INCONCLUSIVE", cls: "TRANSIENT" });
      expect(postsDoSegundo(ext), nome).toBe(0);
      expect((await envelope(x.envelopeId)).signers[1].externalSignerId, nome).toBeNull();
      expect((await correcoes(x.envelopeId))[0], nome).toMatchObject({ state: "ACTIVE", appliedAt: null, appliedExternalSignerId: null });
      fake.limparFalhas();
    }
    // Esgotadas as tentativas com a lista inconclusiva: fica pedindo atenção (não "concluída"), e a tela explica.
    fake.falhar("list_signers", { corpo: "{}" }, 10);
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { availableAt: new Date(Date.now() - 1000), attempt: t.maxAttempts - 1 } }));
    await avancar(A, x.envelopeId);
    expect(await tarefaDoSegundo(x.envelopeId)).toMatchObject({ state: "NEEDS_ATTENTION", failureClass: "TRANSIENT", failureCode: expect.stringMatching(/^SIGNER_LOOKUP_INCONCLUSIVE:DATA_MISSING/) });
    expect(postsDoSegundo(ext)).toBe(0);
    fake.limparFalhas();
    // Lista válida e completa (paginada) sem o e-mail → o único POST necessário, com o nome corrigido.
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { state: "PENDING", availableAt: new Date(Date.now() - 1000), attempt: 0 } }));
    fake.paginarSignatarios(1);
    await avancar(A, x.envelopeId);
    expect(postsDoSegundo(ext)).toBe(1);
    const p = fake.envelopes.get(ext)!;
    expect(p.signers.filter((s: any) => s.attributes.email === EMAIL_B2C)).toEqual([expect.objectContaining({ attributes: expect.objectContaining({ name: NOME_CORRIGIDO }) })]);
    const e = await envelope(x.envelopeId);
    expect((await correcoes(x.envelopeId))[0]).toMatchObject({ appliedExternalSignerId: e.signers[1].externalSignerId, appliedAt: expect.any(Date) });
  }, 300_000);

  it("tentativa anterior CRIOU o 2º signatário e perdeu a resposta: consulta inconclusiva não cria outro; consulta válida depois reutiliza o MESMO ID", async () => {
    const x = await incidente();
    const ext = x.e.externalEnvelopeId!;
    expect((await corrigir(x)).ok).toBe(true);
    fake.falhar("add_signer", { timeoutAfter: true }); // cria na Clicksign e "perde" a resposta
    await avancar(A, x.envelopeId);
    const t = await tarefaDoSegundo(x.envelopeId);
    expect(t.state).toBe("RETRY_SCHEDULED");
    const p = fake.envelopes.get(ext)!;
    const criado = p.signers.find((s: any) => s.attributes.email === EMAIL_B2C);
    expect(criado).toBeTruthy();
    expect(postsDoSegundo(ext)).toBe(1);
    // Exatamente o caminho da revisão: GET 200 com data nulo / objeto / ilegível → antes virava [] e um 2º POST.
    for (const corpo of ['{"data":null}', '{"data":{"id":"x"}}', "{}", "não é json"]) {
      fake.falhar("list_signers", { corpo });
      await liberar(t.id);
      await avancar(A, x.envelopeId);
      expect(postsDoSegundo(ext), corpo).toBe(1);
      expect(p.signers.filter((s: any) => s.attributes.email === EMAIL_B2C), corpo).toHaveLength(1);
      expect((await tarefaDoSegundo(x.envelopeId)).state, corpo).toBe("RETRY_SCHEDULED");
    }
    // Paginada SEM a 2ª página — justamente onde está o cadastro criado: inconclusiva, nada de POST.
    fake.paginarSignatarios(1, { semNext: true });
    await liberar(t.id);
    await avancar(A, x.envelopeId);
    expect(postsDoSegundo(ext)).toBe(1);
    expect((await tarefaDoSegundo(x.envelopeId)).failureCode).toMatch(/^SIGNER_LOOKUP_INCONCLUSIVE:INCOMPLETE_LISTING/);
    // Consulta válida e completa (segue a paginação): acha e reutiliza o MESMO cadastro.
    fake.limparFalhas();
    fake.paginarSignatarios(1);
    await liberar(t.id);
    await avancar(A, x.envelopeId);
    expect(postsDoSegundo(ext)).toBe(1);
    expect(p.signers.filter((s: any) => s.attributes.email === EMAIL_B2C)).toHaveLength(1);
    expect((await envelope(x.envelopeId)).signers[1].externalSignerId).toBe(criado.id);
    expect((await correcoes(x.envelopeId))[0]).toMatchObject({ appliedExternalSignerId: criado.id });
    expect((await tarefaDoSegundo(x.envelopeId)).state).toBe("COMPLETED");
    expect(p.requirements).toHaveLength(4);
  }, 300_000);

  it("lista válida com o mesmo e-mail e nome incompatível, ou com vários cadastros do e-mail: continua recusado (DADOS), sem POST", async () => {
    for (const [extra, codigo] of [
      [[{ id: "outro-nome", attributes: { name: "Outro Nome Cadastrado", email: EMAIL_B2C } }], "SIGNER_EXISTS_WITH_OTHER_NAME"],
      [[{ id: "dup-1", attributes: { name: NOME_CORRIGIDO, email: EMAIL_B2C } }, { id: "dup-2", attributes: { name: NOME_CORRIGIDO, email: EMAIL_B2C } }], "SIGNER_DUPLICATED_IN_PROVIDER"],
    ] as const) {
      const x = await incidente();
      const ext = x.e.externalEnvelopeId!;
      expect((await corrigir(x)).ok).toBe(true);
      fake.envelopes.get(ext)!.signers.push(...extra.map((s) => ({ ...s, attributes: { ...s.attributes } })));
      await avancar(A, x.envelopeId);
      expect(await tarefaDoSegundo(x.envelopeId), codigo).toMatchObject({ state: "NEEDS_ATTENTION", failureClass: "DATA", failureCode: codigo });
      expect(postsDoSegundo(ext), codigo).toBe(0);
      expect((await envelope(x.envelopeId)).signers[1].externalSignerId, codigo).toBeNull();
    }
  }, 300_000);
});

describe("tela depois de aplicar a correção (dados reais do servidor)", () => {
  // 04/11/2026 — tela de resultado do envio sobre o MESMO envelope, no fluxo real (fake Clicksign, gatilhos do banco).
  it("resultado do envio: parado por nome → falha com destinatário a corrigir; depois da correção aplicada, o nome vigente; sem sucesso no convite não verificado", async () => {
    const { loadSendResult } = await import("@/lib/clicksign/send-result");
    const x = await incidente(A, { codigoDoProvedor: true });
    const ler = () => asOwner(A, () => loadSendResult(x.caseId, x.envelopeId, { canViewPdf: true, canSend: true }));
    const antes = (await ler())!;
    expect(antes.kind).toBe("FAILED");
    expect(antes.failure?.reason).toBe("O nome de um signatário não segue as regras da Clicksign.");
    expect(antes.recipients.find((d) => d.email === EMAIL_B2C)).toMatchObject({ name: NOME_RECUSADO, status: { label: "Requer correção" } });
    expect(JSON.stringify(antes)).not.toContain("não está em um formato válido"); // detalhe cru do provedor
    expect((await corrigir(x)).ok).toBe(true);
    await avancar(A, x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT");
    expect(e.signers[1].name).toBe(NOME_RECUSADO); // linha imutável; a tela mostra a correção aplicada
    const depois = (await ler())!;
    expect(depois.recipients.find((d) => d.email === EMAIL_B2C)?.name).toBe(NOME_CORRIGIDO);
    // Convite inicial não verificado neste modo: ativado sem convite comprovado não é "enviado com sucesso".
    expect(depois.kind).not.toBe("SENT");
    expect(depois.title).not.toMatch(/sucesso/i);
    expect(depois.when?.label).not.toBe("Enviado em");
  }, 120_000);

  it("o 2º signatário sai de `blocked`; a prévia traz a correção aplicada, e a tabela mostra o nome APLICADO e o original", async () => {
    const x = await incidente(A, { codigoDoProvedor: true });
    expect((await corrigir(x)).ok).toBe(true);
    await avancar(A, x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT");
    const prev = (await asOwner(A, () => signerCorrectionPreview(x.envelopeId)))!;
    expect(prev.blocked).toEqual([]);
    expect(prev.corrections).toEqual([expect.objectContaining({ signerId: e.signers[1].id, before: NOME_RECUSADO, after: NOME_CORRIGIDO, state: "ACTIVE", consentedByLabel: A.email, appliedAt: expect.any(String), appliedExternalSignerId: e.signers[1].externalSignerId, revokedAt: null })]);
    // Renderiza o componente da tela com ESSES dados (sem servidor HTTP).
    const { SignerNameCell, SignerCorrectionHistory } = await import("@/app/contratos/dossies/[caseId]/signature-panel");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const { createElement } = await import("react");
    const s2 = { id: e.signers[1].id, name: e.signers[1].name, email: e.signers[1].email };
    const celula = renderToStaticMarkup(createElement(SignerNameCell, { s: s2, corrections: prev.corrections }));
    expect(e.signers[1].name).toBe(NOME_RECUSADO); // linha imutável: continua o nome do plano autorizado
    expect(celula).toContain(`<span class="font-medium">${NOME_CORRIGIDO}</span>`);
    expect(celula).toContain(`<span class="line-through">${NOME_RECUSADO}</span>`);
    expect(celula).toContain(`Correção consentida por ${A.email}`);
    expect(celula).toContain(`(cadastro ${e.signers[1].externalSignerId})`);
    const hist = renderToStaticMarkup(createElement(SignerCorrectionHistory, { e: { signers: e.signers.map((s) => ({ id: s.id, partyRole: s.partyRole, name: s.name, email: s.email, qualification: s.qualification, auth: s.auth, state: s.state, signedAt: null })), correction: prev as any } }));
    expect(hist).toContain(`${EMAIL_B2C}: nome “${NOME_RECUSADO}” → “${NOME_CORRIGIDO}”`);
    expect(hist).toContain("aplicada em");
    // Plano/hash autorizados intactos.
    expect(e.authorization.planHash).toBe(x.e.authorization.planHash);
    expect((e.authorization.plan as any).signers[1].name).toBe(NOME_RECUSADO);
  }, 120_000);
});
