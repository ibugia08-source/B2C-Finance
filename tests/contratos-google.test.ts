import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomBytes, randomUUID } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos } from "./support/contracts";
import { FakeGoogle, CLIENT_ID, CLIENT_ID_2 } from "./support/fake-google";
import type { Principal } from "@/lib/auth/owner-scope";

/**
 * ETAPA 3 — GOOGLE FORMS E DRIVE.
 * Banco de testes local; Google SIMULADO no transporte HTTP (support/fake-google):
 * o código de OAuth, Forms, Drive e os adaptadores roda de verdade, mas
 * nenhuma chamada sai da máquina. Nada aqui equivale a homologação real.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { setGoogleHttpForTests } from "@/lib/google/http";
import { completeGoogleAuthorization, connectionStatus, disconnectGoogle, googleFetch, startGoogleAuthorization } from "@/lib/google/connection";
import {
  activateIncremental,
  configureForm,
  describeSyncResult,
  findPendingSyncTask,
  linkEntryToClient,
  listFormEntries,
  openCaseFromEntry,
  pageBusinessKey,
  pauseForm,
  requestFormSync,
  runFormsSyncPage,
  saveFormMapping,
  SYNC_PAGE_SIZE,
} from "@/lib/contract-integrations/forms";
import {
  archivePreview,
  chooseHomonymFolder,
  configureDriveRoot,
  createTestArtifact,
  createVersionArtifact,
  linkClientFolder,
  requestArtifactArchive,
  requestClientFolderCreation,
} from "@/lib/contract-integrations/drive";
import { computeLegacyHash, confirmLegacyFile, continueLegacyInventory, startLegacyInventory } from "@/lib/contract-integrations/legacy";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { startContractFromEntry } from "@/lib/contract-integrations/form-responses";
import { resolveReconciliation } from "@/lib/contract-automation/attention";
import { AUTOMATION_FLAG, claimTask, tick } from "@/lib/contract-automation/engine";
import { criarIntegracao } from "@/lib/services/service-accounts";
import * as tickRoute from "@/app/api/v1/contract-automation/tick/route";
import * as claimRoute from "@/app/api/v1/contract-automation/tasks/claim/route";
import * as executeRoute from "@/app/api/v1/contract-automation/tasks/[id]/execute/route";
import { driveLigadoExplicitamente } from "./support/drive-policy";

const FORM_ID = "1FAIpQLSeTesteFormularioB2CFinance0001";
const ROOT = "root_homologacao_b2c_0001";
const Q = { razao: "q_razao", fantasia: "q_fantasia", cnpj: "q_cnpj", endereco: "q_end", email: "q_email", rep: "q_rep", cpf: "q_cpf", repEmail: "q_rep_email", preco: "q_preco" };
const CNPJ = "11222333000181";
const CPF = "52998224725";

let g: FakeGoogle;
const donos: TestOwner[] = [];
const actor = (o: TestOwner) => ({ userId: o.id, email: o.email });

beforeAll(() => {
  process.env.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "segredo-de-teste-nao-real";
  process.env.GOOGLE_OAUTH_REDIRECT_URI = "http://localhost:3100/api/integrations/google/callback";
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
beforeEach(() => {
  g = new FakeGoogle();
  setGoogleHttpForTests(g.http);
});
afterEach(() => setGoogleHttpForTests(null));
afterAll(async () => {
  await runWithoutScope(async () => {
    for (const o of donos) {
      const ws = await prisma.workspace.findUnique({ where: { ownerId: o.id } });
      if (ws) {
        await prisma.featureFlag.deleteMany({ where: { workspaceId: ws.id } });
        await prisma.workspace.delete({ where: { id: ws.id } });
      }
    }
  });
  for (const o of donos) await destroyOwner(o);
  await limparArquivos();
});

async function dono() {
  const o = await createOwner();
  donos.push(o);
  return o;
}

/** Fluxo OAuth completo contra o Google simulado. */
async function conectar(o: TestOwner, features: ("forms" | "drive")[] = ["forms", "drive"]) {
  const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features }));
  const state = new URL(s.url).searchParams.get("state")!;
  const code = g.approve(s.url);
  return asOwner(o, () =>
    completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state, code }), browserNonce: s.browserNonce })
  );
}

function prepararForm() {
  g.addForm(FORM_ID, "Cadastro de contrato B2C (teste)", [
    { id: Q.razao, title: "Razão social" },
    { id: Q.fantasia, title: "Nome fantasia" },
    { id: Q.cnpj, title: "CNPJ" },
    { id: Q.endereco, title: "Endereço", kind: "paragraph" },
    { id: Q.email, title: "E-mail da empresa" },
    { id: Q.rep, title: "Representante" },
    { id: Q.cpf, title: "CPF do representante" },
    { id: Q.repEmail, title: "E-mail de assinatura" },
    { id: Q.preco, title: "Valor combinado" },
  ]);
}

const MAPA = [
  { questionId: Q.razao, fieldPath: "client.legalName" },
  { questionId: Q.fantasia, fieldPath: "client.name" },
  { questionId: Q.cnpj, fieldPath: "client.document" },
  { questionId: Q.endereco, fieldPath: "client.address" },
  { questionId: Q.email, fieldPath: "client.email" },
  { questionId: Q.rep, fieldPath: "representative.name" },
  { questionId: Q.cpf, fieldPath: "representative.cpf" },
  { questionId: Q.repEmail, fieldPath: "representative.email" },
];

function resposta(i: number, at: string, over: Record<string, string> = {}) {
  return {
    id: `resp_${String(i).padStart(4, "0")}`,
    at,
    answers: {
      [Q.razao]: `Empresa ${i} LTDA`, [Q.fantasia]: `Empresa ${i}`, [Q.cnpj]: "11.222.333/0001-81", [Q.endereco]: "Rua Teste, 1",
      [Q.email]: `empresa${i}@teste.local`, [Q.rep]: `Pessoa ${i}`, [Q.cpf]: "529.982.247-25", [Q.repEmail]: `assina${i}@teste.local`,
      [Q.preco]: "R$ 999.999 (não pode virar condição comercial)", ...over,
    },
  };
}

async function formConfigurado(o: TestOwner) {
  prepararForm();
  await conectar(o);
  const c = await asOwner(o, () => configureForm(`https://docs.google.com/forms/d/${FORM_ID}/edit`, actor(o)));
  if (!c.ok) throw new Error(c.error);
  const m = await asOwner(o, () => saveFormMapping(c.formConnectionId, MAPA, actor(o)));
  if (!m.ok) throw new Error(m.error);
  return c.formConnectionId;
}

/** Executa todas as páginas de uma janela pela fila (mesmo caminho do n8n). */
async function sincronizar(o: TestOwner, formConnectionId: string, kind: "history" | "incremental") {
  const w = await asOwner(o, () => requestFormSync(formConnectionId, kind, actor(o)));
  if (!w.ok) throw new Error(w.error);
  const t = await asOwner(o, async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: pageBusinessKey(w.windowId, 0) } }));
  const r = await asOwner(o, () => runOperationNow(t.id, actor(o), 20));
  return { windowId: w.windowId, run: r };
}

const ver = <T,>(o: TestOwner, fn: () => Promise<T>) => asOwner(o, fn);
/** Horário relativo a agora (o Forms grava lastSubmittedTime no envio/edição). */
const ha = (min: number) => new Date(Date.now() - min * 60_000).toISOString();

// ===========================================================================
// 1. Conexão OAuth
// ===========================================================================

