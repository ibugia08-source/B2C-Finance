import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { createOwner, destroyOwner, type TestOwner } from "./support/db";
import type { Principal } from "@/lib/auth/owner-scope";
import { criarIntegracao } from "@/lib/services/service-accounts";
import { AlertBody } from "@/lib/api/v1/contract-automation";
import { AI_KINDS, OPERATION_KINDS } from "@/lib/contract-automation/catalog";
import * as alertsRoute from "@/app/api/v1/contract-automation/alerts/route";
import * as claimRoute from "@/app/api/v1/contract-automation/tasks/claim/route";

/**
 * ETAPA 9A — WORKFLOWS DE HOMOLOGAÇÃO (integrations/n8n/contracts/homologacao).
 * Validação estática + execução dos Code nodes contra as rotas reais do
 * Finance (banco local de testes). Não substitui a execução no n8n real (9B).
 */

const DIR = join(process.cwd(), "integrations/n8n/contracts/homologacao");
const ARQ = ["00-alertas.json", "01-agenda.json", "02-agentes.json", "03-operacoes.json"];
const W = Object.fromEntries(ARQ.map((a) => [a, JSON.parse(readFileSync(join(DIR, a), "utf8"))]));
const codigo = (w: any, nome: string) => w.nodes.find((n: any) => n.name === nome)!.parameters.jsCode as string;
function rodar(code: string, input: unknown, refs: Record<string, unknown> = {}) {
  return new Function("$input", "$", code)({ first: () => ({ json: input }) }, (n: string) => ({ first: () => ({ json: refs[n] }) }));
}

