import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, createHmac, randomBytes, randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";

/**
 * EVENTO REAL SEM METADATA (01/11/2026): o `cancel` da produção chegou com `document.key` igual ao
 * externalDocumentId já gravado, mas SEM `metadata.b2c_envelope` (a documentação v3 mostra `metadata: {}`
 * no exemplo do campo document) — e foi ignorado como NOT_A_FINANCE_DOCUMENT. Vínculo esperado: só pelo
 * documento que o PRÓPRIO Finance gravou, no dono da conexão autenticada por HMAC, na mesma conexão e no
 * mesmo ambiente; metadata, se vier, tem de bater. Nunca adotar ID novo do evento.
 * Banco de testes local, dados sintéticos, Clicksign SIMULADO.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { authorizeSend, advanceEnvelope, saveConnection, saveSignatureSettings, suggestedPlan } from "@/lib/clicksign/send";
import { processEventNow, receiveClicksignWebhook } from "@/lib/clicksign/events";
import type { SendPlan } from "@/lib/clicksign/plan";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { putFile } from "@/lib/storage";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const TOKEN = "tok_sandbox_valido_1234567890";
const SEGREDO = "segredo-hmac-webhook-teste-123456";
const CONTA = "conta-sandbox-teste";
const EMAILS = ["cliente.sintetico@teste.b2c.local", "assinatura@teste.b2c.local"];

let A: TestOwner;
let B: TestOwner;
let modeloA: any;
let modeloB: any;
let fake: FakeClicksign;
let pubA = "";
let pubB = "";
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });

async function aprovada(o: TestOwner) {
  const r = await asOwner(o, () =>
    generateCaseDocument({ template: o === A ? modeloA : modeloB, name: "Contrato — Cliente Sintético Evento", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: o.id, email: o.email } })
  );
  if (!r.ok) throw new Error(r.error);
  const pdf = Buffer.from(`%PDF-1.4\n% sintetico ${r.versionId}\n`);
  const caminho = `contract-render/${o.id}/${r.versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: r.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(o, () => runDeterministicReview(r.versionId, pessoa(o)));
  const e0 = await asOwner(o, () => approvalEligibility(r.versionId));
  for (const f of e0!.findings.filter((x) => x.policy === "ACCEPT_WITH_JUSTIFICATION" && x.status === "OPEN")) {
    await asOwner(o, () => decideFinding(f.id, { status: "WAIVED", note: `Conferido: ${f.code} não impede este contrato.` }, pessoa(o)));
  }
  const e = (await asOwner(o, () => approvalEligibility(r.versionId)))!;
  const ok = await asOwner(o, () => approveVersion({ versionId: r.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, { ...pessoa(o), canApprove: true }));
  expect(ok).toMatchObject({ ok: true });
  return { caseId: r.caseId, versionId: r.versionId, pdfSha: sha(pdf) };
}
async function autorizado(o: TestOwner = A) {
  const g = await aprovada(o);
  const p: SendPlan = (await asOwner(o, () => suggestedPlan(g.versionId)))!;
  p.signers[0] = { ...p.signers[0], email: EMAILS[0], name: "Cliente Sintético" };
  const r = await asOwner(o, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, { ...pessoa(o), canSend: true }));
  if (!r.ok) throw new Error(r.error);
  return { ...g, envelopeId: r.envelopeId };
}
async function enviado(o: TestOwner = A) {
  const x = await autorizado(o);
  await asOwner(o, () => advanceEnvelope(x.envelopeId, { userId: o.id, email: o.email }));
  const e = await envelope(x.envelopeId);
  expect(e.state).toBe("SENT");
  expect(e.externalDocumentId).toBeTruthy();
  return { ...x, e };
}
const envelope = (id: string) => runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id }, include: { signers: true } }));
const caso = (id: string) => runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id } }));
const inboxDa = (taskId: string) => runWithoutScope(async () => prisma.contractIntegrationInbox.findFirstOrThrow({ where: { taskId } }));
const coletas = (envelopeId: string) => runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { kind: "clicksign_collect_artifacts", businessKey: { contains: envelopeId } } }));

/** Corpo no formato da documentação v3 (event + document), SEM metadata, salvo quando pedido. */
function corpo(name: string, documentKey: string | null, extra: { email?: string; metadata?: Record<string, unknown>; status?: string } = {}) {
  return JSON.stringify({
    event: { name, data: { ...(extra.email ? { signer: { email: extra.email } } : {}), account: { key: CONTA } }, occurred_at: new Date().toISOString(), nonce: randomUUID() },
    document: { key: documentKey, status: extra.status ?? "running", ...(extra.metadata ? { metadata: extra.metadata } : {}) },
  });
}
async function receber(pub: string, raw: string) {
  const r = await receiveClicksignWebhook({ publicId: pub, rawBody: raw, hmac: `sha256=${createHmac("sha256", SEGREDO).update(raw).digest("hex")}`, eventHeader: null });
  expect(r.status).toBe(200);
  return r;
}
async function webhook(pub: string, raw: string) {
  const r = await receber(pub, raw);
  if (r.process) await processEventNow(r.process.ownerId, r.process.taskId);
  return r;
}

