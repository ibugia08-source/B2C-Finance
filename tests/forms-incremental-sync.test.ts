import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * REGRESSÃO — sincronização incremental do Google Forms na homologação (20/10/2026).
 *
 * Sintoma: corte 17:33, uma resposta nova, "Sincronizar agora" → janela OPEN com
 * zero páginas, tarefa RETRY_SCHEDULED/FORMS_PAGE_ERROR e a tela dizendo
 * "Sincronizado". O histórico (sem dossiê) funcionava.
 *
 * Mecanismo medido (20/10/2026, transações READ ONLY pelo pooler da homologação):
 * ~0,41–0,46 s por consulta; com o prazo padrão do Prisma (5 s) 9 consultas
 * cabem e 16 falham SEMPRE com P2028 depois de 10–11. A página inteira numa
 * transação só tinha ≈14 consultas quando UMA resposta incremental abria
 * dossiê (≈7 no histórico). P2028 não é GoogleError → catch genérico →
 * TRANSIENT/FORMS_PAGE_ERROR, nada gravado. É o mecanismo REPRODUZIDO e
 * consistente com o incidente; a exceção original não foi registrada.
 *
 * Este teste não usa banco real: um banco em memória cobra 410 ms (o PISO
 * medido) por consulta e aplica o prazo da transação como o Prisma (P2028 e
 * desfaz tudo). Assim o caminho incremental — que a suíte com banco local
 * rápido nunca estressou — falha no código antigo e passa no novo.
 */

const LATENCIA_MS = 410;
const PRAZO_PADRAO_PRISMA = 5000;

// ---------------------------------------------------------------------------
// Banco em memória com latência e prazo de transação
// ---------------------------------------------------------------------------
type Row = Record<string, any>;
class P2028 extends Error {
  code = "P2028";
  constructor() {
    super("Transaction already closed: the timeout for this transaction was exceeded");
    this.name = "PrismaClientKnownRequestError";
  }
}
class P2002 extends Error {
  code = "P2002";
  constructor() {
    super("Unique constraint failed");
    this.name = "PrismaClientKnownRequestError";
  }
}

const UNICOS: Record<string, string[][]> = {
  contractFormSubmission: [["formConnectionId", "responseId", "contentHash"], ["formConnectionId", "responseId", "revision"]],
  contractAutomationTask: [["businessKey"]],
  contractIntegrationOutbox: [["ownerId", "dedupeKey"]],
};

function iguais(a: any, b: any) {
  if (a instanceof Date || b instanceof Date) return a != null && b != null && new Date(a).getTime() === new Date(b).getTime();
  return a === b;
}
function casa(row: Row, where: Row = {}): boolean {
  return Object.entries(where).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in v) return v.in.includes(row[k]);
      if ("not" in v) return !iguais(row[k], v.not);
      if ("startsWith" in v) return String(row[k] ?? "").startsWith(v.startsWith);
      if ("gt" in v) return row[k] != null && row[k] > v.gt;
      throw new Error(`filtro não suportado no banco falso: ${k}`);
    }
    return iguais(row[k], v);
  });
}
function aplicar(row: Row, data: Row) {
  for (const [k, v] of Object.entries(data)) {
    if (v && typeof v === "object" && "increment" in v) row[k] = (row[k] ?? 0) + v.increment;
    else if (v !== undefined) row[k] = v;
  }
  row.updatedAt = new Date();
}

