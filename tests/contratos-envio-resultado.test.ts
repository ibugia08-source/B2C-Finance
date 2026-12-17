import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * RESULTADO DO ENVIO (04/11/2026): a tela só afirma o que o envelope gravado prova.
 * Parte 1 — derivação pura (sem banco). Parte 2 — página e rota SÓ DE LEITURA no banco de testes local,
 * dados SINTÉTICOS (nenhum envio, convite, Clicksign ou cliente real).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return {
    can: (v: any, perm: string) => hasPermission(v, perm),
    requirePagePermission: async (perm: string) => { if (!sessao.viewer || !hasPermission(sessao.viewer, perm)) throw new Error("REDIRECT_ACESSO_RESTRITO"); return sessao.viewer; },
    getViewer: async () => sessao.viewer,
  };
});

import { randomUUID } from "crypto";
import { isValidElement } from "react";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, createMrrClient, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos } from "./support/contracts";
import { deriveSendResult, displayableCode, sendResultHref, type SendSnapshot } from "@/lib/clicksign/send-result-core";
import { csKey } from "@/lib/clicksign/send";
import { GET } from "@/app/api/contratos/dossies/[caseId]/envio/[envelopeId]/route";
import SendResultPage from "@/app/contratos/dossies/[caseId]/envio/[envelopeId]/page";
import { SendResultView } from "@/app/contratos/dossies/[caseId]/envio/[envelopeId]/send-result-view";

