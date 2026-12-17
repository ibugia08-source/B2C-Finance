import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * DRIVE FORA DA JORNADA (25/10/2026) — política central DESLIGADA por padrão.
 * Banco de testes local, dados sintéticos, Clicksign SIMULADA e Google SIMULADO (conexão "ativa" sem rede,
 * para provar que nem com Google conectado e pasta vinculada algo vai ao Drive). Nada real é tocado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));
const ganchos = vi.hoisted(() => ({ googleOk: true }));
vi.mock("@/lib/google/connection", async (orig) => {
  const real = await orig<typeof import("@/lib/google/connection")>();
  return {
    ...real,
    connectionStatus: async (...a: Parameters<typeof real.connectionStatus>) => {
      const r = await real.connectionStatus(...a);
      return ganchos.googleOk ? ({ ...r, configured: true, state: "ACTIVE", features: { ...(r as any).features, drive: true } } as typeof r) : r;
    },
  };
});

import { createHash, createHmac, randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";
import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { advanceEnvelope, authorizeSend, saveConnection, saveSignatureSettings, suggestedPlan } from "@/lib/clicksign/send";
import { processEventNow, queueAutoArchive, receiveClicksignWebhook } from "@/lib/clicksign/events";
import { deriveArchiveState, derivePrivateFiles, privateFilesStatus, refreshEnvelopeArchiveState, refreshStaleArchiveStates } from "@/lib/clicksign/archive-state";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { claimSpecificTask, claimTask, enqueueTasks, recoverExpiredLeases } from "@/lib/contract-automation/engine";
import { executeOperation } from "@/lib/contract-automation/operations";
import { setOperationAdapterForTests } from "@/lib/contract-automation/adapters";
import { requestArtifactArchive, requestClientFolderCreation } from "@/lib/contract-integrations/drive";
import { archiveVersionDocuments, requestGoogleDocsCopy } from "@/lib/contract-integrations/version-documents";
import { CONTRACT_DRIVE_ARCHIVE_ENV, contractDriveArchiveEnabled, disabledDriveDisposition, DRIVE_DISABLED_CODE, DRIVE_DISABLED_UNCERTAIN_CODE } from "@/lib/contract-integrations/drive-policy";
import { putFile } from "@/lib/storage";
import { NextRequest } from "next/server";
import { GET as artefatoAssinado } from "@/app/api/contratos/artefatos/[artifactId]/route";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const TOKEN = "tok_sandbox_valido_1234567890";
const SEGREDO = "segredo-hmac-webhook-teste-123456";
const CONTA = "conta-sandbox-teste";
const EMAILS = ["cliente.sintetico@teste.b2c.local", "assinatura@teste.b2c.local"];

let A: TestOwner;
let modelo: any;
let fake: FakeClicksign;
let pub = "";
let chamadasDrive = 0;
let inicioTeste = new Date();
const pessoa = (o: TestOwner) => ({ id: o.id, label: o.email, origin: "UI" as const });
const quem = { userId: "", email: "" };

async function aprovada() {
  const r = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — Cliente Sintético Sem Drive", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!r.ok) throw new Error(r.error);
  const pdf = Buffer.from(`%PDF-1.4\n% sem drive ${r.versionId}\n`);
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
const envelope = (id: string) => runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id } }));
async function enviado() {
  const g = await aprovada();
  const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
  p.signers[0] = { ...p.signers[0], email: EMAILS[0], name: "Cliente Sintético" };
  const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan: p }, { ...pessoa(A), canSend: true }));
  if (!r.ok) throw new Error(r.error);
  await asOwner(A, () => advanceEnvelope(r.envelopeId, { userId: A.id, email: A.email }));
  const e = await envelope(r.envelopeId);
  expect(e.state).toBe("SENT");
  return { ...g, envelopeId: r.envelopeId, e };
}
function corpo(name: string, e: { externalDocumentId: string | null; id: string }, email?: string) {
  return JSON.stringify({
    event: { name, data: { ...(email ? { signer: { email, key: "chave-desconhecida" } } : {}), account: { key: CONTA } }, occurred_at: new Date().toISOString() },
    document: { key: e.externalDocumentId, status: "running", metadata: { b2c_envelope: e.id }, downloads: { signed_file_url: "/x.pdf" } },
  });
}
async function webhook(raw: string) {
  const r = await receiveClicksignWebhook({ publicId: pub, rawBody: raw, hmac: `sha256=${createHmac("sha256", SEGREDO).update(raw).digest("hex")}`, eventHeader: null });
  if (r.process) await processEventNow(r.process.ownerId, r.process.taskId);
}
/** Cliente com pasta do Drive vinculada e validada (sintética): mesmo assim, nada vai ao Drive. */
async function comPastaDoCliente(caseId: string) {
  const cli = await asOwner(A, async () => prisma.client.create({ data: { name: `Cliente Sem Drive ${randomBytes(3).toString("hex")}`, status: "ACTIVE" } }));
  await runWithoutScope(async () => {
    await prisma.contractCase.update({ where: { id: caseId }, data: { clientId: cli.id } });
    await prisma.contractDriveRoot.upsert({ where: { ownerId: A.id }, create: { ownerId: A.id, connectionId: "conexao-sintetica", folderId: "raiz-homolog", environment: "HOMOLOGATION", canAddChildren: true }, update: {} });
    await prisma.clientDriveFolder.create({ data: { ownerId: A.id, clientId: cli.id, rootFolderId: "raiz-homolog", folderId: `pasta-${cli.id}`, folderName: "Pasta sintética", origin: "LINKED", state: "ACTIVE", canAddChildren: true } });
  });
  return cli.id;
}
async function concluido(opts: { semZip?: boolean; comPasta?: boolean } = {}) {
  const x = await enviado();
  if (opts.comPasta !== false) await comPastaDoCliente(x.caseId);
  for (const em of EMAILS) await webhook(corpo("sign", x.e, em));
  fake.publicarAssinados(x.e.externalEnvelopeId!, { semZip: opts.semZip });
  await webhook(corpo("auto_close", x.e));
  return x;
}
const tarefasDrive = (desde = new Date(0)) => runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { ownerId: A.id, kind: { in: ["drive_archive_artifact", "drive_ensure_folder"] }, createdAt: { gte: desde } } }));

