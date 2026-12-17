import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * REGISTRO DA APROVAÇÃO HUMANA — incidente da homologação, 21/10/2026.
 *
 * Dossiê de homologação, versão 5: "Aprovar esta versão" derrubou a tela duas
 * vezes (22:39:35 e 22:39:52) com P2028 — a transação interativa expirou
 * após ~5,17 s em contractDocumentVersion.findFirstOrThrow. Nada foi gravado
 * (zero aprovações), a versão seguiu READY_FOR_APPROVAL.
 *
 * Reproduzido aqui com o banco de testes atrás de um proxy LOCAL com a
 * latência por ida medida na homologação (~0,42 s). Nada da homologação é
 * aprovado; banco: SÓ o de testes (tests/support/db).
 */

vi.hoisted(() => {
  // O mesmo banco de testes, via proxy local com atraso (127.0.0.1:55435 → 127.0.0.1:55432).
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55435/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55435/b2c_finance_test";
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
/**
 * Barreiras (sem sleeps): `antesDaTransacao` roda logo depois da conferência do PDF (antes da trava);
 * `naUltimaEscrita` roda DENTRO da transação, na auditoria — depois de criar a aprovação e atualizar
 * versão e dossiê, antes do commit.
 */
const ganchos = vi.hoisted(() => ({ antesDaTransacao: null as null | (() => Promise<void>), naUltimaEscrita: null as null | (() => Promise<void>) }));
const umaVez = (k: "antesDaTransacao" | "naUltimaEscrita") => {
  const f = ganchos[k];
  ganchos[k] = null;
  return f;
};
vi.mock("@/lib/contract-render/finance", async (orig) => {
  const real = await orig<typeof import("@/lib/contract-render/finance")>();
  return { ...real, frozenPdf: async (...a: Parameters<typeof real.frozenPdf>) => { const r = await real.frozenPdf(...a); await umaVez("antesDaTransacao")?.(); return r; } };
});
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return { ...real, auditEvent: async (...a: Parameters<typeof real.auditEvent>) => { if (a[1] === "ContractApproval") await umaVez("naUltimaEscrita")?.(); return real.auditEvent(...a); } };
});
// Sessão simulada para a action (o módulo real usa `cache` do React de servidor, ausente na suíte).
const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return { can: (v: any, p: string) => hasPermission(v, p), tryPermission: async () => sessao.viewer, requirePagePermission: async () => sessao.viewer, getViewer: async () => sessao.viewer, NO_PERMISSION: { ok: false, error: "Sem permissão." } };
});

import { createHash, randomUUID } from "crypto";
import { iniciarProxyComAtraso } from "./support/latency-proxy";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos, versaoLegada } from "./support/contracts";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runDeterministicReview, decideFinding } from "@/lib/contract-review/runs";
import { APPROVAL_TX, approvalEligibility, approveVersion } from "@/lib/contract-review/approval";
import { addSource } from "@/lib/contract-review/sources";
import { approveVersionAction } from "@/lib/actions/contract-review";
import { resultadoDaAcao } from "@/app/contratos/dossies/[caseId]/resultado-da-acao";
import { putFile } from "@/lib/storage";

const sha = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>;
let A: TestOwner;
let modelo: any;
const pessoa = () => ({ id: A.id, label: A.email, origin: "UI" as const });
const aprovador = () => ({ ...pessoa(), canApprove: true });

/** Versão atual com PDF, regras rodadas e cada achado aceitável decidido individualmente. */
async function pronta(opts: { decidir?: boolean } = {}) {
  const g0 = await asOwner(A, () => generateCaseDocument({ template: modelo, name: `Contrato — aprovação ${randomUUID().slice(0, 6)}`, clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!g0.ok) throw new Error(g0.error);
  // Revisões obrigatórias e decisões por achado: política LEGADA → versão no importada de edição externa.
  const g = { ...g0, versionId: await versaoLegada(g0), versionNumber: g0.versionNumber + 1 };
  const pdf = Buffer.from(`%PDF-1.4\n% aprovação ${g.versionId}\n`);
  const caminho = `contract-render/${A.id}/${g.versionId}/teste.pdf`;
  await putFile(caminho, pdf, "application/pdf");
  await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { pdfPath: caminho, pdfHash: sha(pdf), renderer: "teste" } }));
  await asOwner(A, () => runDeterministicReview(g.versionId, pessoa() as any));
  if (opts.decidir !== false) {
    const e0 = await asOwner(A, () => approvalEligibility(g.versionId));
    for (const f of e0!.findings.filter((x) => x.policy === "ACCEPT_WITH_JUSTIFICATION" && x.status === "OPEN")) {
      expect(await asOwner(A, () => decideFinding(f.id, { status: "WAIVED", note: `Conferido: ${f.code} não impede este contrato.` }, pessoa() as any))).toEqual({ ok: true });
    }
  }
  const e = (await asOwner(A, () => approvalEligibility(g.versionId)))!;
  const entrada = { versionId: g.versionId, expectedPdfSha256: e.pdfSha256!, expectedFingerprint: e.fingerprint!, partialCoverageAck: [] as string[] };
  return { g, e, entrada };
}
async function estado(caseId: string, versionId: string) {
  return runWithoutScope(async () => {
    const aprovacoes = await prisma.contractApproval.findMany({ where: { caseId } });
    const versao = await prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId } });
    const caso = await prisma.contractCase.findUniqueOrThrow({ where: { id: caseId } });
    const auditoria = await prisma.auditLog.count({ where: { entity: "ContractApproval", entityId: { in: aprovacoes.map((a) => a.id) } } });
    return { aprovacoes, versao, caso, auditoria };
  });
}

