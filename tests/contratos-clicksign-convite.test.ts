import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * ENVIO CLICKSIGN — SOLICITAÇÃO INICIAL DE ASSINATURA (incidente do sandbox, 23/10/2026).
 *
 * Homologação: no modo não verificado a ativação concluiu o envio (DONE) e gravou
 * INITIAL_INVITE/ACTIVATION/UNVERIFIED sem chamar o provedor; o passo de notificação pulava qualquer
 * INITIAL_INVITE. Aqui o estado é refeito no banco de testes LOCAL (tests/support/db) com a Clicksign
 * SIMULADA (tests/support/fake-clicksign, respostas no formato documentado de /notifications) — NÃO é
 * a Clicksign real. Nada da homologação é tocado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
/** Queda DEPOIS do POST aceito e ANTES do commit: falha na auditoria da troca do marcador (dentro da transação). */
const ganchos = vi.hoisted(() => ({ quedaNaGravacao: false }));
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      if (a[1] === "ContractSignatureNotice" && ganchos.quedaNaGravacao) {
        ganchos.quedaNaGravacao = false;
        throw new Error("queda simulada antes do commit");
      }
      return real.auditUpdate(...a);
    },
  };
});

import { createHash, randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { fakeClicksign, type FakeClicksign } from "./support/fake-clicksign";
import { setClicksignHttpForTests } from "@/lib/clicksign/http";
import { advanceEnvelope, authorizeSend, csKey, saveConnection, saveSignatureSettings, skipNotifyStep, suggestedPlan } from "@/lib/clicksign/send";
import { authorizeInitialInviteRequest, initialInvitePreview } from "@/lib/clicksign/invite-recovery";
import { readInviteAnswer } from "@/lib/clicksign/invite-core";
import { sendReminder } from "@/lib/clicksign/notices";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { approvalEligibility, approveVersion, revokeApprovals } from "@/lib/contract-review/approval";
import { putFile } from "@/lib/storage";
import { tick, claimSpecificTask, recoverExpiredLeases } from "@/lib/contract-automation/engine";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
const SIG = { providerSignerName: "Signatário Agência Teste", providerSignerEmail: "assinatura@teste.b2c.local", providerSignerRole: "Sócio", defaultSubject: "", defaultMessage: "", defaultDeadlineDays: 15, remindInterval: null };

let A: TestOwner;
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
  const r = await asOwner(o, () => generateCaseDocument({ template: modelo, name: "Contrato — Cliente Sintético Convite", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: o.id, email: o.email } }));
  if (!r.ok) throw new Error(r.error);
  const pdf = Buffer.from(`%PDF-1.4\n% convite ${r.versionId}\n`);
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

const avancar = (envelopeId: string) => asOwner(A, () => advanceEnvelope(envelopeId, { userId: A.id, email: A.email }));
const envelope = (id: string) => runWithoutScope(async () => prisma.contractSignatureEnvelope.findUniqueOrThrow({ where: { id }, include: { signers: { orderBy: { email: "asc" } }, authorization: true, notices: true } }));
const tarefaNotificar = (envelopeId: string) => runWithoutScope(async () => prisma.contractAutomationTask.findFirst({ where: { kind: "clicksign_notify", businessKey: csKey.notify(envelopeId) } }));
const operacaoNotificar = (envelopeId: string) => runWithoutScope(async () => prisma.contractProviderOperation.findFirst({ where: { operationType: "clicksign_notify", businessKey: csKey.notify(envelopeId) } }));
const posts = (re: RegExp) => fake.chamadas.filter((c) => c.method === "POST" && re.test(c.path)).length;
const GERAL = /^\/api\/v3\/envelopes\/[^/]+\/notifications$/;
const POR_SIGNATARIO = /^\/api\/v3\/envelopes\/[^/]+\/signers\/[^/]+\/notifications$/;

/**
 * Envelope ATIVO no modo não verificado. `marcador: true` refaz o estado gravado pelo código publicado
 * (5d97049): step DONE + INITIAL_INVITE/ACTIVATION/UNVERIFIED sem chamada ao provedor.
 */