beforeAll(async () => {
  delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  process.env.CLICKSIGN_INITIAL_INVITE = "notify";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  quem.userId = A.id;
  quem.email = A.email;
  modelo = await criarModelo(A);
  await runWithoutScope(async () => {
    const ws = (await prisma.workspace.findUnique({ where: { ownerId: A.id } })) ?? (await prisma.workspace.create({ data: { name: `WS ${A.email}`, ownerId: A.id } }));
    await prisma.featureFlag.upsert({ where: { workspaceId_key: { workspaceId: ws.id, key: "contract_automation" } }, create: { workspaceId: ws.id, key: "contract_automation", enabled: true }, update: { enabled: true } });
  });
  const c = await asOwner(A, () => saveConnection({ environment: "sandbox", token: TOKEN, webhookSecret: SEGREDO, accountKey: CONTA }, { ...pessoa(A), ownerId: A.id }));
  if (!c.ok) throw new Error(c.error);
  pub = c.publicId!;
  await asOwner(A, () => saveSignatureSettings({ providerSignerName: "Signatário Agência Teste", providerSignerEmail: EMAILS[1], providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: 3 }, { ...pessoa(A), ownerId: A.id }));
});
beforeEach(() => {
  chamadasDrive = 0;
  inicioTeste = new Date();
  // Qualquer tentativa de executar o adaptador do Drive é registrada (e não faz nada externo).
  for (const kind of ["drive_archive_artifact", "drive_ensure_folder"] as const) {
    setOperationAdapterForTests(kind, { implemented: true, selfReconciling: true, async run() { chamadasDrive++; return { type: "SUCCEEDED", externalId: "nao-deveria" }; } });
  }
});
afterEach(async () => {
  setOperationAdapterForTests("drive_archive_artifact", null);
  setOperationAdapterForTests("drive_ensure_folder", null);
  delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
  fake.limparFalhas();
});
afterAll(async () => {
  setClicksignHttpForTests(null);
  await runWithoutScope(async () => {
    const ws = await prisma.workspace.findUnique({ where: { ownerId: A.id } });
    if (ws) {
      await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
      await prisma.workspace.delete({ where: { id: ws.id } });
    }
  });
  delete process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
  delete process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS;
  await destroyOwner(A);
  await limparArquivos();
});