async function ligarAutomacao() {
  for (const o of [A, B]) {
    await runWithoutScope(async () => {
      const ws = (await prisma.workspace.findUnique({ where: { ownerId: o.id } })) ?? (await prisma.workspace.create({ data: { name: `WS ${o.email}`, ownerId: o.id } }));
      await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled: true }, update: { enabled: true } });
    });
  }
}

beforeAll(async () => {
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  process.env.CLICKSIGN_INITIAL_INVITE = "notify";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  B = await createOwner();
  modeloA = await criarModelo(A);
  modeloB = await criarModelo(B);
  await ligarAutomacao();
  for (const o of [A, B]) {
    // Mesmo segredo e mesma conta nos dois donos: só a URL (conexão) separa — o pior caso para o vínculo.
    const c = await asOwner(o, () => saveConnection({ environment: "sandbox", token: TOKEN, webhookSecret: SEGREDO, accountKey: CONTA }, { ...pessoa(o), ownerId: o.id }));
    if (!c.ok) throw new Error(c.error);
    if (o === A) pubA = c.publicId!;
    else pubB = c.publicId!;
    await asOwner(o, () => saveSignatureSettings({ providerSignerName: "Signatário Agência Teste", providerSignerEmail: EMAILS[1], providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: 3 }, { ...pessoa(o), ownerId: o.id }));
  }
});
afterEach(async () => {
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
});

