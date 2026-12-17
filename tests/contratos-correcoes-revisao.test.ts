import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * CORREÇÕES DA REVISÃO INDEPENDENTE (25/10/2026) — versão portável e ampliada dos cinco casos do revisor:
 *  1. reserva vencida de tarefa do Drive (desligado) segue o estado REAL da operação;
 *  2. filtro por etapa da central considera TODOS os contratos (sem recorte de 400);
 *  3. busca de respostas considera TODO o conjunto (sem recorte de 2000);
 *  4. progresso da revisão não volta a "pendente" depois da aprovação — sem virar atalho.
 * Banco de testes local e dados sintéticos; nenhum adaptador/Google é chamado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { claimSpecificTask, enqueueTasks, recoverExpiredLeases } from "@/lib/contract-automation/engine";
import { setOperationAdapterForTests } from "@/lib/contract-automation/adapters";
import { CASE_PAGE_SIZE, CASE_STAGE_SCAN_BATCH, listCaseRows } from "@/lib/contracts/central";
import { listFormResponses, RESPONSE_PAGE_SIZE } from "@/lib/contract-integrations/form-responses";
import { deriveReviewProgress, type ProgressInput } from "@/lib/contracts/review-progress";
import { CONTRACT_DRIVE_ARCHIVE_ENV, DRIVE_DISABLED_CODE, DRIVE_DISABLED_UNCERTAIN_CODE } from "@/lib/contract-integrations/drive-policy";

let A: TestOwner;
let B: TestOwner;
let chamadasAdaptador = 0;
const agenda = { label: "agenda-teste", origin: "JOB" as const };

beforeAll(async () => {
  delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
  A = await createOwner();
  B = await createOwner();
  for (const kind of ["drive_archive_artifact", "drive_ensure_folder"] as const) {
    setOperationAdapterForTests(kind, { implemented: true, selfReconciling: true, async run() { chamadasAdaptador++; return { type: "SUCCEEDED", externalId: "nao-deveria" }; } });
  }
});
afterEach(() => {
  delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];
});
afterAll(async () => {
  setOperationAdapterForTests("drive_archive_artifact", null);
  setOperationAdapterForTests("drive_ensure_folder", null);
  await destroyOwner(A);
  await destroyOwner(B);
});

// ===========================================================================
// 1. Reserva vencida de tarefa do Drive com a política desligada
// ===========================================================================