describe("política central", () => {
  it("desligada por padrão; só liga com o valor exato \"true\"", () => {
    expect(contractDriveArchiveEnabled({})).toBe(false);
    for (const v of ["1", "TRUE", "yes", "on", " true", ""]) expect(contractDriveArchiveEnabled({ [CONTRACT_DRIVE_ARCHIVE_ENV]: v })).toBe(false);
    expect(contractDriveArchiveEnabled({ [CONTRACT_DRIVE_ARCHIVE_ENV]: "true" })).toBe(true);
  });
  it("destino de tarefa antiga: sem efeito iniciado cancela, efeito incerto concilia, concluído só fecha", () => {
    expect(disabledDriveDisposition(null)).toBe("CANCEL");
    expect(disabledDriveDisposition("NEW")).toBe("CANCEL");
    expect(disabledDriveDisposition("FAILED")).toBe("CANCEL");
    expect(disabledDriveDisposition("SUCCEEDED")).toBe("FINISH");
    expect(disabledDriveDisposition("IN_FLIGHT")).toBe("RECONCILE");
    expect(disabledDriveDisposition("UNKNOWN")).toBe("RECONCILE");
  });
});

describe("assinatura e coleta concluem sem Drive", () => {
  it("Google conectado e pasta vinculada: arquivos privados completos, envelope STORED_PRIVATE (nunca DRIVE_SYNCED), nenhuma tarefa do Drive nem financeira", async () => {
    const x = await concluido();
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect((await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: x.versionId } }))).status).toBe("SIGNED");
    expect(e.signedArtifactId && e.evidenceArtifactId && e.eventsLogArtifactId).toBeTruthy();
    expect(e.archiveState).toBe("STORED_PRIVATE");
    expect(e.archiveError).toBeNull();
    expect(await tarefasDrive(inicioTeste)).toHaveLength(0);
    expect(chamadasDrive).toBe(0);
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { kind: "finance_link_schedule", versionId: x.versionId } }))).toBe(0);
    const arts = await runWithoutScope(async () => prisma.contractArtifact.findMany({ where: { id: { in: [e.signedArtifactId!, e.evidenceArtifactId!] } } }));
    expect(arts.every((a) => a.archiveState === "NOT_REQUESTED" && !a.driveFileId)).toBe(true);
    expect(await asOwner(A, () => privateFilesStatus(x.envelopeId))).toEqual({ state: "COMPLETE", missing: [], note: null });
    // Retomada da coleta e a "agenda" não mudam nada: idempotente e sem Drive.
    expect(await asOwner(A, () => queueAutoArchive(x.envelopeId))).toEqual({ queued: 0, pending: null, disabled: true });
    expect(await asOwner(A, () => refreshStaleArchiveStates())).toBe(0);
    expect((await envelope(x.envelopeId)).archiveState).toBe("STORED_PRIVATE");
    expect(await tarefasDrive(inicioTeste)).toHaveLength(0);
  });

  it("ZIP não disponibilizado: assinatura vale, mas arquivos privados PENDENTES (nunca concluído) e sem Drive", async () => {
    const x = await concluido({ semZip: true });
    const e = await envelope(x.envelopeId);
    expect(e.state).toBe("COMPLETED");
    expect(e.evidenceArtifactId).toBeNull();
    expect(e.archiveState).toBe("STORED_PRIVATE");
    expect(e.archiveError).toMatch(/pacote de evidências/);
    const st = (await asOwner(A, () => privateFilesStatus(x.envelopeId)))!;
    expect(st.state).toBe("PENDING");
    expect(st.missing.join(" ")).toMatch(/ZIP/);
    expect(await tarefasDrive(inicioTeste)).toHaveLength(0);
  });
});