async function ativo(opts: { marcador?: boolean } = {}) {
  delete process.env.CLICKSIGN_INITIAL_INVITE;
  const g = await aprovada();
  const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
  const plan = { ...p, remindInterval: null, signers: [{ ...p.signers[0], name: "Cliente Sintético Convite", email: "cliente.sintetico@teste.b2c.local" }, p.signers[1]] };
  const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan }, enviador(A)));
  if (!r.ok) throw new Error(r.error);
  await avancar(r.envelopeId);
  let e = await envelope(r.envelopeId);
  expect(e).toMatchObject({ state: "SENT", step: "INVITE_PENDING", notifiedAt: null });
  if (opts.marcador) {
    await runWithoutScope(async () => {
      await prisma.contractSignatureNotice.create({ data: { ownerId: A.id, envelopeId: e.id, kind: "INITIAL_INVITE", origin: "ACTIVATION", status: "UNVERIFIED", note: "Comportamento não verificado: confira na caixa de teste se chegou exatamente UM convite." } });
      await prisma.contractSignatureEnvelope.update({ where: { id: e.id }, data: { step: "DONE" } });
    });
    e = await envelope(r.envelopeId);
  }
  const externo = fake.envelopes.get(e.externalEnvelopeId!)!;
  return { ...g, envelopeId: e.id, e, externo };
}
const pedido = (x: Awaited<ReturnType<typeof ativo>>, marcadorId: string | null, over: Record<string, unknown> = {}) => ({
  envelopeId: x.envelopeId, expectedPlanHash: x.e.authorization.planHash, expectedExternalEnvelopeId: x.e.externalEnvelopeId!, expectedMarkerNoticeId: marcadorId, consent: true,
  note: "Conferidas as duas caixas de teste: só chegou aviso de prazo.", ...over,
});
const pedir = (x: Awaited<ReturnType<typeof ativo>>, marcadorId: string | null, over: Record<string, unknown> = {}, ator: any = enviador(A)) =>
  asOwner(A, () => authorizeInitialInviteRequest(x.caseId, pedido(x, marcadorId, over) as any, ator));
const previa = (envelopeId: string) => asOwner(A, () => initialInvitePreview(envelopeId));
/** O que a agenda (n8n → tick) e o botão “Retomar passos pendentes” fazem: libera RETRY_SCHEDULED e avança. */
async function tickERetomada(envelopeId: string) {
  await tick(A.id, { label: "agenda-teste", origin: "JOB" }, new Date(Date.now() + 3 * 3600_000));
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { businessKey: { contains: envelopeId }, state: "RETRY_SCHEDULED" }, data: { availableAt: new Date(Date.now() - 1000) } }));
  await avancar(envelopeId);
}

/** Fotografia do que NÃO pode mudar: envelope/documento/signatários/requisitos externos, plano, aprovação. */
async function preservado(x: Awaited<ReturnType<typeof ativo>>) {
  const e = await envelope(x.envelopeId);
  const ap = await runWithoutScope(async () => prisma.contractApproval.findFirstOrThrow({ where: { id: e.authorization.approvalId } }));
  return {
    externalEnvelopeId: e.externalEnvelopeId, externalDocumentId: e.externalDocumentId, deadlineAt: e.deadlineAt.toISOString(), activatedAt: e.activatedAt?.toISOString(),
    planHash: e.authorization.planHash, authorization: e.authorization.state, approval: ap.state,
    signers: e.signers.map((s) => [s.email, s.name, s.externalSignerId, s.qualificationRequirementId, s.authRequirementId]),
    provider: { envelopes: fake.envelopes.size, documents: x.externo.documents.length, signers: x.externo.signers.length, requirements: x.externo.requirements.length, status: x.externo.attributes.status },
  };
}

beforeAll(async () => {
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  fake = fakeClicksign();
  setClicksignHttpForTests(fake.http);
  A = await createOwner();
  modelo = await criarModelo(A);
  await ligarAutomacao(A, true);
  const c = await asOwner(A, () => saveConnection({ environment: "sandbox", token: "tok_sandbox_valido_1234567890", webhookSecret: "segredo-hmac-webhook-teste-123456", accountKey: "conta-sandbox-teste" }, { ...pessoa(A), ownerId: A.id }));
  if (!c.ok) throw new Error(c.error);
  expect(await asOwner(A, () => saveSignatureSettings(SIG, { ...pessoa(A), ownerId: A.id }))).toEqual({ ok: true });
}, 120_000);
beforeEach(() => {
  fake.limparFalhas();
  ganchos.quedaNaGravacao = false;
});
afterEach(async () => {
  await ligarAutomacao(A, true);
  await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { ownerId: A.id, state: { in: ["PENDING", "RETRY_SCHEDULED"] } }, data: { state: "CANCELED" } }));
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
  await destroyOwner(A);
  await limparArquivos();
}, 120_000);

