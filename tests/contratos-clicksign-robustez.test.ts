import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  // Banco de testes LOCAL via proxy local com atraso (127.0.0.1:55437 → 127.0.0.1:55432): latência por ida da homologação.
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55437/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55437/b2c_finance_test";
});

/**
 * ENSAIO DE ASSINATURA (24/10/2026) — robustez de eventos, coleta e rótulo do arquivamento.
 * Banco de testes local, dados sintéticos, Clicksign SIMULADA e Drive SIMULADO (adaptador de teste).
 * Nada da homologação é tocado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
/**
 * Ganchos: exceção DEPOIS de a coleta gravar artefatos e estado (antes do arquivamento automático); conexão
 * Google sintética ativa (sem rede); falha na N-ésima chamada de enfileiramento do Drive (dentro da
 * transação); falha na auditoria da troca de rótulo (última escrita).
 */
const ganchos = vi.hoisted(() => ({ falharConexaoGoogle: null as null | Error, googleOk: false, falharEnfileiramentoDrive: 0, chamadasDrive: 0, falharAuditoriaRotulo: "" }));
vi.mock("@/lib/contract-automation/engine", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-automation/engine")>();
  return {
    ...real,
    enqueueTasks: async (...a: Parameters<typeof real.enqueueTasks>) => {
      if (a[1].some((r) => r.kind === "drive_archive_artifact") && ganchos.falharEnfileiramentoDrive && ++ganchos.chamadasDrive === ganchos.falharEnfileiramentoDrive) {
        ganchos.falharEnfileiramentoDrive = 0;
        throw Object.assign(new Error("falha sintética no enfileiramento"), { code: "P2034" });
      }
      return real.enqueueTasks(...a);
    },
  };
});
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      // Só o envelope-alvo (outros envelopes recalculados pela agenda não consomem a falha).
      if (ganchos.falharAuditoriaRotulo && a[1] === "ContractSignatureEnvelope" && a[2] === ganchos.falharAuditoriaRotulo && "archiveState" in a[4]) {
        ganchos.falharAuditoriaRotulo = "";
        throw Object.assign(new Error("falha sintética na auditoria"), { code: "P2028" });
      }
      return real.auditUpdate(...a);
    },
  };
});
vi.mock("@/lib/google/connection", async (orig) => {
  const real = await orig<typeof import("@/lib/google/connection")>();
  return {
    ...real,
    connectionStatus: async (...a: Parameters<typeof real.connectionStatus>) => {
      const f = ganchos.falharConexaoGoogle;
      ganchos.falharConexaoGoogle = null;
      if (f) throw f;
      const r = await real.connectionStatus(...a);
      return ganchos.googleOk ? ({ ...r, configured: true, state: "ACTIVE", features: { ...(r as any).features, drive: true } } as typeof r) : r;
    },
  };
});

import type { Prisma } from "@prisma/client";
import { createHash, createHmac, randomBytes } from "crypto";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";
import { iniciarProxyComAtraso } from "./support/latency-proxy";
import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { advanceEnvelope, authorizeSend, csKey, saveConnection, saveSignatureSettings, suggestedPlan } from "@/lib/clicksign/send";
import { processEventNow, receiveClicksignWebhook } from "@/lib/clicksign/events";
import { deriveArchiveState, refreshEnvelopeArchiveState } from "@/lib/clicksign/archive-state";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { claimSpecificTask, enqueueTasks, recoverExpiredLeases, tick } from "@/lib/contract-automation/engine";
import { executeOperation, safeErrorCode } from "@/lib/contract-automation/operations";
import { setOperationAdapterForTests } from "@/lib/contract-automation/adapters";
import { putFile } from "@/lib/storage";
import { POST as rotaWebhook } from "@/app/api/webhooks/clicksign/[publicId]/route";
import { driveLigadoExplicitamente } from "./support/drive-policy";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const TOKEN = "tok_sandbox_valido_1234567890";
const SEGREDO = "segredo-hmac-webhook-teste-123456";
const CONTA = "conta-sandbox-teste";
const EMAILS = ["cliente.sintetico@teste.b2c.local", "assinatura@teste.b2c.local"];

let A: TestOwner;
let modelo: any;
let fake: FakeClicksign;
let pub = "";
let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>;
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });

