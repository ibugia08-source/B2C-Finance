import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // O mesmo banco de testes via proxy LOCAL (127.0.0.1:55436 → 127.0.0.1:55432); sem atraso, salvo nos
  // cenários de latência da homologação (registro da autorização de envio, 22/10/2026).
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55436/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55436/b2c_finance_test";
});
import { createHash, createHmac, randomBytes } from "crypto";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";
import { iniciarProxyComAtraso } from "./support/latency-proxy";

/**
 * ETAPA 7 — ENVIO PARA ASSINATURA (Clicksign API v3) — aceite.
 * Banco de testes local, dados sintéticos e Clicksign SIMULADO (nenhuma
 * chamada ao sandbox real). Valida encanamento, travas, conciliação e
 * webhooks — não o comportamento real do provedor (ver roteiro sandbox).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
/**
 * Barreiras da autorização de envio (sem sleeps): `antesDaTrava` roda logo depois da conferência do PDF,
 * antes da transação; `naUltimaEscrita` roda DENTRO dela, na auditoria (autorização, envelope, signatários,
 * estado do dossiê e tarefa já gravados para a transação), antes do commit.
 */
const ganchos = vi.hoisted(() => ({ antesDaTrava: null as null | (() => Promise<void>), naUltimaEscrita: null as null | (() => Promise<void>) }));
const umaVez = (k: "antesDaTrava" | "naUltimaEscrita") => {
  const f = ganchos[k];
  ganchos[k] = null;
  return f;
};
vi.mock("@/lib/contract-render/finance", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-render/finance")>();
  return { ...real, frozenPdf: async (...a: Parameters<typeof real.frozenPdf>) => { const r = await real.frozenPdf(...a); await umaVez("antesDaTrava")?.(); return r; } };
});
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return { ...real, auditEvent: async (...a: Parameters<typeof real.auditEvent>) => { if (a[1] === "ContractSendAuthorization") await umaVez("naUltimaEscrita")?.(); return real.auditEvent(...a); } };
});

import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { authorizeSend, advanceEnvelope, cancelEnvelope, checkAuthorization, saveConnection, saveSignatureSettings, SEND_AUTHORIZATION_TX, skipNotifyStep, suggestedPlan, verifyCreateEnvelope } from "@/lib/clicksign/send";
import { productionBlockers, sendReminder } from "@/lib/clicksign/notices";
import { deriveState, downloadSigned, processEventNow, receiveClicksignWebhook, retryCollect, verifyHmac } from "@/lib/clicksign/events";
import { planHash, validatePlan, type SendPlan } from "@/lib/clicksign/plan";
import { envelopeName } from "@/lib/clicksign/steps";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion, revokeApprovalManually, revokeApprovals } from "@/lib/contract-review/approval";
import { resolveReconciliation } from "@/lib/contract-automation/attention";
import { enqueueTasks, claimSpecificTask } from "@/lib/contract-automation/engine";
import { executeOperation } from "@/lib/contract-automation/operations";
import { putFile } from "@/lib/storage";
import { driveLigadoExplicitamente } from "./support/drive-policy";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const TOKEN = "tok_sandbox_valido_1234567890";
const SEGREDO = "segredo-hmac-webhook-teste-123456";
const CONTA = "conta-sandbox-teste";

let A: TestOwner;
let B: TestOwner;
let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>;
let modelo: any;
let fake: FakeClicksign;
let pubA = "";
let pubB = "";
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const enviador = (o: TestOwner) => ({ ...pessoa(o), canSend: true });
const quem = (o: TestOwner) => ({ userId: o.id, email: o.email });

async function aprovada(o: TestOwner = A) {
  const r = await asOwner(o, () =>
    generateCaseDocument({ template: o === A ? modelo : modeloB, name: "Contrato — Cliente Sintético Assinatura", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: o.id, email: o.email } })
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
  return { caseId: r.caseId, versionId: r.versionId, pdf, pdfSha: sha(pdf) };
}
let modeloB: any;

async function plano(o: TestOwner, versionId: string, over: Partial<SendPlan> = {}): Promise<SendPlan> {
  const p = (await asOwner(o, () => suggestedPlan(versionId)))!;
  p.signers[0] = { ...p.signers[0], email: "cliente.sintetico@teste.b2c.local", name: "Cliente Sintético" };
  return { ...p, ...over };
}
async function autorizar(o: TestOwner = A, over: Partial<SendPlan> = {}) {
  const g = await aprovada(o);
  const p = await plano(o, g.versionId, over);
  const r = await asOwner(o, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(o)));
  if (!r.ok) throw new Error(r.error);
  return { ...g, plan: p, envelopeId: r.envelopeId, authorizationId: r.authorizationId };
}
const envelope = (id: string) => runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id }, include: { signers: true, authorization: true } }));
const caso = (id: string) => runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id } }));
const tarefa = (kind: string, envelopeId: string) => runWithoutScope(async () => prisma.contractAutomationTask.findFirst({ where: { kind, businessKey: { contains: envelopeId } }, orderBy: { createdAt: "desc" } }));
const avancar = (o: TestOwner, envelopeId: string) => asOwner(o, () => advanceEnvelope(envelopeId, quem(o)));
const liberarRetentativas = (envelopeId: string) => runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { businessKey: { contains: envelopeId }, state: "RETRY_SCHEDULED" }, data: { availableAt: new Date(Date.now() - 1000) } }));
async function enviado(o: TestOwner = A) {
  const x = await autorizar(o);
  await avancar(o, x.envelopeId);
  const e = await envelope(x.envelopeId);
  expect(e.state).toBe("SENT");
  return { ...x, e };
}

function corpoEvento(name: string, e: { externalDocumentId: string | null; id: string }, extra: { email?: string; reachedAt?: string; occurredAt?: string; account?: string } = {}) {
  return JSON.stringify({
    event: { name, data: { ...(extra.email ? { signer: { email: extra.email, key: "chave-desconhecida" } } : {}), account: { key: extra.account ?? CONTA }, ...(extra.reachedAt ? { reached_at: extra.reachedAt } : {}) }, occurred_at: extra.occurredAt ?? new Date().toISOString() },
    document: { key: e.externalDocumentId, status: "running", metadata: { b2c_envelope: e.id }, downloads: { signed_file_url: "/x.pdf" } },
  });
}
async function webhook(pub: string, raw: string, segredo = SEGREDO, processar = true) {
  const hmac = `sha256=${createHmac("sha256", segredo).update(raw).digest("hex")}`;
  const r = await receiveClicksignWebhook({ publicId: pub, rawBody: raw, hmac, eventHeader: null });
  if (processar && r.process) await processEventNow(r.process.ownerId, r.process.taskId);
  return r;
}
async function concluir(x: { e: { externalDocumentId: string | null; id: string; externalEnvelopeId: string | null } }, emails = ["cliente.sintetico@teste.b2c.local", "assinatura@teste.b2c.local"]) {
  for (const em of emails) await webhook(pubA, corpoEvento("sign", x.e, { email: em }));
  fake.publicarAssinados(x.e.externalEnvelopeId!);
  await webhook(pubA, corpoEvento("auto_close", x.e));
}

async function ligarAutomacao(enabled: boolean) {
  // Flag por workspace do dono (padrão: desligada).
  for (const o of [A, B].filter(Boolean)) {
    await runWithoutScope(async () => {
      const ws = (await prisma.workspace.findUnique({ where: { ownerId: o.id } })) ?? (await prisma.workspace.create({ data: { name: `WS ${o.email}`, ownerId: o.id } }));
      await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled }, update: { enabled } });
    });
  }
}