describe("OAuth: state, consentimento e tokens", () => {
  it("conecta: state de uso único, tokens só cifrados, status sem segredo", async () => {
    const o = await dono();
    const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms", "drive"] }));
    const url = new URL(s.url);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("include_granted_scopes")).toBe("true");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")!.split(" ").sort()).toEqual(
      ["email", "openid", "https://www.googleapis.com/auth/drive.file", "https://www.googleapis.com/auth/forms.body.readonly", "https://www.googleapis.com/auth/forms.responses.readonly"].sort()
    );
    // Nenhum escopo amplo/restrito do Drive é pedido.
    expect(url.searchParams.get("scope")).not.toMatch(/drive\.readonly|drive\.metadata|auth\/drive(\s|$)/);
    const state = url.searchParams.get("state")!;
    const linha = await ver(o, async () => prisma.contractOAuthState.findFirstOrThrow({}));
    expect(linha.stateHash).not.toBe(state); // só o hash
    expect(JSON.stringify(linha)).not.toContain(state);

    const code = g.approve(s.url);
    const params = new URLSearchParams({ state, code });
    const r = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params, browserNonce: s.browserNonce }));
    expect(r).toEqual({ ok: true, state: "ACTIVE", missingFeatures: [] });
    // Reuso do mesmo state: recusado.
    const de_novo = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params, browserNonce: s.browserNonce }));
    expect(de_novo).toEqual({ ok: false, code: "STATE_INVALID" });

    const st = await ver(o, () => connectionStatus());
    expect(st.state).toBe("ACTIVE");
    expect(st.accountEmail).toBe("contratos@b2c.test");
    expect(st.features).toEqual({ identity: true, forms: true, drive: true });
    expect(JSON.stringify(st)).not.toMatch(/at_|rt_/);
    const segredo = await ver(o, async () => prisma.contractIntegrationSecret.findFirstOrThrow({}));
    const tokens = [...g.refreshTokens.keys(), ...g.accessTokens.keys()];
    for (const t of tokens) expect(JSON.stringify(segredo)).not.toContain(t);
    expect(segredo.refreshTokenCipher).toMatch(/^v1\./);
    // Auditoria sem token.
    const audit = await runWithoutScope(async () => prisma.auditLog.findMany({ where: { entity: "ContractIntegrationConnection" } }));
    for (const t of tokens) expect(JSON.stringify(audit)).not.toContain(t);
  });

  it("state vencido, de outro usuário ou de outro navegador é recusado", async () => {
    const o = await dono();
    const outro = await dono();
    const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms"] }));
    const state = new URL(s.url).searchParams.get("state")!;
    const code = g.approve(s.url);
    const nav = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state, code }), browserNonce: "nonce-de-outro-navegador" }));
    expect(nav).toEqual({ ok: false, code: "STATE_BINDING" });

    const s2 = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms"] }));
    const st2 = new URL(s2.url).searchParams.get("state")!;
    const user = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: outro.id, userEmail: outro.email, params: new URLSearchParams({ state: st2, code: g.approve(s2.url) }), browserNonce: s2.browserNonce }));
    expect(user).toEqual({ ok: false, code: "STATE_BINDING" });

    const s3 = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms"] }));
    const st3 = new URL(s3.url).searchParams.get("state")!;
    const venc = await asOwner(o, () =>
      completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state: st3, code: g.approve(s3.url) }), browserNonce: s3.browserNonce, now: new Date(Date.now() + 11 * 60_000) })
    );
    expect(venc).toEqual({ ok: false, code: "STATE_INVALID" });
    // Outro dono não consome o state de A (escopo por dono).
    const s4 = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms"] }));
    const st4 = new URL(s4.url).searchParams.get("state")!;
    const cruzado = await asOwner(outro, () => completeGoogleAuthorization({ ownerId: outro.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state: st4, code: g.approve(s4.url) }), browserNonce: s4.browserNonce }));
    expect(cruzado).toEqual({ ok: false, code: "STATE_INVALID" });
    expect(await ver(o, async () => prisma.contractIntegrationConnection.count())).toBe(0);
  });

  it("consentimento negado não cria nem altera conexão; consentimento parcial = INSUFFICIENT_SCOPE", async () => {
    const o = await dono();
    const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms", "drive"] }));
    const state = new URL(s.url).searchParams.get("state")!;
    const negado = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state, error: "access_denied" }), browserNonce: s.browserNonce }));
    expect(negado).toEqual({ ok: false, code: "CONSENT_DENIED" });
    expect(await ver(o, async () => prisma.contractIntegrationConnection.count())).toBe(0);

    g.grantScopes = ["https://www.googleapis.com/auth/forms.body.readonly", "https://www.googleapis.com/auth/forms.responses.readonly"]; // desmarcou o Drive
    const r = await conectar(o);
    expect(r).toEqual({ ok: true, state: "INSUFFICIENT_SCOPE", missingFeatures: ["drive"] });
    const st = await ver(o, () => connectionStatus());
    expect(st.features).toEqual({ identity: true, forms: true, drive: false });
    // Drive bloqueado ANTES de chamar o Google.
    const antes = g.calls.length;
    const root = await ver(o, () => configureDriveRoot(ROOT, "HOMOLOGATION", actor(o)));
    expect(root.ok).toBe(false);
    expect(g.calls.length).toBe(antes);
  });

  it("token expirado renova; refresh revogado → NEEDS_RECONNECT, sem laço, tick conta pausada", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    g.expireAccessTokens();
    const refreshAntes = g.count(/oauth2\.googleapis\.com\/token/);
    expect((await ver(o, () => configureForm(FORM_ID, actor(o)))).ok).toBe(true);
    expect(g.count(/oauth2\.googleapis\.com\/token/)).toBe(refreshAntes + 1);

    g.revokeAllAtGoogle();
    g.expireAccessTokens();
    const r = await ver(o, () => configureForm(FORM_ID, actor(o)));
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/reconecte/);
    const st = await ver(o, () => connectionStatus());
    expect(st.state).toBe("NEEDS_RECONNECT");
    // Sem laço: novas tentativas nem chegam ao Google.
    const n = g.calls.length;
    for (let i = 0; i < 3; i++) await ver(o, () => configureForm(FORM_ID, actor(o)));
    expect(g.calls.length).toBe(n);
    expect((await ver(o, () => requestFormSync(fc, "history", actor(o)))).ok).toBe(false);
    const t = await ver(o, () => tick(o.id, { label: "n8n", origin: "API" }));
    expect(t.pausedConnections).toBe(1);
    expect(t.enqueued).toBe(0);
    // Reconectar destrava.
    expect((await conectar(o)).ok).toBe(true);
    expect((await ver(o, () => connectionStatus())).state).toBe("ACTIVE");
  });

  it("acesso insuficiente devolvido pelo Google marca a conexão; desconectar revoga e apaga tokens", async () => {
    const o = await dono();
    await conectar(o);
    prepararForm();
    g.fail((m, u) => u.includes("forms.googleapis.com"), "403_scope");
    const r = await ver(o, () => configureForm(FORM_ID, actor(o)));
    expect(r.ok).toBe(false);
    expect((await ver(o, () => connectionStatus())).state).toBe("INSUFFICIENT_SCOPE");

    const d = await ver(o, () => disconnectGoogle(actor(o)));
    expect(d).toEqual({ ok: true, revokedAtGoogle: true });
    expect(g.revoked.length).toBe(1);
    expect(await ver(o, async () => prisma.contractIntegrationSecret.count())).toBe(0);
    const st = await ver(o, () => connectionStatus());
    expect(st.state).toBe("DISCONNECTED");
    expect(st.grantedScopes).toEqual([]);
  });

  it("outra conta Google não substitui a conectada sem desconectar", async () => {
    const o = await dono();
    await conectar(o);
    g.account = { sub: "google-sub-OUTRA", email: "outra@b2c.test" };
    expect(await conectar(o)).toEqual({ ok: false, code: "ACCOUNT_MISMATCH" });
  });
});

// ===========================================================================
// 1b. Reconexão e troca de cliente OAuth (refresh token é de UM cliente)
// ===========================================================================

