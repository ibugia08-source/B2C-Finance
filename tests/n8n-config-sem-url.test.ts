import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import vm from "node:vm";

/**
 * n8n — nó "Configuração" dos workflows HOMOLOG (21/10/2026).
 *
 * Na instância, a configuração anterior falhou com "URL is not defined": o
 * executor Code do n8n não oferece o global URL. Os testes antigos rodavam o
 * código com `new Function` no Node, onde URL existe — por isso não pegavam.
 * Aqui o código roda num contexto vm VAZIO (sem URL, require, Buffer, process),
 * só com $input/$ e os embutidos do JavaScript.
 */

const DIR = join(process.cwd(), "integrations/n8n/contracts/homologacao");
const ARQ = ["00-alertas.json", "01-agenda.json", "02-agentes.json", "03-operacoes.json"];
const W = Object.fromEntries(ARQ.map((a) => [a, JSON.parse(readFileSync(join(DIR, a), "utf8"))]));
const HOMOLOG = "https://b2c-finance-homolog.vercel.app/api/v1/contract-automation";
const PLACEHOLDER = "https://configurar-finance-homologacao.invalid/api/v1/contract-automation";

/** Executa o código como o Code node: corpo de função, sem globais do Node. */
function rodarSemNode(code: string, input: unknown = {}) {
  const ctx = vm.createContext({ $input: { first: () => ({ json: input }) }, $: () => ({ first: () => ({ json: {} }) }) });
  expect(vm.runInContext("typeof URL", ctx)).toBe("undefined");
  expect(vm.runInContext("typeof require + typeof Buffer + typeof process", ctx)).toBe("undefinedundefinedundefined");
  return vm.runInContext(`(function(){\n${code}\n})()`, ctx);
}
const cfg = (w: any) => w.nodes.find((n: any) => n.name === "Configuração").parameters.jsCode as string;
const ligar = (c: string) => c.replace("const enabled = false;", "const enabled = true;");
const destino = (c: string, url: string) => c.split(PLACEHOLDER).join(url);

describe("Configuração sem o global URL (como no executor do n8n)", () => {
  it.each(ARQ)("%s: modelo de importação fica INATIVO por padrão (enabled=false, active=false)", (a) => {
    expect(W[a].active).toBe(false);
    expect(cfg(W[a])).toContain("const enabled = false;");
    expect(rodarSemNode(cfg(W[a]))).toEqual([]);
  });

  it.each(ARQ)("%s: ligado com o destino exato da homologação funciona sem URL", (a) => {
    const r = rodarSemNode(destino(ligar(cfg(W[a])), HOMOLOG));
    expect(JSON.parse(JSON.stringify(r))).toEqual([{ json: { apiBase: HOMOLOG, protocolVersion: "1", environment: "homologacao" } }]);
  });

  it.each(ARQ)("%s: placeholder, http, porta/credencial no endereço, produção e destino divergente são recusados", (a) => {
    const c = ligar(cfg(W[a]));
    const erro = (code: string) => {
      try {
        rodarSemNode(code);
        return "SEM_ERRO";
      } catch (e) {
        return (e as Error).message;
      }
    };
    expect(erro(c)).toBe("HOST_NAO_CONFIGURADO");
    expect(erro(destino(c, "http://b2c-finance-homolog.vercel.app/api/v1/contract-automation"))).toBe("HOST_NAO_CONFIGURADO");
    expect(erro(destino(c, "https://b2c-finance-homolog.vercel.app:8443/api/v1/contract-automation"))).toBe("HOST_NAO_CONFIGURADO");
    expect(erro(destino(c, "https://user:senha@b2c-finance-homolog.vercel.app/api/v1/contract-automation"))).toBe("HOST_NAO_CONFIGURADO");
    const producao = destino(c, "https://finance.b2cgestao.com.br/api/v1/contract-automation").replace("'CONFIGURAR_HOST_DE_PRODUCAO'", "'finance.b2cgestao.com.br'");
    expect(erro(producao)).toBe("HOST_DE_PRODUCAO");
    // Só apiBase trocado para outro host: não é o destino autorizado.
    expect(erro(c.replace(PLACEHOLDER, HOMOLOG))).toBe("HOST_NAO_AUTORIZADO");
    expect(erro(destino(c, HOMOLOG).replace(`const apiBase = '${HOMOLOG}'`, "const apiBase = 'https://outro-projeto.vercel.app/api/v1/contract-automation'"))).toBe("HOST_NAO_AUTORIZADO");
  });

  it("nenhum nó Code dos workflows de contratos usa URL, URLSearchParams, require ou Buffer", () => {
    for (const a of ARQ) {
      for (const n of W[a].nodes.filter((x: any) => x.type === "n8n-nodes-base.code")) {
        const semComentarios = String(n.parameters.jsCode).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
        expect(semComentarios, `${a} / ${n.name}`).not.toMatch(/\bURL\b|URLSearchParams|\brequire\(|\bBuffer\b/);
      }
    }
  });

  it("a trava de ambiente das respostas também roda sem URL: staging segue, outro ambiente para", () => {
    const w = W["02-agentes.json"];
    const comTrava = w.nodes.find((n: any) => n.type === "n8n-nodes-base.code" && /AMBIENTE_INCORRETO/.test(n.parameters.jsCode));
    expect(comTrava).toBeTruthy();
    const trava = String(comTrava.parameters.jsCode).split("\n")[0];
    expect(() => vm.runInContext(`(function(){${trava}})()`, vm.createContext({ $input: { first: () => ({ json: { data: { environment: "production" } } }) } }))).toThrow("AMBIENTE_INCORRETO");
    expect(() => vm.runInContext(`(function(){${trava}})()`, vm.createContext({ $input: { first: () => ({ json: { data: { environment: "staging" } } }) } }))).not.toThrow();
  });

  it("o espelho aplicado na instância (sem URL) tem o mesmo comportamento do gerador", () => {
    const espelho = `const enabled = true;
if (!enabled) return [];
const apiBase = '${HOMOLOG}';
if (apiBase !== '${HOMOLOG}') throw new Error('HOST_NAO_AUTORIZADO');
return [{json:{apiBase,protocolVersion:'1',environment:'homologacao'}}];`;
    const gerador = destino(ligar(cfg(W["01-agenda.json"])), HOMOLOG);
    expect(JSON.parse(JSON.stringify(rodarSemNode(espelho)))).toEqual(JSON.parse(JSON.stringify(rodarSemNode(gerador))));
  });

  it("REGRESSÃO: a versão antiga (com new URL) quebra exatamente como na instância", () => {
    const antiga = `const enabled = true;\nif (!enabled) return [];\nconst apiBase = '${HOMOLOG}';\nconst u = new URL(apiBase);\nreturn [{json:{apiBase}}];`;
    expect(() => rodarSemNode(antiga)).toThrow(/URL is not defined/);
  });
});