function criarBanco() {
  let seq = 0;
  let t: Record<string, Row[]> = {};
  const estat = { transacoes: [] as { consultas: number; ms: number; ok: boolean }[] };
  // aoCriar: interfere numa gravação; aposRollback: "outra execução" grava enquanto a nossa é desfeita.
  const ganchos: { aoCriar?: (modelo: string, row: Row) => void; aposRollback?: () => void } = {};
  const tabela = (m: string) => (t[m] ??= []);

  function modelo(m: string, gastar: () => void) {
    const ordenar = (rows: Row[], orderBy?: Row) => {
      if (!orderBy) return rows;
      const [[k, dir]] = Object.entries(orderBy);
      return [...rows].sort((a, b) => (a[k] < b[k] ? -1 : a[k] > b[k] ? 1 : 0) * (dir === "desc" ? -1 : 1));
    };
    const incluir = (row: Row, include?: Row) => {
      if (!row || !include) return row;
      const out = { ...row };
      if (include.formConnection) out.formConnection = tabela("contractFormConnection").find((x) => x.id === row.formConnectionId);
      return out;
    };
    const selecionar = (row: Row | undefined, select?: Row) => (row && select ? Object.fromEntries(Object.keys(select).map((k) => [k, row[k]])) : row);
    const conferirUnicos = (row: Row) => {
      for (const campos of UNICOS[m] ?? []) {
        if (tabela(m).some((x) => x !== row && campos.every((c) => iguais(x[c], row[c])))) throw new P2002();
      }
    };
    const criar = (data: Row) => {
      const row = { id: data.id ?? `${m}_${++seq}`, createdAt: new Date(), updatedAt: new Date(), ...data };
      conferirUnicos(row);
      tabela(m).push(row);
      ganchos.aoCriar?.(m, row);
      return row;
    };
    return {
      findFirst: async (a: Row = {}) => (gastar(), selecionar(incluir(ordenar(tabela(m).filter((r) => casa(r, a.where)), a.orderBy)[0], a.include), a.select) ?? null),
      findFirstOrThrow: async (a: Row = {}) => {
        gastar();
        const r = ordenar(tabela(m).filter((x) => casa(x, a.where)), a.orderBy)[0];
        if (!r) throw new Error("não encontrado");
        return selecionar(incluir(r, a.include), a.select);
      },
      findMany: async (a: Row = {}) => (gastar(), ordenar(tabela(m).filter((r) => casa(r, a.where)), a.orderBy).map((r) => selecionar(r, a.select))),
      count: async (a: Row = {}) => (gastar(), tabela(m).filter((r) => casa(r, a.where)).length),
      create: async (a: Row) => (gastar(), { ...criar(a.data) }),
      createMany: async (a: Row) => {
        gastar();
        let n = 0;
        for (const d of Array.isArray(a.data) ? a.data : [a.data]) {
          try {
            criar(d);
            n++;
          } catch (e) {
            if (!(a.skipDuplicates && e instanceof P2002)) throw e;
          }
        }
        return { count: n };
      },
      update: async (a: Row) => {
        gastar();
        const r = tabela(m).find((x) => casa(x, a.where));
        if (!r) throw new Error(`update sem registro em ${m}`);
        aplicar(r, a.data);
        return { ...r };
      },
      updateMany: async (a: Row) => {
        gastar();
        const rs = tabela(m).filter((x) => casa(x, a.where));
        for (const r of rs) aplicar(r, a.data);
        return { count: rs.length };
      },
    };
  }

  const fora = () => undefined; // fora de transação: a latência não importa para o prazo
  const prisma: any = new Proxy(
    {
      async $transaction(fn: (tx: any) => Promise<any>, opts?: { timeout?: number }) {
        const prazo = opts?.timeout ?? PRAZO_PADRAO_PRISMA;
        const copia = structuredClone(t);
        let ms = 0;
        let consultas = 0;
        const gastar = () => {
          consultas++;
          ms += LATENCIA_MS;
          if (ms > prazo) throw new P2028();
        };
        const tx = new Proxy({}, { get: (_o, m: string) => modelo(m, gastar) });
        try {
          const r = await fn(tx);
          gastar(); // COMMIT
          estat.transacoes.push({ consultas, ms, ok: true });
          return r;
        } catch (e) {
          t = copia; // ROLLBACK
          estat.transacoes.push({ consultas, ms, ok: false });
          const concorrente = ganchos.aposRollback;
          ganchos.aposRollback = undefined;
          concorrente?.();
          throw e;
        }
      },
    },
    { get: (o: any, m: string) => (m in o ? o[m] : modelo(m, fora)) }
  );
  return { prisma, tabela, estat, ganchos, limparEstat: () => (estat.transacoes = []) };
}