describe("OAuth: reconexão sem refresh novo e cliente OAuth trocado", () => {
  afterEach(() => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID;
  });
  const usarCliente = (id: string) => {
    process.env.GOOGLE_OAUTH_CLIENT_ID = id;
  };
  /** Conexão, segredo, respostas (id/hash/estado), mapeamento e cursor: o que uma reconexão recusada não pode mudar. */
  const foto = (o: TestOwner) =>
    ver(o, async () => ({
      conexao: await prisma.contractIntegrationConnection.findFirst({ where: { provider: "GOOGLE" } }),
      segredo: await prisma.contractIntegrationSecret.findFirst({ select: { refreshTokenCipher: true, accessTokenCipher: true, keyId: true, updatedAt: true } }),
      respostas: await prisma.contractFormSubmission.findMany({ orderBy: [{ responseId: "asc" }, { revision: "asc" }], select: { id: true, responseId: true, revision: true, contentHash: true, state: true, caseId: true } }),
      mapeamentos: await prisma.contractFormMapping.findMany({ orderBy: { version: "asc" } }),
      formulario: await prisma.contractFormConnection.findMany({ select: { id: true, state: true, cutoffAt: true, cursorAt: true, currentMappingVersion: true, historyImportedAt: true } }),
    }));
  const comRespostas = async (o: TestOwner) => {
    const fc = await formConfigurado(o);
    for (let i = 0; i < 3; i++) g.addResponse(FORM_ID, resposta(i, new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString()));
    expect((await sincronizar(o, fc, "history")).run.ok).toBe(true);
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(3);
    return fc;
  };
  const vencerAcesso = (o: TestOwner) => ver(o, async () => prisma.contractIntegrationConnection.updateMany({ where: { provider: "GOOGLE" }, data: { accessTokenExpiresAt: new Date(0) } }));
  const renovacoes = () => g.calls.filter((c) => /oauth2\.googleapis\.com\/token/.test(c.url)).length;
  /** Chamada autenticada real ao Form (renova o acesso se vencido). */
  const lerForm = (o: TestOwner) => ver(o, () => googleFetch(`https://forms.googleapis.com/v1/forms/${FORM_ID}`, { feature: "forms" }));

  it("mesmo cliente, Google sem refresh novo: confere o anterior (1 chamada a mais) e conecta como antes", async () => {
    const o = await dono();
    await conectar(o);
    g.omitRefreshOnExchange = 1;
    const antes = renovacoes();
    expect(await conectar(o)).toEqual({ ok: true, state: "ACTIVE", missingFeatures: [] });
    expect(renovacoes()).toBe(antes + 2); // troca do code + conferência do refresh anterior
    await vencerAcesso(o);
    const fc = await comRespostas(o); // a renovação seguinte funciona com o refresh reaproveitado
    expect(fc).toBeTruthy();
  });

  it("cliente NOVO sem refresh novo + refresh do cliente anterior: recusa sem gravar; conexão, segredo, respostas, mapeamento e cursor intactos", async () => {
    const o = await dono();
    await comRespostas(o);
    const antes = await foto(o);
    usarCliente(CLIENT_ID_2);
    g.omitRefreshOnExchange = 1;
    expect(await conectar(o)).toEqual({ ok: false, code: "PREVIOUS_ACCESS_REJECTED" });
    expect(await foto(o)).toEqual(antes);
  });

  it("cliente NOVO com refresh novo: conecta e as renovações seguintes usam o refresh do cliente novo", async () => {
    const o = await dono();
    const fc = await comRespostas(o);
    const antes = await foto(o);
    usarCliente(CLIENT_ID_2);
    expect(await conectar(o)).toEqual({ ok: true, state: "ACTIVE", missingFeatures: [] });
    const depois = await foto(o);
    expect(depois.conexao!.state).toBe("ACTIVE");
    expect(depois.segredo!.refreshTokenCipher).not.toBe(antes.segredo!.refreshTokenCipher);
    expect([...g.refreshTokens.values()].filter((r) => r.clientId === CLIENT_ID_2)).toHaveLength(1);
    expect(depois.respostas).toEqual(antes.respostas);
    expect(depois.mapeamentos).toEqual(antes.mapeamentos);
    await vencerAcesso(o);
    expect((await lerForm(o)).status).toBe(200);
    expect((await ver(o, () => connectionStatus())).state).toBe("ACTIVE");
    expect(fc).toBeTruthy();
  });

  it.each([
    ["rede", "network", "PREVIOUS_ACCESS_UNVERIFIED"],
    ["5xx", "500", "PREVIOUS_ACCESS_UNVERIFIED"],
    ["corpo malformado", "malformed_200", "PREVIOUS_ACCESS_UNVERIFIED"],
    ["200 sem access_token", "200_sem_access", "PREVIOUS_ACCESS_UNVERIFIED"],
    ["cliente OAuth recusado", "invalid_client", "OAUTH_CONFIG_REJECTED"],
    ["pedido inválido", "invalid_request", "OAUTH_CONFIG_REJECTED"],
  ] as const)("conferência do refresh anterior com %s: nada gravado (%s → %s)", async (_n, falha, codigo) => {
    const o = await dono();
    await comRespostas(o);
    const antes = await foto(o);
    g.omitRefreshOnExchange = 1;
    g.refreshFailure = falha;
    expect(await conectar(o)).toEqual({ ok: false, code: codigo });
    expect(await foto(o)).toEqual(antes);
  });

  it("cliente trocado SEM reconectar: unauthorized_client marca NEEDS_RECONNECT uma vez, sem laço", async () => {
    const o = await dono();
    const fc = await comRespostas(o);
    usarCliente(CLIENT_ID_2);
    await vencerAcesso(o);
    const antes = renovacoes();
    await expect(lerForm(o)).rejects.toMatchObject({ code: "TOKEN_REVOKED_OR_EXPIRED" });
    const c = await ver(o, async () => prisma.contractIntegrationConnection.findFirstOrThrow({ where: { provider: "GOOGLE" } }));
    expect(c).toMatchObject({ state: "NEEDS_RECONNECT", lastErrorCode: "TOKEN_REVOKED_OR_EXPIRED" });
    expect(renovacoes()).toBe(antes + 1);
    // Sem laço: nova tentativa não chama o Google até reconectar.
    await expect(lerForm(o)).rejects.toBeTruthy();
    expect(renovacoes()).toBe(antes + 1);
    expect(fc).toBeTruthy();
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(3);
  });
});

// ===========================================================================
// 2. Google Forms
// ===========================================================================