describe("reserva vencida do Drive desligado: destino pelo estado real da operação", () => {
  type Op = "AUSENTE" | "NEW" | "FAILED" | "IN_FLIGHT" | "UNKNOWN" | "SUCCEEDED";
  const ESPERADO: Record<Op, { task: string; op: string | null; artefato: string; code: string | null }> = {
    AUSENTE: { task: "CANCELED", op: null, artefato: "NOT_REQUESTED", code: DRIVE_DISABLED_CODE },
    NEW: { task: "CANCELED", op: "NEW", artefato: "NOT_REQUESTED", code: DRIVE_DISABLED_CODE },
    FAILED: { task: "CANCELED", op: "FAILED", artefato: "NOT_REQUESTED", code: DRIVE_DISABLED_CODE },
    IN_FLIGHT: { task: "NEEDS_RECONCILIATION", op: "UNKNOWN", artefato: "PENDING", code: DRIVE_DISABLED_UNCERTAIN_CODE },
    UNKNOWN: { task: "NEEDS_RECONCILIATION", op: "UNKNOWN", artefato: "PENDING", code: DRIVE_DISABLED_UNCERTAIN_CODE },
    SUCCEEDED: { task: "COMPLETED", op: "SUCCEEDED", artefato: "PENDING", code: null },
  };

  /** Tarefa do Drive com reserva REAL (token/claim) vencida há um minuto e, opcionalmente, a operação no provedor. */
  async function vencida(kind: "drive_archive_artifact" | "drive_ensure_folder", op: Op) {
    let businessKey = `drive_ensure_folder:teste-${randomBytes(5).toString("hex")}`;
    let artefato: string | null = null;
    if (kind === "drive_archive_artifact") {
      const a = await runWithoutScope(async () => prisma.contractArtifact.create({ data: { ownerId: A.id, role: "SIGNED", format: "PDF", fileName: "sintetico.pdf", mimeType: "application/pdf", sizeBytes: 1, sha256: "a".repeat(64), storagePath: `teste/${randomBytes(6).toString("hex")}.pdf`, archiveState: "PENDING", driveFolderId: "pasta-sintetica" } }));
      artefato = a.id;
      businessKey = `drive_archive:${a.id}`;
    }
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind, caseId: null, versionId: null, businessKey }]));
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { ownerId: A.id, kind, businessKey } }));
    expect(await claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `congelou-${t.id}`, leaseSeconds: 60, now: new Date(Date.now() - 120_000) })).not.toBeNull();
    if (op !== "AUSENTE") {
      await runWithoutScope(async () => prisma.contractProviderOperation.create({ data: { ownerId: A.id, taskId: t.id, operationType: kind, businessKey, requestHash: "h", state: op, attempts: 1, externalId: op === "SUCCEEDED" ? "drive-id-ja-gravado" : null, checkpoint: op === "SUCCEEDED" ? { driveFileId: "drive-id-ja-gravado" } : undefined } }));
    }
    return { taskId: t.id, businessKey, artefato };
  }
  const ler = (taskId: string, businessKey: string, kind: string, artefato: string | null) =>
    runWithoutScope(async () => ({
      task: await prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: taskId } }),
      op: await prisma.contractProviderOperation.findFirst({ where: { operationType: kind, businessKey } }),
      artefato: artefato ? await prisma.contractArtifact.findUniqueOrThrow({ where: { id: artefato } }) : null,
      trilha: await prisma.auditLog.count({ where: { entity: "ContractAutomationTask", entityId: taskId } }),
    }));

  for (const kind of ["drive_archive_artifact", "drive_ensure_folder"] as const) {
    for (const op of Object.keys(ESPERADO) as Op[]) {
      it(`${kind}: operação ${op} → tarefa ${ESPERADO[op].task}, fatos do provedor preservados, sem adaptador`, async () => {
        chamadasAdaptador = 0;
        const x = await vencida(kind, op);
        const trilhaAntes = (await ler(x.taskId, x.businessKey, kind, x.artefato)).trilha;
        await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda));
        const d = await ler(x.taskId, x.businessKey, kind, x.artefato);
        expect(d.task.state).toBe(ESPERADO[op].task);
        expect(d.task.failureCode).toBe(ESPERADO[op].code);
        expect(d.task.leaseTokenHash).toBeNull();
        expect(d.op?.state ?? null).toBe(ESPERADO[op].op);
        if (op === "SUCCEEDED") {
          expect(d.op).toMatchObject({ externalId: "drive-id-ja-gravado", checkpoint: { driveFileId: "drive-id-ja-gravado" } });
          expect(d.task.completedAt).not.toBeNull();
        }
        if (d.artefato) expect(d.artefato.archiveState).toBe(ESPERADO[op].artefato);
        expect(d.trilha).toBe(trilhaAntes + 1);
        expect(chamadasAdaptador).toBe(0);
        // Sem repetição: a próxima agenda não mexe de novo.
        await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda));
        expect((await ler(x.taskId, x.businessKey, kind, x.artefato)).task.state).toBe(ESPERADO[op].task);
      });
    }
  }

  it("concorrência: duas agendas ao mesmo tempo → uma transição e uma trilha", async () => {
    const x = await vencida("drive_ensure_folder", "UNKNOWN");
    const antes = (await ler(x.taskId, x.businessKey, "drive_ensure_folder", null)).trilha;
    await Promise.all([asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda)), asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda))]);
    const d = await ler(x.taskId, x.businessKey, "drive_ensure_folder", null);
    expect(d.task.state).toBe("NEEDS_RECONCILIATION");
    expect(d.trilha).toBe(antes + 1);
  });

  it("concorrência: a tarefa concluída por quem tinha a reserva antes da agenda não é tocada", async () => {
    const x = await vencida("drive_archive_artifact", "SUCCEEDED");
    await runWithoutScope(async () => prisma.contractAutomationTask.update({ where: { id: x.taskId }, data: { state: "COMPLETED", completedAt: new Date(), leaseTokenHash: null, leaseExpiresAt: null } }));
    const antes = await ler(x.taskId, x.businessKey, "drive_archive_artifact", x.artefato);
    await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda));
    const d = await ler(x.taskId, x.businessKey, "drive_archive_artifact", x.artefato);
    expect(d.task.updatedAt.getTime()).toBe(antes.task.updatedAt.getTime());
    expect(d.trilha).toBe(antes.trilha);
    expect(d.artefato!.archiveState).toBe("PENDING");
  });

  it("controle: outros kinds seguem a regra de antes (sem operação → nova tentativa com limite)", async () => {
    const key = `forms_sync_page:fsw_${randomBytes(12).toString("hex")}:1`;
    await asOwner(A, () => enqueueTasks(prisma, [{ ownerId: A.id, channel: "OPERATION", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: key }]));
    const t = await runWithoutScope(async () => prisma.contractAutomationTask.findFirstOrThrow({ where: { businessKey: key } }));
    await claimSpecificTask({ ownerId: A.id, taskId: t.id, executionId: `congelou-${t.id}`, leaseSeconds: 60, now: new Date(Date.now() - 120_000) });
    await asOwner(A, () => recoverExpiredLeases(A.id, new Date(), agenda));
    expect((await runWithoutScope(async () => prisma.contractAutomationTask.findUniqueOrThrow({ where: { id: t.id } }))).state).toBe("RETRY_SCHEDULED");
  });
});

