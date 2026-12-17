import { describe, expect, it } from "vitest";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { AI_KINDS, ALLOWED_MODELS, LEASE_SECONDS, OPERATION_KINDS, PROTOCOL_VERSION } from "@/lib/contract-automation/catalog";
import { AiResultBody, ClaimBody, LeaseBody, TickBody } from "@/lib/api/v1/contract-automation";
import { AGENT_OUTPUT_SCHEMA } from "@/lib/contract-automation/agent-assets.generated";
import { AgentOutputSchema } from "@/lib/contract-automation/output";
import { API_SCOPES } from "@/lib/api/scopes";
import { gerar } from "../scripts/contracts/gerar-agentes.mjs";

/**
 * COMPATIBILIDADE COM OS WORKFLOWS n8n (Etapa 2) — por fixtures, sem n8n.
 * Os JSONs em integrations/n8n/contracts são cópias do pacote de 15/10/2026
 * (só os ids-placeholder de credencial foram normalizados). Se um workflow
 * mudar, este teste diz exatamente o que quebrou no contrato da API.
 */

const DIR = join(process.cwd(), "integrations/n8n/contracts");
const ler = (f: string) => JSON.parse(readFileSync(join(DIR, f), "utf8"));
const WORKFLOWS = { agenda: ler("01-agenda.json"), ia: ler("02-agentes.json"), ops: ler("03-operacoes.json") };
const todos = Object.values(WORKFLOWS);
const no = (w: any, nome: string) => w.nodes.find((n: any) => n.name === nome);
const http = (w: any) => w.nodes.filter((n: any) => n.type.endsWith(".httpRequest"));

/** Avalia uma expressão n8n `={{ … }}` com um contexto simulado. */
function expressao(expr: string, ctx: Record<string, unknown>) {
  const corpo = expr.replace(/^=\{\{\s*/, "").replace(/\s*\}\}$/, "");
  const nomes = Object.keys(ctx);
  return new Function(...nomes, `return (${corpo});`)(...nomes.map((n) => ctx[n]));
}
const apiBase = "https://finance.test/api/v1/contract-automation";
const tarefa = { id: "task_123", channel: "AI", kind: "editor", leaseToken: "lt_abcdefghijklmnopqrstuvwxyz", leaseExpiresAt: new Date(Date.now() + 6e5).toISOString(), attempt: 1 };
const ctxN8n = (json: unknown = tarefa) => ({
  $json: json,
  $execution: { id: "4821" },
  $workflow: { id: "wf_contratos" },
  $: (n: string) => ({ first: () => ({ json: n === "Configuração" ? { apiBase } : tarefa }) }),
});