describe("Forms: formulário, mapeamento e sincronização", () => {
  it("link curto/de resposta é recusado com orientação; mapeamento comercial é recusado", async () => {
    const o = await dono();
    prepararForm();
    await conectar(o);
    const curto = await ver(o, () => configureForm("https://forms.gle/o5zAJq5vuJX9jQVT6", actor(o)));
    expect(curto.ok).toBe(false);
    expect((curto as any).error).toMatch(/link de RESPOSTA/);
    const semAcesso = await ver(o, () => configureForm("1FAIpQLSeFormularioSemAcessoPelaConta", actor(o)));
    expect(semAcesso.ok).toBe(false);
    expect((semAcesso as any).error).toMatch(/não tem acesso/);
    const c = await ver(o, () => configureForm(`https://docs.google.com/forms/d/${FORM_ID}/edit`, actor(o)));
    expect(c.ok).toBe(true);
    const fc = (c as any).formConnectionId;
    const comercial = await ver(o, () => saveFormMapping(fc, [{ questionId: Q.preco, fieldPath: "contract.totalAmount" }], actor(o)));
    expect(comercial.ok).toBe(false);
    const dup = await ver(o, () => saveFormMapping(fc, [{ questionId: Q.razao, fieldPath: "client.legalName" }, { questionId: Q.fantasia, fieldPath: "client.legalName" }], actor(o)));
    expect(dup.ok).toBe(false);
    expect((await ver(o, () => saveFormMapping(fc, MAPA, actor(o)))).ok).toBe(true);
    // Incremental exige data de corte; sem ela, só histórico.
    expect((await ver(o, () => requestFormSync(fc, "incremental", actor(o)))).ok).toBe(false);
    await expect(runWithoutScope(async () => prisma.contractFormConnection.update({ where: { id: fc }, data: { state: "ACTIVE" } }))).rejects.toThrow(/cutoff_check/);
  });

  it("histórico paginado: 3 páginas, falha no meio não avança o cursor, retomada não duplica; nada de dossiê ou automação", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    const TOTAL = 2 * SYNC_PAGE_SIZE + 5; // 3 páginas
    for (let i = 0; i < TOTAL; i++) g.addResponse(FORM_ID, resposta(i, new Date(Date.UTC(2026, 5, 1) + i * 60_000).toISOString()));
    // Página 2 falha (5xx) — duas vezes.
    let paginas = 0;
    g.fail((m, u) => u.includes("/responses") && u.includes("pageToken") && ++paginas === 1, "500", 1);
    const s1 = await sincronizar(o, fc, "history");
    expect(s1.run.ok).toBe(true);
    const w1 = await ver(o, async () => prisma.contractFormSyncWindow.findFirstOrThrow({ where: { id: s1.windowId } }));
    expect(w1.state).toBe("OPEN");
    expect(w1.pagesDone).toBe(1);
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(SYNC_PAGE_SIZE);
    const conn1 = await ver(o, async () => prisma.contractFormConnection.findFirstOrThrow({ where: { id: fc } }));
    expect(conn1.historyImportedAt).toBeNull(); // janela não terminou
    // Retomada: a tarefa da página 2 está em nova tentativa.
    const p2 = await ver(o, async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: pageBusinessKey(s1.windowId, 1) } }));
    expect(p2.state).toBe("RETRY_SCHEDULED");
    expect((await ver(o, () => runOperationNow(p2.id, actor(o), 20))).ok).toBe(true);
    const w2 = await ver(o, async () => prisma.contractFormSyncWindow.findFirstOrThrow({ where: { id: s1.windowId } }));
    expect(w2.state).toBe("COMPLETED");
    expect(w2.pagesDone).toBe(3);
    expect(w2.revisionsCreated).toBe(TOTAL);
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(TOTAL);
    // Repetir a importação (respostas repetidas): nenhuma duplicata.
    await sincronizar(o, fc, "history");
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(TOTAL);
    // Histórico: só Entradas — nenhum dossiê, nenhum fato para a automação, nenhuma tarefa de IA.
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractAutomationTask.count({ where: { channel: "AI" } }))).toBe(0);
    const subs = await ver(o, async () => prisma.contractFormSubmission.findMany({ select: { mode: true, state: true }, distinct: ["mode", "state"] }));
    expect(subs).toEqual([{ mode: "HISTORY", state: "PENDING_REVIEW" }]);
    // Condição comercial respondida no formulário não entra em lugar nenhum da ficha.
    const e = (await ver(o, () => listFormEntries()))[0];
    expect(JSON.stringify(e)).not.toContain("999.999");
  });

  // -------------------------------------------------------------------------
  // Correção de 20/10/2026 (incremental na homologação): constraints REAIS do
  // PostgreSQL, concorrência, pausa com tarefa pendente e retomada.
  // -------------------------------------------------------------------------

  it("concorrência real: duas execuções da MESMA página ao mesmo tempo → uma cópia de cada revisão, nenhum dossiê", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    expect((await ver(o, () => activateIncremental(fc, new Date(Date.now() - 86_400_000), actor(o)))).ok).toBe(true);
    for (let i = 20; i < 23; i++) g.addResponse(FORM_ID, resposta(i, ha(2)));
    const w = await ver(o, () => requestFormSync(fc, "incremental", actor(o)));
    if (!w.ok) throw new Error(w.error);
    const ctx = { ownerId: o.id, task: { id: "x", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: pageBusinessKey(w.windowId, 0), attempt: 1 }, operation: { id: "op", requestHash: "h", checkpoint: null } } as any;
    const [a, b] = await Promise.all([ver(o, () => runFormsSyncPage(ctx)), ver(o, () => runFormsSyncPage(ctx))]);
    expect([a.type, b.type]).toEqual(["SUCCEEDED", "SUCCEEDED"]);
    expect(await ver(o, async () => prisma.contractFormSubmission.count({ where: { mode: "INCREMENTAL", state: "PENDING_REVIEW", caseId: null } }))).toBe(3);
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(3);
    // Decisão de 29/10/2026: a sincronização só registra; dossiê/fonte/fato nascem em "Gerar contrato".
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractSource.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    const janela = await ver(o, async () => prisma.contractFormSyncWindow.findFirstOrThrow({ where: { id: w.windowId } }));
    expect(janela).toMatchObject({ state: "COMPLETED", pagesDone: 1, revisionsCreated: 3 });
  });

  it("pausar com a tarefa pendente: a página não grava nem reclassifica como HISTORY; reativar com o mesmo corte e sincronizar importa uma vez", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    const corte = new Date(Date.now() - 86_400_000);
    expect((await ver(o, () => activateIncremental(fc, corte, actor(o)))).ok).toBe(true);
    g.addResponse(FORM_ID, resposta(30, ha(2)));
    const w = await ver(o, () => requestFormSync(fc, "incremental", actor(o)));
    if (!w.ok) throw new Error(w.error);
    expect((await ver(o, () => pauseForm(fc, actor(o)))).ok).toBe(true);
    // Corte diferente com a janela aberta: recusado.
    expect((await ver(o, () => activateIncremental(fc, new Date(corte.getTime() + 60_000), actor(o)))).ok).toBe(false);
    expect(await ver(o, () => findPendingSyncTask(fc))).toMatchObject({ ok: false });
    const t = await ver(o, async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: pageBusinessKey(w.windowId, 0) } }));
    await ver(o, () => runOperationNow(t.id, actor(o), 1)); // a tarefa roda com o formulário pausado
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractFormSyncWindow.findFirstOrThrow({ where: { id: w.windowId } }))).toMatchObject({ state: "FAILED", failureCode: "FORM_NOT_ACTIVE" });
    expect((await ver(o, async () => prisma.contractFormConnection.findFirstOrThrow({ where: { id: fc } }))).cursorAt).toEqual(corte);
    expect((await ver(o, () => activateIncremental(fc, corte, actor(o)))).ok).toBe(true);
    await sincronizar(o, fc, "incremental");
    await sincronizar(o, fc, "incremental"); // sobreposição: a mesma resposta volta e é deduplicada
    const subs = await ver(o, async () => prisma.contractFormSubmission.findMany());
    expect(subs.map((x) => [x.responseId, x.mode, x.state])).toEqual([["resp_0030", "INCREMENTAL", "PENDING_REVIEW"]]);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
  });

  it("falha transitória: a tela NÃO diz 'Sincronizado'; retomar usa a mesma janela e a mesma tarefa, sem duplicar", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    expect((await ver(o, () => activateIncremental(fc, new Date(Date.now() - 86_400_000), actor(o)))).ok).toBe(true);
    g.addResponse(FORM_ID, resposta(40, ha(2)));
    g.fail((m, u) => u.includes("/responses"), "500", 1);
    const s1 = await sincronizar(o, fc, "incremental");
    expect(s1.run).toMatchObject({ ok: true, lastState: "RETRY_SCHEDULED" });
    const tela1 = await ver(o, () => describeSyncResult(s1.windowId, s1.run as any));
    expect(tela1.resultado).toBe("NOVA_TENTATIVA");
    expect(tela1.mensagem).not.toMatch(/^Sincronizado/);
    // "Sincronizar agora" de novo é recusado; o caminho é retomar a MESMA janela.
    expect((await ver(o, () => requestFormSync(fc, "incremental", actor(o)))).ok).toBe(false);
    const p = await ver(o, () => findPendingSyncTask(fc));
    expect(p).toMatchObject({ ok: true, windowId: s1.windowId });
    const r = await ver(o, () => runOperationNow((p as { taskId: string }).taskId, actor(o), 20));
    expect(r).toMatchObject({ ok: true, lastState: "COMPLETED" });
    const tela2 = await ver(o, () => describeSyncResult(s1.windowId, r as any));
    expect(tela2).toMatchObject({ resultado: "CONCLUIDA" });
    expect(await ver(o, async () => prisma.contractFormSubmission.count({ where: { responseId: "resp_0040" } }))).toBe(1);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractFormSyncWindow.count())).toBe(1);
  });

  it("incremental exige corte; resposta nova fica SÓ na lista; sobreposição e repetição não duplicam; Gerar contrato abre o dossiê uma vez", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    g.addResponse(FORM_ID, resposta(1, ha(3 * 24 * 60))); // antes do corte
    const corte = new Date(Date.now() - 86_400_000);
    expect((await ver(o, () => activateIncremental(fc, corte, actor(o)))).ok).toBe(true);
    // Cliente cadastrado com o MESMO CNPJ: só sugestão, nunca vínculo automático.
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Empresa 2", document: CNPJ, status: "ACTIVE" } }));
    g.addResponse(FORM_ID, resposta(2, ha(2)));
    await sincronizar(o, fc, "incremental");
    await sincronizar(o, fc, "incremental"); // a sobreposição (10 min) traz a mesma resposta de novo
    expect(g.count(/\/responses\?/)).toBe(2);
    const subs = await ver(o, async () => prisma.contractFormSubmission.findMany({ orderBy: { responseId: "asc" } }));
    expect(subs.map((s) => [s.responseId, s.mode, s.state, s.caseId])).toEqual([["resp_0002", "INCREMENTAL", "PENDING_REVIEW", null]]);
    // Nada gerado sozinho: nem dossiê, nem fonte, nem fato para a automação, nem cliente.
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractSource.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    expect(await ver(o, async () => prisma.client.count())).toBe(1);
    const entrada = (await ver(o, () => listFormEntries())).find((x) => x.responseId === "resp_0002")!;
    expect(entrada.candidates).toEqual([{ clientId: cli.id, name: "Empresa 2", reason: "MESMO_DOCUMENTO" }]);
    expect(entrada.missing).toEqual([]);
    // Cursor confirmado = início da última janela, nunca antes do corte.
    const conn = await ver(o, async () => prisma.contractFormConnection.findFirstOrThrow({ where: { id: fc } }));
    expect(conn.cursorAt!.getTime()).toBeGreaterThan(corte.getTime());
    // Vínculo é decisão humana explícita.
    expect((await ver(o, () => linkEntryToClient(entrada.id, cli.id, false, actor(o)))).ok).toBe(true);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    // "Gerar contrato" explícito, com DUPLO CLIQUE: um dossiê só, devolvido aos dois.
    const [g1, g2] = await Promise.all([ver(o, () => startContractFromEntry(entrada.id, actor(o))), ver(o, () => startContractFromEntry(entrada.id, actor(o)))]);
    expect(g1.ok && g2.ok).toBe(true);
    expect((g1 as any).caseId).toBe((g2 as any).caseId);
    expect([(g1 as any).existing, (g2 as any).existing].filter(Boolean)).toHaveLength(1);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(1);
    const kase = await ver(o, async () => prisma.contractCase.findFirstOrThrow({ include: { parties: true, terms: true, sources: true } }));
    expect(kase.id).toBe((g1 as any).caseId);
    expect(kase.documentState).toBe("INTAKE");
    expect(kase.clientId).toBe(cli.id);
    expect(kase.terms).toHaveLength(0); // nenhuma condição comercial
    expect(kase.parties[0].documentNumber).toBe(CNPJ);
    expect(kase.parties[0].representativeCpf).toBe(CPF);
    expect(kase.sources).toHaveLength(1);
    expect(kase.sources[0].externalRef).toBe(`gforms:${FORM_ID}:resp_0002`);
    // Resposta incremental: o fato da automação nasce NA ação humana, uma vez.
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count({ where: { eventType: "contract.intake_received" } }))).toBe(1);
    expect(await ver(o, async () => prisma.contractFormSubmission.findFirstOrThrow({ where: { id: entrada.id } }))).toMatchObject({ state: "CASE_OPENED", caseId: kase.id });
    // Terceiro clique depois: devolve o mesmo dossiê, nada novo.
    expect(await ver(o, () => startContractFromEntry(entrada.id, actor(o)))).toMatchObject({ ok: true, caseId: kase.id, existing: true });
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(1);
    // Nova sincronização depois do dossiê: a mesma resposta é duplicata, nada muda.
    await sincronizar(o, fc, "incremental");
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(1);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(1);
  });

  it("importação HISTÓRICA com o formulário ATIVO: respostas antes e depois do corte ficam só na lista, sem dossiê", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    const corte = new Date(Date.now() - 86_400_000);
    expect((await ver(o, () => activateIncremental(fc, corte, actor(o)))).ok).toBe(true);
    g.addResponse(FORM_ID, resposta(50, ha(3 * 24 * 60))); // antes do corte
    g.addResponse(FORM_ID, resposta(51, ha(2))); // depois do corte
    await sincronizar(o, fc, "history");
    await sincronizar(o, fc, "history"); // repetir não duplica
    const subs = await ver(o, async () => prisma.contractFormSubmission.findMany({ orderBy: { responseId: "asc" } }));
    expect(subs.map((s) => [s.responseId, s.state, s.caseId])).toEqual([["resp_0050", "PENDING_REVIEW", null], ["resp_0051", "PENDING_REVIEW", null]]);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractSource.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractAutomationTask.count({ where: { channel: "AI" } }))).toBe(0);
  });

  it("CNPJ de OUTRO cliente exige confirmação; entrada histórica abre dossiê só por decisão humana e sem automação", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    const dono_cnpj = await ver(o, async () => prisma.client.create({ data: { name: "Dona do CNPJ", document: CNPJ, status: "ACTIVE" } }));
    const outro = await ver(o, async () => prisma.client.create({ data: { name: "Empresa 7", status: "ACTIVE" } }));
    g.addResponse(FORM_ID, resposta(7, "2026-08-01T10:00:00Z"));
    await sincronizar(o, fc, "history");
    const e = (await ver(o, () => listFormEntries()))[0];
    const r = await ver(o, () => linkEntryToClient(e.id, outro.id, false, actor(o)));
    expect(r).toMatchObject({ ok: false, needsConfirmation: true });
    void dono_cnpj;
    expect((await ver(o, () => linkEntryToClient(e.id, outro.id, true, actor(o)))).ok).toBe(true);
    const ab = await ver(o, () => openCaseFromEntry(e.id, actor(o)));
    expect(ab.ok).toBe(true);
    const kase = await ver(o, async () => prisma.contractCase.findFirstOrThrow({ where: { id: (ab as any).caseId } }));
    expect(kase.clientId).toBe(outro.id);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0); // histórico não dispara automação
    expect((await ver(o, () => openCaseFromEntry(e.id, actor(o)))).ok).toBe(false); // uma vez só
  });

  it("resposta EDITADA: nova revisão, anterior preservada; sem dossiê continua só na lista; dossiê aprovado não muda — vira pendência", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    await ver(o, () => activateIncremental(fc, new Date(Date.now() - 86_400_000), actor(o)));
    // Resposta SEM dossiê editada: revisão nova na lista, nada aberto.
    g.addResponse(FORM_ID, resposta(9, ha(5)));
    await sincronizar(o, fc, "incremental");
    g.addResponse(FORM_ID, resposta(9, ha(0), { [Q.razao]: "Razão Editada Sem Dossiê LTDA" }));
    await sincronizar(o, fc, "incremental");
    const revs9 = await ver(o, async () => prisma.contractFormSubmission.findMany({ where: { responseId: "resp_0009" }, orderBy: { revision: "asc" } }));
    expect(revs9.map((r) => [r.revision, r.state, r.caseId])).toEqual([[1, "SUPERSEDED", null], [2, "PENDING_REVIEW", null]]);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    // Resposta COM dossiê (aberto por "Gerar contrato"): a edição vira pendência no dossiê.
    g.addResponse(FORM_ID, resposta(3, ha(5)));
    await sincronizar(o, fc, "incremental");
    const e3 = await ver(o, async () => prisma.contractFormSubmission.findFirstOrThrow({ where: { responseId: "resp_0003" } }));
    const gerado = await ver(o, () => startContractFromEntry(e3.id, actor(o)));
    expect(gerado.ok).toBe(true);
    const kase = await ver(o, async () => prisma.contractCase.findFirstOrThrow({ where: { id: (gerado as any).caseId }, include: { parties: true } }));
    // Simula dossiê já aprovado (Etapa 7 fará a aprovação real).
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: kase.id }, data: { documentState: "APPROVED" } }));
    // O respondente edita a resposta (mesmo responseId) — muda a razão social.
    g.addResponse(FORM_ID, resposta(3, ha(0), { [Q.razao]: "Razão Social NOVA LTDA" }));
    await sincronizar(o, fc, "incremental");
    const revs = await ver(o, async () => prisma.contractFormSubmission.findMany({ where: { responseId: "resp_0003" }, orderBy: { revision: "asc" } }));
    expect(revs.map((r) => [r.revision, r.state])).toEqual([[1, "SUPERSEDED"], [2, "UPDATE_PENDING"]]);
    expect((revs[0].answers as any)[Q.razao]).toEqual(["Empresa 3 LTDA"]); // histórico intacto
    const depois = await ver(o, async () => prisma.contractCase.findFirstOrThrow({ where: { id: kase.id }, include: { parties: true, evidences: { where: { decision: "PENDING", fieldPath: "client.legalName", previousValue: { not: null } } } } }));
    expect(depois.documentState).toBe("APPROVED");
    expect(depois.parties).toHaveLength(1);
    expect(depois.parties[0].legalName).toBe("Empresa 3 LTDA");
    expect(depois.evidences).toHaveLength(1);
    expect(depois.evidences[0].value).toBe("Razão Social NOVA LTDA");
    expect(depois.evidences[0].note).toMatch(/DEPOIS de aprovação/);
    // A revisão é imutável no banco.
    await expect(runWithoutScope(async () => prisma.contractFormSubmission.update({ where: { id: revs[0].id }, data: { answers: {} } }))).rejects.toThrow(/imutável/);
  });

  it("mudança do mapeamento: nova versão; respostas antigas mantêm a sua; pergunta removida pausa a sincronização", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    g.addResponse(FORM_ID, resposta(4, "2026-08-01T10:00:00Z"));
    await sincronizar(o, fc, "history");
    // v2: e-mail da empresa deixa de ser mapeado.
    expect((await ver(o, () => saveFormMapping(fc, MAPA.filter((m) => m.fieldPath !== "client.email"), actor(o)))).ok).toBe(true);
    g.addResponse(FORM_ID, resposta(5, "2026-08-02T10:00:00Z"));
    await sincronizar(o, fc, "history");
    const subs = await ver(o, async () => prisma.contractFormSubmission.findMany({ orderBy: { responseId: "asc" }, select: { responseId: true, mappingVersion: true } }));
    expect(subs).toEqual([{ responseId: "resp_0004", mappingVersion: 1 }, { responseId: "resp_0005", mappingVersion: 2 }]);
    const entradas = await ver(o, () => listFormEntries());
    expect(entradas.find((e) => e.responseId === "resp_0004")!.missing).toEqual([]);
    expect(entradas.find((e) => e.responseId === "resp_0005")!.missing).toEqual(["client.email"]);
    await expect(runWithoutScope(async () => prisma.contractFormMapping.updateMany({ where: { formConnectionId: fc }, data: { version: 99 } }))).rejects.toThrow(/imutável/);
    // O dono do formulário remove a pergunta do CNPJ: estrutura muda → pausa.
    const f = g.forms.get(FORM_ID)!;
    f.items = f.items.filter((i) => i.questionItem.question.questionId !== Q.cnpj);
    g.addResponse(FORM_ID, resposta(6, "2026-08-03T10:00:00Z"));
    const s = await sincronizar(o, fc, "history");
    expect(s.run.ok).toBe(true);
    const conn = await ver(o, async () => prisma.contractFormConnection.findFirstOrThrow({ where: { id: fc } }));
    expect(conn.state).toBe("NEEDS_MAPPING");
    expect(await ver(o, async () => prisma.contractFormSubmission.count())).toBe(2); // nada lido com mapa inválido
    expect((await ver(o, () => requestFormSync(fc, "history", actor(o)))).ok).toBe(false);
  });

  it("a fila da Etapa 2 é a mesma: tick (automação ligada) abre janela e o n8n executa pela API", async () => {
    const o = await dono();
    const fc = await formConfigurado(o);
    await runWithoutScope(async () => {
      const ws = await prisma.workspace.create({ data: { name: "WS Google", ownerId: o.id } });
      await prisma.featureFlag.create({ data: { workspaceId: ws.id, key: AUTOMATION_FLAG, enabled: true } });
    });
    await ver(o, () => activateIncremental(fc, new Date(Date.now() - 86_400_000), actor(o)));
    g.addResponse(FORM_ID, resposta(8, ha(30)));
    const principal: Principal = { kind: "user", origin: "UI", user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } };
    const tok = async (scopes: string[]) => {
      const r = await criarIntegracao({ ownerId: o.id, principal }, { name: `n8n-${randomUUID().slice(0, 6)}`, scopes, expiresInDays: null });
      if (!r.ok) throw new Error(r.error);
      return r.token;
    };
    const agenda = await tok(["contract_automation.tick"]);
    const ops = await tok(["contract_automation.claim_operation", "contract_automation.execute_operation"]);
    const post = async (h: any, path: string, body: unknown, token: string, id?: string) => {
      const res = await h(
        new Request(`https://teste.local/api/v1/contract-automation${path}`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `k-${randomUUID()}`, "x-b2c-source": "n8n-contracts" },
          body: JSON.stringify(body),
        }),
        id ? { params: { id } } : undefined
      );
      return { status: res.status, body: (await res.json()) as any };
    };
    const t = await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e1" }, agenda);
    expect(t.status).toBe(200);
    expect(t.body.data.enqueued).toBe(1);
    expect(t.body.data.pausedConnections).toBe(0);
    const c = await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "OPERATION", executionId: "e2", leaseSeconds: 300 }, ops);
    expect(c.body.data.task.kind).toBe("forms_sync_page");
    const x = await post(executeRoute.POST, `/tasks/${c.body.data.task.id}/execute`, { protocolVersion: "1", leaseToken: c.body.data.task.leaseToken }, ops, c.body.data.task.id);
    expect(x.status).toBe(200);
    expect(x.body.data.taskState).toBe("COMPLETED");
    expect(await ver(o, async () => prisma.contractFormSubmission.count({ where: { mode: "INCREMENTAL", state: "PENDING_REVIEW", caseId: null } }))).toBe(1);
    // Mesmo com a automação LIGADA, a sincronização não abre dossiê nem gera fato (29/10/2026).
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    // Mesmo tick logo depois não abre outra janela (chave única + intervalo).
    await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e3" }, agenda);
    expect(await ver(o, async () => prisma.contractFormSyncWindow.count())).toBe(1);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    // A pessoa clica "Gerar contrato": dossiê, fonte, evidências e o fato nascem agora; o próximo tick só despacha o fato.
    const entrada = await ver(o, async () => prisma.contractFormSubmission.findFirstOrThrow({ where: { mode: "INCREMENTAL" } }));
    expect((await ver(o, () => startContractFromEntry(entrada.id, actor(o)))).ok).toBe(true);
    await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e3b" }, agenda);
    // ALTERAÇÃO INTENCIONAL (25/10/2026): antes, o fato da entrada FORM enfileirava o extrator de IA (esperado 1).
    // Agora a chegada estruturada do Forms não envia dados à IA: o fato é despachado (fica no histórico),
    // a entrada, a fonte e as evidências do mapeamento existem uma vez, e nenhuma tarefa de IA nasce.
    expect(await ver(o, async () => prisma.contractAutomationTask.count({ where: { kind: "extractor" } }))).toBe(0);
    expect(await ver(o, async () => prisma.contractAutomationTask.count({ where: { channel: "AI" } }))).toBe(0);
    const fato = await ver(o, async () => prisma.contractIntegrationOutbox.findMany({ where: { eventType: "contract.intake_received" } }));
    expect(fato.map((f) => f.state)).toEqual(["DISPATCHED"]);
    const sub = await ver(o, async () => prisma.contractFormSubmission.findFirstOrThrow({ where: { mode: "INCREMENTAL" } }));
    expect(sub.caseId && sub.sourceId).toBeTruthy();
    expect(await ver(o, async () => prisma.contractSource.count({ where: { caseId: sub.caseId!, type: "FORM" } }))).toBe(1);
    expect(await ver(o, async () => prisma.contractFieldEvidence.count({ where: { caseId: sub.caseId!, sourceId: sub.sourceId! } }))).toBeGreaterThan(0);
    // Repetir o tick não duplica nada.
    await post(tickRoute.POST, "/tick", { protocolVersion: "1", executionId: "e4" }, agenda);
    expect(await ver(o, async () => prisma.contractAutomationTask.count({ where: { channel: "AI" } }))).toBe(0);
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(1);
  });
});