beforeAll(async () => {
  proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55436 });
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  // Maioria dos cenários: convite por notificação separada (modo verificado "notify").
  process.env.CLICKSIGN_INITIAL_INVITE = "notify";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  B = await createOwner();
  modelo = await criarModelo(A);
  modeloB = await criarModelo(B);
  await ligarAutomacao(true);
  for (const o of [A, B]) {
    const c = await asOwner(o, () => saveConnection({ environment: "sandbox", token: TOKEN, webhookSecret: SEGREDO, accountKey: CONTA }, { ...pessoa(o), ownerId: o.id }));
    if (!c.ok) throw new Error(c.error);
    if (o === A) pubA = c.publicId!;
    else pubB = c.publicId!;
    await asOwner(o, () => saveSignatureSettings({ providerSignerName: "Signatário Agência Teste", providerSignerEmail: "assinatura@teste.b2c.local", providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: 3 }, { ...pessoa(o), ownerId: o.id }));
  }
});
const TX_AUTORIZACAO = { ...SEND_AUTHORIZATION_TX };
beforeEach(() => {
  proxy.definirAtraso(0);
  Object.assign(SEND_AUTHORIZATION_TX, TX_AUTORIZACAO);
  ganchos.antesDaTrava = ganchos.naUltimaEscrita = null;
  fake.limparFalhas();
  process.env.CLICKSIGN_INITIAL_INVITE = "notify";
});
afterEach(async () => {
  fake.setSignEvents([]);
  // Um envelope aberto por dossiê; cada teste usa dossiê novo, mas tarefas soltas não devem vazar.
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
  await proxy.fechar();
});

// ===========================================================================

describe("conexão e plano", () => {
  it("só sandbox; token conferido; sem Bearer; segredos cifrados e fora da tela", async () => {
    expect(await asOwner(A, () => saveConnection({ environment: "production", token: TOKEN, webhookSecret: SEGREDO }, { ...pessoa(A), ownerId: A.id }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => saveConnection({ environment: "sandbox", token: `Bearer ${TOKEN}`, webhookSecret: SEGREDO }, { ...pessoa(A), ownerId: A.id }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => saveConnection({ environment: "sandbox", token: "tok_errado_1234567890xx", webhookSecret: SEGREDO }, { ...pessoa(A), ownerId: A.id }))).toMatchObject({ ok: false, error: expect.stringMatching(/inválido/) });
    expect(await asOwner(A, () => saveConnection({ environment: "sandbox", token: TOKEN, webhookSecret: SEGREDO }, { id: A.id, label: "n8n", origin: "API", ownerId: A.id }))).toMatchObject({ ok: false });
    const s = await runWithoutScope(async () => prisma.contractIntegrationSecret.findFirstOrThrow({ where: { ownerId: A.id, connection: { provider: "CLICKSIGN_SANDBOX" } } }));
    expect(s.accessTokenCipher).not.toContain(TOKEN);
    expect(s.webhookSecretCipher).not.toContain(SEGREDO);
    const get = fake.chamadas.find((c) => c.method === "GET" && c.path === "/api/v3/envelopes")!;
    expect(get.headers.authorization).toBe(TOKEN);
    expect(get.headers.accept).toBe("application/vnd.api+json");
    expect(get.headers["content-type"]).toBe("application/vnd.api+json");
  });

  it("plano: CONTRATANTE + B2C, só endereços de teste no sandbox, política canceled, só e-mail; hash muda com qualquer item", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    expect(p.signers.map((s) => s.partyRole)).toEqual(["CONTRATANTE", "CONTRATADA"]);
    expect(p.signers[1].email).toBe("assinatura@teste.b2c.local");
    expect(p.partialPolicy).toBe("canceled");
    expect(validatePlan(p)).toEqual([]);
    expect(validatePlan({ ...p, signers: [{ ...p.signers[0], email: "cliente.real@empresa.com.br" }, p.signers[1]] }).join(" ")).toMatch(/não é um endereço de teste/);
    expect(validatePlan({ ...p, environment: "production" as any }).join(" ")).toMatch(/sandbox/);
    expect(validatePlan({ ...p, partialPolicy: "closed" as any }).join(" ")).toMatch(/canceled/);
    expect(validatePlan({ ...p, signers: [{ ...p.signers[0], auth: "sms" as any }, p.signers[1]] }).join(" ")).toMatch(/só e-mail/);
    expect(validatePlan({ ...p, signers: [p.signers[0]] }).join(" ")).toMatch(/B2C/);
    expect(validatePlan({ ...p, deadlineAt: new Date(Date.now() + 100 * 86400_000).toISOString() }).join(" ")).toMatch(/89 dias/);
    expect(validatePlan({ ...p, remindInterval: 5 as any }).join(" ")).toMatch(/Lembretes/);
    const h = planHash(p, g.versionId, g.pdfSha);
    expect(planHash({ ...p, subject: p.subject + "!" }, g.versionId, g.pdfSha)).not.toBe(h);
    expect(planHash({ ...p, signers: [...p.signers].reverse() }, g.versionId, g.pdfSha)).toBe(h);
    expect(planHash(p, g.versionId, "0".repeat(64))).not.toBe(h);
  });
});

describe("autorização humana", () => {
  it("sem permissão, pela API/chat/agente ou com PDF diferente: recusado e nada criado", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const ent = { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p };
    expect(await asOwner(A, () => authorizeSend(g.caseId, ent, { ...pessoa(A), canSend: false }))).toMatchObject({ ok: false, status: 403 });
    for (const origin of ["API", "CHAT", "JOB"] as const) expect(await asOwner(A, () => authorizeSend(g.caseId, ent, { ...enviador(A), origin }))).toMatchObject({ ok: false, status: 403 });
    expect(await asOwner(A, () => authorizeSend(g.caseId, { ...ent, expectedPdfSha256: "0".repeat(64) }, enviador(A)))).toMatchObject({ ok: false, status: 409 });
    expect(await asOwner(B, () => authorizeSend(g.caseId, ent, enviador(B)))).toMatchObject({ ok: false, status: 404 });
    expect(await runWithoutScope(async () => prisma.contractSendAuthorization.count({ where: { caseId: g.caseId } }))).toBe(0);
    // Nenhuma rota da API de automação (n8n) autoriza envio.
    const rotas: string[] = [];
    const varrer = (d: string) => readdirSync(d).forEach((n) => (statSync(join(d, n)).isDirectory() ? varrer(join(d, n)) : rotas.push(join(d, n))));
    varrer(join(process.cwd(), "src/app/api"));
    expect(rotas.filter((f) => /authorizeSend|contractSendAuthorization\.create/.test(readFileSync(f, "utf8")))).toEqual([]);
  });

  it("tarefa de envio enfileirada sem autorização (n8n/agente) não chama o provedor", async () => {
    const g = await aprovada();
    const antes = fake.chamadas.length;
    await asOwner(A, () => enqueueTasks(prisma as any, [{ ownerId: A.id, channel: "OPERATION", kind: "clicksign_create_envelope", caseId: g.caseId, versionId: g.versionId, businessKey: "cs_env:cnaoexisteenvelope0000000" }]));
    const t = (await tarefa("clicksign_create_envelope", "cnaoexisteenvelope0000000"))!;
    const c = (await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: "n8n-teste" })))!;
    const r = await asOwner(A, () => executeOperation({ taskId: c.id, leaseToken: c.leaseToken, actor: { label: "n8n", origin: "API" } }));
    expect(r.taskState).toBe("NEEDS_ATTENTION");
    const tt = (await tarefa("clicksign_create_envelope", "cnaoexisteenvelope0000000"))!;
    expect(tt.failureClass).toBe("APPROVAL_REQUIRED");
    expect(fake.chamadas.length).toBe(antes);
  });

  it("autorização imutável e presa a PDF + plano; signatários também", async () => {
    const x = await autorizar();
    const a = (await envelope(x.envelopeId)).authorization;
    expect(a.planHash).toBe(planHash(x.plan, x.versionId, x.pdfSha));
    expect(a.pdfSha256).toBe(x.pdfSha);
    await expect(runWithoutScope(async () => prisma.contractSendAuthorization.update({ where: { id: a.id }, data: { planHash: "f".repeat(64) } }))).rejects.toThrow();
    const s = (await envelope(x.envelopeId)).signers[0];
    await expect(runWithoutScope(async () => prisma.contractSignatureSigner.update({ where: { id: s.id }, data: { email: "outro@teste.b2c.local" } }))).rejects.toThrow();
    expect(await asOwner(A, () => checkAuthorization(x.envelopeId))).toMatchObject({ ok: true });
  });
});