// ---------------------------------------------------------------------------
// Dublês: banco e Google Forms
// ---------------------------------------------------------------------------
const banco = vi.hoisted(() => ({ atual: null as any }));
const google = vi.hoisted(() => ({ respostas: [] as any[], chamadas: 0 }));

vi.mock("@/lib/prisma", () => ({ prisma: new Proxy({}, { get: (_o, k) => banco.atual.prisma[k] }) }));
vi.mock("@/lib/google/forms", () => ({
  getForm: async () => ({
    formId: "form_teste",
    title: "[TESTE] Forms",
    documentTitle: null,
    responderUri: null,
    revisionId: "rev1",
    questions: [
      { questionId: "q_razao", title: "Razão social fictícia", kind: "TEXT", required: true },
      { questionId: "q_email", title: "E-mail fictício da empresa", kind: "TEXT", required: true },
    ],
  }),
  listResponsesPage: async () => {
    google.chamadas++;
    return { responses: google.respostas, nextPageToken: null };
  },
  parseFormReference: () => ({ ok: true, formId: "form_teste" }),
}));

const { runFormsSyncPage, pageBusinessKey, codigoSeguroDeFalha, classificarSincronizacao, findPendingSyncTask, activateIncremental, FORMS_TX } = await import(
  "@/lib/contract-integrations/forms"
);

const DONO = "dono_teste";
const CORTE = new Date("2026-10-20T20:33:00.000Z");
const WIN = "fsw_592e8ca7575dc48fe86d25e0";

function preparar(opts: { estado?: string; modo?: "INCREMENTAL" | "HISTORY" } = {}) {
  banco.atual = criarBanco();
  const tb = banco.atual.tabela;
  tb("contractFormConnection").push({
    id: "fc1", ownerId: DONO, formId: "form_teste", title: "[TESTE] Forms", state: opts.estado ?? "ACTIVE", cutoffAt: CORTE, cursorAt: CORTE,
    overlapSeconds: 600, currentMappingVersion: 1, lastSyncCompletedAt: null, historyImportedAt: null,
  });
  tb("contractFormMapping").push({
    id: "map1", ownerId: DONO, formConnectionId: "fc1", version: 1,
    entries: [
      { questionId: "q_razao", title: "Razão social fictícia", kind: "TEXT", fieldPath: "client.legalName" },
      { questionId: "q_email", title: "E-mail fictício da empresa", kind: "TEXT", fieldPath: "client.email" },
    ],
  });
  tb("contractFormSyncWindow").push({
    id: WIN, ownerId: DONO, formConnectionId: "fc1", mode: opts.modo ?? "INCREMENTAL", state: "OPEN", pagesDone: 0, responsesSeen: 0, revisionsCreated: 0,
    nextPageToken: null, filterFrom: new Date(CORTE.getTime() - 600_000), startedAt: new Date("2026-10-20T20:34:13.055Z"), failureCode: null,
  });
  tb("contractAutomationTask").push({
    id: "task1", ownerId: DONO, kind: "forms_sync_page", channel: "OPERATION", businessKey: pageBusinessKey(WIN, 0), state: "RETRY_SCHEDULED",
    attempt: 1, maxAttempts: 5, failureCode: "FORMS_PAGE_ERROR",
  });
  // Resposta histórica (antes do corte) já importada, como na homologação.
  tb("contractFormSubmission").push({
    id: "sub_hist", ownerId: DONO, formConnectionId: "fc1", responseId: "resp_hist", revision: 1, contentHash: "hash_hist",
    mode: "HISTORY", state: "PENDING_REVIEW", caseId: null, windowId: "fsw_anterior", lastSubmittedTime: new Date("2026-10-20T04:00:00Z"),
  });
  google.chamadas = 0;
  google.respostas = [];
}
const respostaNova = (id = "resp_inc_02", quando = "2026-10-20T20:33:41.000Z") => ({
  responseId: id,
  createTime: quando,
  lastSubmittedTime: quando,
  respondentEmail: null,
  answers: { q_razao: [`Cliente Teste Incremental ${id}`], q_email: [`${id}@example.invalid`] },
});
const rodar = () => runFormsSyncPage({ ownerId: DONO, task: { id: "task1", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: pageBusinessKey(WIN, 0), attempt: 1 }, operation: { id: "op1", requestHash: "h", checkpoint: null } } as any);
const tb = (m: string) => banco.atual.tabela(m) as Row[];