// ===========================================================================
// 3. Google Drive
// ===========================================================================

async function driveConfigurado(o: TestOwner, opts: { rootPerms?: any[] } = {}) {
  await conectar(o);
  g.addFolder({ id: ROOT, name: "CONTRATOS — HOMOLOGAÇÃO", permissions: opts.rootPerms ?? [{ role: "owner", type: "user", emailAddress: "dono@b2c.test" }, { role: "writer", type: "user", emailAddress: "equipe@b2c.test" }] });
  const r = await ver(o, () => configureDriveRoot(`https://drive.google.com/drive/folders/${ROOT}`, "HOMOLOGATION", actor(o)));
  if (!r.ok) throw new Error(r.error);
  return r;
}

describe("Drive: raiz, pastas de cliente, homônimas e retomada [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("raiz: precisa ser pasta acessível; com drive.file o acervo invisível é explicado", async () => {
    const o = await dono();
    await conectar(o);
    g.addFolder({ id: "pasta_invisivel_acervo", name: "acervo", visible: false });
    const r = await ver(o, () => configureDriveRoot("pasta_invisivel_acervo", "PRODUCTION", actor(o)));
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/drive\.file/);
    const arq = g.addFile({ name: "x.pdf", parent: "pasta_invisivel_acervo", mimeType: "application/pdf", content: Buffer.from("x") });
    expect((await ver(o, () => configureDriveRoot(arq, "PRODUCTION", actor(o)))).ok).toBe(false);
    const ok = await driveConfigurado(o);
    expect(ok.permissions.map((p: any) => p.who)).toEqual(["d…@b2c.test", "e…@b2c.test"]); // e-mail reduzido
  });

  it("pasta fora da raiz é recusada; pasta de outro cliente também", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const [c1, c2] = await ver(o, async () => Promise.all([prisma.client.create({ data: { name: "Cliente Fora", status: "ACTIVE" } }), prisma.client.create({ data: { name: "Cliente Dois", status: "ACTIVE" } })]));
    const outraRaiz = g.addFolder({ name: "Outra raiz" });
    const fora = g.addFolder({ name: "CONTRATO CLIENTE FORA", parent: outraRaiz });
    const r = await ver(o, () => linkClientFolder(c1.id, fora, actor(o)));
    expect(r).toMatchObject({ ok: false });
    expect((r as any).error).toMatch(/FORA da raiz/);
    const dentro = g.addFolder({ name: "CONTRATO CLIENTE FORA", parent: ROOT });
    expect((await ver(o, () => linkClientFolder(c1.id, dentro, actor(o)))).ok).toBe(true);
    expect((await ver(o, () => linkClientFolder(c2.id, dentro, actor(o)))).ok).toBe(false);
  });

  it("duas pastas “CONTRATO ÓTICA DIAMANTE”: nada é criado nem escolhido sozinho; a pessoa escolhe pelo ID", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Ótica Diamante", status: "ACTIVE" } }));
    const a = g.addFolder({ name: "CONTRATO ÓTICA DIAMANTE", parent: ROOT });
    const b = g.addFolder({ name: "CONTRATO ÓTICA DIAMANTE", parent: ROOT });
    const semConfirmar = await ver(o, () => requestClientFolderCreation(cli.id, { confirmNoLegacyFolder: false }, actor(o)));
    expect(semConfirmar.ok).toBe(false);
    const r = await ver(o, () => requestClientFolderCreation(cli.id, { confirmNoLegacyFolder: true }, actor(o)));
    expect(r.ok).toBe(false);
    expect((r as any).candidates.map((c: any) => c.id).sort()).toEqual([a, b].sort());
    expect(g.count(/www\.googleapis\.com/, "POST")).toBe(0);
    const row = await ver(o, async () => prisma.clientDriveFolder.findFirstOrThrow({ where: { clientId: cli.id } }));
    expect(row.state).toBe("NEEDS_CHOICE");
    expect(row.folderId).toBeNull();
    expect((await ver(o, () => chooseHomonymFolder(cli.id, b, actor(o)))).ok).toBe(true);
    const fim = await ver(o, async () => prisma.clientDriveFolder.findFirstOrThrow({ where: { clientId: cli.id } }));
    expect(fim.folderId).toBe(b);
    expect(g.drive.get(a)!.trashed).toBe(false); // a outra continua lá, intocada
  });

  it("timeout DEPOIS de criar a pasta: retomada confere pelo ID pré-alocado e não duplica", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Lua Nua", status: "ACTIVE" } }));
    g.fail((m, u) => m === "POST" && /\/drive\/v3\/files\?/.test(u), "timeout_after");
    const r = await ver(o, () => requestClientFolderCreation(cli.id, { confirmNoLegacyFolder: true }, actor(o)));
    expect(r.ok).toBe(true);
    const run1 = await ver(o, () => runOperationNow((r as any).taskId, actor(o), 1));
    expect(run1).toMatchObject({ ok: true, lastState: "RETRY_SCHEDULED" });
    const op = await ver(o, async () => prisma.contractProviderOperation.findFirstOrThrow({ where: { taskId: (r as any).taskId } }));
    expect(op.state).toBe("UNKNOWN");
    const run2 = await ver(o, () => runOperationNow((r as any).taskId, actor(o), 1));
    expect(run2).toMatchObject({ ok: true, lastState: "COMPLETED" });
    const pastas = [...g.drive.values()].filter((i) => i.name === "CONTRATO LUA NUA");
    expect(pastas).toHaveLength(1);
    expect(g.count(/\/drive\/v3\/files\?/, "POST")).toBe(1); // uma única criação
    const row = await ver(o, async () => prisma.clientDriveFolder.findFirstOrThrow({ where: { clientId: cli.id } }));
    expect(row.state).toBe("ACTIVE");
    expect(row.folderId).toBe(pastas[0].id);
    expect(pastas[0].appProperties.b2cRef).toBe(row.id);
  });

  it("arquivamento por versão: mostra permissões herdadas, timeout após upload não duplica, md5 conferido", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Baguette", status: "ACTIVE" } }));
    const pasta = g.addFolder({ name: "CONTRATO BAGUETTE", parent: ROOT });
    await ver(o, () => linkClientFolder(cli.id, pasta, actor(o)));
    // Versão do dossiê (DOCX de teste) → artefato.
    const template = await criarModelo(o);
    const v = await gerarVersao(o, template);
    await runWithoutScope(async () => prisma.contractCase.update({ where: { id: v.caseId }, data: { clientId: cli.id } }));
    const art = await ver(o, () => createVersionArtifact(v.versionId, "DRAFT", actor(o)));
    expect(art.ok).toBe(true);
    const artifactId = (art as any).artifactId;
    const p = await ver(o, () => archivePreview(artifactId));
    expect(p.ok).toBe(true);
    expect((p as any).inherited.map((x: any) => x.who)).toEqual(expect.arrayContaining(["d…@b2c.test", "e…@b2c.test"]));
    // Hash de permissões desatualizado: recusa.
    expect((await ver(o, () => requestArtifactArchive(artifactId, "hash-velho", actor(o)))).ok).toBe(false);
    g.fail((m, u) => m === "POST" && u.includes("uploadType=multipart"), "timeout_after");
    const r = await ver(o, () => requestArtifactArchive(artifactId, (p as any).ackHash, actor(o)));
    expect(r.ok).toBe(true);
    expect(await ver(o, () => runOperationNow((r as any).taskId, actor(o), 1))).toMatchObject({ lastState: "RETRY_SCHEDULED" });
    expect(await ver(o, () => runOperationNow((r as any).taskId, actor(o), 1))).toMatchObject({ lastState: "COMPLETED" });
    const arquivos = [...g.drive.values()].filter((i) => i.parents.includes(pasta) && i.mimeType.includes("wordprocessingml"));
    expect(arquivos).toHaveLength(1);
    expect(arquivos[0].name).toMatch(/^CONTRATO - BAGUETTE - \d{4}-\d{2}-\d{2} - v001\.docx$/);
    expect(arquivos[0].permissions).toEqual([]); // nenhuma permissão criada
    const a = await ver(o, async () => prisma.contractArtifact.findFirstOrThrow({ where: { id: artifactId } }));
    expect(a.archiveState).toBe("SYNCED");
    expect(a.driveFileId).toBe(arquivos[0].id);
  });

  it("análise interna nunca vai para o Drive; pasta pública por link bloqueia; arquivo de teste só em homologação", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Cliente Público", status: "ACTIVE" } }));
    const pasta = g.addFolder({ name: "CONTRATO CLIENTE PÚBLICO", parent: ROOT, permissions: [{ role: "reader", type: "anyone" }] });
    await ver(o, () => linkClientFolder(cli.id, pasta, actor(o)));
    await expect(
      ver(o, async () => prisma.contractArtifact.create({ data: { ownerId: o.id, clientId: cli.id, role: "INTERNAL_ANALYSIS", visibility: "CLIENT_FOLDER", fileName: "parecer.pdf", mimeType: "application/pdf", sizeBytes: 1, sha256: "x", storagePath: `p/${randomUUID()}` } }))
    ).rejects.toThrow(/visibility_check/);
    const interno = await ver(o, async () => prisma.contractArtifact.create({ data: { ownerId: o.id, clientId: cli.id, role: "INTERNAL_ANALYSIS", visibility: "PRIVATE_ONLY", fileName: "parecer.pdf", mimeType: "application/pdf", sizeBytes: 1, sha256: "x", storagePath: `p/${randomUUID()}` } }));
    expect((await ver(o, () => archivePreview(interno.id))).ok).toBe(false);
    const t = await ver(o, () => createTestArtifact(cli.id, actor(o)));
    expect(t.ok).toBe(true);
    const p = await ver(o, () => archivePreview((t as any).artifactId));
    expect((p as any).blockers).toEqual(["PUBLIC_LINK_ACCESS"]);
    expect((await ver(o, () => requestArtifactArchive((t as any).artifactId, (p as any).ackHash, actor(o)))).ok).toBe(false);
    // Raiz de produção: nada de arquivo de teste.
    await runWithoutScope(async () => prisma.contractDriveRoot.updateMany({ where: { ownerId: o.id }, data: { environment: "PRODUCTION" } }));
    expect((await ver(o, () => createTestArtifact(cli.id, actor(o)))).ok).toBe(false);
  });
});