describe("resposta documentada de /notifications (sem banco)", () => {
  const ok = (summary: unknown, extra: Record<string, unknown> = {}) => ({ status: 200, json: { data: { id: "n1", type: "notifications", attributes: { summary, ...extra } } } });
  it("só notified=true explícito por signatário esperado conta; lacunas e estranhos são INCOMPLETOS", () => {
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: true }, { signer_id: "b", notified: true }]), ["a", "b"])).toEqual({ kind: "ALL", ref: "n1", accepted: ["a", "b"] });
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: true }, { signer_id: "b", notified: false }]), ["a", "b"])).toEqual({ kind: "PARTIAL", ref: "n1", accepted: ["a"], refused: ["b"] });
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: true }]), ["a", "b"])).toEqual({ kind: "INCOMPLETE", reason: "MISSING_SIGNER" });
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: true }, { signer_id: "x", notified: true }]), ["a"])).toEqual({ kind: "INCOMPLETE", reason: "UNEXPECTED_SIGNER" });
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: "sim" }]), ["a"])).toEqual({ kind: "INCOMPLETE", reason: "MALFORMED_ENTRY" });
    expect(readInviteAnswer(ok([{ signer_id: "a", notified: true }, { signer_id: "a", notified: true }]), ["a"])).toEqual({ kind: "INCOMPLETE", reason: "DUPLICATED_SIGNER" });
    expect(readInviteAnswer({ status: 200, json: { data: { id: "n1", attributes: {} } } }, ["a"])).toEqual({ kind: "INCOMPLETE", reason: "NO_SUMMARY" });
    expect(readInviteAnswer({ status: 200, json: {}, unreadable: true }, ["a"])).toEqual({ kind: "INCOMPLETE", reason: "UNREADABLE" });
    expect(readInviteAnswer({ status: 200, json: { data: [] } }, ["a"])).toEqual({ kind: "INCOMPLETE", reason: "NO_DATA" });
    expect(readInviteAnswer({ status: 200, json: { data: { attributes: { summary: [] } }, errors: [{ detail: "x" }] } }, ["a"])).toEqual({ kind: "INCOMPLETE", reason: "ERRORS_IN_2XX" });
  });
});

describe("modo não verificado: ativado ≠ solicitado", () => {
  it("ativação não grava convite nem notifica; a tela mostra PENDENTE; lembrete NÃO substitui o convite inicial", async () => {
    const g0 = posts(/notifications$/);
    const x = await ativo();
    expect(x.e.notices).toEqual([]);
    expect(posts(/notifications$/) - g0).toBe(0);
    expect(await tarefaNotificar(x.envelopeId)).toBeNull();
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "PENDING", markerNoticeId: null, blockers: [] });
    const lem = await asOwner(A, () => sendReminder(x.envelopeId, enviador(A)));
    expect(lem).toMatchObject({ ok: false });
    expect(lem.ok ? "" : lem.error).toMatch(/não substitui o convite inicial/);
    expect(posts(/notifications$/) - g0).toBe(0);
  });
});