beforeEach(() => preparar());

describe("incremental com latência real da homologação", () => {
  it("REGRESSÃO: UMA resposta nova após o corte entra SÓ na lista (sem dossiê nem fato) e conclui a janela (antes: P2028 → FORMS_PAGE_ERROR)", async () => {
    google.respostas = [respostaNova()];
    const r = await rodar();
    expect(r).toMatchObject({ type: "SUCCEEDED" });
    const novas = tb("contractFormSubmission").filter((s) => s.responseId === "resp_inc_02");
    expect(novas).toHaveLength(1);
    expect(novas[0]).toMatchObject({ mode: "INCREMENTAL", state: "PENDING_REVIEW", windowId: WIN });
    expect(novas[0].caseId ?? null).toBeNull();
    expect(novas[0].sourceId ?? null).toBeNull();
    // Decisão de 29/10/2026: nada é gerado sozinho — dossiê, fonte, evidência e fato só em "Gerar contrato".
    expect(tb("contractCase")).toHaveLength(0);
    expect(tb("contractSource")).toHaveLength(0);
    expect(tb("contractPartySnapshot")).toHaveLength(0);
    expect(tb("contractIntegrationOutbox")).toHaveLength(0);
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "COMPLETED", pagesDone: 1, responsesSeen: 1, revisionsCreated: 1 });
    // Cursor = início da janela; a resposta histórica fica intacta e sem dossiê.
    expect(tb("contractFormConnection")[0].cursorAt).toEqual(new Date("2026-10-20T20:34:13.055Z"));
    expect(tb("contractFormSubmission").find((s) => s.id === "sub_hist")).toMatchObject({ mode: "HISTORY", caseId: null });
  });

  it("nenhuma transação passa do prazo PADRÃO do Prisma nessa latência (a correção não depende só de prazo maior)", async () => {
    google.respostas = [respostaNova("r1"), respostaNova("r2"), respostaNova("r3")];
    await rodar();
    const txs = banco.atual.estat.transacoes;
    expect(txs.every((x: any) => x.ok)).toBe(true);
    expect(Math.max(...txs.map((x: any) => x.ms))).toBeLessThanOrEqual(PRAZO_PADRAO_PRISMA);
    // Uma por resposta + a final da janela: o tamanho não cresce com a página.
    expect(txs).toHaveLength(4);
    expect(FORMS_TX.timeout).toBeGreaterThan(PRAZO_PADRAO_PRISMA);
    expect(tb("contractFormSubmission").filter((s) => s.mode === "INCREMENTAL" && s.state === "PENDING_REVIEW")).toHaveLength(3);
    expect(tb("contractCase")).toHaveLength(0);
  });

  it("repetir a sincronização (sobreposição traz a mesma resposta) não duplica entrada e não cria dossiê", async () => {
    google.respostas = [respostaNova()];
    await rodar();
    // Nova janela sobre o mesmo trecho, como o próximo "Sincronizar agora".
    const w2 = "fsw_000000000000000000000002";
    tb("contractFormSyncWindow").push({ id: w2, ownerId: DONO, formConnectionId: "fc1", mode: "INCREMENTAL", state: "OPEN", pagesDone: 0, responsesSeen: 0, revisionsCreated: 0, nextPageToken: null, filterFrom: null, startedAt: new Date(), failureCode: null });
    const r2 = await runFormsSyncPage({ ownerId: DONO, task: { id: "t2", kind: "forms_sync_page", caseId: null, versionId: null, businessKey: pageBusinessKey(w2, 0), attempt: 1 }, operation: { id: "op2", requestHash: "h", checkpoint: null } } as any);
    expect(r2).toMatchObject({ type: "SUCCEEDED", checkpoint: { duplicates: 1, created: 0 } });
    expect(tb("contractFormSubmission").filter((s) => s.responseId === "resp_inc_02")).toHaveLength(1);
    expect(tb("contractCase")).toHaveLength(0);
    expect(tb("contractIntegrationOutbox")).toHaveLength(0);
    expect(tb("contractFormSyncWindow").find((w) => w.id === w2)).toMatchObject({ state: "COMPLETED", revisionsCreated: 0 });
  });

  it("falha no meio da página: a janela não avança; a nova tentativa grava só o que faltava (idempotente)", async () => {
    google.respostas = [respostaNova("r1"), respostaNova("r2")];
    let falhar = true;
    banco.atual.ganchos.aoCriar = (m: string, row: Row) => {
      if (falhar && m === "contractFormSubmission" && row.responseId === "r2") throw new Error("queda simulada");
    };
    const r1 = await rodar();
    expect(r1).toMatchObject({ type: "FAILED", failureClass: "TRANSIENT", code: "FORMS_PAGE_ERROR" });
    // r1 ficou (transação própria, já contada); r2 desfeita inteira; a página não avançou.
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "OPEN", pagesDone: 0, revisionsCreated: 1 });
    expect(tb("contractFormSubmission").filter((s) => ["r1", "r2"].includes(s.responseId)).map((s) => s.responseId)).toEqual(["r1"]);
    falhar = false;
    const r2 = await rodar();
    expect(r2).toMatchObject({ type: "SUCCEEDED", checkpoint: { created: 1, duplicates: 1 } });
    expect(tb("contractFormSubmission").filter((s) => ["r1", "r2"].includes(s.responseId))).toHaveLength(2);
    expect(tb("contractCase")).toHaveLength(0);
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "COMPLETED", responsesSeen: 2, revisionsCreated: 2 });
  });

  it("falha de banco vira código seguro, sem mensagem (antes: FORMS_PAGE_ERROR para tudo)", () => {
    expect(codigoSeguroDeFalha(new P2028())).toBe("FORMS_DB_TX_TIMEOUT");
    expect(codigoSeguroDeFalha(Object.assign(new Error("Unique constraint failed on teste-incremental-02@example.invalid"), { code: "P2003" }))).toBe("FORMS_DB_P2003");
    expect(codigoSeguroDeFalha(Object.assign(new Error("x"), { name: "PrismaClientUnknownRequestError" }))).toBe("FORMS_DB_UNKNOWNREQUEST");
    expect(codigoSeguroDeFalha(new TypeError("Cliente Teste Incremental 02"))).toBe("FORMS_PAGE_ERROR:TypeError");
    expect(codigoSeguroDeFalha("qualquer coisa")).toBe("FORMS_PAGE_ERROR");
  });
});