describe("evento sem metadata: vínculo pelo documento já gravado", () => {
  it("cancel real mínimo (documento conhecido, sem metadata) é aplicado uma vez; repetição idêntica é duplicata", async () => {
    const x = await enviado();
    const raw = corpo("cancel", x.e.externalDocumentId, { status: "canceled" });
    const r = await webhook(pubA, raw);
    const inbox = await inboxDa(r.process!.taskId);
    expect(inbox).toMatchObject({ state: "PROCESSED", errorCode: null });
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("CANCELED");
    expect(e.canceledAt).not.toBeNull();
    expect((await caso(x.caseId)).signatureState).toBe("CANCELED");
    const dup = await receber(pubA, raw);
    expect(dup.body).toMatchObject({ duplicate: true });
    expect(await runWithoutScope(async () => prisma.contractIntegrationInbox.count({ where: { ownerId: A.id, payload: { path: ["documentKey"], equals: x.e.externalDocumentId! } } }))).toBe(1);
    expect((await envelope(x.envelopeId)).canceledAt).toEqual(e.canceledAt);
  });

  it("assinaturas e fechamento sem metadata, em ordem invertida e processados ao mesmo tempo: conclui UMA vez", async () => {
    const x = await enviado();
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    const rs = [];
    for (const raw of [corpo("auto_close", x.e.externalDocumentId), ...EMAILS.map((email) => corpo("sign", x.e.externalDocumentId, { email }))]) rs.push(await receber(pubA, raw));
    await Promise.all(rs.map((r) => processEventNow(r.process!.ownerId, r.process!.taskId, { chain: false })));
    // O auto_close que chegou antes das assinaturas fica em atenção (fechado sem todas): é reprocessado depois.
    for (const r of rs) {
      const i = await inboxDa(r.process!.taskId);
      expect(i.errorCode ?? "").not.toMatch(/NOT_A_FINANCE_DOCUMENT|ENVELOPE_NOT_FOUND/);
    }
    const e = await envelope(x.envelopeId);
    expect(e.signers.filter((s) => s.required).every((s) => s.state === "SIGNED")).toBe(true);
    if (e.state !== "COMPLETED") await webhook(pubA, corpo("document_closed", x.e.externalDocumentId));
    expect((await envelope(x.envelopeId)).state).toBe("COMPLETED");
    expect(await coletas(x.envelopeId)).toBe(1);
    await webhook(pubA, corpo("close", x.e.externalDocumentId));
    expect(await coletas(x.envelopeId)).toBe(1);
  });

  it("documento desconhecido sem metadata: ignorado, nada muda", async () => {
    const x = await enviado();
    const r = await webhook(pubA, corpo("cancel", randomUUID()));
    expect(await inboxDa(r.process!.taskId)).toMatchObject({ state: "IGNORED", errorCode: "NOT_A_FINANCE_DOCUMENT" });
    expect((await envelope(x.envelopeId)).canceledAt).toBeNull();
  });

  it("documento de OUTRO dono (mesmo segredo e conta, URL de B): ignorado, envelope de A intacto", async () => {
    const x = await enviado(A);
    const r = await webhook(pubB, corpo("cancel", x.e.externalDocumentId));
    expect(r.process!.ownerId).toBe(B.id);
    expect(await inboxDa(r.process!.taskId)).toMatchObject({ ownerId: B.id, state: "IGNORED", errorCode: "NOT_A_FINANCE_DOCUMENT" });
    expect((await envelope(x.envelopeId)).canceledAt).toBeNull();
  });

  it("outro ambiente ou outra conexão na inbox: ignorado, sem misturar sandbox/produção", async () => {
    const x = await enviado();
    for (const troca of [{ environment: "production" }, { externalEventId: `outra_conexao:${randomUUID()}` }]) {
      const r = await receber(pubA, corpo("cancel", x.e.externalDocumentId));
      await runWithoutScope(async () => prisma.contractIntegrationInbox.updateMany({ where: { taskId: r.process!.taskId }, data: troca }));
      await processEventNow(r.process!.ownerId, r.process!.taskId);
      expect(await inboxDa(r.process!.taskId)).toMatchObject({ state: "IGNORED", errorCode: "NOT_A_FINANCE_DOCUMENT" });
      expect((await envelope(x.envelopeId)).canceledAt).toBeNull();
    }
  });

  it("metadata conflitante com o documento gravado (outro envelope ou id inexistente): ignorado, nenhum envelope muda", async () => {
    const x = await enviado();
    const y = await enviado();
    for (const outro of [y.envelopeId, "envelope-inexistente"]) {
      const r = await webhook(pubA, corpo("cancel", x.e.externalDocumentId, { metadata: { b2c_envelope: outro } }));
      expect(await inboxDa(r.process!.taskId)).toMatchObject({ state: "IGNORED", errorCode: "METADATA_MISMATCH" });
    }
    expect((await envelope(x.envelopeId)).canceledAt).toBeNull();
    expect((await envelope(y.envelopeId)).canceledAt).toBeNull();
  });

  it("metadata coerente continua funcionando (fluxo anterior preservado)", async () => {
    const x = await enviado();
    const r = await webhook(pubA, corpo("cancel", x.e.externalDocumentId, { metadata: { b2c_envelope: x.envelopeId } }));
    expect(await inboxDa(r.process!.taskId)).toMatchObject({ state: "PROCESSED" });
    expect((await envelope(x.envelopeId)).state).toBe("CANCELED");
  });

  it("antes do checkpoint do documento: com metadata espera (sem adotar ID); sem metadata é ignorado e o ID do evento NÃO é gravado", async () => {
    const x = await autorizado();
    expect((await envelope(x.envelopeId)).externalDocumentId).toBeNull();
    const chave = randomUUID();
    const comMeta = await receber(pubA, corpo("sign", chave, { email: EMAILS[0], metadata: { b2c_envelope: x.envelopeId } }));
    await processEventNow(comMeta.process!.ownerId, comMeta.process!.taskId);
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: comMeta.process!.taskId } }));
    expect(t.failureCode).toBe("DOCUMENT_ID_NOT_RECORDED_YET");
    expect((await inboxDa(comMeta.process!.taskId)).state).toBe("RECEIVED");
    const semMeta = await webhook(pubA, corpo("sign", chave, { email: EMAILS[0] }));
    expect(await inboxDa(semMeta.process!.taskId)).toMatchObject({ state: "IGNORED", errorCode: "NOT_A_FINANCE_DOCUMENT" });
    const e = await envelope(x.envelopeId);
    expect(e.externalDocumentId).toBeNull();
    expect(e.signers.every((s) => s.state !== "SIGNED")).toBe(true);
  });
});