beforeAll(async () => {
  proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55435 });
  A = await createOwner();
  sessao.viewer = { id: A.id, email: A.email, name: "Aprovador", role: "ADMIN", permissions: [], workspaceOwnerId: null };
  modelo = await criarModelo(A);
}, 120_000);
const TX_PADRAO = { ...APPROVAL_TX };
afterEach(() => {
  proxy.definirAtraso(0);
  Object.assign(APPROVAL_TX, TX_PADRAO);
  ganchos.antesDaTransacao = ganchos.naUltimaEscrita = null;
  process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "none";
  vi.restoreAllMocks();
});

/** Nada gravado: sem aprovação, versão e dossiê como estavam, sem auditoria de aprovação. */
async function nadaGravado(g: { caseId: string; versionId: string }, antes: Awaited<ReturnType<typeof estado>>) {
  const s = await estado(g.caseId, g.versionId);
  expect(s.aprovacoes).toEqual([]);
  expect(s.versao.status).toBe(antes.versao.status);
  expect(s.caso.documentState).toBe(antes.caso.documentState);
  expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { entity: "ContractApproval", correlationId: g.caseId } }))).toBe(0);
}
/** Espera (por condição, sem sleep) até outra conexão estar BLOQUEADA aguardando trava no banco de testes. */
async function ateAlguemEsperarTrava(ou: Promise<unknown>) {
  let terminou = false;
  void ou.then(() => (terminou = true), () => (terminou = true));
  for (let i = 0; i < 400 && !terminou; i++) {
    const [{ n }] = await runWithoutScope(async () => prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
    if (n > 0n) return "bloqueada" as const;
    await new Promise((ok) => setImmediate(ok));
  }
  return terminou ? ("terminou" as const) : ("indefinido" as const);
}
afterAll(async () => {
  await destroyOwner(A);
  await limparArquivos();
  await proxy.fechar();
}, 120_000);

describe("aprovação com o banco lento", () => {
  it("REGRESSÃO: 420 ms por ida (homologação) → aprovada uma vez, versão e dossiê APROVADOS, auditoria", async () => {
    const { g, e, entrada } = await pronta();
    expect(e.eligible).toBe(true);
    proxy.definirAtraso(420);
    proxy.zerarContagem();
    const t0 = Date.now();
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    const ms = Date.now() - t0;
    const idas = proxy.pedacos;
    proxy.definirAtraso(0);
    console.log(`APROVACAO_LENTA ${JSON.stringify({ ok: r.ok, ms, idas })}`);
    expect(r).toMatchObject({ ok: true });
    const s = await estado(g.caseId, g.versionId);
    expect(s.aprovacoes.map((a) => a.state)).toEqual(["ACTIVE"]);
    expect(s.versao.status).toBe("APPROVED");
    expect(s.caso.documentState).toBe("APPROVED");
    expect(s.auditoria).toBe(1);
  }, 300_000);
});

describe("expiração e rollback", () => {
  it("prazo da transação expira de verdade (limite reduzido + banco lento): 503 recuperável, nada gravado, uma tentativa só; aprovar depois funciona", async () => {
    const { g, entrada } = await pronta();
    const antes = await estado(g.caseId, g.versionId);
    const erro = vi.spyOn(console, "error").mockImplementation(() => {});
    const transacoes = vi.spyOn(prisma, "$transaction");
    APPROVAL_TX.timeout = 1_500;
    proxy.definirAtraso(420);
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    proxy.definirAtraso(0);
    expect(r).toMatchObject({ ok: false, status: 503, code: "APPROVAL_DB_TIMEOUT" });
    expect((r as { error: string }).error).toMatch(/NÃO foi registrada/);
    expect(transacoes).toHaveBeenCalledTimes(1); // nenhuma nova tentativa automática
    await nadaGravado(g, antes);
    // Diagnóstico seguro: código e ids; nada de e-mail, nota ou mensagem do banco.
    const linhas = erro.mock.calls.map((c) => String(c[0])).filter((x) => x.startsWith("[aprovação]"));
    expect(linhas).toHaveLength(1);
    expect(linhas[0]).toContain("code=P2028");
    expect(linhas[0]).toContain(g.versionId);
    expect(linhas[0]).not.toContain(A.email);
    // Recuperável: a pessoa aprova de novo e conclui.
    Object.assign(APPROVAL_TX, TX_PADRAO);
    expect(await asOwner(A, () => approveVersion(entrada, aprovador()))).toMatchObject({ ok: true });
    expect((await estado(g.caseId, g.versionId)).aprovacoes).toHaveLength(1);
  }, 120_000);

  it("falha NA última escrita (aprovação já inserida, versão e dossiê atualizados): rollback integral", async () => {
    const { g, entrada } = await pronta();
    const antes = await estado(g.caseId, g.versionId);
    vi.spyOn(console, "error").mockImplementation(() => {});
    let viuDentro = 0;
    ganchos.naUltimaEscrita = async () => {
      // Dentro da transação as escritas existem (para ela); depois do erro, nada pode sobrar.
      viuDentro = 1;
      throw Object.assign(new Error("Transaction API error: Transaction already closed"), { code: "P2028", name: "PrismaClientKnownRequestError" });
    };
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    expect(viuDentro).toBe(1);
    expect(r).toMatchObject({ ok: false, status: 503, code: "APPROVAL_DB_TIMEOUT" });
    await nadaGravado(g, antes);
  }, 120_000);
});

describe("concorrência", () => {
  it("duas aprovações ao mesmo tempo (banco lento): uma registra, a outra recebe 409; uma aprovação e uma auditoria", async () => {
    const { g, entrada } = await pronta();
    proxy.definirAtraso(150);
    const rs = await Promise.all([asOwner(A, () => approveVersion(entrada, aprovador())), asOwner(A, () => approveVersion(entrada, aprovador()))]);
    proxy.definirAtraso(0);
    expect(rs.filter((x) => x.ok)).toHaveLength(1);
    expect(rs.find((x) => !x.ok)).toMatchObject({ ok: false, status: 409 });
    const s = await estado(g.caseId, g.versionId);
    expect(s.aprovacoes.map((a) => a.state)).toEqual(["ACTIVE"]);
    expect(s.auditoria).toBe(1);
  }, 300_000);

  it("decisão de achado chega DURANTE o registro (barreira na transação): espera a trava e revoga a aprovação — nunca fica aprovada com decisão velha", async () => {
    const { g, e, entrada } = await pronta();
    const aceito = e.findings.find((f) => f.status === "WAIVED")!;
    expect(aceito).toBeTruthy();
    let decisao: Promise<unknown> | null = null;
    let situacao = "";
    ganchos.naUltimaEscrita = async () => {
      decisao = asOwner(A, () => decideFinding(aceito.id, { status: "OPEN", note: "" }, pessoa() as any));
      situacao = await ateAlguemEsperarTrava(decisao);
    };
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    expect(r).toMatchObject({ ok: true });
    await decisao;
    expect(situacao).toBe("bloqueada"); // a decisão esperou o commit da aprovação
    const s = await estado(g.caseId, g.versionId);
    expect(s.aprovacoes.map((a) => [a.state, a.revokedReason])).toEqual([["REVOKED", "DECISION_CHANGED"]]);
    expect(s.versao.status).not.toBe("APPROVED");
    expect((await asOwner(A, () => approvalEligibility(g.versionId)))!.eligible).toBe(false);
  }, 120_000);
});

describe("revalidação: versão, PDF, fontes e impressão digital", () => {
  it("PDF diferente do registrado → 409; impressão digital vista na tela desatualizada → 409; nada gravado", async () => {
    const { g, entrada } = await pronta();
    const antes = await estado(g.caseId, g.versionId);
    expect(await asOwner(A, () => approveVersion({ ...entrada, expectedPdfSha256: "0".repeat(64) }, aprovador()))).toMatchObject({ ok: false, status: 409 });
    expect(await asOwner(A, () => approveVersion({ ...entrada, expectedFingerprint: "f".repeat(64) }, aprovador()))).toMatchObject({ ok: false, status: 409 });
    await nadaGravado(g, antes);
  }, 120_000);

  it("fonte nova entre a tela e a trava (barreira antes da transação): revalidado sob a trava → recusado, nada gravado", async () => {
    const { g, entrada } = await pronta();
    const antes = await estado(g.caseId, g.versionId);
    ganchos.antesDaTransacao = async () => {
      const x = await asOwner(A, () => addSource(g.caseId, { type: "MEETING", label: "Reunião no meio da aprovação", text: "Cliente pediu outro escopo." }, pessoa() as any));
      expect(x.ok).toBe(true);
    };
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    expect(r.ok).toBe(false);
    expect([409, 422]).toContain((r as { status: number }).status);
    await nadaGravado(g, antes);
  }, 120_000);

  it("versão substituída → 422 (NOT_CURRENT_VERSION); nada gravado", async () => {
    const { g, entrada } = await pronta();
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: g.versionId }, data: { status: "SUPERSEDED", supersededAt: new Date() } }));
    const r = await asOwner(A, () => approveVersion(entrada, aprovador()));
    expect(r).toMatchObject({ ok: false, status: 422 });
    expect((r as { reasons: { code: string }[] }).reasons.map((x) => x.code)).toContain("NOT_CURRENT_VERSION");
    expect((await estado(g.caseId, g.versionId)).aprovacoes).toEqual([]);
  }, 120_000);
});