let A: TestOwner;
let tokenAlerta = "";
let tokenOp = "";
const admin = (o: TestOwner): Principal => ({ kind: "user", origin: "UI", user: { id: o.id, name: "Admin", email: o.email, role: "ADMIN", permissions: [], workspaceOwnerId: null } });
async function post(h: any, path: string, body: unknown, token: string) {
  const res = await h(new Request(`https://teste.local/api/v1/contract-automation${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "idempotency-key": `k-${randomUUID()}`, "x-b2c-source": "n8n-contracts" }, body: JSON.stringify(body) }));
  return { status: res.status, body: (await res.json()) as any };
}

beforeAll(async () => {
  A = await createOwner();
  const a = await criarIntegracao({ ownerId: A.id, principal: admin(A) }, { name: `alerta-${randomUUID().slice(0, 6)}`, scopes: ["contract_automation.tick", "contract_automation.alert"], expiresInDays: null });
  const o = await criarIntegracao({ ownerId: A.id, principal: admin(A) }, { name: `ops-${randomUUID().slice(0, 6)}`, scopes: ["contract_automation.claim_operation", "contract_automation.execute_operation"], expiresInDays: null });
  if (!a.ok || !o.ok) throw new Error("integração");
  tokenAlerta = a.token;
  tokenOp = o.token;
});
afterAll(async () => destroyOwner(A));

describe("estrutura e travas", () => {
  it("todos desativados, sem payload retido, host de homologação, credenciais próprias, sem host de produção", () => {
    for (const a of ARQ) {
      const w = W[a];
      expect(w.active).toBe(false);
      expect(w.name).toMatch(/^B2C Contratos HOMOLOG \|/);
      expect(w.settings).toMatchObject({ saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false });
      const txt = JSON.stringify(w);
      expect(txt).not.toMatch(/finance\.b2cgestao\.com\.br/);
      expect(txt).not.toMatch(/Bearer\s+[A-Za-z0-9_]{10,}|b2c_(live|test)_|sk-[A-Za-z0-9]{10,}/);
      for (const n of w.nodes) for (const c of Object.values(n.credentials ?? {}) as any[]) expect(c.id).toMatch(/^CONFIGURAR_[A-Z0-9_]*HOMOLOG[A-Z0-9_]*$/);
      for (const n of w.nodes.filter((x: any) => x.type === "n8n-nodes-base.httpRequest")) expect(n.retryOnFail).toBe(false);
      // enabled=false → nada roda. Ligado: placeholder e http recusados; host
      // opaco (sem "homolog" no nome) aceito — a prova de ambiente é a
      // resposta do Finance; host listado como produção no nó é recusado.
      expect(rodar(codigo(w, "Configuração"), {})).toEqual([]);
      const ligado = codigo(w, "Configuração").replace("const enabled = false;", "const enabled = true;");
      expect(() => rodar(ligado, {})).toThrow("HOST_NAO_CONFIGURADO");
      // apiBase e destinoAutorizado recebem o MESMO endereço exato (split/join troca as duas ocorrências).
      const trocar = (c: string, de: string, para: string) => c.split(de).join(para);
      expect(() => rodar(trocar(ligado, "https://configurar-finance-homologacao.invalid", "http://b2c-x7k2.vercel.app"), {})).toThrow("HOST_NAO_CONFIGURADO");
      const opaco = trocar(ligado, "configurar-finance-homologacao.invalid", "b2c-x7k2.vercel.app");
      expect(rodar(opaco, {})[0].json).toMatchObject({ environment: "homologacao", protocolVersion: "1" });
      // Só apiBase trocado (destino autorizado diferente): recusado.
      expect(() => rodar(ligado.replace("configurar-finance-homologacao.invalid", "b2c-x7k2.vercel.app"), {})).toThrow("HOST_NAO_AUTORIZADO");
      const comProducao = opaco.replace("'CONFIGURAR_HOST_DE_PRODUCAO'", "'b2c-x7k2.vercel.app'");
      expect(() => rodar(comProducao, {})).toThrow("HOST_DE_PRODUCAO");
    }
    for (const a of ARQ.slice(1)) expect(W[a].settings.errorWorkflow).toBe("CONFIGURAR_ID_WORKFLOW_ALERTAS_HOMOLOG");
  });

  it("listas de tarefas idênticas ao catálogo; toda chamada ao Finance existe como rota", () => {
    for (const k of AI_KINDS) expect(codigo(W["02-agentes.json"], "Validar tarefa IA")).toContain(`"${k}"`);
    for (const k of OPERATION_KINDS) expect(codigo(W["03-operacoes.json"], "Validar operação permitida")).toContain(`"${k}"`);
    for (const a of ARQ) {
      for (const n of W[a].nodes.filter((x: any) => x.type === "n8n-nodes-base.httpRequest" && String(x.parameters.url).includes("apiBase"))) {
        // "...apiBase + '/tasks/' + <id> + '/execute'" → "/tasks/[id]/execute"; "{{ $json.apiBase }}/alerts" → "/alerts"
        const u = String(n.parameters.url);
        const caminho = u.includes("}}/") ? u.split("}}")[1] : u.replace(/^.*apiBase/, "").replace(/\$\('[^']+'\)\.first\(\)\.json\.id/g, "[id]").replace(/[\s+'}]/g, "");
        expect(existsSync(join(process.cwd(), "src/app/api/v1/contract-automation", caminho, "route.ts"))).toBe(true);
      }
    }
  });
});

describe("trava de ambiente e alertas (rotas reais do Finance)", () => {
  it("resposta de outro ambiente para a execução; a de homologação segue", async () => {
    const validar = codigo(W["03-operacoes.json"], "Validar operação permitida");
    const r = await post(claimRoute.POST, "/tasks/claim", { protocolVersion: "1", channel: "OPERATION", executionId: `e-${randomUUID()}`, leaseSeconds: 60 }, tokenOp);
    expect(r.status).toBe(200);
    expect(r.body.data.environment).toBe("local"); // banco de testes local
    expect(() => rodar(validar, r.body)).toThrow("AMBIENTE_INCORRETO");
    expect(() => rodar(validar, { ...r.body, data: { ...r.body.data, environment: "production" } })).toThrow("AMBIENTE_INCORRETO");
    expect(rodar(validar, { ...r.body, data: { task: null, environment: "staging" } })).toEqual([]);
    for (const nome of ["Resumo sem dados pessoais"]) expect(() => rodar(codigo(W["01-agenda.json"], nome), { success: true, data: { environment: "production" } })).toThrow("AMBIENTE_INCORRETO");
  });

  it("alerta leva só códigos (nunca a mensagem, CPF ou payload) e é aceito pelo Finance", async () => {
    const san = codigo(W["00-alertas.json"], "Sanitizar alerta");
    const falha = { workflow: { name: "B2C Contratos HOMOLOG | 03 Drive Forms Clicksign e financeiro | HOMOLOGAÇÃO" }, execution: { id: "991", lastNodeExecuted: "Executar passo idempotente no Finance", error: { message: "Falha ao enviar contrato de Maria, CPF 529.982.247-25, token b2c_live_abc", httpCode: "409" } } };
    const out = rodar(san, {}, { "Falha em workflow de contratos": falha })[0].json;
    expect(out.payload).toEqual({ protocolVersion: "1", executionId: "991", workflow: "operacoes", node: "Executar passo idempotente no Finance", errorCode: "HTTP_409", httpStatus: 409, environment: "homologacao" });
    expect(JSON.stringify(out)).not.toMatch(/Maria|529|b2c_live/);
    const codigoProprio = rodar(san, {}, { "Falha em workflow de contratos": { ...falha, execution: { ...falha.execution, error: { message: "AMBIENTE_INCORRETO" } } } })[0].json.payload;
    expect(codigoProprio.errorCode).toBe("AMBIENTE_INCORRETO");
    expect(AlertBody.safeParse(out.payload).success).toBe(true);
    expect(AlertBody.safeParse({ ...out.payload, mensagem: "texto livre" }).success).toBe(false);
    const r = await post(alertsRoute.POST, "/alerts", out.payload, tokenAlerta);
    expect(r.status).toBe(200);
    expect(r.body.data).toMatchObject({ recorded: true, environment: "local", environmentMatches: false });
    // Credencial de operações não registra alerta (escopo mínimo).
    expect((await post(alertsRoute.POST, "/alerts", out.payload, tokenOp)).status).toBe(403);
  });
});


describe("latência do consumidor de edição", () => {
  it("só a IA da homologação busca a cada 20 segundos; base e demais agendas ficam intactas", () => {
    const schedule = (w: any) => w.nodes.find((n: any) => n.type === "n8n-nodes-base.scheduleTrigger").parameters.rule.interval;
    expect(schedule(W["02-agentes.json"])).toEqual([{ field: "cronExpression", expression: "*/20 * * * * *" }]);
    const base = JSON.parse(readFileSync(join(process.cwd(), "integrations/n8n/contracts/02-agentes.json"), "utf8"));
    expect(schedule(base)).toEqual([{ field: "cronExpression", expression: "*/1 * * * *" }]);
    expect(schedule(W["01-agenda.json"])).toEqual([{ field: "cronExpression", expression: "*/5 * * * *" }]);
    expect(schedule(W["03-operacoes.json"])).toEqual([{ field: "cronExpression", expression: "*/1 * * * *" }]);
  });
});