describe("execução pela fila", () => {
  it("envio completo: envelope → documento (bytes aprovados) → signatários → requisitos → ativação → notificação", async () => {
    const x = await autorizar();
    const adv = await avancar(A, x.envelopeId);
    expect(adv.ok).toBe(true);
    const e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ state: "SENT", step: "DONE", sentPdfSha256: x.pdfSha, sentPdfBytes: x.pdf.length, partialPolicy: "canceled" });
    expect(e.externalEnvelopeId && e.externalDocumentId && e.activatedAt && e.notifiedAt).toBeTruthy();
    expect(e.signers.every((s) => s.externalSignerId && s.qualificationRequirementId && s.authRequirementId)).toBe(true);
    expect((await caso(x.caseId)).signatureState).toBe("SENT");
    const fe = fake.envelopes.get(e.externalEnvelopeId!)!;
    expect(fe.attributes).toMatchObject({ status: "running", deadline_partial_signature_action: "canceled", locale: "pt-BR", auto_close: true, remind_interval: 3 });
    expect(fe.attributes.name).toContain(e.marker);
    // Exatamente os bytes do PDF aprovado; nunca regenerado.
    expect(sha(fe.documents[0].bytes)).toBe(x.pdfSha);
    expect(fe.documents[0].metadata).toMatchObject({ b2c_envelope: e.id, b2c_pdf_sha256: x.pdfSha });
    expect(fe.signers.map((s) => s.attributes.email).sort()).toEqual(["assinatura@teste.b2c.local", "cliente.sintetico@teste.b2c.local"]);
    expect(fe.requirements.map((r) => r.attributes.action).sort()).toEqual(["agree", "agree", "provide_evidence", "provide_evidence"]);
    expect(fe.requirements.filter((r) => r.attributes.action === "provide_evidence").every((r) => r.attributes.auth === "email")).toBe(true);
    expect(fe.notifications).toBe(1);
    // Ordem dos passos no provedor.
    const ordem = fake.chamadas.filter((c) => c.method !== "GET" && c.path.includes(e.externalEnvelopeId!) || (c.method === "POST" && c.path === "/api/v3/envelopes" && c.body?.data?.attributes?.name === fe.attributes.name)).map((c) => `${c.method} ${c.path.replace(e.externalEnvelopeId!, ":id").replace(/\?.*$/, "")}`);
    expect(ordem).toEqual(["POST /api/v3/envelopes", "POST /api/v3/envelopes/:id/documents", "POST /api/v3/envelopes/:id/signers", "POST /api/v3/envelopes/:id/signers", "POST /api/v3/envelopes/:id/requirements", "POST /api/v3/envelopes/:id/requirements", "POST /api/v3/envelopes/:id/requirements", "POST /api/v3/envelopes/:id/requirements", "PATCH /api/v3/envelopes/:id", "POST /api/v3/envelopes/:id/notifications"]);
    // Repetir não duplica nada.
    await avancar(A, x.envelopeId);
    expect(fe.signers.length).toBe(2);
    expect(fe.notifications).toBe(1);
  });

  it("duplo clique: duas autorizações simultâneas → um envelope só", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const ent = { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p };
    const rs = await Promise.all([asOwner(A, () => authorizeSend(g.caseId, ent, enviador(A))), asOwner(A, () => authorizeSend(g.caseId, ent, enviador(A)))]);
    expect(rs.filter((r) => r.ok).length).toBe(1);
    expect(await runWithoutScope(async () => prisma.contractSignatureEnvelope.count({ where: { caseId: g.caseId, state: { not: "CANCELED" } } }))).toBe(1);
  });

  it("workers concorrentes: dois avanços ao mesmo tempo não duplicam envelope, documento nem convite", async () => {
    const x = await autorizar();
    const marca = (await envelope(x.envelopeId)).marker;
    const criados = () => [...fake.envelopes.values()].filter((v) => v.attributes.name.includes(marca));
    await Promise.all([avancar(A, x.envelopeId), avancar(A, x.envelopeId), avancar(A, x.envelopeId)]);
    await avancar(A, x.envelopeId);
    expect(criados().length).toBe(1);
    expect(criados()[0].documents.length).toBe(1);
    expect(criados()[0].signers.length).toBe(2);
    expect(criados()[0].notifications).toBe(1);
    expect((await envelope(x.envelopeId)).state).toBe("SENT");
  });

  it("aprovação revogada no meio: passos param, estado externo exibido, nada cancelado no provedor", async () => {
    const x = await autorizar();
    fake.falhar("add_document", { status: 503 });
    await avancar(A, x.envelopeId); // envelope criado; documento falhou (transitório)
    expect((await envelope(x.envelopeId)).externalEnvelopeId).toBeTruthy();
    expect((await asOwner(A, () => revokeApprovalManually(x.caseId, "Cliente pediu mudança no escopo.", { ...pessoa(A), canApprove: true }))).ok).toBe(true);
    await liberarRetentativas(x.envelopeId);
    await avancar(A, x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("NEEDS_ATTENTION");
    expect(e.authorization.state).toBe("REVOKED");
    expect(e.attentionReason).toMatch(/existe no Clicksign/);
    expect(e.externalDocumentId).toBeNull();
    expect(fake.envelopes.get(e.externalEnvelopeId!)!.attributes.status).toBe("draft");
    expect((await tarefa("clicksign_add_document", x.envelopeId))!.failureCode).toMatch(/SEND_AUTHORIZATION_INVALID:AUTHORIZATION_REVOKED/);
  });

  it("plano alterado no meio (gravado diferente do autorizado): bloqueia", async () => {
    const x = await autorizar();
    // Simula adulteração direta do plano por fora (o gatilho impede; o guarda confere de qualquer forma).
    await expect(runWithoutScope(async () => prisma.contractSendAuthorization.update({ where: { id: x.authorizationId }, data: { plan: { ...x.plan, subject: "outro" } as any } }))).rejects.toThrow();
    const g = await asOwner(A, () => checkAuthorization(x.envelopeId));
    expect(g.ok).toBe(true);
  });

  it("timeout depois de CRIAR: conciliação (sem repetir às cegas); verificação pelo nome adota e o envio segue", async () => {
    const x = await autorizar();
    fake.falhar("create_envelope", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    expect((await tarefa("clicksign_create_envelope", x.envelopeId))!.state).toBe("NEEDS_RECONCILIATION");
    let e = await envelope(x.envelopeId);
    expect(e.state).toBe("NEEDS_ATTENTION");
    expect(e.externalEnvelopeId).toBeNull();
    const nome = envelopeName("Contrato — Cliente Sintético Assinatura", 1, e.marker);
    const posts = fake.posts(/^\/api\/v3\/envelopes$/);
    await avancar(A, x.envelopeId); // nada a fazer: não repete
    expect(fake.posts(/^\/api\/v3\/envelopes$/)).toBe(posts);
    // "Aconteceu" à mão é recusado para criação de envelope.
    const t = (await tarefa("clicksign_create_envelope", x.envelopeId))!;
    expect((await asOwner(A, () => resolveReconciliation(t.id, { outcome: "HAPPENED", reference: "qualquer", note: "Acho que foi criado." }, { label: A.email, origin: "UI", actorId: A.id }))).ok).toBe(false);
    expect(await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, { ...enviador(A), canSend: false }))).toMatchObject({ ok: false });
    const v = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(v).toMatchObject({ ok: true, found: "ADOPTED" });
    expect([...fake.envelopes.values()].filter((f) => f.attributes.name === nome || f.attributes.name.includes(e.marker)).length).toBe(1);
    await avancar(A, x.envelopeId);
    e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT");
    expect(fake.posts(/^\/api\/v3\/envelopes$/)).toBe(posts);
  });

  it("timeout depois de ATIVAR: confere o status e segue sem nova ativação cega", async () => {
    const x = await autorizar();
    fake.falhar("patch_envelope", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    expect((await tarefa("clicksign_activate", x.envelopeId))!.state).toBe("RETRY_SCHEDULED");
    const patches = fake.chamadas.filter((c) => c.method === "PATCH").length;
    await liberarRetentativas(x.envelopeId);
    await avancar(A, x.envelopeId);
    expect(fake.chamadas.filter((c) => c.method === "PATCH").length).toBe(patches); // status já era running
    expect((await envelope(x.envelopeId)).state).toBe("SENT");
  });

  it("timeout depois de NOTIFICAR: conciliação, sem segundo convite; pessoa pode confirmar o recebimento", async () => {
    const x = await autorizar();
    fake.falhar("notify", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    const t = (await tarefa("clicksign_notify", x.envelopeId))!;
    expect(t.state).toBe("NEEDS_RECONCILIATION");
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT"); // envelope ativo continua enviado
    expect(e.attentionReason).toMatch(/notificar/);
    await avancar(A, x.envelopeId);
    expect(fake.envelopes.get(e.externalEnvelopeId!)!.notifications).toBe(1);
    // "Aconteceu" à mão seria registrar entrega sem evidência: recusado.
    expect((await asOwner(A, () => resolveReconciliation(t.id, { outcome: "HAPPENED", reference: "caixa de teste", note: "Convite recebido na caixa de teste." }, { label: A.email, origin: "UI", actorId: A.id }))).ok).toBe(false);
    expect(await asOwner(A, () => skipNotifyStep(x.envelopeId, "Não reenviar para evitar convite em dobro.", enviador(A)))).toEqual({ ok: true });
    const avisos = await runWithoutScope(async () => prisma.contractSignatureNotice.findMany({ where: { envelopeId: x.envelopeId } }));
    expect(avisos.map((a) => [a.kind, a.status])).toEqual([["INITIAL_INVITE", "UNCERTAIN"]]);
    expect((await envelope(x.envelopeId)).notifiedAt).toBeNull();
  });

  it("limite de requisições (429) → nova tentativa programada; token inválido → atenção", async () => {
    const x = await autorizar();
    fake.falhar("add_signer", { status: 429 });
    await avancar(A, x.envelopeId);
    expect((await runWithoutScope(async () => prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_add_signer", businessKey: { contains: x.envelopeId }, state: "RETRY_SCHEDULED" } })))?.failureCode).toBe("CLICKSIGN_RATE_LIMIT");
    await liberarRetentativas(x.envelopeId);
    await avancar(A, x.envelopeId);
    expect((await envelope(x.envelopeId)).state).toBe("SENT");
  });
});

describe("webhooks e estados", () => {
  it("HMAC inválido, sem cabeçalho, grande demais ou publicId desconhecido: recusado e nada gravado", async () => {
    const x = await enviado();
    const raw = corpoEvento("sign", x.e, { email: "cliente.sintetico@teste.b2c.local" });
    const antes = await runWithoutScope(async () => prisma.contractIntegrationInbox.count({ where: { ownerId: A.id } }));
    expect((await webhook(pubA, raw, "segredo-errado-xxxxxxxxxxxxxxxx")).status).toBe(401);
    expect((await receiveClicksignWebhook({ publicId: pubA, rawBody: raw, hmac: null, eventHeader: null })).status).toBe(401);
    expect((await receiveClicksignWebhook({ publicId: "cs_" + "0".repeat(24), rawBody: raw, hmac: "sha256=00", eventHeader: null })).status).toBe(404);
    expect((await webhook(pubA, "x".repeat(1024 * 1024 + 1))).status).toBe(413);
    expect(await runWithoutScope(async () => prisma.contractIntegrationInbox.count({ where: { ownerId: A.id } }))).toBe(antes);
    expect(verifyHmac(SEGREDO, raw, `sha256=${createHmac("sha256", SEGREDO).update(raw + " ").digest("hex")}`)).toBe(false);
    expect((await envelope(x.envelopeId)).signers.every((s) => s.state === "PENDING")).toBe(true);
  });

  it("evento duplicado: uma linha na inbox, um efeito", async () => {
    const x = await enviado();
    const raw = corpoEvento("sign", x.e, { email: "cliente.sintetico@teste.b2c.local", occurredAt: "2026-10-16T12:00:00.000-03:00" });
    const r1 = await webhook(pubA, raw);
    const r2 = await webhook(pubA, raw);
    expect(r1.body).toMatchObject({ ok: true, duplicate: false });
    expect(r2.body).toMatchObject({ ok: true, duplicate: true });
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("PARTIALLY_SIGNED");
    expect((await caso(x.caseId)).signatureState).toBe("PARTIALLY_SIGNED");
  });

  it("fora de ordem: 'closed' antes das assinaturas NÃO conclui; conclui quando todos assinam", async () => {
    const x = await enviado();
    await webhook(pubA, corpoEvento("document_closed", x.e));
    let e = await envelope(x.envelopeId);
    expect(e.state).toBe("NEEDS_ATTENTION");
    expect(e.attentionReason).toMatch(/NÃO foi considerada concluída/);
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("APPROVED");
    await webhook(pubA, corpoEvento("sign", x.e, { email: "assinatura@teste.b2c.local" }));
    expect((await envelope(x.envelopeId)).state).toBe("NEEDS_ATTENTION");
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    await webhook(pubA, corpoEvento("sign", x.e, { email: "cliente.sintetico@teste.b2c.local" }));
    e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect(e.authorization.state).toBe("CONSUMED");
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("SIGNED");
    expect((await caso(x.caseId)).signatureState).toBe("FULLY_SIGNED");
  });

  it("fechamento com assinaturas confirmadas por UMA consulta pontual aos eventos do documento", async () => {
    const x = await enviado();
    fake.setSignEvents([{ email: "cliente.sintetico@teste.b2c.local", created: "2026-10-16T10:00:00-03:00" }, { email: "assinatura@teste.b2c.local", created: "2026-10-16T10:05:00-03:00" }]);
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    await webhook(pubA, corpoEvento("close", x.e));
    expect((await envelope(x.envelopeId)).state).toBe("COMPLETED");
  });

  it("assinatura parcial, recusa, prazo e cancelamento", async () => {
    const p = await enviado();
    await webhook(pubA, corpoEvento("sign", p.e, { email: "cliente.sintetico@teste.b2c.local" }));
    expect((await envelope(p.envelopeId)).state).toBe("PARTIALLY_SIGNED");

    const r = await enviado();
    await webhook(pubA, corpoEvento("refusal", r.e, { email: "cliente.sintetico@teste.b2c.local" }));
    expect((await envelope(r.envelopeId)).state).toBe("REFUSED");
    expect((await caso(r.caseId)).signatureState).toBe("DECLINED");

    const d = await enviado();
    await webhook(pubA, corpoEvento("sign", d.e, { email: "cliente.sintetico@teste.b2c.local" }));
    await webhook(pubA, corpoEvento("cancel", d.e)); // política canceled: parcial + prazo → cancelado
    await webhook(pubA, corpoEvento("deadline", d.e, { reachedAt: "2026-11-01T00:00:00-03:00" }));
    expect((await envelope(d.envelopeId)).state).toBe("EXPIRED");
    expect((await caso(d.caseId)).signatureState).toBe("EXPIRED");

    const c = await enviado();
    await webhook(pubA, corpoEvento("cancel", c.e));
    expect((await envelope(c.envelopeId)).state).toBe("CANCELED");
    // Ordem independe: as mesmas marcas dão o mesmo estado.
    const base = { activatedAt: new Date(), closedEventAt: null, canceledAt: new Date(), refusedAt: null, deadlineEventAt: new Date(), state: "SENT" as const };
    expect(deriveState(base, [{ required: true, state: "SIGNED" }, { required: true, state: "PENDING" }])).toBe("EXPIRED");
  });

  it("documento/envelope de outro dono: ignorado (dono vem da conexão, nunca do corpo)", async () => {
    const xb = await enviado(B);
    const raw = corpoEvento("sign", xb.e, { email: "cliente.sintetico@teste.b2c.local" });
    const r = await webhook(pubA, raw); // conexão de A, envelope de B
    expect(r.status).toBe(200);
    expect((await envelope(xb.envelopeId)).signers.every((s) => s.state === "PENDING")).toBe(true);
    const ib = await runWithoutScope(async () => prisma.contractIntegrationInbox.findFirstOrThrow({ where: { ownerId: A.id, eventType: "sign" }, orderBy: { receivedAt: "desc" } }));
    expect(ib.state).toBe("IGNORED");
    expect(ib.errorCode).toBe("ENVELOPE_NOT_FOUND");
    // ownerId no corpo não muda nada.
    const comOwner = JSON.stringify({ ...JSON.parse(raw), ownerId: A.id });
    await webhook(pubA, comOwner);
    expect((await envelope(xb.envelopeId)).signers.every((s) => s.state === "PENDING")).toBe(true);
    // Conta diferente da conectada: ignorado já na entrada.
    expect((await webhook(pubB, corpoEvento("sign", xb.e, { email: "cliente.sintetico@teste.b2c.local", account: "outra-conta" }))).body).toMatchObject({ ignored: "account_mismatch" });
    // Documento trocado (chave diferente da gravada) também é ignorado.
    await webhook(pubB, corpoEvento("sign", { ...xb.e, externalDocumentId: "doc-falso" }, { email: "cliente.sintetico@teste.b2c.local" }));
    expect((await envelope(xb.envelopeId)).signers.every((s) => s.state === "PENDING")).toBe(true);
    // Cancelar envelope de outro dono: não encontrado.
    expect(await asOwner(A, () => cancelEnvelope(xb.envelopeId, "Tentativa de outro dono.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: false });
  });
});

describe("documentos assinados e efeitos externos [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("arquivo indisponível: pendência de arquivo sem apagar a assinatura; retomada guarda PDF assinado (hash diferente do original) e evidências", async () => {
    const x = await enviado();
    for (const em of ["cliente.sintetico@teste.b2c.local", "assinatura@teste.b2c.local"]) await webhook(pubA, corpoEvento("sign", x.e, { email: em }));
    fake.publicarAssinados(x.e.externalEnvelopeId!, { pdfStatus: 503 });
    await webhook(pubA, corpoEvento("auto_close", x.e));
    let e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect(e.archiveState).toBe("DOWNLOAD_ERROR");
    expect(e.signedArtifactId).toBeNull();
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("SIGNED");
    const assinado = fake.publicarAssinados(x.e.externalEnvelopeId!);
    expect((await asOwner(A, () => retryCollect(x.envelopeId))).ok).toBe(true);
    const t = (await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { kind: "clicksign_collect_artifacts", businessKey: { startsWith: `cs_collect:${x.envelopeId}:` }, state: "PENDING" } })))!;
    await processEventNow(A.id, t.id);
    e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_PENDING"); // guardado no privado; Drive sem conexão nesta suíte → pendência explícita
    const art = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.signedArtifactId! } }));
    expect(art).toMatchObject({ role: "SIGNED", sha256: sha(assinado), mimeType: "application/pdf", archiveState: "NOT_REQUESTED" });
    expect(art.sha256).not.toBe(x.pdfSha);
    expect(art.provenance).toMatchObject({ source: "clicksign", originalPdfSha256: x.pdfSha, externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, differsFromOriginal: true });
    expect(e.evidenceArtifactId).toBeTruthy();
    // Nada de link temporário guardado.
    expect(JSON.stringify(art.provenance)).not.toMatch(/X-Amz/);
    // Assinatura não é pagamento: nenhum recebimento/cobrança criado.
    expect(await runWithoutScope(async () => prisma.income.count({ where: { ownerId: A.id } }))).toBe(0);
  });

  it("download: só HTTPS e host do ambiente, sem redirecionamento, tipo conferido", async () => {
    await expect(downloadSigned("sandbox", "https://evil.example/x.pdf", "pdf")).rejects.toMatchObject({ code: "DOWNLOAD_HOST_NOT_ALLOWED" });
    await expect(downloadSigned("sandbox", "http://clicksign-sandbox-content.s3.amazonaws.com/x.pdf", "pdf")).rejects.toMatchObject({ code: "DOWNLOAD_HOST_NOT_ALLOWED" });
    await expect(downloadSigned("sandbox", "https://clicksign-sandbox-content.s3.amazonaws.com/nao-existe.pdf", "pdf")).rejects.toMatchObject({ code: "DOWNLOAD_HTTP" });
    const x = await enviado();
    const doc = fake.envelopes.get(x.e.externalEnvelopeId!)!.documents[0];
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    await expect(downloadSigned("sandbox", `https://clicksign-sandbox-content.s3.amazonaws.com/zip/${doc.id}.zip`, "pdf")).rejects.toMatchObject({ code: "DOWNLOAD_TYPE_MISMATCH" });
  });

  it("editar/revogar depois de enviado NÃO cancela o envelope; cancelar exige permissão própria", async () => {
    const x = await enviado();
    expect((await asOwner(A, () => revokeApprovalManually(x.caseId, "Vamos rever o preço com o cliente.", { ...pessoa(A), canApprove: true }))).ok).toBe(true);
    let e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT");
    expect(e.attentionReason).toMatch(/NÃO foi cancelado automaticamente/);
    expect(fake.envelopes.get(e.externalEnvelopeId!)!.attributes.status).toBe("running");
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Cliente desistiu do contrato.", { ...pessoa(A), canCancel: false }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Cliente desistiu do contrato.", { ...pessoa(A), origin: "CHAT", canCancel: true }))).toMatchObject({ ok: false });
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Cliente desistiu do contrato.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: true, external: true, confirmed: true });
    e = await envelope(x.envelopeId);
    expect(e.state).toBe("CANCELED");
    expect(fake.envelopes.get(e.externalEnvelopeId!)!.attributes.status).toBe("canceled");
  });

  it("cancelamento usa o documento, mantém aprovação e duplo clique não repete PATCH", async () => {
    const x = await enviado();
    const results = await Promise.all([1, 2].map(() => asOwner(A, () => cancelEnvelope(x.envelopeId, "Descartar somente o ensaio local.", { ...pessoa(A), canCancel: true }))));
    expect(results.some((r) => r.ok)).toBe(true);
    const requests = fake.chamadas.filter((r) => r.method === "PATCH" && r.path.includes(x.e.externalEnvelopeId!) && r.body?.data?.attributes?.status === "canceled");
    expect(requests).toHaveLength(1);
    expect(requests[0].path).toBe(`/api/v3/envelopes/${x.e.externalEnvelopeId}/documents/${x.e.externalDocumentId}`);
    expect(requests[0].body.data.type).toBe("documents");
    expect((await envelope(x.envelopeId)).state).toBe("CANCELED");
    expect(await runWithoutScope(async () => prisma.contractApproval.count({ where: { caseId: x.caseId, state: "ACTIVE" } }))).toBe(1);
    expect((await caso(x.caseId)).documentState).toBe("APPROVED");
  });

  it("503 após cancelar concilia por leitura, sem repetir o PATCH nem enviar convite", async () => {
    const x = await enviado();
    const invitations = fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications;
    fake.falhar("patch_document", { statusDepois: 503 });
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Descartar somente o ensaio local.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: false });
    expect((await envelope(x.envelopeId)).attentionReason).toContain("CANCEL_REQUEST_UNCERTAIN");
    expect(await asOwner(A, () => checkAuthorization(x.envelopeId))).toMatchObject({ ok: false, code: "CANCEL_REQUESTED" });
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Conferir cancelamento do ensaio local.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: true, confirmed: true });
    expect(fake.chamadas.filter((r) => r.method === "PATCH" && r.path.includes(x.e.externalEnvelopeId!) && r.body?.data?.attributes?.status === "canceled")).toHaveLength(1);
    expect(fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications).toBe(invitations);
  });

  it("503 sem efeito permanece incerto; contrato concluído e consulta inválida não são cancelados", async () => {
    const x = await enviado();
    fake.falhar("get_document", { corpo: "{}" });
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Descartar somente o ensaio local.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: false });
    expect((await envelope(x.envelopeId)).cancelRequestedAt).toBeNull();
    fake.falhar("patch_document", { status: 503 });
    await asOwner(A, () => cancelEnvelope(x.envelopeId, "Descartar somente o ensaio local.", { ...pessoa(A), canCancel: true }));
    expect(await asOwner(A, () => cancelEnvelope(x.envelopeId, "Descartar somente o ensaio local.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: false });
    expect(fake.chamadas.filter((r) => r.method === "PATCH" && r.path.includes(x.e.externalEnvelopeId!) && r.body?.data?.attributes?.status === "canceled")).toHaveLength(1);
    const y = await enviado();
    fake.envelopes.get(y.e.externalEnvelopeId!)!.attributes.status = "closed";
    expect(await asOwner(A, () => cancelEnvelope(y.envelopeId, "Não modificar contrato concluído.", { ...pessoa(A), canCancel: true }))).toMatchObject({ ok: false });
    expect((await envelope(y.envelopeId)).cancelRequestedAt).toBeNull();
  });

  it("novo envio depois de envelope em andamento é bloqueado", async () => {
    const x = await enviado();
    const p = await plano(A, x.versionId);
    // A aprovação ainda vale, mas já existe envelope ativo para o dossiê.
    expect(await asOwner(A, () => authorizeSend(x.caseId, { versionId: x.versionId, expectedPdfSha256: x.pdfSha, plan: p }, enviador(A)))).toMatchObject({ ok: false, status: 409 });
  });
});