async function aprovada() {
  const r = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — Cliente Sintético Robustez", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!r.ok) throw new Error(r.error);
  const pdf = Buffer.from(`%PDF-1.4\n% robustez ${r.versionId}\n`);
  const caminho = `contract-render/${A.id}/${r.versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: r.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(A, () => runDeterministicReview(r.versionId, pessoa(A)));
  const e0 = await asOwner(A, () => approvalEligibility(r.versionId));
  for (const f of e0!.findings.filter((x) => x.policy === "ACCEPT_WITH_JUSTIFICATION" && x.status === "OPEN")) {
    await asOwner(A, () => decideFinding(f.id, { status: "WAIVED", note: `Conferido: ${f.code} não impede este contrato.` }, pessoa(A)));
  }
  const e = (await asOwner(A, () => approvalEligibility(r.versionId)))!;
  expect(await asOwner(A, () => approveVersion({ versionId: r.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] }, { ...pessoa(A), canApprove: true }))).toMatchObject({ ok: true });
  return { caseId: r.caseId, versionId: r.versionId, pdfSha: sha(pdf) };
}
const envelope = (id: string) => runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id }, include: { signers: true } }));
async function enviado() {
  const g = await aprovada();
  const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
  p.signers[0] = { ...p.signers[0], email: EMAILS[0], name: "Cliente Sintético" };
  const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, { ...pessoa(A), canSend: true }));
  if (!r.ok) throw new Error(r.error);
  await asOwner(A, () => advanceEnvelope(r.envelopeId, { userId: A.id, email: A.email }));
  const e = await envelope(r.envelopeId);
  expect(e.state).toBe("SENT");
  return { ...g, envelopeId: e.id, e };
}
function corpo(name: string, e: { externalDocumentId: string | null; id: string }, email?: string, ocorrido = new Date()) {
  return JSON.stringify({
    event: { name, data: { ...(email ? { signer: { email, key: "chave-desconhecida" } } : {}), account: { key: CONTA } }, occurred_at: ocorrido.toISOString() },
    document: { key: e.externalDocumentId, status: "running", metadata: { b2c_envelope: e.id }, downloads: { signed_file_url: "/x.pdf" } },
  });
}
const hmac = (raw: string) => `sha256=${createHmac("sha256", SEGREDO).update(raw).digest("hex")}`;
/** Só grava na inbox (como o ACK do webhook): devolve a tarefa, sem processar. */
async function receber(raw: string) {
  const r = await receiveClicksignWebhook({ publicId: pub, rawBody: raw, hmac: hmac(raw), eventHeader: null });
  expect(r.status).toBe(200);
  return r.process!;
}
const tarefasDe = (envelopeId: string, kind: string) => runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { kind, businessKey: { contains: envelopeId } } }));
const avisos = (envelopeId: string) => runWithoutScope(async () => prisma.contractSignatureNotice.findMany({ where: { envelopeId }, orderBy: { createdAt: "asc" } }));

beforeAll(async () => {
  proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55437 });
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  process.env.CLICKSIGN_INITIAL_INVITE = "notify";
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  modelo = await criarModelo(A);
  await runWithoutScope(async () => {
    const ws = await prisma.workspace.create({ data: { name: `WS ${A.email}`, ownerId: A.id } });
    await prisma.featureFlag.create({ data: { workspaceId: ws.id, key: "contract_automation", enabled: true } });
  });
  const c = await asOwner(A, () => saveConnection({ environment: "sandbox", token: TOKEN, webhookSecret: SEGREDO, accountKey: CONTA }, { ...pessoa(A), ownerId: A.id }));
  if (!c.ok) throw new Error(c.error);
  pub = c.publicId!;
  await asOwner(A, () => saveSignatureSettings({ providerSignerName: "Signatário Agência Teste", providerSignerEmail: EMAILS[1], providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: null }, { ...pessoa(A), ownerId: A.id }));
}, 120_000);
beforeEach(() => {
  proxy.definirAtraso(0);
  fake.limparFalhas();
  Object.assign(ganchos, { falharConexaoGoogle: null, googleOk: false, falharEnfileiramentoDrive: 0, chamadasDrive: 0, falharAuditoriaRotulo: "" });
});
afterEach(async () => {
  proxy.definirAtraso(0);
  setOperationAdapterForTests("drive_archive_artifact", null);
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, state: { in: ["PENDING", "RETRY_SCHEDULED", "LEASED"] } }, data: { state: "CANCELED" } }));
});
afterAll(async () => {
  await runWithoutScope(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId: A.id } });
    if (ws) {
      await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
      await prisma.workspace.delete({ where: { id: ws.id } });
    }
  });
  setClicksignHttpForTests(null);
  delete process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
  delete process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS;
  delete process.env.CLICKSIGN_INITIAL_INVITE;
  await destroyOwner(A);
  await limparArquivos();
  await proxy.fechar();
}, 120_000);

describe("eventos concorrentes com latência (sign / auto_close / document_closed)", () => {
  it("2º sign, auto_close e document_closed processados AO MESMO TEMPO (150 ms por ida): uma conclusão, avisos e coleta uma vez, versão SIGNED, nenhum convite novo", async () => {
    const x = await enviado();
    const convites = fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications;
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[0]))).taskId, { chain: false });
    const t = [await receber(corpo("sign", x.e, EMAILS[1])), await receber(corpo("auto_close", x.e)), await receber(corpo("document_closed", x.e))];
    fake.setSignEvents(EMAILS.map((email) => ({ email, created: new Date().toISOString() })));
    proxy.definirAtraso(150);
    await Promise.all(t.map((p) => processEventNow(A.id, p.taskId, { chain: false })));
    proxy.definirAtraso(0);
    // Quem perdeu a corrida pela reserva fica na fila; a fila completa sem efeito duplicado.
    for (const p of t) await processEventNow(A.id, p.taskId, { chain: false });

    const e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ state: "COMPLETED", archiveState: "DOWNLOAD_PENDING" });
    expect(e.signers.every((s) => s.state === "SIGNED")).toBe(true);
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("SIGNED");
    const n = await avisos(x.envelopeId);
    expect(n.filter((a) => a.kind === "COMPLETION").map((a) => a.recipient).sort()).toEqual([...EMAILS].sort());
    expect(await tarefasDe(x.envelopeId, "clicksign_collect_artifacts")).toHaveLength(1);
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractSignatureEnvelope", entityId: x.envelopeId, field: "state", newValue: "COMPLETED" } }));
    expect(trilha).toHaveLength(1);
    const inbox = await runWithoutScope(async () => prisma.contractIntegrationInbox.findMany({ where: { ownerId: A.id, taskId: { in: t.map((p) => p.taskId) } } }));
    expect(inbox.map((i) => i.state)).toEqual(["PROCESSED", "PROCESSED", "PROCESSED"]);
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { ownerId: A.id, kind: { startsWith: "finance_" } } }))).toBe(0);
    expect(fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications).toBe(convites);
  });

  it("evento atrasado do envelope anterior não rebaixa o resumo do envio mais recente", async () => {
    const x = await enviado();
    const newer = await runWithoutScope(async () => {
      await prisma.contractSignatureEnvelope.update({ where: { id: x.envelopeId }, data: { state: "CANCELED", canceledAt: new Date() } });
      const auth = await prisma.contractSendAuthorization.update({ where: { id: x.e.authorizationId }, data: { state: "CONSUMED" } });
      const { id: _id, ...data } = auth;
      const auth2 = await prisma.contractSendAuthorization.create({ data: { ...data, plan: auth.plan as Prisma.InputJsonValue } });
      const e = await prisma.contractSignatureEnvelope.create({ data: { ownerId: A.id, caseId: x.caseId, versionId: x.versionId, authorizationId: auth2.id, connectionId: x.e.connectionId, environment: "sandbox", state: "COMPLETED", step: "DONE", marker: "ENVELOPE-POSTERIOR", deadlineAt: x.e.deadlineAt, createdAt: new Date(Date.now() + 1000) } });
      await prisma.contractCase.update({ where: { id: x.caseId }, data: { signatureState: "FULLY_SIGNED" } });
      return e;
    });
    await processEventNow(A.id, (await receber(corpo("cancel", x.e))).taskId, { chain: false });
    expect((await runWithoutScope(async () => prisma.contractCase.findUniqueOrThrow({ where: { id: x.caseId } }))).signatureState).toBe("FULLY_SIGNED");
    expect(await runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id: newer.id } }))).toEqual(newer);
    expect((await envelope(x.envelopeId)).state).toBe("CANCELED");
  });

  it("fora de ordem (document_closed antes do último sign) e repetição: não conclui antes da hora; reentrega idêntica é a mesma linha", async () => {
    const x = await enviado();
    fake.setSignEvents([]);
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[0]))).taskId, { chain: false });
    const fechou = corpo("document_closed", x.e);
    await processEventNow(A.id, (await receber(fechou)).taskId, { chain: false });
    expect((await envelope(x.envelopeId)).state).toBe("NEEDS_ATTENTION");
    const dup = await receiveClicksignWebhook({ publicId: pub, rawBody: fechou, hmac: hmac(fechou), eventHeader: null });
    expect(dup).toMatchObject({ status: 200, body: { duplicate: true } });
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[1]))).taskId, { chain: false });
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect((await avisos(x.envelopeId)).filter((a) => a.kind === "COMPLETION")).toHaveLength(2);
  });
});

describe("webhook: processa antes de responder, sem trabalho em segundo plano", () => {
  it("a resposta só sai com o evento já PROCESSADO; a coleta fica na fila (não encadeada na requisição)", async () => {
    const x = await enviado();
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[0]))).taskId, { chain: false });
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[1]))).taskId, { chain: false });
    const raw = corpo("auto_close", x.e);
    const res = await rotaWebhook(new NextRequest(`https://finance.test/api/webhooks/clicksign/${pub}`, { method: "POST", body: raw, headers: { "content-hmac": hmac(raw), "content-type": "application/json" } }), { params: Promise.resolve({ publicId: pub }) });
    // Lido logo que a resposta volta: com o setTimeout antigo o evento ainda estaria RECEIVED aqui.
    expect(res.status).toBe(200);
    const linha = await runWithoutScope(async () => prisma.contractIntegrationInbox.findFirstOrThrow({ where: { ownerId: A.id, eventType: "auto_close", payload: { path: ["b2cEnvelope"], equals: x.envelopeId } } }));
    expect(linha.state).toBe("PROCESSED");
    expect((await envelope(x.envelopeId)).state).toBe("COMPLETED");
    expect((await tarefasDe(x.envelopeId, "clicksign_collect_artifacts")).map((t) => t.state)).toEqual(["PENDING"]);
  });
});