// ===========================================================================
// 4. Acervo existente
// ===========================================================================

describe("Acervo: inventário assistido sem ações de produção [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("tipos distintos, retomada após erro, assinatura nunca inferida, nada enviado/cobrado/criado", async () => {
    const o = await dono();
    await driveConfigurado(o);
    const cli = await ver(o, async () => prisma.client.create({ data: { name: "Ótica Diamante", status: "ACTIVE" } }));
    const p1 = g.addFolder({ name: "CONTRATO ÓTICA DIAMANTE", parent: ROOT });
    const p2 = g.addFolder({ name: "CONTRATO BAGUETTE", parent: ROOT });
    g.addFolder({ name: "pasta que o app não vê", parent: ROOT, visible: false });
    g.addFile({ name: "CONTRATO ÓTICA DIAMANTE ASSINADO.pdf", parent: p1, mimeType: "application/pdf", content: Buffer.from("%PDF-legado") });
    g.addFile({ name: "Contrato Baguette", parent: p2, mimeType: "application/vnd.google-apps.document" });
    for (let i = 0; i < 120; i++) g.addFile({ name: `anexo ${i}.docx`, parent: p2, mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", content: Buffer.from(`docx ${i}`) });
    g.addFile({ name: "planilha.xlsx", parent: p2, mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
    const s = await ver(o, () => startLegacyInventory(actor(o)));
    expect(s.ok).toBe(true);
    const importId = (s as any).importId;
    // Erro no meio (2ª página da pasta Baguette) → progresso preservado.
    let listagens = 0;
    g.fail((m, u) => u.includes("/drive/v3/files?") && u.includes("pageToken") && ++listagens === 1, "500");
    const r1 = await ver(o, () => continueLegacyInventory(importId, 10));
    expect(r1.ok).toBe(false);
    const meio = await ver(o, async () => prisma.contractLegacyFile.count());
    const r2 = await ver(o, () => continueLegacyInventory(importId, 10));
    expect(r2).toMatchObject({ ok: true, done: true });
    const files = await ver(o, async () => prisma.contractLegacyFile.findMany());
    expect(files.length).toBe(122); // xlsx fora; pasta invisível não aparece
    expect(meio).toBeLessThan(122);
    expect(new Set(files.map((f) => f.driveFileId)).size).toBe(122); // retomada sem duplicar
    const kinds = Object.fromEntries(files.filter((f) => !f.name.startsWith("anexo")).map((f) => [f.name, f.kind]));
    expect(kinds).toEqual({ "CONTRATO ÓTICA DIAMANTE ASSINADO.pdf": "PDF", "Contrato Baguette": "GOOGLE_DOC" });
    const assinado = files.find((f) => f.name.includes("ASSINADO"))!;
    expect(assinado.signatureEvidence).toBe("NOT_ASSESSED");
    expect(assinado.candidates).toEqual([{ clientId: cli.id, name: "Ótica Diamante", reason: "NOME_DA_PASTA_OU_ARQUIVO" }]);
    expect(assinado.status).toBe("DISCOVERED"); // sugestão ≠ decisão
    // Hash: binário pelo conteúdo; Google Docs pela exportação DOCX registrada.
    expect((await ver(o, () => computeLegacyHash(assinado.id))).ok).toBe(true);
    const doc = files.find((f) => f.kind === "GOOGLE_DOC")!;
    expect((await ver(o, () => computeLegacyHash(doc.id))).ok).toBe(true);
    const [h1, h2] = await ver(o, async () => Promise.all([prisma.contractLegacyFile.findFirstOrThrow({ where: { id: assinado.id } }), prisma.contractLegacyFile.findFirstOrThrow({ where: { id: doc.id } })]));
    expect(h1.sha256Checksum).toMatch(/^[a-f0-9]{64}$/);
    expect(h2.exportMimeType).toMatch(/wordprocessingml/);
    expect(h2.exportSha256).toMatch(/^[a-f0-9]{64}$/);
    // Confirmação manual: cliente + pasta (validada dentro da raiz).
    expect((await ver(o, () => confirmLegacyFile(assinado.id, { clientId: cli.id, linkParentFolder: true }, actor(o)))).ok).toBe(true);
    expect((await ver(o, async () => prisma.clientDriveFolder.findFirstOrThrow({ where: { clientId: cli.id } }))).folderId).toBe(p1);
    // Nenhuma ação de produção.
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractAutomationTask.count())).toBe(0);
    expect(await ver(o, async () => prisma.contractIntegrationOutbox.count())).toBe(0);
    expect(await ver(o, async () => prisma.billing.count())).toBe(0);
    expect(g.count(/./, "POST")).toBe(g.count(/oauth2\.googleapis\.com\/token/, "POST")); // só OAuth; nenhuma escrita no Drive
    await expect(runWithoutScope(async () => prisma.contractLegacyFile.update({ where: { id: assinado.id }, data: { signatureEvidence: "SIGNED" } }))).rejects.toThrow(/signature_check/);
  });
});

