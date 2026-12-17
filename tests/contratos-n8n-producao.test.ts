import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { productionWorkflow, FILES } from "../integrations/n8n/scripts/build-contracts-producao.mjs";
import { AlertBody } from "@/lib/api/v1/contract-automation";

describe("workflows próprios de produção, sem ativação ou escrita real", () => {
  for (const file of FILES) it(`${file}: inativo, credenciais separadas, destino exato e resposta production`, () => {
    const original = JSON.parse(readFileSync(`integrations/n8n/contracts/homologacao/${file}`, "utf8"));
    const before = JSON.stringify(original); const w = productionWorkflow(original);
    expect(JSON.stringify(original)).toBe(before);
    expect(w.active).toBe(false);
    expect(w.settings).toMatchObject({ saveDataSuccessExecution: "none", saveDataErrorExecution: "none", saveManualExecutions: false, saveExecutionProgress: false });
    const cfg = w.nodes.find((n: any) => n.name === "Configuração").parameters.jsCode;
    expect(runInNewContext(`(function(){${cfg}})()`)).toEqual([]);
    const enabled = cfg.replace('const enabled = false', 'const enabled = true');
    expect(runInNewContext(`(function(){${enabled}})()`)[0].json.apiBase).toBe('https://finance.b2cgestao.com.br/api/v1/contract-automation');
    expect(() => runInNewContext(`(function(){${enabled.replace("const apiBase = 'https://finance.b2cgestao.com.br", "const apiBase = 'https://b2c-finance-homolog.vercel.app")}})()`)).toThrow(/HOST_NAO_AUTORIZADO/);
    const guarded = w.nodes.filter((n: any) => n.parameters?.jsCode?.includes('const __amb='));
    // Alertas só publica códigos e não consome resposta de reserva/execução.
    if (file !== "00-alertas.json") expect(guarded.length).toBeGreaterThan(0);
    for (const n of w.nodes.filter((n: any) => n.type === "n8n-nodes-base.httpRequest")) expect(n.parameters.url === "https://api.openai.com/v1/responses" || n.parameters.url.includes("apiBase")).toBe(true);
    for (const n of guarded) expect(() => runInNewContext(`(function(){${n.parameters.jsCode}})()`, { $input: { first: () => ({ json: { data: { environment: 'staging' } } }) } })).toThrow(/AMBIENTE_INCORRETO/);
    for (const n of w.nodes) for (const c of Object.values(n.credentials ?? {}) as any[]) expect(c.id).toMatch(/^CONFIGURAR_.*PRODUCAO/);
    expect(JSON.stringify(w)).not.toMatch(/HOMOLOG|homologacao|configurar-finance-homolog/);
  });
  it("00-alertas: o payload realmente gerado pelo Sanitizar passa no AlertBody (produção e homologação)", () => {
    const original = JSON.parse(readFileSync("integrations/n8n/contracts/homologacao/00-alertas.json", "utf8"));
    const falha = { workflow: { name: "B2C Contratos PRODUCAO | 01 Agenda e manutenção | PRODUÇÃO" }, execution: { id: 231, lastNodeExecuted: "Node With Error", error: { message: "Example Error Message" } } };
    const gerar = (w: any) => {
      const code = w.nodes.find((n: any) => n.name === "Sanitizar alerta").parameters.jsCode;
      return runInNewContext(`(function(){${code}})()`, {
        $input: { first: () => ({ json: { apiBase: "https://finance.b2cgestao.com.br/api/v1/contract-automation" } }) },
        $: () => ({ first: () => ({ json: falha }) }),
      })[0].json.payload;
    };
    const producao = gerar(productionWorkflow(original));
    expect(producao.environment).toBe("producao");
    expect(AlertBody.safeParse(producao).success).toBe(true);
    const homologacao = gerar(original);
    expect(homologacao.environment).toBe("homologacao");
    expect(AlertBody.safeParse(homologacao).success).toBe(true);
    // O vocabulário de effectiveEnv ("production") continua recusado: o schema não foi afrouxado.
    expect(AlertBody.safeParse({ ...producao, environment: "production" }).success).toBe(false);
    // Os demais nós seguem comparando a resposta da API com "production".
    const w = productionWorkflow(JSON.parse(readFileSync("integrations/n8n/contracts/homologacao/01-agenda.json", "utf8")));
    expect(JSON.stringify(w)).toContain("__amb!=='production'");
  });
  it("00-alertas: falha alto se o Sanitizar perder o ambiente esperado", () => {
    const original = JSON.parse(readFileSync("integrations/n8n/contracts/homologacao/00-alertas.json", "utf8"));
    const n = original.nodes.find((x: any) => x.name === "Sanitizar alerta");
    n.parameters.jsCode = n.parameters.jsCode.replace("environment:'homologacao'}", "environment:'outro'}");
    expect(() => productionWorkflow(original)).toThrow(/ALERT_ENVIRONMENT_MISSING/);
  });
  it("recusa credencial real nos arquivos fonte, sem exportá-la", () => {
    const source = JSON.parse(readFileSync('integrations/n8n/contracts/homologacao/01-agenda.json', 'utf8'));
    source.nodes.find((n: any) => n.credentials).credentials = { httpHeaderAuth: { id: 'real-credential-id' } };
    expect(() => productionWorkflow(source)).toThrow(/CREDENTIAL_MUST_BE_PLACEHOLDER/);
  });
});