describe("arquivos privados: derivação da conclusão", () => {
  const base = { id: "env1", ownerId: "o1", caseId: "c1", versionId: "v1", state: "COMPLETED", archiveState: "STORED_PRIVATE", archiveError: null, signedArtifactId: "a1", evidenceArtifactId: "a2", eventsLogArtifactId: "a3" };
  const art = (id: string, role: string, format: string, suf: string, over: Record<string, unknown> = {}) => ({ id, caseId: "c1", versionId: "v1", role, format, mimeType: "x", sha256: "a".repeat(64), storagePath: `contract-artifacts/o1/signed/env1${suf}`, ownerId: "o1", ...over });
  const tres = [art("a1", "SIGNED", "PDF", "-assinado.pdf"), art("a2", "EVIDENCE", "BINARY", "-evidencias.zip"), art("a3", "EVIDENCE", "JSON", "-eventos.json")];
  it("três coerentes → COMPLETE; envelope não concluído → NOT_SIGNED; baixando → COLLECTING", () => {
    expect(derivePrivateFiles(base, tres).state).toBe("COMPLETE");
    expect(derivePrivateFiles({ ...base, state: "SENT" }, tres).state).toBe("NOT_SIGNED");
    expect(derivePrivateFiles({ ...base, archiveState: "DOWNLOAD_PENDING", evidenceArtifactId: null }, tres).state).toBe("COLLECTING");
  });
  it("ZIP ausente, registro não encontrado, JSON no lugar do ZIP ou de outro envelope → PENDING", () => {
    expect(derivePrivateFiles({ ...base, evidenceArtifactId: null }, tres)).toMatchObject({ state: "PENDING", missing: [expect.stringMatching(/ZIP.*ainda não guardado/)] });
    expect(derivePrivateFiles({ ...base, evidenceArtifactId: "sumiu" }, tres).missing[0]).toMatch(/não encontrado/);
    expect(derivePrivateFiles({ ...base, evidenceArtifactId: "a3" }, tres).missing[0]).toMatch(/não confere/);
    expect(derivePrivateFiles(base, [tres[0], art("a2", "EVIDENCE", "BINARY", "-evidencias.zip", { caseId: "outro" }), tres[2]]).state).toBe("PENDING");
    expect(derivePrivateFiles({ ...base, archiveState: "DOWNLOAD_ERROR", archiveError: "falhou", eventsLogArtifactId: null }, tres)).toMatchObject({ state: "PENDING", note: "falhou" });
  });
  it("rótulo com Drive desligado: tudo no Drive continua DRIVE_SYNCED (histórico); parcial/na fila vira STORED_PRIVATE; incerto concilia", () => {
    const it_ = (archiveState: string, taskState: string | null = null) => ({ label: archiveState, archiveState, taskState, lastErrorCode: null });
    const off = { driveEnabled: false };
    expect(deriveArchiveState([it_("SYNCED"), it_("SYNCED")], off)).toEqual({ state: "DRIVE_SYNCED", error: null });
    expect(deriveArchiveState([it_("NOT_REQUESTED"), it_("NOT_REQUESTED")], off)).toEqual({ state: "STORED_PRIVATE", error: null });
    expect(deriveArchiveState([it_("PENDING", "PENDING"), it_("NOT_REQUESTED")], off)).toEqual({ state: "STORED_PRIVATE", error: null });
    expect(deriveArchiveState([it_("SYNCED"), it_("NOT_REQUESTED")], off)).toMatchObject({ state: "STORED_PRIVATE", error: expect.stringMatching(/histórico/) });
    expect(deriveArchiveState([it_("SYNCED"), it_("MISSING")], off)).toMatchObject({ state: "STORED_PRIVATE", error: expect.stringMatching(/Ausente/) });
    expect(deriveArchiveState([it_("PENDING", "NEEDS_RECONCILIATION"), it_("NOT_REQUESTED")], off)).toMatchObject({ state: "DRIVE_PENDING", error: expect.stringMatching(/incerto/) });
    // Ligado (padrão da função): o comportamento antigo continua.
    expect(deriveArchiveState([it_("PENDING", "PENDING"), it_("SYNCED")])).toEqual({ state: "DRIVE_QUEUED", error: null });
  });
});