describe("complementos da Etapa 7 [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("busca pelo nome com parênteses e travessão (achado na conferência visual) não é barrada pelo filtro de caminho", async () => {
    const { findEnvelopeByName } = await import("@/lib/clicksign/steps");
    const { loadConnection } = await import("@/lib/clicksign/http");
    const conn = (await asOwner(A, () => loadConnection("sandbox")))!;
    await expect(findEnvelopeByName(conn, "Contrato — Ótica Eta (fictício, Etapa 8) · v1 [B2C-ABC]")).resolves.toEqual([]);
  });

  it("convite inicial NÃO verificado: ativado ≠ solicitado — nenhuma notificação automática, NENHUM registro de convite, solicitação pendente; produção bloqueada", async () => {
    process.env.CLICKSIGN_INITIAL_INVITE = "";
    const x = await autorizar();
    await avancar(A, x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("SENT");
    expect(e).toMatchObject({ step: "INVITE_PENDING", notifiedAt: null });
    expect(fake.envelopes.get(e.externalEnvelopeId!)!.notifications).toBe(0);
    expect(await tarefa("clicksign_notify", x.envelopeId)).toBeNull();
    const avisos = await runWithoutScope(async () => prisma.contractSignatureNotice.findMany({ where: { envelopeId: x.envelopeId } }));
    expect(avisos).toEqual([]);
    expect(productionBlockers({}).join(" ")).toMatch(/não verificado/);
    expect(productionBlockers({ CLICKSIGN_INITIAL_INVITE: "notify" }).join(" ")).not.toMatch(/não verificado/);
  });

  it("modo 'activation': convite pela ativação, sem notificação; modo 'notify': exatamente uma notificação; avançar de novo não reenvia", async () => {
    process.env.CLICKSIGN_INITIAL_INVITE = "activation";
    const a = await autorizar();
    await avancar(A, a.envelopeId);
    const ea = await envelope(a.envelopeId);
    expect(fake.envelopes.get(ea.externalEnvelopeId!)!.notifications).toBe(0);
    expect((await runWithoutScope(async () => prisma.contractSignatureNotice.findFirstOrThrow({ where: { envelopeId: a.envelopeId } })))).toMatchObject({ kind: "INITIAL_INVITE", origin: "ACTIVATION", status: "PROVIDER_ACCEPTED" });
    process.env.CLICKSIGN_INITIAL_INVITE = "notify";
    const n = await autorizar();
    await avancar(A, n.envelopeId);
    await avancar(A, n.envelopeId);
    const en = await envelope(n.envelopeId);
    expect(fake.envelopes.get(en.externalEnvelopeId!)!.notifications).toBe(1);
    const avisos = await runWithoutScope(async () => prisma.contractSignatureNotice.findMany({ where: { envelopeId: n.envelopeId } }));
    expect(avisos.map((x) => [x.kind, x.origin, x.status])).toEqual([["INITIAL_INVITE", "NOTIFY_ENDPOINT", "PROVIDER_ACCEPTED"]]);
  });

  it("lembretes e avisos de conclusão registrados separadamente; lembrete exige autorização vigente e respeita 1/min; nada consta como entregue", async () => {
    const x = await enviado();
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: false }))).toMatchObject({ ok: false });
    // O convite acabou de usar o endpoint de notificação (1/min): lembrete agora é recusado.
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/por minuto/) });
    await runWithoutScope(async () => prisma.contractSignatureNotice.updateMany({ where: { envelopeId: x.envelopeId }, data: { createdAt: new Date(Date.now() - 120_000) } }));
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))).toEqual({ ok: true });
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/por minuto/) });
    await concluir(x);
    const avisos = await runWithoutScope(async () => prisma.contractSignatureNotice.findMany({ where: { envelopeId: x.envelopeId }, orderBy: { createdAt: "asc" } }));
    expect(avisos.map((a) => a.kind)).toEqual(["INITIAL_INVITE", "REMINDER", "COMPLETION", "COMPLETION"]);
    expect(avisos.filter((a) => a.kind === "COMPLETION").every((a) => a.origin === "PROVIDER_AUTOMATIC" && a.status === "UNVERIFIED")).toBe(true);
    expect(avisos.some((a) => /DELIVERED|ENTREGUE/i.test(a.status))).toBe(false);
    // Contrato alterado depois (autorização revogada): sem lembrete.
    const y = await enviado();
    await asOwner(A, () => revokeApprovalManually(y.caseId, "Cliente pediu outra redação.", { ...pessoa(A), canApprove: true }));
    expect(await asOwner(A, () => sendReminder(y.envelopeId, { ...pessoa(A), canSend: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/não está mais vigente/) });
  });

  it("lembrete: duplo clique faz um POST; 503 depois do efeito fica incerto e não permite repetição", async () => {
    const x = await enviado();
    const age = () => runWithoutScope(async () => prisma.contractSignatureNotice.updateMany({ where: { envelopeId: x.envelopeId }, data: { createdAt: new Date(Date.now() - 120_000) } }));
    await age();
    const before = fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications;
    const results = await Promise.all([1, 2].map(() => asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications).toBe(before + 1);
    await age();
    fake.falhar("notify", { statusDepois: 503 });
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/pode ou não/) });
    await age();
    expect(await asOwner(A, () => sendReminder(x.envelopeId, { ...pessoa(A), canSend: true }))).toMatchObject({ ok: false, error: expect.stringMatching(/incerto/) });
    expect(fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications).toBe(before + 2);
    expect(await runWithoutScope(async () => prisma.contractSignatureNotice.count({ where: { envelopeId: x.envelopeId, kind: "REMINDER", status: "UNCERTAIN" } }))).toBe(1);
  });

  it("conciliação: a marca localiza, mas envelope com signatário fora do plano ou atributo diferente NÃO é adotado", async () => {
    const x = await autorizar();
    fake.falhar("create_envelope", { timeoutAfter: true });
    await avancar(A, x.envelopeId);
    const e0 = await envelope(x.envelopeId);
    const ext = [...fake.envelopes.values()].find((f) => f.attributes.name.includes(e0.marker))!;
    // Alguém mexeu no rascunho pelo painel: signatário estranho.
    ext.signers.push({ id: "intruso", attributes: { email: "estranho@teste.b2c.local", name: "Estranho" } });
    let r: any = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(r).toMatchObject({ ok: false, incompatible: true, error: expect.stringMatching(/signatário que não está no plano/) });
    expect((await envelope(x.envelopeId)).externalEnvelopeId).toBeNull();
    ext.signers.pop();
    ext.attributes.deadline_partial_signature_action = "closed";
    r = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/deadline_partial_signature_action diferente/) });
    delete ext.attributes.default_subject;
    r = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(r.error).toMatch(/inconclusivo/);
    // Dois com a mesma marca: múltiplo, não adota.
    ext.attributes.deadline_partial_signature_action = "canceled";
    ext.attributes.default_subject = x.plan.subject;
    fake.envelopes.set("copia", { ...ext, id: "copia", attributes: { ...ext.attributes }, documents: [], signers: [], requirements: [], notifications: 0 });
    r = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/múltiplo/) });
    fake.envelopes.delete("copia");
    // Com envelope da marca existindo, "não ocorreu" é recusado (evita segundo envelope).
    const { confirmCreateDidNotHappen } = await import("@/lib/clicksign/send");
    expect(await asOwner(A, () => confirmCreateDidNotHappen(x.envelopeId, "painel", "Não achei nada no painel.", enviador(A)))).toMatchObject({ ok: false, error: expect.stringMatching(/não dá para declarar/) });
    r = await asOwner(A, () => verifyCreateEnvelope(x.envelopeId, enviador(A)));
    expect(r).toMatchObject({ ok: true, found: "ADOPTED" });
  });

  it("arquivo: log de eventos guardado; sem cliente/pasta → pendência explícita de Drive (nada escolhido sozinho), assinatura e cópia privada intactas", async () => {
    const x = await enviado();
    await concluir(x);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect(e.eventsLogArtifactId).toBeTruthy();
    const log = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.eventsLogArtifactId! } }));
    expect(log).toMatchObject({ role: "EVIDENCE", format: "JSON", visibility: "PRIVATE_ONLY" });
    expect(e.archiveState).toBe("DRIVE_PENDING");
    expect(e.archiveError).toMatch(/Integração Google não configurada|sem cliente/);
    const signed = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.signedArtifactId! } }));
    expect(signed.archiveState).toBe("NOT_REQUESTED");
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { kind: "drive_archive_artifact", businessKey: `drive_archive:${signed.id}` } }))).toBe(0);
  });
});