describe("recuperação do marcador ACTIVATION/UNVERIFIED (envelope já ativo)", () => {
  it("sem chamada prévia: UM pedido geral; marcador vira o registro do pedido aceito (mesmo id, antes na auditoria); envelope, documento, signatários, requisitos, prazo, plano e aprovação preservados", async () => {
    const x = await ativo({ marcador: true });
    const marcador = x.e.notices[0];
    const p0 = await previa(x.envelopeId);
    expect(p0).toMatchObject({ situation: "MARKER_ONLY", markerNoticeId: marcador.id, blockers: [] });
    expect(p0!.label).toMatch(/NÃO é prova de solicitação/);
    const antes = await preservado(x);
    const [envAntes, patchAntes, g0, ps0] = [posts(/^\/api\/v3\/envelopes$/), fake.chamadas.filter((c) => c.method === "PATCH").length, posts(GERAL), posts(POR_SIGNATARIO)];

    const r = await pedir(x, marcador.id);
    expect(r).toEqual({ ok: true, envelopeId: x.envelopeId });
    const t = (await tarefaNotificar(x.envelopeId))!;
    expect(t.state).toBe("PENDING");
    expect((t.input as any).initialInviteRecovery).toMatchObject({ markerNoticeId: marcador.id, authorizedByLabel: A.email, signerIds: expect.any(Array) });
    expect(posts(GERAL) - g0).toBe(0); // registrar o consentimento não chama o provedor

    await avancar(x.envelopeId);
    expect(posts(GERAL) - g0).toBe(1);
    expect(posts(POR_SIGNATARIO) - ps0).toBe(0);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual(Object.fromEntries(x.e.signers.map((s) => [s.externalSignerId, 1])));
    const e = await envelope(x.envelopeId);
    expect(e).toMatchObject({ step: "DONE", attentionReason: null });
    expect(e.notifiedAt).not.toBeNull();
    expect(e.notices.map((n) => [n.id, n.kind, n.origin, n.status])).toEqual([[marcador.id, "INITIAL_INVITE", "NOTIFY_ENDPOINT", "PROVIDER_ACCEPTED"]]);
    expect(e.notices[0].note).toMatch(/sem prova de entrega/);
    expect(e.notices[0].note).toMatch(/Substitui o marcador da ativação/);
    const trilha = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractSignatureNotice", entityId: marcador.id } }));
    expect(trilha.find((l) => l.field === "status")).toMatchObject({ oldValue: "UNVERIFIED", newValue: "PROVIDER_ACCEPTED" });
    expect(trilha.find((l) => l.field === "origin")).toMatchObject({ oldValue: "ACTIVATION", newValue: "NOTIFY_ENDPOINT" });
    expect(await preservado(x)).toEqual(antes);
    expect([posts(/^\/api\/v3\/envelopes$/), fake.chamadas.filter((c) => c.method === "PATCH").length]).toEqual([envAntes, patchAntes]);
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "ACCEPTED" });

    // Avançar/pedir de novo não reenvia.
    await avancar(x.envelopeId);
    expect(await pedir(x, null)).toMatchObject({ ok: false, code: "INVITE_RECOVERY_BLOCKED" });
    expect(await pedir(x, marcador.id)).toMatchObject({ ok: false, code: "STALE_VIEW" });
    expect(posts(GERAL) - g0).toBe(1);
  });

  it("solicitação pendente SEM marcador (fluxo novo): o pedido cria o registro do convite aceito", async () => {
    const x = await ativo();
    const g0 = posts(GERAL);
    expect(await pedir(x, null)).toMatchObject({ ok: true });
    await avancar(x.envelopeId);
    const e = await envelope(x.envelopeId);
    expect(e.notices.map((n) => [n.kind, n.origin, n.status, n.requestedByLabel])).toEqual([["INITIAL_INVITE", "NOTIFY_ENDPOINT", "PROVIDER_ACCEPTED", A.email]]);
    expect(posts(GERAL) - g0).toBe(1);
  });

  it("convite já ACEITO, pedido INCERTO ou lembrete anterior: recuperação bloqueada, nada gravado nem enviado", async () => {
    for (const [status, origin] of [["PROVIDER_ACCEPTED", "NOTIFY_ENDPOINT"], ["UNCERTAIN", "NOTIFY_ENDPOINT"]] as const) {
      const x = await ativo();
      await runWithoutScope(async () => prisma.contractSignatureNotice.create({ data: { ownerId: A.id, envelopeId: x.envelopeId, kind: "INITIAL_INVITE", origin, status } }));
      const antes = posts(/notifications$/);
      expect(await pedir(x, null)).toMatchObject({ ok: false, code: "INVITE_RECOVERY_BLOCKED" });
      expect(await tarefaNotificar(x.envelopeId)).toBeNull();
      expect(posts(/notifications$/)).toBe(antes);
    }
    const y = await ativo({ marcador: true });
    await runWithoutScope(async () => prisma.contractSignatureNotice.create({ data: { ownerId: A.id, envelopeId: y.envelopeId, kind: "REMINDER", origin: "NOTIFY_ENDPOINT", status: "UNCERTAIN" } }));
    const r = await pedir(y, y.e.notices[0].id);
    expect(r).toMatchObject({ ok: false, code: "INVITE_RECOVERY_BLOCKED" });
    expect(r.ok ? "" : r.error).toMatch(/lembrete/);
    expect(await tarefaNotificar(y.envelopeId)).toBeNull();
  });

  it("sem permissão, fora da tela, sem consentimento, sem nota ou com a tela desatualizada: recusado e nada gravado", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    expect(await pedir(x, m, {}, { ...pessoa(A), canSend: false })).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await pedir(x, m, {}, { id: A.id, label: "n8n", origin: "API", canSend: true })).toMatchObject({ ok: false, code: "FORBIDDEN" });
    expect(await pedir(x, m, { consent: false })).toMatchObject({ ok: false, code: "CONSENT_REQUIRED" });
    expect(await pedir(x, m, { note: "curta" })).toMatchObject({ ok: false, code: "NOTE_REQUIRED" });
    expect(await pedir(x, null)).toMatchObject({ ok: false, code: "STALE_VIEW" });
    expect(await pedir(x, m, { expectedPlanHash: "x".repeat(64) })).toMatchObject({ ok: false, code: "STALE_VIEW" });
    expect(await tarefaNotificar(x.envelopeId)).toBeNull();
  });

  it("C47 desligado: recusa; se desligar depois de autorizado, o passo para sem POST", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    await ligarAutomacao(A, false);
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "AUTOMATION_DISABLED" });
    await ligarAutomacao(A, true);
    expect(await pedir(x, m)).toMatchObject({ ok: true });
    await ligarAutomacao(A, false);
    const antes = posts(/notifications$/);
    await avancar(x.envelopeId);
    expect(posts(/notifications$/)).toBe(antes);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({});
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_ATTENTION", failureCode: "AUTOMATION_DISABLED" });
    expect((await envelope(x.envelopeId)).notices.map((n) => n.status)).toEqual(["UNVERIFIED"]);
  });

  it("aprovação revogada: recusa antes; e, se revogada depois de autorizado, o passo para sem POST e nada é cancelado", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    expect(await pedir(x, m)).toMatchObject({ ok: true });
    await runWithoutScope(async () => revokeApprovals(prisma as any, x.caseId, "MANUAL", "teste: aprovação revogada"));
    await avancar(x.envelopeId);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({});
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_ATTENTION", failureClass: "APPROVAL_REQUIRED" });
    expect(x.externo.attributes.status).toBe("running");
    const y = await ativo({ marcador: true });
    await runWithoutScope(async () => revokeApprovals(prisma as any, y.caseId, "MANUAL", "teste: aprovação revogada"));
    expect(await pedir(y, y.e.notices[0].id)).toMatchObject({ ok: false });
    expect(await tarefaNotificar(y.envelopeId)).toBeNull();
  });

  it("conferência no provedor: envelope fora de running, signatário ausente/duplicado ou consulta incerta → nada gravado", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    x.externo.attributes.status = "closed";
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "PROVIDER_ENVELOPE_NOT_RUNNING" });
    x.externo.attributes.status = "running";
    fake.falhar("list_signers", { corpo: "{}" });
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "PROVIDER_SIGNER_LOOKUP_INCONCLUSIVE" });
    fake.falhar("get_envelope", { timeoutAfter: true });
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "PROVIDER_CHECK_INCONCLUSIVE" });
    const extra = { ...x.externo.signers[0], id: "duplicado-no-provedor" };
    x.externo.signers.push(extra);
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "PROVIDER_SIGNERS_MISMATCH" });
    x.externo.signers.pop();
    expect(await tarefaNotificar(x.envelopeId)).toBeNull();
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({});
  });
});