describe("conflito de unicidade (P2002) e gravação parcial", () => {
  const p2002NoCreateDe = (responseId: string, concorrente?: () => void) => {
    let vezes = 0;
    banco.atual.ganchos.aoCriar = (m: string, row: Row) => {
      if (m === "contractFormSubmission" && row.responseId === responseId && vezes++ === 0) {
        banco.atual.ganchos.aposRollback = concorrente;
        throw new P2002();
      }
    };
  };

  it("revisão independente: P2002 que não comprova a resposta gravada NÃO conclui a janela", async () => {
    google.respostas = [respostaNova("resposta_com_conflito")];
    banco.atual.ganchos.aoCriar = (m: string) => {
      if (m === "contractFormSubmission") throw new P2002();
    };
    const r = await rodar();
    expect(tb("contractFormSubmission").filter((s) => s.responseId === "resposta_com_conflito")).toHaveLength(0);
    expect(r).toMatchObject({ type: "FAILED", failureClass: "TRANSIENT", code: "FORMS_DB_UNIQUE_CONFLICT" });
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "OPEN", pagesDone: 0, revisionsCreated: 0 });
    expect(tb("contractFormConnection")[0].cursorAt).toEqual(CORTE);
  });

  it("duplicata VERDADEIRA: outra execução gravou a mesma revisão íntegra → conta como duplicata, uma cópia só", async () => {
    google.respostas = [respostaNova("r_dup")];
    const { answersHash } = await import("@/lib/contract-integrations/forms");
    p2002NoCreateDe("r_dup", () =>
      tb("contractFormSubmission").push({
        id: "sub_outra_execucao", ownerId: DONO, formConnectionId: "fc1", responseId: "r_dup", revision: 1, contentHash: answersHash(respostaNova("r_dup").answers),
        mode: "INCREMENTAL", state: "CASE_OPENED", caseId: "case_outra", sourceId: "src_outra", windowId: WIN,
      })
    );
    const r = await rodar();
    expect(r).toMatchObject({ type: "SUCCEEDED", checkpoint: { duplicates: 1, created: 0 } });
    expect(tb("contractFormSubmission").filter((s) => s.responseId === "r_dup")).toHaveLength(1);
    expect(tb("contractCase")).toHaveLength(0); // o dossiê da nossa tentativa foi desfeito junto
    expect(tb("contractFormSyncWindow")[0].state).toBe("COMPLETED");
  });

  it("mesma revisão gravada mas INCONSISTENTE (sem dossiê/fonte) → falha de dados, janela não conclui", async () => {
    google.respostas = [respostaNova("r_quebrada")];
    const { answersHash } = await import("@/lib/contract-integrations/forms");
    p2002NoCreateDe("r_quebrada", () =>
      tb("contractFormSubmission").push({
        id: "sub_quebrada", ownerId: DONO, formConnectionId: "fc1", responseId: "r_quebrada", revision: 1, contentHash: answersHash(respostaNova("r_quebrada").answers),
        mode: "INCREMENTAL", state: "CASE_OPENED", caseId: null, sourceId: null, windowId: WIN,
      })
    );
    const r = await rodar();
    expect(r).toMatchObject({ type: "FAILED", failureClass: "DATA", code: "FORMS_DUPLICATE_INCONSISTENT" });
    expect(tb("contractFormSyncWindow")[0].state).toBe("OPEN");
  });

  it("conflito de REVISÃO (outra revisão, hash diferente, entrou ao mesmo tempo) → reprocessa e preserva as duas", async () => {
    google.respostas = [respostaNova("r_editada")];
    p2002NoCreateDe("r_editada", () =>
      tb("contractFormSubmission").push({
        id: "sub_versao_concorrente", ownerId: DONO, formConnectionId: "fc1", responseId: "r_editada", revision: 1, contentHash: "hash_de_outro_conteudo",
        mode: "INCREMENTAL", state: "PENDING_REVIEW", caseId: null, sourceId: null, windowId: WIN,
      })
    );
    const r = await rodar();
    expect(r).toMatchObject({ type: "SUCCEEDED", checkpoint: { edited: 1, duplicates: 0 } });
    const revs = tb("contractFormSubmission").filter((s) => s.responseId === "r_editada").sort((a, b) => a.revision - b.revision);
    expect(revs.map((x) => [x.revision, x.state])).toEqual([[1, "SUPERSEDED"], [2, "PENDING_REVIEW"]]);
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "COMPLETED", revisionsCreated: 2 });
  });

  it("revisão independente: gravação parcial fica visível (contador persistido e mensagem) e a retomada não duplica", async () => {
    google.respostas = [respostaNova("parcial_1"), respostaNova("parcial_2")];
    let falhar = true;
    banco.atual.ganchos.aoCriar = (m: string, row: Row) => {
      if (falhar && m === "contractFormSubmission" && row.responseId === "parcial_2") throw new Error("falha simulada");
    };
    await rodar();
    const w = tb("contractFormSyncWindow")[0];
    expect(tb("contractFormSubmission").filter((s) => s.responseId.startsWith("parcial_"))).toHaveLength(1);
    expect(w).toMatchObject({ state: "OPEN", revisionsCreated: 1 });
    const tela = classificarSincronizacao({ janela: w as any, tarefa: { state: "RETRY_SCHEDULED", failureCode: "FORMS_PAGE_ERROR" }, execucao: { steps: 1, lastState: "RETRY_SCHEDULED" } });
    expect(tela.resultado).toBe("NOVA_TENTATIVA");
    expect(tela.mensagem).toMatch(/1 revisão\(ões\) desta sincronização já foram gravadas/);
    falhar = false;
    await rodar();
    expect(tb("contractFormSubmission").filter((s) => s.responseId.startsWith("parcial_"))).toHaveLength(2);
    expect(tb("contractCase")).toHaveLength(0);
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "COMPLETED", revisionsCreated: 2 });
  });

  it("retomada da página: o já gravado sai numa consulta só (não reabre uma transação por resposta repetida)", async () => {
    google.respostas = Array.from({ length: 10 }, (_, i) => respostaNova(`lote_${i}`));
    let falhar = true;
    banco.atual.ganchos.aoCriar = (m: string, row: Row) => {
      if (falhar && m === "contractFormSubmission" && row.responseId === "lote_9") throw new Error("falha simulada");
    };
    await rodar();
    falhar = false;
    banco.atual.limparEstat();
    const r = await rodar();
    expect(r).toMatchObject({ type: "SUCCEEDED", checkpoint: { created: 1, duplicates: 9 } });
    expect(banco.atual.estat.transacoes).toHaveLength(2); // só a resposta que faltava + a final
  });
});