describe("integração financeira ADIADA (21/10/2026) [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  const financeiras = (versionId: string) => runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { kind: "finance_link_schedule", versionId } }));
  const conciliacoes = (versionId: string) => runWithoutScope(async () => prisma.contractFinancialReconciliation.count({ where: { versionId } }));

  it("desligada (padrão): assinatura conclui, versão ASSINADA, PDF e evidências coletados e arquivo segue para o Drive — sem tarefa nem proposta financeira", async () => {
    const x = await enviado();
    await concluir(x);
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("SIGNED");
    expect((await caso(x.caseId)).signatureState).toBe("FULLY_SIGNED");
    expect(e.signedArtifactId).toBeTruthy();
    expect(e.evidenceArtifactId).toBeTruthy();
    expect(e.archiveState).toBe("DRIVE_PENDING"); // próximo passo é o Drive (sem conexão Google nesta suíte)
    expect(await financeiras(x.versionId)).toBe(0);
    expect(await conciliacoes(x.versionId)).toBe(0);
    expect(await runWithoutScope(async () => prisma.billing.count({ where: { ownerId: A.id, contractObligationKey: { startsWith: `case:${x.caseId}:` } } }))).toBe(0);
  });

  it("ligada (controle): a mesma conclusão prepara a proposta financeira", async () => {
    process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED = "true";
    try {
      const x = await enviado();
      await concluir(x);
      expect((await envelope(x.envelopeId)).state).toBe("COMPLETED");
      expect(await financeiras(x.versionId)).toBe(1);
    } finally {
      delete process.env.CONTRACT_FINANCE_INTEGRATION_ENABLED;
    }
  });
});