describe("uma operação lógica por envelope", () => {
  it("duplo clique: duas autorizações simultâneas → uma tarefa, a outra recusada", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    const rs = await Promise.all([pedir(x, m), pedir(x, m)]);
    expect(rs.filter((r) => r.ok)).toHaveLength(1);
    expect(rs.find((r) => !r.ok)).toMatchObject({ ok: false });
    expect(await runWithoutScope(async () => prisma.contractAutomationTask.count({ where: { businessKey: csKey.notify(x.envelopeId) } }))).toBe(1);
  });

  it("workers concorrentes: dois avanços ao mesmo tempo → um POST", async () => {
    const x = await ativo({ marcador: true });
    expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
    const antes = posts(GERAL);
    await Promise.all([avancar(x.envelopeId), avancar(x.envelopeId)]);
    await avancar(x.envelopeId);
    expect(posts(GERAL) - antes).toBe(1);
    expect((await envelope(x.envelopeId)).notices.map((n) => n.status)).toEqual(["PROVIDER_ACCEPTED"]);
  });

  it("timeout depois do POST: INCERTO → conciliação; retomar não repete; recuperação bloqueada; encerrar sem reenviar converte o marcador em INCERTO", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    expect(await pedir(x, m)).toMatchObject({ ok: true });
    fake.falhar("notify", { timeoutAfter: true });
    const antes = posts(GERAL);
    await avancar(x.envelopeId);
    expect(posts(GERAL) - antes).toBe(1);
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION" });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "UNKNOWN" });
    await avancar(x.envelopeId);
    expect(posts(GERAL) - antes).toBe(1);
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "UNCERTAIN" });
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "INVITE_RECOVERY_BLOCKED" });
    expect((await envelope(x.envelopeId)).notifiedAt).toBeNull();
    expect(await asOwner(A, () => skipNotifyStep(x.envelopeId, "Sem resposta; conferir no painel antes de qualquer reenvio.", enviador(A)))).toEqual({ ok: true });
    const e = await envelope(x.envelopeId);
    expect(e.notices.map((n) => [n.id, n.origin, n.status])).toEqual([[m, "NOTIFY_ENDPOINT", "UNCERTAIN"]]);
    expect(posts(GERAL) - antes).toBe(1);
  });

  it("queda DEPOIS do POST aceito e ANTES do commit: nada gravado como aceito, conciliação, sem segundo POST", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    expect(await pedir(x, m)).toMatchObject({ ok: true });
    ganchos.quedaNaGravacao = true;
    const antes = posts(GERAL);
    await avancar(x.envelopeId);
    expect(posts(GERAL) - antes).toBe(1);
    const e = await envelope(x.envelopeId);
    expect(e.notifiedAt).toBeNull();
    expect(e.notices.map((n) => [n.id, n.origin, n.status])).toEqual([[m, "ACTIVATION", "UNVERIFIED"]]); // rollback
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION" });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "UNKNOWN" });
    await avancar(x.envelopeId);
    expect(posts(GERAL) - antes).toBe(1);
  });

  it("processo morto com a operação IN_FLIGHT: reserva expirada é recuperada para conciliação, sem POST", async () => {
    const x = await ativo({ marcador: true });
    expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
    const t = (await tarefaNotificar(x.envelopeId))!;
    await runWithoutScope(async () => prisma.contractProviderOperation.create({ data: { ownerId: A.id, taskId: t.id, operationType: "clicksign_notify", businessKey: csKey.notify(x.envelopeId), requestHash: "x", state: "IN_FLIGHT", attempts: 1 } }));
    const antes = posts(GERAL);
    const lease = await asOwner(A, () => claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: "processo-interrompido" }));
    expect(lease).not.toBeNull();
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: t.id }, data: { leaseExpiresAt: new Date(Date.now() - 1000) } }));
    await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), { label: "agenda-teste", origin: "JOB" }));
    await avancar(x.envelopeId);
    expect(posts(GERAL)).toBe(antes);
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureCode: "LEASE_EXPIRED_DURING_OPERATION" });
  });
});