// ===========================================================================
// 2. Central: filtro por etapa sobre todos os contratos
// ===========================================================================

describe("central: etapa sem recorte, com ordem e páginas estáveis", () => {
  it("401 em Dados + 450 mais recentes de Assinatura + 1 de Dados mais antigo que todos: total, páginas e IDs completos", async () => {
    const tag = `Corte-${randomBytes(3).toString("hex")}`;
    const agora = Date.now();
    await runWithoutScope(async () => {
      // Assinatura: assinatura sem evidência do provedor (sem versão) — os mais RECENTES, para empurrar os de Dados para trás.
      await prisma.contractCase.createMany({ data: Array.from({ length: 450 }, (_, i) => ({ ownerId: A.id, title: `${tag} assinatura ${i}`, origin: "INTERNAL" as const, documentState: "APPROVED" as const, signatureState: "NEEDS_RECONCILIATION" as const })) });
      await prisma.contractCase.createMany({ data: Array.from({ length: 401 }, (_, i) => ({ ownerId: A.id, title: `${tag} dados ${i}`, origin: "FORM" as const, documentState: "INTAKE" as const })) });
      await prisma.contractCase.create({ data: { ownerId: A.id, title: `${tag} dados antigo`, origin: "FORM", documentState: "INTAKE" } });
      // Datas explícitas: assinatura mais recente; dados depois; o "antigo" é o mais velho de todos.
      await prisma.$executeRaw`UPDATE "ContractCase" SET "updatedAt" = to_timestamp(${agora / 1000}) WHERE "ownerId" = ${A.id} AND "title" LIKE ${`${tag} assinatura %`}`;
      await prisma.$executeRaw`UPDATE "ContractCase" SET "updatedAt" = to_timestamp(${(agora - 3_600_000) / 1000}) WHERE "ownerId" = ${A.id} AND "title" LIKE ${`${tag} dados %`}`;
      await prisma.$executeRaw`UPDATE "ContractCase" SET "updatedAt" = to_timestamp(${(agora - 86_400_000) / 1000}) WHERE "ownerId" = ${A.id} AND "title" = ${`${tag} dados antigo`}`;
    });
    expect(851).toBeGreaterThan(CASE_STAGE_SCAN_BATCH * 3);
    const p1 = await asOwner(A, () => listCaseRows({ etapa: "dados", q: tag }));
    expect(p1.total).toBe(402);
    expect(p1.pages).toBe(Math.ceil(402 / CASE_PAGE_SIZE));
    const vistos: string[] = [];
    for (let p = 1; p <= p1.pages; p++) {
      const r = await asOwner(A, () => listCaseRows({ etapa: "dados", q: tag, pagina: p }));
      expect(r.total).toBe(402);
      expect(r.rows.every((x) => x.situation.stage === "dados")).toBe(true);
      vistos.push(...r.rows.map((x) => x.id));
    }
    expect(vistos).toHaveLength(402);
    expect(new Set(vistos).size).toBe(402);
    const ultima = await asOwner(A, () => listCaseRows({ etapa: "dados", q: tag, pagina: p1.pages }));
    expect(ultima.rows.at(-1)!.title).toBe(`${tag} dados antigo`);
    // Assinatura e sem etapa: totais coerentes; busca junto com a etapa; outro dono não vê nada.
    expect((await asOwner(A, () => listCaseRows({ etapa: "assinatura", q: tag }))).total).toBe(450);
    expect((await asOwner(A, () => listCaseRows({ q: tag }))).total).toBe(852);
    expect((await asOwner(A, () => listCaseRows({ etapa: "dados", q: `${tag} dados antigo` }))).total).toBe(1);
    expect((await asOwner(A, () => listCaseRows({ etapa: "revisao", q: tag }))).total).toBe(0);
    expect((await asOwner(B, () => listCaseRows({ etapa: "dados", q: tag }))).total).toBe(0);
  });
});