describe("permissões, revisões e achados continuam obrigatórios", () => {
  it("sem permissão, pela API ou com achado sem decisão / revisão obrigatória pendente: recusado, nada gravado", async () => {
    const semDecisao = await pronta({ decidir: false });
    expect(await asOwner(A, () => approveVersion(semDecisao.entrada, { ...pessoa(), canApprove: false }))).toMatchObject({ ok: false, status: 403 });
    expect(await asOwner(A, () => approveVersion(semDecisao.entrada, { ...pessoa(), origin: "API" as any, canApprove: true }))).toMatchObject({ ok: false, status: 403 });
    const r1 = await asOwner(A, () => approveVersion(semDecisao.entrada, aprovador()));
    expect(r1).toMatchObject({ ok: false, status: 422 });
    expect((r1 as { reasons: { code: string }[] }).reasons.map((x) => x.code)).toContain("FINDINGS_UNDECIDED");
    process.env.CONTRACT_APPROVAL_REQUIRED_REVIEWS = "commercial_reviewer";
    const semRevisao = await pronta();
    const r2 = await asOwner(A, () => approveVersion(semRevisao.entrada, aprovador()));
    expect(r2).toMatchObject({ ok: false, status: 422 });
    expect((r2 as { reasons: { code: string }[] }).reasons.map((x) => x.code)).toContain("REQUIRED_REVIEW_MISSING");
    for (const x of [semDecisao, semRevisao]) expect((await estado(x.g.caseId, x.g.versionId)).aprovacoes).toEqual([]);
  }, 120_000);
});