// ===========================================================================
// 5. Isolamento entre proprietários
// ===========================================================================

describe("isolamento entre proprietários", () => {
  it("outro dono não vê conexão, formulário, entradas, pastas nem acervo de A", async () => {
    const a = await dono();
    const b = await dono();
    const fc = await formConfigurado(a);
    g.addResponse(FORM_ID, resposta(9, "2026-08-01T10:00:00Z"));
    await sincronizar(a, fc, "history");
    g.addFolder({ id: ROOT, name: "raiz" });
    await ver(a, () => configureDriveRoot(ROOT, "HOMOLOGATION", actor(a)));
    const st = await ver(b, () => connectionStatus());
    expect(st.state).toBe("NOT_CONNECTED");
    expect(await ver(b, () => listFormEntries())).toEqual([]);
    expect(await ver(b, async () => prisma.contractFormConnection.count())).toBe(0);
    expect(await ver(b, async () => prisma.contractIntegrationSecret.count())).toBe(0);
    expect(await ver(b, async () => prisma.contractDriveRoot.count())).toBe(0);
    const sub = await ver(a, async () => prisma.contractFormSubmission.findFirstOrThrow({}));
    expect((await ver(b, () => openCaseFromEntry(sub.id, actor(b)))).ok).toBe(false);
    expect((await ver(b, () => requestFormSync(fc, "history", actor(b)))).ok).toBe(false);
    // Sem conexão própria, B não usa o token de A.
    expect((await ver(b, () => configureForm(FORM_ID, actor(b)))).ok).toBe(false);
  });
});