describe("pausar com tarefa pendente", () => {
  it("formulário PAUSED: a página não lê o Google, não grava e NÃO reclassifica como HISTORY; janela fecha com código explícito", async () => {
    preparar({ estado: "PAUSED" });
    google.respostas = [respostaNova()];
    const r = await rodar();
    expect(r).toMatchObject({ type: "FAILED", failureClass: "DATA", code: "FORM_NOT_ACTIVE" });
    expect(google.chamadas).toBe(0);
    expect(tb("contractFormSubmission").filter((s) => s.responseId === "resp_inc_02")).toHaveLength(0);
    expect(tb("contractCase")).toHaveLength(0);
    expect(tb("contractFormSyncWindow")[0]).toMatchObject({ state: "FAILED", failureCode: "FORM_NOT_ACTIVE", pagesDone: 0 });
    expect(tb("contractFormConnection")[0].cursorAt).toEqual(CORTE); // cursor não mexe
  });

  it("pausado NO MEIO da página: o que entrou antes fica; o restante não vira histórico", async () => {
    google.respostas = [respostaNova("r1"), respostaNova("r2")];
    banco.atual.ganchos.aoCriar = (m: string, row: Row) => {
      if (m === "contractFormSubmission" && row.responseId === "r1") tb("contractFormConnection")[0].state = "PAUSED";
    };
    const r = await rodar();
    expect(r).toMatchObject({ type: "FAILED", code: "FORM_NOT_ACTIVE" });
    const subs = tb("contractFormSubmission").filter((s) => s.responseId !== "resp_hist");
    expect(subs.map((s) => [s.responseId, s.mode])).toEqual([["r1", "INCREMENTAL"]]);
    expect(tb("contractFormSyncWindow")[0].state).toBe("FAILED");
  });

  it("retomada explícita: recusada com o formulário pausado; aceita, na MESMA janela e tarefa, depois de reativar com o mesmo corte", async () => {
    preparar({ estado: "PAUSED" });
    const r1 = await findPendingSyncTask("fc1");
    expect(r1).toMatchObject({ ok: false });
    expect((r1 as { error: string }).error).toMatch(/MESMA data de corte/);
    // Corte diferente com a janela aberta: recusado (mudaria a classificação dela).
    const outro = await activateIncremental("fc1", new Date("2026-10-20T21:00:00.000Z"), { userId: "u", email: "e@x" }, new Date("2026-10-21T00:00:00Z"));
    expect(outro).toMatchObject({ ok: false });
    expect(tb("contractFormConnection")[0].state).toBe("PAUSED");
    const mesmo = await activateIncremental("fc1", new Date(CORTE), { userId: "u", email: "e@x" }, new Date("2026-10-21T00:00:00Z"));
    expect(mesmo).toMatchObject({ ok: true });
    expect(tb("contractFormConnection")[0].cursorAt).toEqual(CORTE);
    expect(await findPendingSyncTask("fc1")).toEqual({ ok: true, taskId: "task1", windowId: WIN });
    // Tarefa em execução por outra rotina ou esgotada: não retoma.
    tb("contractAutomationTask")[0].state = "LEASED";
    expect(await findPendingSyncTask("fc1")).toMatchObject({ ok: false });
  });
});