describe("resultado do provedor", () => {
  it("resposta ilegível ou resumo incompleto depois do POST: INCERTO (conciliação), nenhum signatário marcado, sem repetição", async () => {
    for (const corpoDepois of ["<html>gateway</html>", JSON.stringify({ data: { id: "n", type: "notifications", attributes: { summary: [] } } })]) {
      const x = await ativo({ marcador: true });
      expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
      fake.falhar("notify", { corpoDepois });
      const antes = posts(GERAL);
      await avancar(x.envelopeId);
      await avancar(x.envelopeId);
      expect(posts(GERAL) - antes).toBe(1);
      expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION" });
      expect((await operacaoNotificar(x.envelopeId))!.lastErrorCode).toMatch(/^NOTIFY_RESPONSE_(UNREADABLE|MISSING_SIGNER)$/);
      const e = await envelope(x.envelopeId);
      expect([e.notifiedAt, e.notices.map((n) => n.status)]).toEqual([null, ["UNVERIFIED"]]);
    }
  });

  it("recusa parcial: guarda os aceitos; a nova tentativa pede SÓ para quem faltou (por signatário), sem repetir o pedido geral", async () => {
    const x = await ativo({ marcador: true });
    expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
    const [s1, s2] = x.e.signers.map((s) => s.externalSignerId!);
    fake.recusarNotificacao([s2]);
    const [g0, p0] = [posts(GERAL), posts(POR_SIGNATARIO)];
    await avancar(x.envelopeId);
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "RETRY_SCHEDULED", failureCode: "NOTIFY_PARTIAL" });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "FAILED", checkpoint: { general: "answered", accepted: [s1] } });
    expect((await envelope(x.envelopeId)).notifiedAt).toBeNull();
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "PARTIAL" });

    fake.recusarNotificacao([]);
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { businessKey: csKey.notify(x.envelopeId), state: "RETRY_SCHEDULED" }, data: { availableAt: new Date(Date.now() - 1000) } }));
    await avancar(x.envelopeId);
    expect([posts(GERAL) - g0, posts(POR_SIGNATARIO) - p0]).toEqual([1, 1]);
    expect(fake.chamadas.filter((c) => POR_SIGNATARIO.test(c.path)).at(-1)!.path).toContain(`/signers/${s2}/notifications`);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({ [s1]: 1, [s2]: 1 });
    const e = await envelope(x.envelopeId);
    expect(e.notifiedAt).not.toBeNull();
    expect(e.notices.map((n) => n.status)).toEqual(["PROVIDER_ACCEPTED"]);
  });

  it("modo notify (verificado): fluxo automático continua com um pedido e registro aceito; marcador antigo NÃO é pulado nem tratado como prova", async () => {
    process.env.CLICKSIGN_INITIAL_INVITE = "notify";
    try {
      const g = await aprovada();
      const p = (await asOwner(A, () => suggestedPlan(g.versionId)))!;
      const plan = { ...p, remindInterval: null, signers: [{ ...p.signers[0], name: "Cliente Sintético Convite", email: "cliente.sintetico@teste.b2c.local" }, p.signers[1]] };
      const r = await asOwner(A, () => authorizeSend(g.caseId, { versionId: g.versionId, expectedPdfSha256: g.pdfSha, plan }, enviador(A)));
      if (!r.ok) throw new Error(r.error);
      const antes = posts(GERAL);
      await avancar(r.envelopeId);
      expect(posts(GERAL) - antes).toBe(1);
      expect((await envelope(r.envelopeId)).notices.map((n) => [n.origin, n.status])).toEqual([["NOTIFY_ENDPOINT", "PROVIDER_ACCEPTED"]]);
      // Envelope legado com marcador e tarefa de notificação SEM a recuperação humana: para, sem POST.
      const x = await ativo({ marcador: true });
      process.env.CLICKSIGN_INITIAL_INVITE = "notify";
      await runWithoutScope(async () => prisma.contractAutomationTask.create({ data: { ownerId: A.id, channel: "OPERATION", kind: "clicksign_notify", caseId: x.caseId, versionId: x.versionId, businessKey: csKey.notify(x.envelopeId), maxAttempts: 3 } }));
      const n0 = posts(GERAL);
      await avancar(x.envelopeId);
      expect(posts(GERAL)).toBe(n0);
      expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_ATTENTION", failureCode: "INITIAL_INVITE_MARKER_UNRECONCILED" });
    } finally {
      delete process.env.CLICKSIGN_INITIAL_INVITE;
    }
  });
});