describe("recuperação de lease e de efeito já registrado [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("evento reservado por um processo que congelou: lease vence, a agenda devolve à fila e o reprocessamento é único", async () => {
    const x = await enviado();
    const p = await receber(corpo("sign", x.e, EMAILS[0]));
    const congelado = await claimSpecificTask({ ownerId: A.id, taskId: p.taskId, executionId: "congelado", leaseSeconds: 1 });
    expect(congelado).not.toBeNull();
    // Enquanto o lease vale, ninguém mais pega a tarefa.
    expect(await claimSpecificTask({ ownerId: A.id, taskId: p.taskId, executionId: "outro" })).toBeNull();
    const depois = new Date(Date.now() + 5_000);
    expect(await asOwner(A, () => recoverExpiredLeases(A.id, depois, { label: "agenda-teste", origin: "JOB" }))).toBeGreaterThanOrEqual(1);
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { id: p.taskId, state: { in: ["PENDING", "RETRY_SCHEDULED"] } }, data: { availableAt: new Date(Date.now() - 1000) } }));
    await processEventNow(A.id, p.taskId, { chain: false });
    const s = (await envelope(x.envelopeId)).signers.find((y) => y.email === EMAILS[0])!;
    expect(s.state).toBe("SIGNED");
    // O "congelado" acorda tarde: o lease dele não vale mais e nada é feito de novo.
    const recusa = await executeOperation({ taskId: p.taskId, leaseToken: congelado!.leaseToken, actor: { label: "congelado", origin: "JOB" } }).then(() => null, (err) => err);
    expect([404, 409]).toContain(recusa?.status);
    expect((await envelope(x.envelopeId)).state).toBe("PARTIALLY_SIGNED");
  });

  it("coleta: exceção DEPOIS de guardar os arquivos → código seguro no log/tarefa; a nova tentativa reconhece o efeito (sem baixar, gravar ou arquivar de novo, sem convite)", async () => {
    const x = await enviado();
    const convites = fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications;
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[0]))).taskId, { chain: false });
    await processEventNow(A.id, (await receber(corpo("sign", x.e, EMAILS[1]))).taskId, { chain: false });
    await processEventNow(A.id, (await receber(corpo("auto_close", x.e))).taskId, { chain: false });
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    const cli = await asOwner(A, async () => prisma.client.create({ data: { name: "Cliente Sintético Robustez", status: "ACTIVE" } }));
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: x.caseId }, data: { clientId: cli.id } }));
    const [coleta] = await tarefasDe(x.envelopeId, "clicksign_collect_artifacts");
    ganchos.falharConexaoGoogle = Object.assign(new Error("Transaction already closed: dados internos que não podem ir para o log"), { code: "P2028" });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await processEventNow(A.id, coleta.id);
    const linhas = log.mock.calls.map((c) => String(c[0]));
    log.mockRestore();
    expect(linhas.some((l) => l.includes("kind=clicksign_collect_artifacts") && l.includes("code=P2028"))).toBe(true);
    expect(linhas.join("\n")).not.toMatch(/dados internos/);
    const t1 = (await tarefasDe(x.envelopeId, "clicksign_collect_artifacts"))[0];
    expect(t1).toMatchObject({ state: "RETRY_SCHEDULED", failureClass: "AMBIGUOUS", failureCode: "ADAPTER_EXCEPTION:P2028" });
    const e1 = await envelope(x.envelopeId);
    expect(e1.signedArtifactId && e1.evidenceArtifactId && e1.eventsLogArtifactId).toBeTruthy();
    const downloads = fake.chamadas.filter((c) => c.url.includes("amazonaws")).length;
    const artefatos = await runWithoutScope(async () => prisma.contractArtifact.count({ where: { ownerId: A.id, caseId: x.caseId, role: { in: ["SIGNED", "EVIDENCE"] } } }));

    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t1.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
    await processEventNow(A.id, t1.id);
    expect((await tarefasDe(x.envelopeId, "clicksign_collect_artifacts"))[0]).toMatchObject({ state: "COMPLETED" });
    // A retomada alcançou a etapa do Drive: sem conexão Google nesta suíte → pendência explícita (não "guardado e pronto").
    expect(await envelope(x.envelopeId)).toMatchObject({ archiveState: "DRIVE_PENDING" });
    expect((await envelope(x.envelopeId)).archiveError).toMatch(/Integração Google não configurada/);
    expect(fake.chamadas.filter((c) => c.url.includes("amazonaws")).length).toBe(downloads);
    expect(await runWithoutScope(async () => prisma.contractArtifact.count({ where: { ownerId: A.id, caseId: x.caseId, role: { in: ["SIGNED", "EVIDENCE"] } } }))).toBe(artefatos);
    expect(fake.envelopes.get(x.e.externalEnvelopeId!)!.notifications).toBe(convites);
  });

  it("código seguro: Prisma/provedor/classe; nunca a mensagem", () => {
    expect(safeErrorCode(Object.assign(new Error("segredo"), { code: "P2028" }))).toBe("P2028");
    expect(safeErrorCode(Object.assign(new Error("x"), { code: "CLICKSIGN_UNAVAILABLE" }))).toBe("CLICKSIGN_UNAVAILABLE");
    expect(safeErrorCode(new TypeError("dados de cliente"))).toBe("TypeError");
    expect(safeErrorCode(Object.assign(new Error("x"), { code: "com espaço e dados" }))).toBe("Error");
    expect(safeErrorCode("texto")).toBe("UNKNOWN");
  });
});