describe("falha na tela", () => {
  it("action: prazo esgotado ou erro inesperado viram mensagem recuperável (sem exceção para a página)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { g, entrada } = await pronta();
    APPROVAL_TX.timeout = 1_500;
    proxy.definirAtraso(420);
    const r1 = await asOwner(A, () => approveVersionAction(g.caseId, entrada));
    proxy.definirAtraso(0);
    Object.assign(APPROVAL_TX, TX_PADRAO);
    expect(r1).toMatchObject({ ok: false, code: "APPROVAL_DB_TIMEOUT" });
    // Erro inesperado ANTES do registro (ex.: storage do PDF fora): a action não lança.
    ganchos.antesDaTransacao = async () => {
      throw new Error("storage indisponível (simulado)");
    };
    const r2 = await asOwner(A, () => approveVersionAction(g.caseId, entrada));
    expect(r2).toMatchObject({ ok: false, code: "APPROVAL_FAILED" });
    expect(String((r2 as { error: string }).error)).toMatch(/confira a aprovação \(etapa Revisão\)/);
    expect((await estado(g.caseId, g.versionId)).aprovacoes).toEqual([]);
    // Depois, a aprovação normal pela action conclui.
    expect(await asOwner(A, () => approveVersionAction(g.caseId, entrada))).toMatchObject({ ok: true });
  }, 120_000);

  it("painel: resultado de falha e até exceção da action viram mensagem no painel (a página não cai)", async () => {
    expect(await resultadoDaAcao(async () => ({ ok: false, error: "O banco demorou demais e a aprovação NÃO foi registrada." }), () => "ok")).toEqual({ ok: false, text: "O banco demorou demais e a aprovação NÃO foi registrada." });
    const x = await resultadoDaAcao(() => Promise.reject(new Error("rede")), () => "ok");
    expect(x.ok).toBe(false);
    expect(x.text).toMatch(/Nada foi confirmado/);
    expect(await resultadoDaAcao(async () => ({ ok: true }), () => "Versão aprovada.")).toEqual({ ok: true, text: "Versão aprovada." });
  });
});