// ===========================================================================
// 3. Respostas: busca sobre o conjunto completo
// ===========================================================================

describe("respostas: busca, contagem e paginação sem recorte", () => {
  async function formulario(o: TestOwner) {
    return runWithoutScope(async () => {
      const conn = await prisma.contractIntegrationConnection.create({ data: { ownerId: o.id, provider: "GOOGLE", state: "ACTIVE" } });
      return (await prisma.contractFormConnection.create({ data: { ownerId: o.id, connectionId: conn.id, formId: `form-${randomBytes(4).toString("hex")}`, title: "Form corte", state: "PAUSED" } })).id;
    });
  }
  const linhas = (o: TestOwner, fc: string, n: number, texto: (i: number) => string, quando: (i: number) => Date, prefixo: string) =>
    Array.from({ length: n }, (_, i) => ({ ownerId: o.id, formConnectionId: fc, responseId: `${prefixo}-${i}`, revision: 1, contentHash: `${prefixo}-h-${i}`, createTime: quando(i), lastSubmittedTime: quando(i), answers: { q: [texto(i)] }, mappingVersion: 1, mode: "HISTORY" as const, state: "PENDING_REVIEW" as const }));

  it("2001 correspondentes + 1 antigo: total, todas as páginas sem repetir, período isolando o antigo, literais e outro dono", async () => {
    const fc = await formulario(A);
    const fcB = await formulario(B);
    const agora = Date.now();
    const marca = `corte-${randomBytes(3).toString("hex")}`;
    await runWithoutScope(async () => {
      // Mesmo instante para muitos: o empate é resolvido pelo id (ordem estável entre páginas).
      await prisma.contractFormSubmission.createMany({ data: linhas(A, fc, 2001, (i) => `${marca} empresa ${i}`, (i) => new Date(agora - Math.floor(i / 10) * 1000), "atual") });
      await prisma.contractFormSubmission.createMany({ data: linhas(A, fc, 1, () => `${marca} antiga 50%_off \\ barra`, () => new Date("2026-01-05T12:00:00-03:00"), "antiga") });
      await prisma.contractFormSubmission.createMany({ data: linhas(A, fc, 3, () => "sem relação", () => new Date(agora), "fora") });
      await prisma.contractFormSubmission.createMany({ data: linhas(B, fcB, 2, () => `${marca} do outro dono`, () => new Date(agora), "outro") });
    });
    const r = await asOwner(A, () => listFormResponses({ q: marca }));
    expect(r.total).toBe(2002);
    expect(r.pages).toBe(Math.ceil(2002 / RESPONSE_PAGE_SIZE));
    const ids: string[] = [];
    for (let p = 1; p <= r.pages; p++) ids.push(...(await asOwner(A, () => listFormResponses({ q: marca, pagina: p }))).rows.map((x) => x.id));
    expect(ids).toHaveLength(2002);
    expect(new Set(ids).size).toBe(2002);
    // O registro antigo, fora de qualquer recorte dos 2000 mais recentes, aparece com filtro específico.
    const antigo = await asOwner(A, () => listFormResponses({ q: marca, de: "2026-01-01", ate: "2026-01-31" }));
    expect(antigo.total).toBe(1);
    expect(antigo.rows[0].responseId).toBe("antiga-0");
    // %, _ e barra invertida são literais.
    expect((await asOwner(A, () => listFormResponses({ q: "50%_off" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ q: "50%" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ q: "\\ barra" }))).total).toBe(1);
    expect((await asOwner(A, () => listFormResponses({ q: "5_%" }))).total).toBe(0);
    // Filtros de formulário e situação continuam valendo junto com a busca.
    expect((await asOwner(A, () => listFormResponses({ q: marca, form: fc, situacao: "pendentes" }))).total).toBe(2002);
    expect((await asOwner(A, () => listFormResponses({ q: marca, situacao: "ignoradas" }))).total).toBe(0);
    // Formulário alheio passado à força cai nos formulários visíveis do dono; o outro dono só vê os seus.
    expect((await asOwner(A, () => listFormResponses({ q: "outro dono", form: fcB }))).total).toBe(0);
    expect((await asOwner(B, () => listFormResponses({ q: marca }))).total).toBe(2);
  });
});