describe("rótulo consolidado do arquivamento no Drive [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("derivação: só PDF e ZIP contam; todos SYNCED, parcial, falha e fila", () => {
    const item = (label: string, archiveState: string, taskState: string | null = null, lastErrorCode: string | null = null) => ({ label, archiveState, taskState, lastErrorCode });
    expect(deriveArchiveState([item("PDF assinado", "SYNCED", "COMPLETED"), item("pacote Clicksign (ZIP)", "SYNCED", "COMPLETED")])).toEqual({ state: "DRIVE_SYNCED", error: null });
    expect(deriveArchiveState([item("PDF assinado", "SYNCED", "COMPLETED"), item("pacote Clicksign (ZIP)", "PENDING", "PENDING")])).toEqual({ state: "DRIVE_QUEUED", error: null });
    const parcial = deriveArchiveState([item("PDF assinado", "SYNCED", "COMPLETED"), item("pacote Clicksign (ZIP)", "PENDING", "NEEDS_ATTENTION")])!;
    expect(parcial.state).toBe("DRIVE_PENDING");
    expect(parcial.error).toMatch(/pacote Clicksign \(ZIP\) \(NEEDS_ATTENTION\).*Já no Drive: PDF assinado/);
    expect(deriveArchiveState([item("PDF assinado", "ERROR", "COMPLETED", "DRIVE_MD5_MISMATCH"), item("pacote Clicksign (ZIP)", "BLOCKED", null, "CLIENT_FOLDER_CHANGED")])!.error).toMatch(/DRIVE_MD5_MISMATCH.*CLIENT_FOLDER_CHANGED/);
    expect(deriveArchiveState([item("PDF assinado", "NOT_REQUESTED")])).toBeNull();
    expect(deriveArchiveState([])).toBeNull();
  });

  /** Envelope concluído com os 3 arquivos guardados no privado e PDF+ZIP na fila do Drive (como queueAutoArchive). */
  async function arquivosNaFila() {
    const x = await enviado();
    for (const em of EMAILS) await processEventNow(A.id, (await receber(corpo("sign", x.e, em))).taskId, { chain: false });
    await processEventNow(A.id, (await receber(corpo("auto_close", x.e))).taskId, { chain: false });
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    const [coleta] = await tarefasDe(x.envelopeId, "clicksign_collect_artifacts");
    await processEventNow(A.id, coleta.id);
    const e = await envelope(x.envelopeId);
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    await runWithoutScope(async () => {
      await prisma.contractArtifact.updateMany({ where: { id: { in: ids } }, data: { archiveState: "PENDING", driveFolderId: "pasta-teste" } });
      await enqueueTasks(prisma as any, ids.map((id) => ({ ownerId: A.id, channel: "OPERATION" as const, kind: "drive_archive_artifact", caseId: x.caseId, versionId: null, businessKey: `drive_archive:${id}` })));
      await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DRIVE_QUEUED", archiveError: null } });
    });
    return { ...x, ids, jsonId: e.eventsLogArtifactId! };
  }
  /** Drive SIMULADO: o adaptador de teste marca o artefato como o Drive real faria (sem rede). */
  function driveSimulado(falhar: Set<string>) {
    const enviados: string[] = [];
    setOperationAdapterForTests("drive_archive_artifact", {
      implemented: true, selfReconciling: true,
      async run(ctx) {
        const id = ctx.task.businessKey.replace("drive_archive:", "");
        if (falhar.has(id)) return { type: "FAILED", failureClass: "DATA", code: "DRIVE_UPLOAD_FORBIDDEN" };
        enviados.push(id);
        await runWithoutScope(async () => prisma.contractArtifact.update({ where: { id }, data: { archiveState: "SYNCED", driveFileId: `drive-${id}`, archivedAt: new Date(), lastErrorCode: null } }));
        return { type: "SUCCEEDED", externalId: `drive-${id}` };
      },
    });
    return enviados;
  }
  const rodarDrive = async (ids: string[]) => {
    for (const id of ids) {
      const t = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: `drive_archive:${id}` } }));
      const c = await claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `drive-${id}-${randomBytes(4).toString("hex")}` });
      if (c) await asOwner(A, () => executeOperation({ taskId: c.id, leaseToken: c.leaseToken, actor: { label: "drive-teste", origin: "JOB" } }));
    }
  };

  it("os dois arquivos sincronizados → DRIVE_SYNCED; JSON de eventos continua só no privado", async () => {
    const x = await arquivosNaFila();
    const enviados = driveSimulado(new Set());
    await rodarDrive(x.ids);
    expect(enviados.sort()).toEqual([...x.ids].sort());
    const e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ archiveState: "DRIVE_SYNCED", archiveError: null });
    expect(await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: x.jsonId } }))).toMatchObject({ visibility: "PRIVATE_ONLY", archiveState: "NOT_REQUESTED", driveFileId: null });
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { businessKey: `drive_archive:${x.jsonId}` } }))).toBe(0);
  });

  it("parcial (PDF ok, ZIP na fila) → DRIVE_QUEUED; ZIP com falha final → DRIVE_PENDING com motivo; retomada → DRIVE_SYNCED sem reenviar o PDF", async () => {
    const x = await arquivosNaFila();
    const [pdf, zip] = x.ids;
    let enviados = driveSimulado(new Set([zip]));
    await rodarDrive([pdf]);
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_QUEUED");
    await rodarDrive([zip]);
    let e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_PENDING");
    expect(e.archiveError).toMatch(/pacote Clicksign \(ZIP\).*Já no Drive: PDF assinado/);

    // Retomada (o que “Arquivar no Drive agora” faz depois de resolver): só o ZIP volta à fila.
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { businessKey: `drive_archive:${zip}` }, data: { state: "PENDING", attempt: 0, availableAt: new Date(Date.now() - 1000) } }));
    await runWithoutScope(async () => prisma.contractProviderOperation.updateMany({ where: { businessKey: `drive_archive:${zip}` }, data: { state: "FAILED" } }));
    enviados = driveSimulado(new Set());
    await rodarDrive([pdf, zip]);
    expect(enviados).toEqual([zip]);
    e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ archiveState: "DRIVE_SYNCED", archiveError: null });
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractSignatureEnvelope", entityId: x.envelopeId, field: "archiveState" }, orderBy: { createdAt: "asc" } }));
    expect(trilha.map((l) => l.newValue)).toEqual(expect.arrayContaining(["DRIVE_PENDING", "DRIVE_SYNCED"]));
  });

  it("rótulo que ficou para trás (caso do ensaio: PDF e ZIP SYNCED, envelope DRIVE_QUEUED): a agenda corrige sem nenhuma tarefa ou envio novo", async () => {
    const x = await arquivosNaFila();
    await runWithoutScope(async () => {
      await prisma.contractArtifact.updateMany({ where: { id: { in: x.ids } }, data: { archiveState: "SYNCED", archivedAt: new Date() } });
      await prisma.contractAutomationTask.updateMany({ where: { businessKey: { in: x.ids.map((i) => `drive_archive:${i}`) } }, data: { state: "COMPLETED", completedAt: new Date() } });
    });
    const doEnvelope = { ownerId: A.id, OR: [{ kind: "drive_archive_artifact" }, { businessKey: { contains: x.envelopeId } }] };
    const tarefasAntes = await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: doEnvelope }));
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_QUEUED");
    await asOwner(A, () => tick(A.id, { label: "agenda-teste", origin: "JOB" }));
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_SYNCED");
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: doEnvelope }))).toBe(tarefasAntes);
    // Idempotente.
    expect(await asOwner(A, () => refreshEnvelopeArchiveState(x.envelopeId))).toBe("DRIVE_SYNCED");
  });
});