/** Rota do Finance para uma URL de nó. */
function rotaDe(url: string): string {
  const caminho = url.replace(apiBase, "").replace(/\/task_123\//, "/[id]/");
  return join(process.cwd(), "src/app/api/v1/contract-automation", caminho, "route.ts");
}

describe("workflows de contratos: travas de segurança preservadas", () => {
  it("inativos, sem salvar execução, nó Configuração desligado, sem retry cego", () => {
    for (const w of todos) {
      expect(w.active).toBe(false);
      expect(w.settings).toMatchObject({ saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false });
      expect(new Function(no(w, "Configuração").parameters.jsCode)()).toEqual([]);
      for (const n of http(w)) {
        expect(n.retryOnFail).toBe(false);
        for (const c of Object.values<any>(n.credentials ?? {})) expect(c.id).toMatch(/^CONFIGURAR_[A-Z0-9_]+$/);
      }
    }
  });
});

describe("workflows × rotas do Finance", () => {
  it("cada chamada ao Finance aponta para uma rota existente, POST, com Idempotency-Key e origem", () => {
    let chamadas = 0;
    for (const w of todos) {
      for (const n of http(w)) {
        if (n.parameters.url === "https://api.openai.com/v1/responses") continue;
        chamadas++;
        const url = expressao(n.parameters.url, ctxN8n());
        expect(existsSync(rotaDe(url)), `${n.name}: ${url}`).toBe(true);
        expect(n.parameters.method).toBe("POST");
        const headers = Object.fromEntries(n.parameters.headerParameters.parameters.map((h: any) => [h.name, h.value]));
        expect(headers["X-B2C-Source"]).toBe("n8n-contracts");
        const chave = expressao(headers["Idempotency-Key"], ctxN8n());
        expect(chave).toMatch(/^[A-Za-z0-9._:-]{1,255}$/); // formato aceito pela API
        expect(n.parameters.genericAuthType).toBe("httpHeaderAuth"); // Bearer da conta de serviço
      }
    }
    expect(chamadas).toBe(6); // tick, claim IA, contexto, resultado, claim operação, execute
  });

  it("os corpos enviados passam nos schemas estritos da API", () => {
    const corpo = (w: any, nome: string, json: unknown = tarefa) => JSON.parse(expressao(no(w, nome).parameters.jsonBody, ctxN8n(json)));
    expect(TickBody.safeParse(corpo(WORKFLOWS.agenda, "Agendar tarefas e recuperar pendências")).success).toBe(true);
    const claimIa = corpo(WORKFLOWS.ia, "Reservar tarefa IA");
    expect(ClaimBody.safeParse(claimIa).success).toBe(true);
    expect(claimIa.channel).toBe("AI");
    expect(claimIa.leaseSeconds).toBeGreaterThanOrEqual(LEASE_SECONDS.min);
    expect(claimIa.leaseSeconds).toBeLessThanOrEqual(LEASE_SECONDS.max);
    const claimOp = corpo(WORKFLOWS.ops, "Reservar operação");
    expect(ClaimBody.safeParse(claimOp).success).toBe(true);
    expect(claimOp.channel).toBe("OPERATION");
    expect(LeaseBody.safeParse(corpo(WORKFLOWS.ia, "Obter contexto autorizado")).success).toBe(true);
    expect(LeaseBody.safeParse(corpo(WORKFLOWS.ops, "Executar passo idempotente no Finance")).success).toBe(true);
    // O corpo do resultado é montado pelo nó "Interpretar resposta sem aprovar".
    const interpretar = new Function("$input", "$", no(WORKFLOWS.ia, "Interpretar resposta sem aprovar").parameters.jsCode);
    const refs: Record<string, unknown> = { "Validar tarefa IA": tarefa, "Validar contexto e modelo": { contextHash: "a".repeat(64) } };
    for (const http of [
      { statusCode: 200, body: { id: "resp_1", status: "completed", output: [{ type: "message", content: [{ type: "output_text", text: '{"agent":"editor"}' }] }] } },
      { statusCode: 200, body: { status: "incomplete" } },
      { statusCode: 429, body: {} },
    ]) {
      const out = interpretar({ first: () => ({ json: http }) }, (n: string) => ({ first: () => ({ json: refs[n] }) }))[0].json;
      const r = AiResultBody.safeParse(out);
      expect(r.success, JSON.stringify(r.success ? null : r.error.issues)).toBe(true);
      expect(JSON.parse(expressao(no(WORKFLOWS.ia, "Registrar resultado e próximo estágio").parameters.jsonBody, ctxN8n(out)))).toEqual(out);
    }
  });

  it("catálogos idênticos: workflow × API × banco", () => {
    const listaDoNo = (w: any, nome: string) => JSON.parse(/\!(\[[^\]]+\])\.includes\(t\.kind\)/.exec(no(w, nome).parameters.jsCode)![1]);
    expect(listaDoNo(WORKFLOWS.ia, "Validar tarefa IA")).toEqual([...AI_KINDS]);
    expect(listaDoNo(WORKFLOWS.ops, "Validar operação permitida")).toEqual([...OPERATION_KINDS]);
    const modelos = JSON.parse(/const models=(\[[^\]]+\])/.exec(no(WORKFLOWS.ia, "Validar contexto e modelo").parameters.jsCode)![1].replace(/'/g, '"'));
    expect(modelos).toEqual([...ALLOWED_MODELS]);
    const estados = JSON.parse(/!(\[[^\]]+\])\.includes\(r\.data\?\.taskState\)/.exec(no(WORKFLOWS.ops, "Resumo da operação").parameters.jsCode)![1].replace(/'/g, '"'));
    expect(estados.sort()).toEqual(["COMPLETED", "NEEDS_ATTENTION", "NEEDS_RECONCILIATION", "RETRY_SCHEDULED", "WAITING_EXTERNAL"]);
    expect(no(WORKFLOWS.agenda, "Configuração").parameters.jsCode).toContain(`protocolVersion:'${PROTOCOL_VERSION}'`);
    // CHECK do banco com a mesma lista
    const sql = readFileSync(join(process.cwd(), "prisma/migrations/20261015180000_contract_automation_queue/migration.sql"), "utf8");
    for (const k of [...AI_KINDS, ...OPERATION_KINDS]) expect(sql).toContain(`'${k}'`);
  });

  it("scopes documentados no pacote existem no catálogo da API", () => {
    for (const s of ["tick", "claim_ai", "ai_context", "ai_result", "claim_operation", "execute_operation"]) {
      expect(API_SCOPES).toContain(`contract_automation.${s}`);
    }
  });
});

describe("agentes: ativos versionados em sincronia", () => {
  it("agent-assets.generated.ts corresponde a docs/contracts/agentes", () => {
    const atual = readFileSync(join(process.cwd(), "src/lib/contract-automation/agent-assets.generated.ts"), "utf8");
    expect(atual).toBe(gerar());
  });

  it("o Zod da saída aceita exatamente as chaves do schema estrito", () => {
    expect(Object.keys(AgentOutputSchema.shape).sort()).toEqual(Object.keys(AGENT_OUTPUT_SCHEMA.properties).sort());
    expect([...AGENT_OUTPUT_SCHEMA.required].sort()).toEqual(Object.keys(AGENT_OUTPUT_SCHEMA.properties).sort());
    expect(AGENT_OUTPUT_SCHEMA.additionalProperties).toBe(false);
  });
});