describe("tarefas antigas do Drive com a política desligada", () => {
  /** Simula o legado: artefato pedido ao Drive (PENDING) e tarefa na fila, como antes da mudança. */
  async function legado(over: { opState?: "IN_FLIGHT" | "UNKNOWN" | "SUCCEEDED" | "FAILED" } = {}) {
    const x = await concluido();
    const e = await envelope(x.envelopeId);
    const ids = [e.signedArtifactId!, e.evidenceArtifactId!];
    await runWithoutScope(async () => {
      await prisma.contractArtifact.updateMany({ where: { id: { in: ids } }, data: { archiveState: "PENDING", driveFolderId: "pasta-legada" } });
      await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DRIVE_QUEUED" } });
    });
    await runWithoutScope(async () => enqueueTasks(prisma as any, ids.map((id) => ({ ownerId: A.id, channel: "OPERATION" as const, kind: "drive_archive_artifact", caseId: x.caseId, versionId: null, businessKey: `drive_archive:${id}` }))));
    const tarefas = await runWithoutScope(async () => prisma.contractAutomationTask.findMany({ where: { kind: "drive_archive_artifact", businessKey: { in: ids.map((i) => `drive_archive:${i}`) } }, orderBy: { businessKey: "asc" } }));
    if (over.opState) {
      await runWithoutScope(async () => prisma.contractProviderOperation.create({ data: { ownerId: A.id, taskId: tarefas[0].id, operationType: "drive_archive_artifact", businessKey: tarefas[0].businessKey, requestHash: "h", state: over.opState!, attempts: 1 } }));
    }
    return { ...x, ids, tarefas };
  }
  const executar = async (taskId: string) => {
    const c = await claimSpecificTask({ ownerId: A.id, taskId, executionId: `ui-${randomBytes(4).toString("hex")}` });
    expect(c).not.toBeNull();
    return asOwner(A, () => executeOperation({ taskId: c!.id, leaseToken: c!.leaseToken, actor: { label: A.email, origin: "UI", actorId: A.id } }));
  };
  const tarefa = (id: string) => runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id } }));

  it("o n8n não reserva tarefa do Drive (adormecida, intacta)", async () => {
    const l = await legado();
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, channel: "OPERATION", state: { in: ["PENDING", "RETRY_SCHEDULED"] }, id: { notIn: l.tarefas.map((t) => t.id) } }, data: { state: "CANCELED" } }));
    const c = await asOwner(A, () => claimTask({ ownerId: A.id, channel: "OPERATION", executionId: "n8n-teste", claimKey: `k-${randomBytes(4).toString("hex")}`, leaseSeconds: 60 }));
    expect(c).toBeNull();
    for (const t of l.tarefas) expect((await tarefa(t.id)).state).toBe("PENDING");
    // Ligado (controle): a mesma fila volta a entregar a tarefa.
    process.env[CONTRACT_DRIVE_ARCHIVE_ENV] = "true";
    const c2 = await asOwner(A, () => claimTask({ ownerId: A.id, channel: "OPERATION", executionId: "n8n-teste", claimKey: `k-${randomBytes(4).toString("hex")}`, leaseSeconds: 60 }));
    expect(l.tarefas.map((t) => t.id)).toContain(c2?.id);
  });

  it("execução manual sem efeito iniciado: CANCELED sem upload, artefato volta a não pedido, rótulo vira STORED_PRIVATE com auditoria; sem repetição", async () => {
    const l = await legado();
    for (const t of l.tarefas) expect((await executar(t.id)).taskState).toBe("CANCELED");
    expect(chamadasDrive).toBe(0);
    for (const t of l.tarefas) expect(await tarefa(t.id)).toMatchObject({ state: "CANCELED", failureCode: DRIVE_DISABLED_CODE });
    const arts = await runWithoutScope(async () => prisma.contractArtifact.findMany({ where: { id: { in: l.ids } } }));
    expect(arts.every((a) => a.archiveState === "NOT_REQUESTED" && a.lastErrorCode === DRIVE_DISABLED_CODE && !a.driveFileId)).toBe(true);
    expect((await envelope(l.envelopeId)).archiveState).toBe("STORED_PRIVATE");
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entityId: l.envelopeId, reason: "SIGNED_ARCHIVE_STATE:STORED_PRIVATE" } }));
    expect(trilha).toHaveLength(1);
    // Nada volta para a fila sozinho.
    expect(await claimSpecificTask({ ownerId: A.id, taskId: l.tarefas[0].id, executionId: "de-novo" })).toBeNull();
  });

  it("operação em voo (resultado incerto): conciliação humana, sem upload e sem cancelar às cegas", async () => {
    const l = await legado({ opState: "IN_FLIGHT" });
    expect((await executar(l.tarefas[0].id)).taskState).toBe("NEEDS_RECONCILIATION");
    expect(chamadasDrive).toBe(0);
    expect(await tarefa(l.tarefas[0].id)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureCode: DRIVE_DISABLED_UNCERTAIN_CODE });
    const op = await runWithoutScope(async () => prisma.contractProviderOperation.findFirstOrThrow({ where: { taskId: l.tarefas[0].id } }));
    expect(op.state).toBe("UNKNOWN");
    const a = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: l.tarefas[0].businessKey.replace("drive_archive:", "") } }));
    expect(a.archiveState).toBe("PENDING"); // não sabemos se foi: fica como estava, para a conferência
  });

  it("operação já concluída no provedor: só fecha a tarefa (sem nova chamada)", async () => {
    const l = await legado({ opState: "SUCCEEDED" });
    expect((await executar(l.tarefas[0].id)).taskState).toBe("COMPLETED");
    expect(chamadasDrive).toBe(0);
  });

  it("reserva vencida: sem efeito em voo → CANCELED; com efeito em voo → conciliação (não confere nem repete)", async () => {
    const l = await legado();
    // Reservas reais (token, claim) que venceram há um minuto.
    for (const t of l.tarefas) expect(await claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `congelou-${t.id}`, leaseSeconds: 60, now: new Date(Date.now() - 120_000) })).not.toBeNull();
    await runWithoutScope(async () => prisma.contractProviderOperation.create({ data: { ownerId: A.id, taskId: l.tarefas[1].id, operationType: "drive_archive_artifact", businessKey: l.tarefas[1].businessKey, requestHash: "h", state: "IN_FLIGHT", attempts: 1 } }));
    expect(await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), { label: "agenda-teste", origin: "JOB" }))).toBeGreaterThanOrEqual(2);
    expect(await tarefa(l.tarefas[0].id)).toMatchObject({ state: "CANCELED", failureCode: DRIVE_DISABLED_CODE });
    expect(await tarefa(l.tarefas[1].id)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureCode: DRIVE_DISABLED_UNCERTAIN_CODE });
    const a0 = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: l.tarefas[0].businessKey.replace("drive_archive:", "") } }));
    expect(a0.archiveState).toBe("NOT_REQUESTED");
    expect(chamadasDrive).toBe(0);
  });

  it("caso histórico já DRIVE_SYNCED continua fiel (recálculo e agenda não o rebaixam)", async () => {
    const x = await concluido();
    const e = await envelope(x.envelopeId);
    await runWithoutScope(async () => {
      await prisma.contractArtifact.updateMany({ where: { id: { in: [e.signedArtifactId!, e.evidenceArtifactId!] } }, data: { archiveState: "SYNCED", driveFileId: "drive-historico", archivedAt: new Date() } });
      await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { archiveState: "DRIVE_SYNCED" } });
    });
    expect(await asOwner(A, () => refreshEnvelopeArchiveState(e.id))).toBe("DRIVE_SYNCED");
    await asOwner(A, () => refreshStaleArchiveStates());
    const depois = await envelope(e.id);
    expect(depois.archiveState).toBe("DRIVE_SYNCED");
    expect(await asOwner(A, () => privateFilesStatus(e.id))).toMatchObject({ state: "COMPLETE" });
  });
});