// ===========================================================================
// Revisão independente de 24/10/2026: retomada depois do Storage, ZIP ausente, auditoria atômica
// ===========================================================================

/** Pasta do cliente vinculada e validada sob uma raiz de HOMOLOGAÇÃO (dados sintéticos). */
async function prepararDrive(caseId: string) {
  const cli = await asOwner(A, async () => prisma.client.create({ data: { name: `Cliente Drive ${randomBytes(3).toString("hex")}`, status: "ACTIVE" } }));
  await runWithoutScope(async () => {
    await prisma.contractCase.update({ where: { id: caseId }, data: { clientId: cli.id } });
    await prisma.contractDriveRoot.upsert({ where: { ownerId: A.id }, create: { ownerId: A.id, connectionId: "conexao-sintetica", folderId: "raiz-homolog", environment: "HOMOLOGATION", canAddChildren: true }, update: {} });
    await prisma.clientDriveFolder.create({ data: { ownerId: A.id, clientId: cli.id, rootFolderId: "raiz-homolog", folderId: `pasta-${cli.id}`, folderName: "Pasta sintética", origin: "LINKED", state: "ACTIVE", canAddChildren: true } });
  });
  ganchos.googleOk = true;
}
async function concluido(opts: { semZip?: boolean } = {}) {
  const x = await enviado();
  for (const em of EMAILS) await processEventNow(A.id, (await receber(corpo("sign", x.e, em))).taskId, { chain: false });
  await processEventNow(A.id, (await receber(corpo("auto_close", x.e))).taskId, { chain: false });
  fake.publicarAssinados(x.e.externalEnvelopeId!, { semZip: opts.semZip });
  return x;
}
const coletar = async (envelopeId: string) => {
  for (const t of await tarefasDe(envelopeId, "clicksign_collect_artifacts")) {
    if (["PENDING", "RETRY_SCHEDULED"].includes(t.state)) {
      await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { availableAt: new Date(Date.now() - 1000) } }));
      await processEventNow(A.id, t.id);
    }
  }
};
const tarefasDrive = (ids: string[]) => runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { kind: "drive_archive_artifact", businessKey: { in: ids.map((i) => `drive_archive:${i}`) } } }));
const downloadsDe = (tipo: "signed" | "zip") => fake.chamadas.filter((c) => c.url.includes(`/${tipo}/`)).length;
function driveOk() {
  const enviados: string[] = [];
  setOperationAdapterForTests("drive_archive_artifact", {
    implemented: true, selfReconciling: true,
    async run(ctx) {
      const id = ctx.task.businessKey.replace("drive_archive:", "");
      enviados.push(id);
      await runWithoutScope(async () => prisma.contractArtifact.update({ where: { id }, data: { archiveState: "SYNCED", driveFileId: `drive-${id}`, archivedAt: new Date(), lastErrorCode: null } }));
      return { type: "SUCCEEDED", externalId: `drive-${id}` };
    },
  });
  return enviados;
}
async function sincronizar(ids: string[]) {
  for (const t of await tarefasDrive(ids)) {
    if (!["PENDING", "RETRY_SCHEDULED"].includes(t.state)) continue;
    const c = await claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `drive-${randomBytes(4).toString("hex")}` });
    if (c) await asOwner(A, () => executeOperation({ taskId: c.id, leaseToken: c.leaseToken, actor: { label: "drive-teste", origin: "JOB" } }));
  }
}