// ===========================================================================
// 4. Progresso da revisão depois da aprovação
// ===========================================================================

describe("progresso: aprovação não regride, e o rótulo APPROVED não é atalho", () => {
  const revisores = ["commercial_reviewer", "risk_reviewer", "final_reviewer"];
  const ok: ProgressInput = {
    hasPdf: true, renderConfigured: true, renderJob: { state: "SUCCEEDED", failureCode: null }, readiness: "READY_FOR_HUMAN_REVIEW", automationEnabled: true, documentState: "READY_FOR_APPROVAL",
    aiTasks: revisores.map((kind) => ({ kind, state: "COMPLETED", failureCode: null })),
    agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: "FULL" })),
  };
  it("pronto → aprovado (e depois enviado/assinado, que mantêm APPROVED): continua concluído", () => {
    expect(deriveReviewProgress(ok).complete).toBe(true);
    const aprovado = deriveReviewProgress({ ...ok, documentState: "APPROVED" });
    expect(aprovado.complete).toBe(true);
    expect(aprovado.steps.find((s) => s.key === "humana")).toMatchObject({ state: "done", detail: expect.stringMatching(/Aprovado por uma pessoa/) });
  });
  it("revogação/alteração do documento: volta a pendente; impedimento é problema", () => {
    expect(deriveReviewProgress({ ...ok, documentState: "IN_REVIEW" }).complete).toBe(false);
    expect(deriveReviewProgress({ ...ok, documentState: "IN_REVIEW", readiness: "OUTDATED" }).steps.find((s) => s.key === "verificacoes")!.state).toBe("pending");
    expect(deriveReviewProgress({ ...ok, documentState: "CHANGES_REQUIRED" }).steps.find((s) => s.key === "humana")!.state).toBe("problem");
  });
  it("APPROVED não esconde pendência real: PDF ausente, verificação desatualizada/bloqueada, revisor falho, parcial ou de contexto anterior", () => {
    const casos: Partial<ProgressInput>[] = [
      { hasPdf: false, renderJob: { state: "FAILED", failureCode: "RENDER_TIMEOUT" } },
      { readiness: "OUTDATED" },
      { readiness: "BLOCKED" },
      { aiTasks: [{ kind: "commercial_reviewer", state: "NEEDS_ATTENTION", failureCode: "AI_BUDGET_EXCEEDED" }, { kind: "risk_reviewer", state: "COMPLETED", failureCode: null }, { kind: "final_reviewer", state: "COMPLETED", failureCode: null }] },
      // revisor ausente (só dois concluídos)
      { aiTasks: revisores.slice(0, 2).map((kind) => ({ kind, state: "COMPLETED", failureCode: null })) },
      { agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: profile !== "final_reviewer", coverage: "FULL" })) },
      { agentRuns: revisores.map((profile) => ({ profile, state: profile === "risk_reviewer" ? "FAILED" : "COMPLETED", fresh: true, coverage: "FULL" })) },
      { agentRuns: revisores.slice(1).map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: "FULL" })) },
      // cobertura PARCIAL de verdade (execução concluída e vigente), sem conferência humana das lacunas
      { agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: profile === "risk_reviewer" ? "PARTIAL" : "FULL" })) },
      { agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: profile === "risk_reviewer" ? "PARTIAL" : "FULL", coverageReviewed: false })) },
      // cobertura não reconhecida
      { agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: profile === "commercial_reviewer" ? "DESCONHECIDA" : "FULL" })) },
    ];
    for (const c of casos) expect(deriveReviewProgress({ ...ok, documentState: "APPROVED", ...c }).complete).toBe(false);
    const antigo = deriveReviewProgress({ ...ok, documentState: "APPROVED", agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: profile !== "final_reviewer", coverage: "FULL" })) });
    expect(antigo.steps.find((s) => s.key === "final_reviewer")).toMatchObject({ state: "pending", detail: expect.stringMatching(/contexto anterior/) });
  });
  it("cobertura PARCIAL: pendente sem conferência humana; com todas as lacunas conferidas conta, mas dita como parcial", () => {
    const parcial = (coverageReviewed?: boolean) => deriveReviewProgress({ ...ok, documentState: "APPROVED", agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: true, coverage: profile === "risk_reviewer" ? "PARTIAL" : "FULL", coverageReviewed })) });
    const sem = parcial(undefined);
    expect(sem.complete).toBe(false);
    expect(sem.steps.find((s) => s.key === "risk_reviewer")).toMatchObject({ state: "pending", detail: expect.stringMatching(/PARCIAL.*conferência humana/) });
    const conferida = parcial(true);
    expect(conferida.complete).toBe(true);
    expect(conferida.steps.find((s) => s.key === "risk_reviewer")).toMatchObject({ state: "done", detail: expect.stringMatching(/PARCIAL.*conferidos por uma pessoa.*não é revisão integral/) });
    // Integral não ganha nota de parcial; conferência humana não salva execução de contexto anterior.
    expect(conferida.steps.find((s) => s.key === "commercial_reviewer")!.detail).toBeNull();
    const antigaConferida = deriveReviewProgress({ ...ok, agentRuns: revisores.map((profile) => ({ profile, state: "COMPLETED", fresh: profile !== "risk_reviewer", coverage: profile === "risk_reviewer" ? "PARTIAL" : "FULL", coverageReviewed: true })) });
    expect(antigaConferida.complete).toBe(false);
  });
});