// ---------------------------------------------------------------------------------------------------------
// Parte 1 — derivação pura
// ---------------------------------------------------------------------------------------------------------
const T = (h: string) => `2026-11-04T${h}:00.000Z`;
function snap(over: Partial<SendSnapshot> = {}, env: Partial<SendSnapshot["envelope"]> = {}): SendSnapshot {
  return {
    envelope: {
      id: "env1", state: "SENT", environment: "sandbox", marker: "B2C-SINTETICO", externalEnvelopeId: "ext-env-sintetico",
      createdAt: T("12:00"), activatedAt: T("12:02"), notifiedAt: T("12:03"), completedAt: null, canceledAt: null, refusedAt: null,
      deadlineAt: "2026-11-19T12:29:00.000Z", deadlineEventAt: null, ...env,
    },
    caseId: "case1", versionId: "ver1", versionNumber: 1, client: "Cliente Sintético", caseTitle: "Contrato sintético", template: "Modelo sintético",
    signers: [
      { id: "s1", name: "Pessoa Contratante", email: "contratante@exemplo.test", partyRole: "CONTRATANTE", state: "PENDING", externalSignerId: "ext-s1", signedAt: null, refusedAt: null },
      { id: "s2", name: "Pessoa Contratada", email: "contratada@exemplo.test", partyRole: "CONTRATADA", state: "PENDING", externalSignerId: "ext-s2", signedAt: null, refusedAt: null },
    ],
    invite: "ACCEPTED", inviteNotice: { origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED" }, inviteAccepted: [], notifyActive: false, inviteObservedAt: null,
    tasks: [{ kind: "clicksign_notify", businessKey: "cs_notify:env1", state: "COMPLETED", failureClass: null, failureCode: null }],
    ...over,
  };
}
const perm = { canViewPdf: true, canSend: true };
const texto = (x: unknown) => JSON.stringify(x);

describe("derivação do resultado (pura)", () => {
  it("sucesso: convite aceito; data = pedido do convite; prazo para assinatura; recebimento NÃO confirmado", () => {
    const r = deriveSendResult(snap(), perm);
    expect(r.kind).toBe("SENT");
    expect(r.title).toBe("Contrato enviado com sucesso");
    expect(r.when).toEqual({ label: "Enviado em", at: T("12:03") });
    expect(r.deadlineAt).toBe("2026-11-19T12:29:00.000Z");
    expect(r.notice?.text).toBe("O recebimento do e-mail ainda não foi confirmado.");
    expect(r.recipients.map((d) => [d.role, d.invite?.label, d.status.label])).toEqual([["Contratante", "Convite enviado", "Aguardando assinatura"], ["Contratada", "Convite enviado", "Aguardando assinatura"]]);
    expect(texto(r)).not.toMatch(/entregue|recebido com sucesso/i);
    // A data da autorização nunca é a data de envio.
    expect(r.when?.at).not.toBe(T("12:00"));
  });

  it("data de envio: ativação só quando o convite comprovado veio PELA ativação; NOTIFY sem notifiedAt → indisponível", () => {
    const pelaAtivacao = deriveSendResult(snap({ inviteNotice: { origin: "ACTIVATION", status: "PROVIDER_ACCEPTED" } }, { notifiedAt: null }), perm);
    expect(pelaAtivacao.kind).toBe("SENT");
    expect(pelaAtivacao.when).toEqual({ label: "Enviado em", at: T("12:02") });
    const notifySemData = deriveSendResult(snap({}, { notifiedAt: null }), perm);
    expect(notifySemData.kind).toBe("SENT");
    expect(notifySemData.when).toEqual({ label: "Enviado em", at: null });
  });

  it("ativação isolada no modo NOTIFY não é sucesso: na fila → acompanhando; sem fila → convite pendente de ação", () => {
    const fila = deriveSendResult(snap({ invite: "QUEUED", inviteNotice: null, notifyActive: true, tasks: [{ kind: "clicksign_notify", businessKey: "cs_notify:env1", state: "PENDING", failureClass: null, failureCode: null }] }, { notifiedAt: null }), perm);
    expect(fila.kind).toBe("PENDING");
    expect(fila.live).toBe(true);
    expect(fila.recipients.every((d) => d.status.label === "Aguardando envio")).toBe(true);
    const parado = deriveSendResult(snap({ invite: "PENDING", inviteNotice: null, notifyActive: false, tasks: [] }, { notifiedAt: null }), perm);
    expect(parado.kind).toBe("INVITE_NOT_REQUESTED");
    expect(parado.live).toBe(false);
    expect(parado.title).not.toMatch(/sucesso/i);
    const marcador = deriveSendResult(snap({ invite: "MARKER_ONLY", inviteNotice: { origin: "ACTIVATION", status: "UNVERIFIED" }, tasks: [] }, { notifiedAt: null }), perm);
    expect(marcador.kind).toBe("INVITE_NOT_REQUESTED");
  });

  it("convite parcial: sem sucesso integral; só quem tem evidência aparece como convidado", () => {
    const r = deriveSendResult(snap({ invite: "PARTIAL", inviteAccepted: ["ext-s1"], notifyActive: false }, { notifiedAt: null }), perm);
    expect(r.kind).toBe("PARTIAL_INVITE");
    expect(r.title).not.toMatch(/sucesso/i);
    expect(r.notice?.text).not.toMatch(/Nenhum convite/);
    expect(r.recipients.map((d) => [d.invite?.label, d.status.label])).toEqual([["Convite enviado", "Aguardando assinatura"], ["Convite sem confirmação", "Aguardando envio"]]);
  });

  it("falha conhecida (e-mail recusado): motivo humano, destinatário marcado, nada cru do provedor nem nos detalhes", () => {
    const cru = "CLICKSIGN_VALIDATION:email is invalid token=segredo-cru-123 <x@y>";
    const r = deriveSendResult(snap({ invite: "NOT_ACTIVATED", inviteNotice: null, tasks: [{ kind: "clicksign_add_signer", businessKey: "cs_signer:env1:s1", state: "NEEDS_ATTENTION", failureClass: "DATA", failureCode: cru }] }, { activatedAt: null, notifiedAt: null, state: "PREPARING" }), perm);
    expect(r.kind).toBe("FAILED");
    expect(r.title).toBe("Não foi possível enviar o contrato");
    expect(r.failure?.reason).toBe("A Clicksign recusou o e-mail de um signatário.");
    expect(r.primary?.label).toBe("Corrigir destinatário");
    expect(r.when?.label).toBe("Tentativa autorizada em");
    expect(r.recipients[0].status.label).toBe("Requer correção");
    expect(r.recipients[1].status.label).toBe("Aguardando envio");
    expect(texto(r)).not.toContain("segredo-cru-123");
    expect(texto(r)).not.toContain("is invalid");
    expect(r.details.find((d) => d.label === "Passo")?.value).toBe("cadastrar o signatário · parado · CLICKSIGN_VALIDATION");
  });

  it("código fora da lista fechada nunca é exibido (nem o prefixo)", () => {
    expect(displayableCode("CLICKSIGN_VALIDATION:qualquer coisa")).toBe("CLICKSIGN_VALIDATION");
    expect(displayableCode("chave-secreta-abc:x")).toBeNull();
    expect(displayableCode("pessoa@exemplo.test")).toBeNull();
    const r = deriveSendResult(snap({ tasks: [{ kind: "clicksign_activate", businessKey: "cs_activate:env1", state: "NEEDS_ATTENTION", failureClass: "PERMANENT", failureCode: "sk_live_segredo:detalhe" }] }, { activatedAt: null, notifiedAt: null, state: "PREPARING" }), perm);
    expect(r.kind).toBe("FAILED");
    expect(texto(r)).not.toContain("sk_live_segredo");
    expect(r.details.find((d) => d.label === "Passo")?.value).toBe("ativar o envelope · parado · código não exibido");
  });

  it("incerto (conciliação): nem sucesso nem falha; orienta conferir o MESMO envio", () => {
    const r = deriveSendResult(snap({ invite: "NOT_ACTIVATED", inviteNotice: null, tasks: [{ kind: "clicksign_create_envelope", businessKey: "cs_env:env1", state: "NEEDS_RECONCILIATION", failureClass: "AMBIGUOUS", failureCode: "CLICKSIGN_SERVER_ERROR" }] }, { activatedAt: null, notifiedAt: null, state: "PREPARING" }), perm);
    expect(r.kind).toBe("UNCERTAIN");
    expect(r.failure).toBeNull();
    expect(r.title).toBe("Envio sem confirmação");
    expect(r.primary?.label).toBe("Conferir na aba Assinatura");
    const convite = deriveSendResult(snap({ invite: "UNCERTAIN" }, { notifiedAt: null }), perm);
    expect(convite.kind).toBe("UNCERTAIN");
    // Nada andando e nada concluído: não afirmar sucesso.
    expect(deriveSendResult(snap({ invite: "NOT_ACTIVATED", inviteNotice: null, tasks: [] }, { activatedAt: null, notifiedAt: null, state: "PREPARING" }), perm).kind).toBe("UNCERTAIN");
  });

  it.each([
    ["COMPLETED", { completedAt: T("15:00") }, "Contrato assinado", "Concluído em"],
    ["CANCELED", { canceledAt: T("14:00") }, "Envio cancelado", "Cancelado em"],
    ["EXPIRED", { deadlineEventAt: T("16:00") }, "Prazo de assinatura vencido", "Vencido em"],
    ["REFUSED", { refusedAt: T("13:00") }, "Assinatura recusada", "Recusado em"],
  ] as const)("%s prevalece sobre o sucesso antigo do envio", (state, env, title, label) => {
    const r = deriveSendResult(snap({}, { state, ...env }), perm);
    expect(r.kind).toBe(state);
    expect(r.title).toBe(title);
    expect(r.when?.label).toBe(label);
    expect(r.live).toBe(false);
  });

  it("assinatura parcial, nome corrigido (auditado) e observação humana rotulada como tal", () => {
    const r = deriveSendResult(snap({
      signers: [
        { id: "s1", name: "Nome Original", correctedName: "Nome Corrigido", email: "contratante@exemplo.test", partyRole: "CONTRATANTE", state: "SIGNED", externalSignerId: "ext-s1", signedAt: T("13:00"), refusedAt: null },
        { id: "s2", name: "Pessoa Contratada", email: "contratada@exemplo.test", partyRole: "CONTRATADA", state: "PENDING", externalSignerId: "ext-s2", signedAt: null, refusedAt: null },
      ],
      inviteObservedAt: T("12:10"),
    }, { state: "PARTIALLY_SIGNED" }), perm);
    expect(r.kind).toBe("PARTIALLY_SIGNED");
    expect(r.recipients.map((d) => [d.name, d.status.label])).toEqual([["Nome Corrigido", "Assinado"], ["Pessoa Contratada", "Aguardando assinatura"]]);
    expect(r.notice?.text).toMatch(/observado e registrado por uma pessoa \(caixa de teste\); não é confirmação da Clicksign/);
  });

  it("dados mínimos por permissão: PDF só com baixar; envelope externo e passo só com enviar", () => {
    const sem = deriveSendResult(snap({ tasks: [{ kind: "clicksign_activate", businessKey: "cs_activate:env1", state: "NEEDS_ATTENTION", failureClass: "DATA", failureCode: "ACTIVATE_PRECONDITION" }] }, { activatedAt: null, notifiedAt: null, state: "PREPARING" }), { canViewPdf: false, canSend: false });
    expect(sem.links.view).toBeNull();
    expect(texto(sem)).not.toContain("ext-env-sintetico");
    expect(sem.details.some((d) => d.label === "Passo")).toBe(false);
    const com = deriveSendResult(snap(), perm);
    expect(com.links.view).toBe("/api/contratos/documentos/ver1/arquivo?tipo=pdf");
    expect(com.details.find((d) => d.label === "Envelope na Clicksign")?.value).toBe("ext-env-sintetico");
    expect(com.links.follow).toBe("/contratos/dossies/case1?v=ver1&etapa=assinatura");
    expect(sendResultHref("case 1", "env/1")).toBe("/contratos/dossies/case%201/envio/env%2F1");
  });
});

// ---------------------------------------------------------------------------------------------------------
// Parte 2 — página e rota no banco de testes
// ---------------------------------------------------------------------------------------------------------
let A: TestOwner;
let B: TestOwner;
let caso = "";
let versao = "";
let envelope = "";
let envelopeFalha = "";
let outroCaso = "";
let outraVersao = "";

const viewer = (o: TestOwner, permissions: { permission: string; enabled: boolean }[] = [], role = "ADMIN") => ({ id: o.id, email: o.email, name: "Pessoa de teste", role, permissions, workspaceOwnerId: null });
const chamar = (o: TestOwner, caseId: string, envelopeId: string) =>
  asOwner(o, () => GET(new Request(`http://local/api/contratos/dossies/${caseId}/envio/${envelopeId}`), { params: Promise.resolve({ caseId, envelopeId }) }));

/** Tudo do dono A que uma leitura poderia alterar (antes/depois). */
const retrato = () => runWithoutScope(async () => JSON.parse(JSON.stringify(await Promise.all([
  prisma.contractSignatureEnvelope.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractSignatureSigner.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractSignatureNotice.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractAutomationTask.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractProviderOperation.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractSendAuthorization.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
  prisma.contractCase.findMany({ where: { ownerId: A.id }, orderBy: { id: "asc" } }),
]))));

async function envelopeSintetico(caseId: string, versionId: string, over: Record<string, unknown>, externalSignerId: string | null = "ext-signer-sintetico") {
  return runWithoutScope(async () => {
    const a = await prisma.contractSendAuthorization.create({ data: { ownerId: A.id, caseId, versionId, approvalId: "simulado", state: "CONSUMED", pdfSha256: "0".repeat(64), planHash: "0".repeat(64), plan: {}, environment: "sandbox", authorizedById: A.id, authorizedByLabel: A.email } });
    const e = await prisma.contractSignatureEnvelope.create({ data: { ownerId: A.id, caseId, versionId, authorizationId: a.id, connectionId: "simulado", environment: "sandbox", marker: `B2C-${randomUUID().slice(0, 10).toUpperCase()}`, deadlineAt: new Date("2026-11-19T12:29:00Z"), ...over } as any });
    const s = await prisma.contractSignatureSigner.create({ data: { ownerId: A.id, envelopeId: e.id, partyRole: "CONTRATANTE", qualification: "party", name: "Nome Original Sintético", email: `contratante-${randomUUID().slice(0, 6)}@exemplo.test`, externalSignerId } });
    return { e, s, a };
  });
}

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  sessao.viewer = viewer(A);
  const modelo = await criarModelo(A);
  const cliente = await createMrrClient(A, { name: "Cliente Sintético do Envio" });
  const v = await gerarVersao(A, modelo);
  const v2 = await gerarVersao(A, modelo);
  caso = v.caseId; versao = v.versionId; outroCaso = v2.caseId; outraVersao = v2.versionId;
  await runWithoutScope(async () => prisma.contractCase.update({ where: { id: caso }, data: { clientId: cliente.id } }));
  // Envelope ENVIADO: ativado, convite pedido e aceito (sintético).
  const ok = await envelopeSintetico(caso, versao, { state: "SENT", step: "DONE", externalEnvelopeId: "ext-env-sintetico", activatedAt: new Date("2026-11-04T12:02:00Z"), notifiedAt: new Date("2026-11-04T12:03:00Z") });
  envelope = ok.e.id;
  await runWithoutScope(async () => {
    await prisma.contractSignatureNotice.create({ data: { ownerId: A.id, envelopeId: envelope, kind: "INITIAL_INVITE", origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED", providerRef: "ref-sintetica" } });
    await prisma.contractAutomationTask.create({ data: { ownerId: A.id, channel: "OPERATION", kind: "clicksign_notify", caseId: caso, versionId: versao, businessKey: csKey.notify(envelope), state: "COMPLETED", maxAttempts: 3 } });
    // Nome corrigido por correção AUDITADA: coberto no fluxo real (contratos-clicksign-correcao), com os gatilhos do banco.
  });
  // Envelope com FALHA de dados (texto cru gravado no código da tarefa), no OUTRO dossiê (um envelope aberto por dossiê).
  const ruim = await envelopeSintetico(outroCaso, outraVersao, { state: "CANCELED", step: "CREATE_ENVELOPE" });
  envelopeFalha = ruim.e.id;
  await runWithoutScope(async () => {
    await prisma.contractSignatureEnvelope.update({ where: { id: envelopeFalha }, data: { state: "NEEDS_ATTENTION", canceledAt: null } });
    await prisma.contractAutomationTask.create({ data: { ownerId: A.id, channel: "OPERATION", kind: "clicksign_add_signer", caseId: outroCaso, versionId: outraVersao, businessKey: csKey.signer(envelopeFalha, ruim.s.id), state: "NEEDS_ATTENTION", failureClass: "DATA", failureCode: "CLICKSIGN_VALIDATION:email invalid segredo-cru-999", maxAttempts: 3 } });
  });
});

afterAll(async () => {
  await limparArquivos();
  await destroyOwner(A);
  await destroyOwner(B);
});

describe("rota e página do resultado (só leitura, sessão, permissão e dono)", () => {
  it("sessão e permissão: 401 sem sessão; 403 sem contratos.visualizar; nada lido de outro dono (404)", async () => {
    sessao.viewer = null;
    expect((await chamar(A, caso, envelope)).status).toBe(401);
    sessao.viewer = viewer(A, [{ permission: "contratos.visualizar", enabled: false }], "GESTOR");
    expect((await chamar(A, caso, envelope)).status).toBe(403);
    sessao.viewer = viewer(B);
    expect((await chamar(B, caso, envelope)).status).toBe(404);
    // Envelope existente, mas de OUTRO dossiê do mesmo dono.
    sessao.viewer = viewer(A);
    expect((await chamar(A, outroCaso, envelope)).status).toBe(404);
  });

  it("resultado do MESMO envelope: cliente/modelo/versão, datas reais, destinatário; leitura não grava nada", async () => {
    sessao.viewer = viewer(A);
    const antes = await retrato();
    const res = await chamar(A, caso, envelope);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const r = await res.json();
    expect(r).toMatchObject({ kind: "SENT", client: "Cliente Sintético do Envio", versionNumber: 1, template: "Modelo teste", when: { label: "Enviado em", at: "2026-11-04T12:03:00.000Z" }, deadlineAt: "2026-11-19T12:29:00.000Z" });
    expect(r.recipients[0]).toMatchObject({ name: "Nome Original Sintético", role: "Contratante", invite: { label: "Convite enviado" }, status: { label: "Aguardando assinatura" } });
    expect(r.links.follow).toBe(`/contratos/dossies/${caso}?v=${versao}&etapa=assinatura`);
    // Verificar/consultar várias vezes: nenhum efeito gravado.
    for (let i = 0; i < 3; i++) await chamar(A, caso, envelope);
    expect(await retrato()).toEqual(antes);
  });

  it("sem contratos.enviar/baixar: sem envelope externo, sem passo técnico, sem PDF; falha sem texto cru", async () => {
    sessao.viewer = viewer(A, [{ permission: "contratos.enviar", enabled: false }, { permission: "contratos.baixar_contrato", enabled: false }], "GESTOR");
    const ok = await (await chamar(A, caso, envelope)).json();
    expect(JSON.stringify(ok)).not.toContain("ext-env-sintetico");
    expect(ok.links.view).toBeNull();
    const falha = await (await chamar(A, outroCaso, envelopeFalha)).json();
    expect(falha.kind).toBe("FAILED");
    expect(falha.failure.reason).toBe("A Clicksign recusou o e-mail de um signatário.");
    expect(JSON.stringify(falha)).not.toContain("segredo-cru-999");
    expect(falha.details.some((d: any) => d.label === "Passo")).toBe(false);
  });

  it("página: mesmo componente com o resultado do servidor, key por envelope; outro dossiê → 404; sem permissão não lê", async () => {
    sessao.viewer = viewer(A);
    const el = await asOwner(A, () => SendResultPage({ params: Promise.resolve({ caseId: caso, envelopeId: envelope }) }));
    expect(isValidElement(el) && el.type === SendResultView).toBe(true);
    expect((el as any).key).toBe(`${caso}:${envelope}`);
    expect((el as any).props.initial.kind).toBe("SENT");
    await expect(asOwner(A, () => SendResultPage({ params: Promise.resolve({ caseId: outroCaso, envelopeId: envelope }) }))).rejects.toThrow(/NEXT_HTTP_ERROR_FALLBACK;404|NEXT_NOT_FOUND/);
    sessao.viewer = viewer(A, [{ permission: "contratos.visualizar", enabled: false }], "GESTOR");
    await expect(asOwner(A, () => SendResultPage({ params: Promise.resolve({ caseId: caso, envelopeId: envelope }) }))).rejects.toThrow("REDIRECT_ACESSO_RESTRITO");
  });
});
