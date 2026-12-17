import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * CHAT — gravação do streaming com o banco LENTO (21/10/2026).
 *
 * Ensaio real (versão anterior): 159 deltas, 159 gravações AGUARDADAS somando
 * 153,9 s num envioAteFim de 156,2 s. Aqui: banco de testes atrás do proxy
 * local com atraso, provedor de chat SIMULADO (nenhuma chamada paga).
 */

vi.hoisted(() => {
  process.env.POSTGRES_PRISMA_URL = "postgres://b2cdev:b2cdev@127.0.0.1:55434/b2c_finance_test";
  process.env.POSTGRES_URL_NON_POOLING = "postgres://b2cdev:b2cdev@127.0.0.1:55434/b2c_finance_test";
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { randomUUID } from "crypto";
import { iniciarProxyComAtraso } from "./support/latency-proxy";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { criarModelo, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { setChatProviderForTests, type ChatProvider, type ChatRequest } from "@/lib/contract-chat/provider";
import { PERSISTENCIA_STREAM, sendMessage, streamAnswer } from "@/lib/contract-chat/service";
import { generateCaseDocument } from "@/lib/services/contract-generation";

let proxy: Awaited<ReturnType<typeof iniciarProxyComAtraso>>;
let A: TestOwner;
let modelo: any;
const ator = () => ({ id: A.id, label: A.email, canEdit: true });
const espera = (ms: number) => new Promise((r) => setTimeout(r, ms));

function provedor(deltas: string[], opts: { intervaloMs?: number; antesDoFim?: () => Promise<void> | void } = {}): ChatProvider & { chamadas: ChatRequest[] } {
  const chamadas: ChatRequest[] = [];
  return {
    name: "teste",
    chamadas,
    stream: (req) => {
      chamadas.push(req);
      return (async function* () {
        for (const d of deltas) {
          await espera(opts.intervaloMs ?? 10);
          yield { type: "delta" as const, text: d };
        }
        await opts.antesDoFim?.();
        yield { type: "done" as const, status: "completed", usage: { input_tokens: 4000, output_tokens: 163 }, responseId: `resp_${randomUUID()}` };
      })();
    },
  };
}
async function perguntaPendente() {
  const g = await asOwner(A, () => generateCaseDocument({ template: modelo, name: "Contrato — streaming", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: {}, caseId: null, actor: { id: A.id, email: A.email } }));
  if (!g.ok) throw new Error(g.error);
  const env = await asOwner(A, () => sendMessage(g.caseId, { clientMessageId: `m${randomUUID().replace(/-/g, "")}`.slice(0, 40), text: "Qual é o valor total? Cite o trecho.", baseVersionId: g.versionId }, ator()));
  expect(env.message.intent).toBe("QUESTION");
  return { g, replyId: env.reply!.id };
}
const mensagem = (id: string) => runWithoutScope(async () => prisma.contractMessage.findUniqueOrThrow({ where: { id } }));

beforeAll(async () => {
  proxy = await iniciarProxyComAtraso({ destinoPorta: 55432, porta: 55434 });
  A = await createOwner();
  modelo = await criarModelo(A, ["CLÁUSULA PRIMEIRA — DO OBJETO", "1.1 Gestão de tráfego pago.", "CLÁUSULA SEGUNDA — DO VALOR", "2.1 Valor total de {{Valor total}}."]);
}, 120_000);
afterEach(() => {
  proxy.restaurar();
  proxy.definirAtraso(0);
  setChatProviderForTests(null);
});
afterAll(async () => {
  await destroyOwner(A);
  await limparArquivos();
  await proxy.fechar();
}, 120_000);

describe("streaming com banco lento", () => {
  it("REGRESSÃO: 200 deltas com ~450 ms por gravação → texto final idêntico, gravações limitadas, emissão sem esperar o banco, COMPLETED com custo", async () => {
    const { replyId } = await perguntaPendente();
    const deltas = Array.from({ length: 200 }, (_, i) => `p${i} `);
    const p = provedor(deltas, { intervaloMs: 10 });
    setChatProviderForTests(p);
    proxy.definirAtraso(450);
    const recebidos: { t: number; texto: string }[] = [];
    const estados: string[] = [];
    const t0 = Date.now();
    await asOwner(A, () => streamAnswer(replyId, { delta: (x) => recebidos.push({ t: Date.now() - t0, texto: x }), state: (s) => estados.push(s) }));
    proxy.definirAtraso(0);
    const m = await mensagem(replyId);
    expect(p.chamadas).toHaveLength(1); // uma única geração
    expect(recebidos.map((x) => x.texto).join("")).toBe(deltas.join(""));
    expect(m).toMatchObject({ state: "COMPLETED", content: deltas.join(""), inputTokens: 4000, outputTokens: 163 });
    expect(m.costMicros).toBeGreaterThan(0);
    expect(estados.at(-1)).toBe("COMPLETED");
    const tempos = (m.details as any).tempos;
    // ~2 s de geração: emissão acompanha o provedor, não as gravações (antes: 1 gravação aguardada por delta).
    const ultimoDelta = recebidos.at(-1)!.t;
    const primeiroDelta = recebidos[0].t;
    expect(ultimoDelta - primeiroDelta).toBeLessThan(6_000);
    expect(tempos.gravacoes).toBeLessThanOrEqual(Math.ceil((ultimoDelta - primeiroDelta + 2_000) / PERSISTENCIA_STREAM.intervaloMs) + 2);
    expect(tempos.gravacoes).toBeLessThan(deltas.length / 10);
    expect(tempos).toHaveProperty("esperaGravacaoMs");
    expect(tempos.deltas).toBe(200);
  }, 300_000);

  it("desconexão e reconexão (outra aba): acompanha pelo banco, sem segunda geração; snapshots nunca regridem", async () => {
    const { replyId } = await perguntaPendente();
    const deltas = Array.from({ length: 120 }, (_, i) => `q${i} `);
    const p = provedor(deltas, { intervaloMs: 25 });
    setChatProviderForTests(p);
    proxy.definirAtraso(100);
    const principal = asOwner(A, () => streamAnswer(replyId, { delta: () => undefined, state: () => undefined }));
    await espera(1_500);
    // "Reconexão": nova chamada para a MESMA resposta acompanha o que foi gravado.
    const vistos: string[] = [];
    let acumulado = "";
    const fimAcompanhar = asOwner(A, () => streamAnswer(replyId, { delta: (x) => { acumulado += x; vistos.push(acumulado); }, state: () => undefined }));
    // Amostras do banco durante a geração: só crescem, e são prefixos do texto final.
    const amostras: string[] = [];
    for (let i = 0; i < 8; i++) {
      amostras.push((await mensagem(replyId)).content);
      await espera(300);
    }
    await principal;
    await fimAcompanhar;
    proxy.definirAtraso(0);
    const final = deltas.join("");
    expect(p.chamadas).toHaveLength(1);
    expect(acumulado).toBe(final);
    for (let i = 1; i < amostras.length; i++) expect(amostras[i].length).toBeGreaterThanOrEqual(amostras[i - 1].length);
    for (const a of amostras) expect(final.startsWith(a)).toBe(true);
    expect((await mensagem(replyId)).state).toBe("COMPLETED");
  }, 300_000);

  it("estado terminal de outro (detector de resposta abandonada) é preservado: nada vira COMPLETED por cima", async () => {
    const { replyId } = await perguntaPendente();
    const p = provedor(["a ", "b ", "c "], {
      intervaloMs: 50,
      antesDoFim: async () => {
        await runWithoutScope(async () => prisma.contractMessage.updateMany({ where: { id: replyId, state: "STREAMING" }, data: { state: "INTERRUPTED", failureCode: "STREAM_STALE" } }));
      },
    });
    setChatProviderForTests(p);
    const estados: string[] = [];
    await asOwner(A, () => streamAnswer(replyId, { delta: () => undefined, state: (s) => estados.push(s) }));
    const m = await mensagem(replyId);
    expect(m).toMatchObject({ state: "INTERRUPTED", failureCode: "STREAM_STALE" });
    expect(estados).not.toContain("COMPLETED");
  }, 120_000);

  it("falha na gravação final (banco fora do ar): sem COMPLETED; o texto parcial já gravado fica e a resposta é recuperável como interrompida", async () => {
    const { replyId } = await perguntaPendente();
    const deltas = Array.from({ length: 80 }, (_, i) => `r${i} `);
    const p = provedor(deltas, {
      intervaloMs: 30,
      antesDoFim: () => proxy.cortar(),
    });
    setChatProviderForTests(p);
    const estados: string[] = [];
    const r = await asOwner(A, () => streamAnswer(replyId, { delta: () => undefined, state: (s) => estados.push(s) })).then(() => "ok", () => "erro");
    proxy.restaurar();
    expect(estados).not.toContain("COMPLETED");
    // Depois da queda, o pool do Prisma reconecta na primeira consulta que falhar.
    let m: Awaited<ReturnType<typeof mensagem>> | null = null;
    for (let i = 0; i < 5 && !m; i++) m = await mensagem(replyId).catch(async () => (await espera(300), null));
    if (!m) throw new Error("banco não voltou");
    expect(m.state).not.toBe("COMPLETED");
    expect(m.completedAt).toBeNull();
    expect(deltas.join("").startsWith(m.content)).toBe(true); // prefixo do texto, nunca outro
    expect(m.content.length).toBeGreaterThan(0); // houve gravações intermediárias antes da queda
    expect(["ok", "erro"]).toContain(r);
  }, 120_000);
});