describe("o que a tela pode afirmar", () => {
  const j = (state: string, extra: Row = {}) => ({ state, responsesSeen: 1, revisionsCreated: 1, failureCode: null, ...extra });
  it("só janela COMPLETED é 'Sincronizado'", () => {
    expect(classificarSincronizacao({ janela: j("COMPLETED"), tarefa: null, execucao: { steps: 1, lastState: "COMPLETED" } })).toMatchObject({ resultado: "CONCLUIDA", mensagem: expect.stringMatching(/^Sincronizado/) });
    const casos = [
      classificarSincronizacao({ janela: j("OPEN", { responsesSeen: 0 }), tarefa: { state: "RETRY_SCHEDULED", failureCode: "FORMS_DB_TX_TIMEOUT" }, execucao: { steps: 1, lastState: "RETRY_SCHEDULED" } }),
      classificarSincronizacao({ janela: j("OPEN"), tarefa: { state: "LEASED", failureCode: null }, execucao: { steps: 0, lastState: "BUSY" } }),
      classificarSincronizacao({ janela: j("OPEN"), tarefa: { state: "PENDING", failureCode: null }, execucao: { steps: 20, lastState: "COMPLETED" } }),
      classificarSincronizacao({ janela: j("FAILED", { failureCode: "FORM_NOT_ACTIVE" }), tarefa: null, execucao: { steps: 1, lastState: "NEEDS_ATTENTION" } }),
      classificarSincronizacao({ janela: j("OPEN"), tarefa: { state: "NEEDS_ATTENTION", failureCode: "X" }, execucao: { steps: 1, lastState: "NEEDS_ATTENTION" } }),
    ];
    expect(casos.map((c) => c.resultado)).toEqual(["NOVA_TENTATIVA", "OCUPADA", "EM_FILA", "FALHOU", "FALHOU"]);
    for (const c of casos) expect(c.mensagem).not.toMatch(/^Sincronizado/);
    expect(casos[0].mensagem).toContain("FORMS_DB_TX_TIMEOUT");
  });
});