describe("revisão: retomada da etapa do Drive depois do Storage [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("falha ANTES de enfileirar: a retomada enfileira PDF e ZIP (não o JSON), sem novo download/gravação; depois sincroniza → DRIVE_SYNCED", async () => {
    const x = await concluido();
    await prepararDrive(x.caseId);
    ganchos.falharConexaoGoogle = Object.assign(new Error("x"), { code: "P2028" });
    await coletar(x.envelopeId);
    let e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("STORED_PRIVATE");
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    expect(await tarefasDrive(ids)).toHaveLength(0);
    const [pdf0, zip0] = [downloadsDe("signed"), downloadsDe("zip")];
    const artefatos = await runWithoutScope(async () => prisma.contractArtifact.count({ where: { ownerId: A.id, caseId: x.caseId, role: { in: ["SIGNED", "EVIDENCE"] } } }));

    await coletar(x.envelopeId); // retomada (mesma tarefa, nova tentativa)
    e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_QUEUED");
    expect((await tarefasDrive(ids)).map((t) => t.state)).toEqual(["PENDING", "PENDING"]);
    expect(await tarefasDrive([e.eventsLogArtifactId!])).toHaveLength(0);
    expect([downloadsDe("signed"), downloadsDe("zip")]).toEqual([pdf0, zip0]);
    expect(await runWithoutScope(async () => prisma.contractArtifact.count({ where: { ownerId: A.id, caseId: x.caseId, role: { in: ["SIGNED", "EVIDENCE"] } } }))).toBe(artefatos);

    const enviados = driveOk();
    await sincronizar(ids);
    await sincronizar(ids);
    expect(enviados.sort()).toEqual([...ids].sort());
    expect(await envelope(x.envelopeId)).toMatchObject({ archiveState: "DRIVE_SYNCED", archiveError: null });
    expect(await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.eventsLogArtifactId! } }))).toMatchObject({ visibility: "PRIVATE_ONLY", archiveState: "NOT_REQUESTED", driveFileId: null });
  });

  it("falha PARCIAL no enfileiramento (2º artefato): tudo desfeito; a retomada enfileira os dois uma única vez", async () => {
    const x = await concluido();
    await prepararDrive(x.caseId);
    ganchos.falharEnfileiramentoDrive = 2;
    await coletar(x.envelopeId);
    let e = await envelope(x.envelopeId);
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    expect(e.archiveState).toBe("STORED_PRIVATE");
    expect(await tarefasDrive(ids)).toHaveLength(0);
    expect((await runWithoutScope(async () => prisma.contractArtifact.findMany({ where: { id: { in: ids } } }))).map((a) => a.archiveState)).toEqual(["NOT_REQUESTED", "NOT_REQUESTED"]);
    expect((await tarefasDe(x.envelopeId, "clicksign_collect_artifacts"))[0]).toMatchObject({ state: "RETRY_SCHEDULED", failureCode: "ADAPTER_EXCEPTION:P2034" });
    await coletar(x.envelopeId);
    e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_QUEUED");
    expect(await tarefasDrive(ids)).toHaveLength(2);
  });

  it("duas coletas concorrentes na retomada (150 ms por ida): uma tarefa por artefato e uma única troca de rótulo auditada", async () => {
    const x = await concluido();
    await prepararDrive(x.caseId);
    ganchos.falharConexaoGoogle = Object.assign(new Error("x"), { code: "P2028" });
    await coletar(x.envelopeId);
    let e = await envelope(x.envelopeId);
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    // Segunda tarefa de coleta (como “Baixar de novo”/agenda) disputando a mesma retomada.
    await enqueueTasks(prisma as any, [{ ownerId: A.id, channel: "OPERATION", kind: "clicksign_collect_artifacts", caseId: x.caseId, versionId: null, businessKey: csKey.collect(x.envelopeId, 2) }]);
    const tarefas = await tarefasDe(x.envelopeId, "clicksign_collect_artifacts");
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { id: { in: tarefas.map((t) => t.id) } }, data: { availableAt: new Date(Date.now() - 1000) } }));
    const pdf0 = downloadsDe("signed");
    proxy.definirAtraso(150);
    await Promise.all(tarefas.map((t) => processEventNow(A.id, t.id)));
    proxy.definirAtraso(0);
    e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_QUEUED");
    expect(await tarefasDrive(ids)).toHaveLength(2);
    expect(downloadsDe("signed")).toBe(pdf0);
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractSignatureEnvelope", entityId: x.envelopeId, field: "archiveState", newValue: "DRIVE_QUEUED" } }));
    expect(trilha).toHaveLength(1);
  });

  it("sem conexão/pasta: pendência explícita (DRIVE_PENDING), coleta concluída e nenhuma tarefa de arquivo", async () => {
    const x = await concluido();
    await coletar(x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ archiveState: "DRIVE_PENDING" });
    expect(e.archiveError).toMatch(/Dossiê sem cliente vinculado|Integração Google não configurada/);
    expect(await tarefasDrive([e.signedArtifactId!, e.evidenceArtifactId!])).toHaveLength(0);
    expect((await tarefasDe(x.envelopeId, "clicksign_collect_artifacts"))[0]).toMatchObject({ state: "COMPLETED" });
  });
});