// ===========================================================================
// 6. Pendências da Etapa 2 fechadas
// ===========================================================================

describe("Etapa 2: conciliação humana e segredo do lease", () => {
  it("conciliação exige referência, justificativa e pessoa; não fabrica envio, assinatura nem efeito do Drive", async () => {
    const o = await dono();
    const mk = async (kind: string) =>
      runWithoutScope(async () =>
        prisma.contractAutomationTask.create({ data: { ownerId: o.id, channel: "OPERATION", kind, businessKey: `${kind}:${randomUUID()}`, state: "NEEDS_RECONCILIATION", attempt: 1, operations: { create: { ownerId: o.id, operationType: kind, businessKey: `op:${randomUUID()}`, requestHash: "h", state: "UNKNOWN" } } } })
      );
    const pessoa = { label: o.email, origin: "UI" as const, actorId: o.id };
    // Etapa 5: pesquisa jurídica sem evidência gravada não vira "aconteceu"; só "não aconteceu" (pesquisar de novo).
    const t = await mk("legal_research");
    expect((await ver(o, () => resolveReconciliation(t.id, { outcome: "DID_NOT_HAPPEN", reference: "", note: "conferido no provedor" }, pessoa))).ok).toBe(false);
    expect((await ver(o, () => resolveReconciliation(t.id, { outcome: "DID_NOT_HAPPEN", reference: "proc-123", note: "curta" }, pessoa))).ok).toBe(false);
    expect((await ver(o, () => resolveReconciliation(t.id, { outcome: "DID_NOT_HAPPEN", reference: "proc-123", note: "Conferido no painel do provedor." }, { label: "n8n", origin: "API" }))).ok).toBe(false);
    expect((await ver(o, () => resolveReconciliation(t.id, { outcome: "HAPPENED", reference: "proc-123", note: "Conferido no painel do provedor." }, pessoa))).ok).toBe(false);
    expect((await ver(o, () => resolveReconciliation(t.id, { outcome: "DID_NOT_HAPPEN", reference: "proc-123", note: "Conferido no painel do provedor." }, pessoa))).ok).toBe(true);
    const op = await ver(o, async () => prisma.contractProviderOperation.findFirstOrThrow({ where: { taskId: t.id } }));
    expect(op).toMatchObject({ state: "FAILED", reconciliationOutcome: "DID_NOT_HAPPEN", reconciliationReference: "proc-123", reconciledById: o.id, reconciledByLabel: o.email });
    for (const kind of ["clicksign_activate", "drive_archive_artifact", "finance_link_schedule", "legal_research"]) {
      const x = await mk(kind);
      const r = await ver(o, () => resolveReconciliation(x.id, { outcome: "HAPPENED", reference: "env-999", note: "Disseram que foi enviado e assinado." }, pessoa));
      expect(r.ok).toBe(false);
      expect((await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: x.id } }))).state).toBe("NEEDS_RECONCILIATION");
    }
    // O banco também exige referência e justificativa.
    await expect(runWithoutScope(async () => prisma.contractProviderOperation.update({ where: { id: op.id }, data: { reconciliationNote: "x" } }))).rejects.toThrow(/reconciliation_check/);
    // Nenhum dossiê mudou de estado por conciliação.
    expect(await ver(o, async () => prisma.contractCase.count())).toBe(0);
  });

  it("produção sem CONTRACT_AUTOMATION_LEASE_SECRET: claim recusa (503) sem gravar; rotação preserva a repetição do claim", async () => {
    const o = await dono();
    const env = { ...process.env };
    try {
      (process.env as any).NODE_ENV = "production";
      delete process.env.CONTRACT_AUTOMATION_LEASE_SECRET;
      await expect(ver(o, () => claimTask({ ownerId: o.id, channel: "OPERATION", executionId: "e", claimKey: "k1", leaseSeconds: 60 }))).rejects.toMatchObject({ status: 503, code: "automation_not_configured" });
      expect(await ver(o, async () => prisma.contractAutomationClaim.count())).toBe(0);
    } finally {
      (process.env as any).NODE_ENV = env.NODE_ENV;
    }
    try {
      process.env.CONTRACT_AUTOMATION_LEASE_SECRET = "segredo-antigo-de-teste-com-mais-de-32-caracteres";
      // availableAt explícito: o default now() do Prisma tem microssegundos e a coluna timestamptz(3) ARREDONDA —
      // em ~1/4 das criações o valor gravado fica 1 ms à frente do relógio do app, e um claim logo em seguida
      // (now = new Date()) não acha a tarefa (c1 = null). O que este teste mede é o segredo, não esse milissegundo.
      await runWithoutScope(async () => prisma.contractAutomationTask.create({ data: { ownerId: o.id, channel: "OPERATION", kind: "legal_research", businessKey: `lr:${randomUUID()}`, availableAt: new Date(Date.now() - 1_000) } }));
      const c1 = await ver(o, () => claimTask({ ownerId: o.id, channel: "OPERATION", executionId: "e1", claimKey: "rot-1", leaseSeconds: 300 }));
      expect(c1).not.toBeNull();
      // Rotação: novo segredo; o antigo vira _PREVIOUS.
      process.env.CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS = process.env.CONTRACT_AUTOMATION_LEASE_SECRET;
      process.env.CONTRACT_AUTOMATION_LEASE_SECRET = "segredo-NOVO-de-teste-com-mais-de-32-caracteres!!";
      const replay = await ver(o, () => claimTask({ ownerId: o.id, channel: "OPERATION", executionId: "e1", claimKey: "rot-1", leaseSeconds: 300 }));
      expect(replay?.leaseToken).toBe(c1!.leaseToken);
      // Sem o anterior, a repetição não inventa token (devolve nada, não outra tarefa).
      delete process.env.CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS;
      expect(await ver(o, () => claimTask({ ownerId: o.id, channel: "OPERATION", executionId: "e1", claimKey: "rot-1", leaseSeconds: 300 }))).toBeNull();
    } finally {
      delete process.env.CONTRACT_AUTOMATION_LEASE_SECRET;
      delete process.env.CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS;
    }
  });
});