describe("ações manuais do Drive recusadas no servidor, sem gravar nada", () => {
  it("arquivar artefato/versão, cópia Google Docs e criar pasta de cliente", async () => {
    const inicio = new Date();
    const x = await concluido({ comPasta: true });
    const e = await envelope(x.envelopeId);
    const antes = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.signedArtifactId! } }));
    const actor = { userId: A.id, email: A.email };
    for (const r of [
      await asOwner(A, () => requestArtifactArchive(e.signedArtifactId!, "qualquer", actor)),
      await asOwner(A, () => archiveVersionDocuments(x.versionId, "qualquer", actor)),
      await asOwner(A, () => requestGoogleDocsCopy(x.versionId, "qualquer", actor)),
      await asOwner(A, () => requestClientFolderCreation(antes.clientId!, { confirmNoLegacyFolder: true }, actor)),
    ]) {
      expect(r).toMatchObject({ ok: false, code: DRIVE_DISABLED_CODE });
    }
    expect(await tarefasDrive(inicio)).toHaveLength(0);
    const depois = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.signedArtifactId! } }));
    expect(depois.archiveState).toBe(antes.archiveState);
    expect(depois.updatedAt.getTime()).toBe(antes.updatedAt.getTime());
  });
});

describe("arquivos assinados no Finance: acesso autorizado", () => {
  it("PDF inline e ZIP como anexo para quem tem permissão; log técnico só sob pedido; outro dono 404; arquivo adulterado 409", async () => {
    const x = await concluido();
    const e = await envelope(x.envelopeId);
    const pedir = (dono: TestOwner, id: string, q = "") => asOwner(dono, () => artefatoAssinado(new NextRequest(`http://local/api/contratos/artefatos/${id}${q}`), { params: Promise.resolve({ artifactId: id }) }));
    sessao.viewer = { id: A.id, name: "ADMIN", email: A.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    const pdf = await pedir(A, e.signedArtifactId!);
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(pdf.headers.get("content-disposition")).toMatch(/^inline/);
    expect(pdf.headers.get("cache-control")).toBe("private, no-store");
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await pedir(A, e.signedArtifactId!, "?baixar=1")).headers.get("content-disposition")).toMatch(/^attachment/);
    const zip = await pedir(A, e.evidenceArtifactId!);
    expect(zip.status).toBe(200);
    expect(zip.headers.get("content-disposition")).toMatch(/^attachment/);
    expect((await pedir(A, e.eventsLogArtifactId!)).status).toBe(404);
    expect((await pedir(A, e.eventsLogArtifactId!, "?tecnico=1")).status).toBe(200);
    // Outro dono: nem com o ID.
    const B = await createOwner();
    try {
      sessao.viewer = { ...sessao.viewer, id: B.id, email: B.email };
      expect((await pedir(B, e.signedArtifactId!)).status).toBe(404);
    } finally {
      await destroyOwner(B);
    }
    // Sem sessão.
    sessao.viewer = null;
    expect((await pedir(A, e.signedArtifactId!)).status).toBe(401);
    // Integridade: conteúdo trocado no armazenamento não sai.
    sessao.viewer = { id: A.id, name: "ADMIN", email: A.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    const art = await runWithoutScope(async () => prisma.contractArtifact.findUniqueOrThrow({ where: { id: e.signedArtifactId! } }));
    await putFile(art.storagePath, Buffer.from("%PDF-1.4 adulterado"), "application/pdf");
    expect((await pedir(A, e.signedArtifactId!)).status).toBe(409);
  });
});