describe("revisão: ZIP ausente ou não encontrado nunca vira “PDF e pacote arquivados” [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("ZIP não disponibilizado: PDF no Drive → DRIVE_PENDING com a ausência; chegada posterior do ZIP baixa SÓ o ZIP e sincroniza → DRIVE_SYNCED", async () => {
    const x = await concluido({ semZip: true });
    await prepararDrive(x.caseId);
    await coletar(x.envelopeId);
    let e = await envelope(x.envelopeId);
    expect(e.evidenceArtifactId).toBeNull();
    expect(e.archiveError).toMatch(/zip/i);
    const pdfId = e.signedArtifactId!;
    expect(await tarefasDrive([pdfId])).toHaveLength(1);
    driveOk();
    await sincronizar([pdfId]);
    e = await envelope(x.envelopeId);
    expect(e.archiveState).toBe("DRIVE_PENDING");
    expect(e.archiveError).toMatch(/Já no Drive: PDF assinado\. Ausente: pacote Clicksign \(ZIP\)/);
    // O agendamento também não “promove” o rótulo.
    await asOwner(A, () => tick(A.id, { label: "agenda-teste", origin: "JOB" }));
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_PENDING");

    // O Clicksign passa a oferecer o pacote: “Baixar de novo” → baixa só o ZIP.
    fake.publicarAssinados(x.e.externalEnvelopeId!);
    const [pdf0, zip0] = [downloadsDe("signed"), downloadsDe("zip")];
    const { retryCollect } = await import("@/lib/clicksign/events");
    expect(await asOwner(A, () => retryCollect(x.envelopeId))).toMatchObject({ ok: true });
    await coletar(x.envelopeId);
    e = await envelope(x.envelopeId);
    expect([downloadsDe("signed") - pdf0, downloadsDe("zip") - zip0]).toEqual([0, 1]);
    expect(e.signedArtifactId).toBe(pdfId);
    expect(e.evidenceArtifactId).toBeTruthy();
    expect(e.archiveState).toBe("DRIVE_QUEUED");
    const enviados = driveOk();
    await sincronizar([pdfId, e.evidenceArtifactId!]);
    expect(enviados).toEqual([e.evidenceArtifactId]);
    expect(await envelope(x.envelopeId)).toMatchObject({ archiveState: "DRIVE_SYNCED", archiveError: null });
    expect(await tarefasDrive([pdfId])).toHaveLength(1);
    expect(await tarefasDrive([e.eventsLogArtifactId!])).toHaveLength(0);
  });

  it("artefato referenciado e não encontrado (ID sem registro ou o JSON privado no lugar do ZIP): pendência, nunca sincronizado", async () => {
    const x = await concluido();
    await prepararDrive(x.caseId);
    await coletar(x.envelopeId);
    driveOk();
    let e = await envelope(x.envelopeId);
    await sincronizar([e.signedArtifactId!, e.evidenceArtifactId!]);
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_SYNCED");
    for (const ref of ["artefato-inexistente", e.eventsLogArtifactId!]) {
      await runWithoutScope(async () => prisma.contractSignatureEnvelope.update({ where: { id: x.envelopeId }, data: { evidenceArtifactId: ref, archiveState: "DRIVE_QUEUED" } }));
      expect(await asOwner(A, () => refreshEnvelopeArchiveState(x.envelopeId))).toBe("DRIVE_PENDING");
      e = await envelope(x.envelopeId);
      expect(e.archiveError).toMatch(/pacote Clicksign \(ZIP\) — registro do arquivo não encontrado/);
    }
    expect(await tarefasDrive([e.eventsLogArtifactId!])).toHaveLength(0);
  });

  it("derivação pura: ausente/não encontrado com o resto sincronizado, na fila ou nada pedido", () => {
    const it = (label: string, archiveState: string, taskState: string | null = null) => ({ label, archiveState, taskState, lastErrorCode: null });
    expect(deriveArchiveState([it("PDF assinado", "SYNCED"), it("pacote Clicksign (ZIP)", "MISSING")])!.state).toBe("DRIVE_PENDING");
    expect(deriveArchiveState([it("PDF assinado", "PENDING", "PENDING"), it("pacote Clicksign (ZIP)", "MISSING")])).toMatchObject({ state: "DRIVE_QUEUED", error: expect.stringMatching(/Ausente: pacote Clicksign/) });
    expect(deriveArchiveState([it("PDF assinado", "SYNCED"), it("pacote Clicksign (ZIP)", "NOT_FOUND")])!.error).toMatch(/registro do arquivo não encontrado/);
    expect(deriveArchiveState([it("PDF assinado", "NOT_REQUESTED"), it("pacote Clicksign (ZIP)", "MISSING")])).toBeNull();
  });
});

