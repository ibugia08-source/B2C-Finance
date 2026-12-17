import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * PROJEÇÃO DE LEITURA DO failureCode (27/10/2026). Mensagens gravadas ANTES da correção ficaram, por exemplo,
 * APPLIED com o BEFORE_VALUE_MISMATCH de uma tentativa anterior recusada (caso real da homologação). A rota do chat
 * e a página devolvem o código só quando a mensagem é falha real (FAILED/STALE/CONFLICT/INTERRUPTED). Sem SQL
 * corretivo: o registro e a auditoria continuam como estavam — só a leitura muda. Banco local de testes; dados fictícios.
 */

const estado = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => estado.viewer }));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { randomUUID } from "crypto";
import { NextRequest } from "next/server";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { failureCodeAtual, sendMessage } from "@/lib/contract-chat/service";
import { GET as chatGet } from "@/app/api/contratos/dossies/[caseId]/chat/route";

let A: TestOwner;
const viewer = (o: TestOwner) => ({ id: o.id, name: "ADMIN", email: o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] });

beforeAll(async () => {
  A = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
  await limparArquivos();
});

/** Um pedido de edição por estado, gravado como o código anterior gravava (estado final + código da tentativa recusada). */
async function dossieComMensagens(estados: { state: string; failureCode: string | null }[]) {
  const m = await criarModelo(A);
  const g = await asOwner(A, () => generateCaseDocument({ template: m, name: "Contrato — leitura do código", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!g.ok) throw new Error(g.error);
  const ids: string[] = [];
  for (const e of estados) {
    const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: `c${randomUUID().replace(/-/g, "")}`, text: "Pode alterar o vencimento para dia 10?", baseVersionId: g.versionId }, { id: A.id, label: A.email, canEdit: true }));
    await runWithoutScope(async () => prisma.contractMessage.update({ where: { id: env.message.id }, data: { state: e.state as any, failureCode: e.failureCode } }));
    ids.push(env.message.id);
  }
  return { caseId: g.caseId, ids };
}
const lerRota = async (caseId: string) => {
  estado.viewer = viewer(A);
  const res = await asOwner(A, () => chatGet(new NextRequest(`http://local/api/contratos/dossies/${caseId}/chat`), { params: Promise.resolve({ caseId }) }));
  expect(res.status).toBe(200);
  return (await res.json()).data.messages as { id: string; state: string; failureCode: string | null }[];
};

describe("rota do chat: failureCode só nas falhas reais", () => {
  it("mensagem ANTIGA APPLIED + BEFORE_VALUE_MISMATCH → sem erro atual na resposta; registro e auditoria intactos", async () => {
    const { caseId, ids } = await dossieComMensagens([{ state: "APPLIED", failureCode: "BEFORE_VALUE_MISMATCH" }]);
    const auditoriaAntes = await runWithoutScope(async () => prisma.auditLog.count({ where: { correlationId: caseId } }));
    const [msg] = (await lerRota(caseId)).filter((x) => x.id === ids[0]);
    expect(msg.state).toBe("APPLIED");
    expect(msg.failureCode).toBeNull();
    // Leitura não escreve: o registro continua com o código histórico, e a auditoria não muda.
    const linha = await runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id: ids[0] } }));
    expect(linha.state).toBe("APPLIED");
    expect(linha.failureCode).toBe("BEFORE_VALUE_MISMATCH");
    expect(await runWithoutScope(async () => prisma.auditLog.count({ where: { correlationId: caseId } }))).toBe(auditoriaAntes);
  });

  it("COMPLETED/NEEDS_INPUT e nova tentativa na fila (QUEUED) não expõem código; FAILED/STALE/CONFLICT/INTERRUPTED expõem", async () => {
    const casos = [
      { state: "COMPLETED", failureCode: "BEFORE_VALUE_MISMATCH", esperado: null },
      { state: "NEEDS_INPUT", failureCode: "BEFORE_VALUE_MISMATCH", esperado: null },
      { state: "QUEUED", failureCode: "BEFORE_VALUE_MISMATCH", esperado: null },
      { state: "FAILED", failureCode: "BEFORE_VALUE_MISMATCH", esperado: "BEFORE_VALUE_MISMATCH" },
      { state: "STALE", failureCode: "STALE_VERSION", esperado: "STALE_VERSION" },
      { state: "CONFLICT", failureCode: "CONFLICT", esperado: "CONFLICT" },
      { state: "INTERRUPTED", failureCode: "STREAM_STALE", esperado: "STREAM_STALE" },
    ];
    const { caseId, ids } = await dossieComMensagens(casos);
    const lidas = await lerRota(caseId);
    casos.forEach((c, i) => {
      const m = lidas.find((x) => x.id === ids[i])!;
      expect({ state: m.state, failureCode: m.failureCode }).toEqual({ state: c.state, failureCode: c.esperado });
    });
  });

  it("regra pura usada pela rota e pela página do dossiê", () => {
    expect(failureCodeAtual({ state: "APPLIED", failureCode: "BEFORE_VALUE_MISMATCH" })).toBeNull();
    expect(failureCodeAtual({ state: "FAILED", failureCode: "EDIT_NOT_SUPPORTED" })).toBe("EDIT_NOT_SUPPORTED");
    expect(failureCodeAtual({ state: "FAILED", failureCode: null })).toBeNull();
    // Nova tentativa em execução (tarefa reservada — a leitura sincroniza a mensagem com ela): sem erro atual.
    expect(failureCodeAtual({ state: "PROCESSING", failureCode: "BEFORE_VALUE_MISMATCH" })).toBeNull();
  });
});