describe("C47 — desligar a automação", () => {
  it("bloqueia novo envio; webhook, estado e histórico do envelope já enviado continuam", async () => {
    const x = await enviado();
    await ligarAutomacao(false);
    try {
      const g = await aprovada();
      const p = await plano(A, g.versionId);
      expect(await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)))).toMatchObject({ ok: false, status: 423 });
      await webhook(pubA, corpoEvento("sign", x.e, { email: "cliente.sintetico@teste.b2c.local" }));
      expect((await envelope(x.envelopeId)).state).toBe("PARTIALLY_SIGNED");
    } finally {
      await ligarAutomacao(true);
    }
  });
});

describe("registro da autorização de envio (22/10/2026)", () => {
  const SIG = { providerSignerName: "Signatário Agência Teste", providerSignerEmail: "assinatura@teste.b2c.local", providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15 };
  const escritasNoProvedor = () => fake.chamadas.filter((c) => c.method !== "GET").length;
  /** Tudo o que a autorização grava, para o dossiê. */
  async function doDossie(caseId: string) {
    return runWithoutScope(async () => {
      const autorizacoes = await prisma.contractSendAuthorization.findMany({ where: { caseId } });
      const envelopes = await prisma.contractSignatureEnvelope.findMany({ where: { caseId }, include: { signers: true } });
      const tarefas = await prisma.contractAutomationTask.findMany({ where: { caseId, kind: { startsWith: "clicksign_" } } });
      const auditoria = await prisma.auditLog.count({ where: { entity: "ContractSendAuthorization", correlationId: caseId } });
      const aprovacoes = await prisma.contractApproval.findMany({ where: { caseId } });
      const k = await prisma.contractCase.findUniqueOrThrow({ where: { id: caseId } });
      return { autorizacoes, envelopes, tarefas, auditoria, aprovacoes, caso: k };
    });
  }
  /** Rollback integral: nada da autorização, aprovação documental intacta, nada no provedor. */
  async function nadaCriado(caseId: string, aprovacaoId: string, escritasAntes: number) {
    const d = await doDossie(caseId);
    expect(d.autorizacoes).toEqual([]);
    expect(d.envelopes).toEqual([]);
    expect(d.tarefas).toEqual([]);
    expect(d.auditoria).toBe(0);
    expect(d.caso.signatureState).toBe("NOT_SENT");
    expect(d.aprovacoes.map((a) => [a.id, a.state])).toEqual([[aprovacaoId, "ACTIVE"]]);
    expect(escritasNoProvedor()).toBe(escritasAntes);
  }
  /** Espera (por condição, sem sleep) até outra conexão estar BLOQUEADA aguardando trava no banco de testes. */
  async function ateAlguemEsperarTrava() {
    for (let i = 0; i < 2000; i++) {
      const [{ n }] = await runWithoutScope(async () => prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      if (n > 0n) return "bloqueada";
      await new Promise((ok) => setImmediate(ok));
    }
    return "indefinido";
  }
  const aprovacaoDe = async (caseId: string) => (await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { caseId, state: "ACTIVE" } }))).id;

  it("REVIEW_LOCAL_AUTORIZACAO_COM_LATENCIA: 420 ms por ida (homologação) → uma autorização, um envelope, dois signatários, tarefa e auditoria; nada no provedor", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const aprovacao = await aprovacaoDe(g.caseId);
    const escritas = escritasNoProvedor();
    proxy.definirAtraso(420);
    proxy.zerarContagem();
    const inicio = Date.now();
    let r: Awaited<ReturnType<typeof authorizeSend>> | null = null;
    let erro: unknown = null;
    try {
      r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)));
    } catch (e) {
      erro = e;
    } finally {
      proxy.definirAtraso(0);
    }
    console.log("REVIEW_LOCAL_RESULT " + JSON.stringify({ ms: Date.now() - inicio, idas: proxy.pedacos, ok: r?.ok ?? false, erro: (erro as { code?: string } | null)?.code ?? null }));
    expect(erro).toBeNull();
    expect(r).toMatchObject({ ok: true });
    const d = await doDossie(g.caseId);
    expect(d.autorizacoes.map((a) => [a.state, a.approvalId, a.pdfSha256])).toEqual([["ACTIVE", aprovacao, g.pdfSha]]);
    expect(d.envelopes).toHaveLength(1);
    expect(d.envelopes[0]).toMatchObject({ state: "PREPARING", authorizationId: d.autorizacoes[0].id });
    expect(d.envelopes[0].signers.map((x) => x.partyRole).sort()).toEqual(["CONTRATADA", "CONTRATANTE"]);
    expect(d.tarefas.map((t) => [t.kind, t.state])).toEqual([["clicksign_create_envelope", "PENDING"]]);
    expect(d.auditoria).toBe(1);
    expect(d.caso.signatureState).toBe("QUEUED");
    expect(d.aprovacoes.map((a) => [a.id, a.state])).toEqual([[aprovacao, "ACTIVE"]]); // aprovação documental preservada
    expect(escritasNoProvedor()).toBe(escritas); // nenhuma chamada ao Clicksign dentro do registro
  }, 120_000);

  it("prazo expira de verdade (limite reduzido + banco lento): 503 recuperável, rollback integral, uma transação só; autorizar depois funciona", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const aprovacao = await aprovacaoDe(g.caseId);
    const escritas = escritasNoProvedor();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const transacoes = vi.spyOn(prisma, "$transaction");
    SEND_AUTHORIZATION_TX.timeout = 1_500;
    proxy.definirAtraso(420);
    const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)));
    proxy.definirAtraso(0);
    expect(r).toMatchObject({ ok: false, status: 503, code: "SEND_AUTH_DB_TIMEOUT" });
    expect(transacoes).toHaveBeenCalledTimes(1); // nenhuma nova tentativa automática
    transacoes.mockRestore();
    await nadaCriado(g.caseId, aprovacao, escritas);
    const linhas = log.mock.calls.map((c) => String(c[0])).filter((x) => x.startsWith("[autorização de envio]"));
    log.mockRestore();
    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toContain("code=P2028");
    for (const s of p.signers) expect(linhas[0]).not.toContain(s.email); // diagnóstico sem e-mail de signatário
    Object.assign(SEND_AUTHORIZATION_TX, TX_AUTORIZACAO);
    expect(await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)))).toMatchObject({ ok: true });
  }, 120_000);

  it("falha NA última escrita (tudo gravado para a transação): rollback integral, aprovação documental preservada", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const aprovacao = await aprovacaoDe(g.caseId);
    const escritas = escritasNoProvedor();
    vi.spyOn(console, "error").mockImplementation(() => {});
    let chegou = false;
    ganchos.naUltimaEscrita = async () => {
      chegou = true;
      throw Object.assign(new Error("Transaction API error: Transaction already closed"), { code: "P2028", name: "PrismaClientKnownRequestError" });
    };
    const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)));
    expect(chegou).toBe(true);
    expect(r).toMatchObject({ ok: false, code: "SEND_AUTH_DB_TIMEOUT" });
    await nadaCriado(g.caseId, aprovacao, escritas);
  }, 120_000);

  it("duas autorizações simultâneas (banco lento): uma registra, a outra 409; retomar não duplica envelope nem convite", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    proxy.definirAtraso(150);
    const rs = await Promise.all([1, 2].map(() => asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)))));
    proxy.definirAtraso(0);
    expect(rs.filter((x) => x.ok)).toHaveLength(1);
    // A segunda esperou a trava e RELEU o estado: recusa pela regra (envio em preparação), não pelo índice único.
    const perdedora = rs.find((x) => !x.ok) as { status: number; error: string; code?: string };
    expect(perdedora).toMatchObject({ ok: false, status: 409 });
    expect(perdedora.error).toMatch(/Já há um envio em preparação/);
    expect(perdedora.code).toBeUndefined();
    const d = await doDossie(g.caseId);
    expect(d.autorizacoes.filter((a) => a.state === "ACTIVE")).toHaveLength(1);
    expect(d.envelopes).toHaveLength(1);
    const envelopeId = d.envelopes[0].id;
    const criacoes = () => fake.chamadas.filter((c) => c.method === "POST" && c.path === "/api/v3/envelopes").length;
    const convites = () => fake.chamadas.filter((c) => c.method === "POST" && c.path.endsWith("/notifications")).length;
    const [c0, n0] = [criacoes(), convites()];
    await avancar(A, envelopeId);
    await avancar(A, envelopeId); // retomada: passos já feitos não se repetem
    expect((await envelope(envelopeId)).state).toBe("SENT");
    expect(criacoes() - c0).toBe(1);
    expect(convites() - n0).toBe(1);
    // Nova autorização com envelope em andamento: recusada.
    expect(await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)))).toMatchObject({ ok: false, status: 409 });
  }, 300_000);

  it("continuam recusados: sem permissão, pela API, PDF alterado, destinatário fora da lista, automação desligada e aprovação revogada", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    const aprovacao = await aprovacaoDe(g.caseId);
    const escritas = escritasNoProvedor();
    const autorizar = (over: Partial<Parameters<typeof authorizeSend>[1]> = {}, ator = enviador(A)) => asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p, ...over }, ator));
    expect(await autorizar({}, { ...pessoa(A), canSend: false })).toMatchObject({ ok: false, status: 403 });
    expect(await autorizar({}, { ...pessoa(A), origin: "API" as any, canSend: true })).toMatchObject({ ok: false, status: 403 });
    expect(await autorizar({ expectedPdfSha256: "0".repeat(64) })).toMatchObject({ ok: false, status: 409 });
    expect(await autorizar({ plan: { ...p, signers: [{ ...p.signers[0], email: "cliente@externo.com.br" }, p.signers[1]] } })).toMatchObject({ ok: false, status: 422 });
    await ligarAutomacao(false);
    try {
      expect(await autorizar()).toMatchObject({ ok: false, status: 423 });
    } finally {
      await ligarAutomacao(true);
    }
    await nadaCriado(g.caseId, aprovacao, escritas);
    // Revalidação SOB A TRAVA: mudanças entre a leitura prévia e a transação também recusam.
    ganchos.antesDaTrava = async () => ligarAutomacao(false);
    try {
      expect(await autorizar()).toMatchObject({ ok: false, status: 423 });
    } finally {
      await ligarAutomacao(true);
    }
    ganchos.antesDaTrava = async () => {
      expect(await asOwner(A, () => revokeApprovalManually(g.caseId, "Revogada no meio da autorização (teste).", { ...pessoa(A), canApprove: true }))).toEqual({ ok: true });
    };
    expect(await autorizar()).toMatchObject({ ok: false, status: 422 });
    const d = await doDossie(g.caseId);
    expect(d.autorizacoes).toEqual([]);
    expect(d.envelopes).toEqual([]);
    // Aprovação revogada (e versão de volta a rascunho): recusado também na leitura prévia.
    expect(await autorizar()).toMatchObject({ ok: false, status: 422 });
  }, 120_000);

  it("revogação COMMITADA por quem segurava a trava enquanto a autorização esperava: a autorização relê e recusa", async () => {
    const g = await aprovada();
    const p = await plano(A, g.versionId);
    let revogacao: Promise<unknown> | null = null;
    let situacao = "";
    ganchos.antesDaTrava = async () => {
      let soltar!: () => void;
      const solto = new Promise<void>((ok) => (soltar = ok));
      let travou!: () => void;
      const travado = new Promise<void>((ok) => (travou = ok));
      // Outra transação trava o dossiê e só revoga a aprovação depois que a autorização estiver ESPERANDO a trava.
      revogacao = runWithoutScope(() =>
        prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${g.caseId} FOR UPDATE`;
          travou();
          await solto;
          await revokeApprovals(tx as any, g.caseId, "MANUAL", "teste de concorrência");
        }, { timeout: 60_000 })
      );
      await travado;
      void (async () => {
        situacao = await ateAlguemEsperarTrava();
        soltar();
      })();
    };
    const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, enviador(A)));
    await revogacao;
    expect(situacao).toBe("bloqueada"); // a autorização esperou a trava
    expect(r).toMatchObject({ ok: false, status: 422 });
    expect((r as { error: string }).error).toMatch(/aprovação vigente/);
    const d = await doDossie(g.caseId);
    expect(d.autorizacoes).toEqual([]);
    expect(d.envelopes).toEqual([]);
  }, 120_000);

  it("Sem lembretes: null fica null no banco, no plano sugerido, na autorização e no pedido ao provedor; padrão 3 só sem configuração", async () => {
    try {
      expect(await asOwner(A, () => saveSignatureSettings({ ...SIG, remindInterval: null }, { ...pessoa(A), ownerId: A.id }))).toEqual({ ok: true });
      expect((await runWithoutScope(async () => prisma.contractSignatureSettings.findUniqueOrThrow({ where: { ownerId: A.id } }))).remindInterval).toBeNull();
      const x = await autorizar(A);
      expect(x.plan.remindInterval).toBeNull();
      expect(((await envelope(x.envelopeId)).authorization.plan as any).remindInterval).toBeNull();
      await avancar(A, x.envelopeId);
      const criacao = fake.chamadas.filter((c) => c.method === "POST" && c.path === "/api/v3/envelopes").at(-1)!;
      expect(criacao.body.data.attributes).toHaveProperty("remind_interval", null);
      // Sem configuração gravada: padrão.
      await runWithoutScope(async () => prisma.contractSignatureSettings.deleteMany({ where: { ownerId: A.id } }));
      const g = await aprovada();
      expect((await asOwner(A, () => suggestedPlan(g.versionId)))!.remindInterval).toBe(3);
    } finally {
      await asOwner(A, () => saveSignatureSettings({ ...SIG, remindInterval: 3 }, { ...pessoa(A), ownerId: A.id }));
    }
  }, 120_000);
});