describe("revisão: troca de rótulo e auditoria atômicas [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  async function sincronizadoComRotuloAntigo() {
    const x = await concluido();
    await prepararDrive(x.caseId);
    await coletar(x.envelopeId);
    const e = await envelope(x.envelopeId);
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    await runWithoutScope(async () => {
      await prisma.contractArtifact.updateMany({ where: { id: { in: ids } }, data: { archiveState: "SYNCED", archivedAt: new Date() } });
      await prisma.contractAutomationTask.updateMany({ where: { businessKey: { in: ids.map((i) => `drive_archive:${i}`) } }, data: { state: "COMPLETED", completedAt: new Date() } });
    });
    return x;
  }
  const trilhaSync = (envelopeId: string) => runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractSignatureEnvelope", entityId: envelopeId, field: "archiveState", newValue: "DRIVE_SYNCED" } }));

  it("falha na última escrita (auditoria): troca desfeita; a retomada troca e audita uma vez", async () => {
    const x = await sincronizadoComRotuloAntigo();
    ganchos.falharAuditoriaRotulo = x.envelopeId;
    await expect(asOwner(A, () => refreshEnvelopeArchiveState(x.envelopeId))).rejects.toMatchObject({ code: "P2028" });
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_QUEUED");
    expect(await trilhaSync(x.envelopeId)).toHaveLength(0);
    expect(await asOwner(A, () => refreshEnvelopeArchiveState(x.envelopeId))).toBe("DRIVE_SYNCED");
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_SYNCED");
    expect(await trilhaSync(x.envelopeId)).toHaveLength(1);
  });

  it("agenda com falha na auditoria: rótulo não muda sem trilha; o próximo tick corrige com uma auditoria", async () => {
    const x = await sincronizadoComRotuloAntigo();
    ganchos.falharAuditoriaRotulo = x.envelopeId;
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await asOwner(A, () => tick(A.id, { label: "agenda-teste", origin: "JOB" }));
    log.mockRestore();
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_QUEUED");
    expect(await trilhaSync(x.envelopeId)).toHaveLength(0);
    await asOwner(A, () => tick(A.id, { label: "agenda-teste", origin: "JOB" }));
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_SYNCED");
    expect(await trilhaSync(x.envelopeId)).toHaveLength(1);
  });

  it("concorrência (3 recálculos ao mesmo tempo, 150 ms por ida): uma troca e uma auditoria", async () => {
    const x = await sincronizadoComRotuloAntigo();
    proxy.definirAtraso(150);
    const r = await Promise.all([1, 2, 3].map(() => asOwner(A, () => refreshEnvelopeArchiveState(x.envelopeId))));
    proxy.definirAtraso(0);
    expect(r.filter((s) => s === "DRIVE_SYNCED").length).toBeGreaterThanOrEqual(1);
    expect((await envelope(x.envelopeId)).archiveState).toBe("DRIVE_SYNCED");
    expect(await trilhaSync(x.envelopeId)).toHaveLength(1);
  });
});