describe("HTTP 503 nos POSTs de notificação (revisão de 23/10/2026)", () => {
  it("pedido GERAL processado e respondido com 503: INCERTO → conciliação; tick, retomada e nova fila NÃO repetem; recuperação e lembrete bloqueados; encerrar não sugere lembrete", async () => {
    const x = await ativo({ marcador: true });
    const m = x.e.notices[0].id;
    expect(await pedir(x, m)).toMatchObject({ ok: true });
    fake.falhar("notify", { statusDepois: 503 });
    const [g0, p0] = [posts(GERAL), posts(POR_SIGNATARIO)];
    await avancar(x.envelopeId);
    expect(posts(GERAL) - g0).toBe(1);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual(Object.fromEntries(x.e.signers.map((s) => [s.externalSignerId, 1]))); // o efeito aconteceu
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureClass: "AMBIGUOUS", failureCode: "NOTIFY_CLICKSIGN_UNAVAILABLE_503" });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "UNKNOWN", lastErrorCode: "NOTIFY_CLICKSIGN_UNAVAILABLE_503" });

    await tickERetomada(x.envelopeId);
    await tickERetomada(x.envelopeId);
    // Mesmo que algo devolva a tarefa à fila, a operação UNKNOWN impede nova chamada.
    await runWithoutScope(async () => prisma.contractAutomationTask.updateMany({ where: { businessKey: csKey.notify(x.envelopeId) }, data: { state: "PENDING", availableAt: new Date(Date.now() - 1000) } }));
    await avancar(x.envelopeId);
    expect([posts(GERAL) - g0, posts(POR_SIGNATARIO) - p0]).toEqual([1, 0]);
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureCode: "PROVIDER_OUTCOME_UNKNOWN" });
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual(Object.fromEntries(x.e.signers.map((s) => [s.externalSignerId, 1])));
    const e = await envelope(x.envelopeId);
    expect([e.notifiedAt, e.notices.map((n) => [n.id, n.status])]).toEqual([null, [[m, "UNVERIFIED"]]]);
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "UNCERTAIN" });
    expect(await pedir(x, m)).toMatchObject({ ok: false, code: "INVITE_RECOVERY_BLOCKED" });
    expect(await asOwner(A, () => sendReminder(x.envelopeId, enviador(A)))).toMatchObject({ ok: false });

    expect(await asOwner(A, () => skipNotifyStep(x.envelopeId, "503 depois do pedido; conferir no painel antes de qualquer decisão.", enviador(A)))).toEqual({ ok: true });
    const f = await envelope(x.envelopeId);
    expect(f.attentionReason).not.toMatch(/lembrete”? se/i);
    expect(f.attentionReason).not.toMatch(/use “Enviar lembrete”/);
    expect(f.attentionReason).toMatch(/Confira no painel do Clicksign/);
    expect(f.attentionReason).toMatch(/não reenvie por outra ação \(nem lembrete\)/);
    expect(f.attentionReason).toMatch(/caixa vazia não prova/);
    expect(f.notices.map((n) => [n.id, n.origin, n.status])).toEqual([[m, "NOTIFY_ENDPOINT", "UNCERTAIN"]]);
    expect(posts(GERAL) - g0).toBe(1);
  });

  it("pedido INDIVIDUAL (retomada de parcial) processado e respondido com 503: aceito anterior preservado, o pendente fica INCERTO, nada repetido", async () => {
    const x = await ativo({ marcador: true });
    expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
    const [s1, s2] = x.e.signers.map((s) => s.externalSignerId!);
    fake.recusarNotificacao([s2]);
    const [g0, p0] = [posts(GERAL), posts(POR_SIGNATARIO)];
    await avancar(x.envelopeId);
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "FAILED", checkpoint: { general: "answered", accepted: [s1] } });

    fake.recusarNotificacao([]);
    fake.falhar("notify_signer", { statusDepois: 503 });
    await tickERetomada(x.envelopeId);
    expect([posts(GERAL) - g0, posts(POR_SIGNATARIO) - p0]).toEqual([1, 1]);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({ [s1]: 1, [s2]: 1 }); // o efeito do individual aconteceu
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION", failureCode: "NOTIFY_CLICKSIGN_UNAVAILABLE_503" });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "UNKNOWN", checkpoint: { general: "answered", accepted: [s1] } });

    await tickERetomada(x.envelopeId);
    await tickERetomada(x.envelopeId);
    expect([posts(GERAL) - g0, posts(POR_SIGNATARIO) - p0]).toEqual([1, 1]);
    expect(fake.notificados(x.e.externalEnvelopeId!)).toEqual({ [s1]: 1, [s2]: 1 });
    expect(await operacaoNotificar(x.envelopeId)).toMatchObject({ state: "UNKNOWN", checkpoint: { accepted: [s1] } });
    expect((await envelope(x.envelopeId)).notifiedAt).toBeNull();
    expect(await previa(x.envelopeId)).toMatchObject({ situation: "UNCERTAIN" });
  });

  it("503 sem efeito também fica INCERTO (o Finance não distingue pela resposta); recusa explícita 429 continua com nova tentativa e um único aceite", async () => {
    const x = await ativo({ marcador: true });
    expect(await pedir(x, x.e.notices[0].id)).toMatchObject({ ok: true });
    fake.falhar("notify", { status: 503 });
    const g0 = posts(GERAL);
    await avancar(x.envelopeId);
    await tickERetomada(x.envelopeId);
    expect(posts(GERAL) - g0).toBe(1);
    expect(await tarefaNotificar(x.envelopeId)).toMatchObject({ state: "NEEDS_RECONCILIATION" });

    const y = await ativo({ marcador: true });
    expect(await pedir(y, y.e.notices[0].id)).toMatchObject({ ok: true });
    fake.falhar("notify", { status: 429 });
    const h0 = posts(GERAL);
    await avancar(y.envelopeId);
    expect(await tarefaNotificar(y.envelopeId)).toMatchObject({ state: "RETRY_SCHEDULED", failureClass: "TRANSIENT" });
    await tickERetomada(y.envelopeId);
    expect(posts(GERAL) - h0).toBe(2);
    expect(fake.notificados(y.e.externalEnvelopeId!)).toEqual(Object.fromEntries(y.e.signers.map((s) => [s.externalSignerId, 1])));
    expect((await envelope(y.envelopeId)).notices.map((n) => n.status)).toEqual(["PROVIDER_ACCEPTED"]);
  });
});
