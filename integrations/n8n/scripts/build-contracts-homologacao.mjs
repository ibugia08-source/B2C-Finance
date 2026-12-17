#!/usr/bin/env node
/**
 * GERA OS WORKFLOWS DE CONTRATOS DE HOMOLOGAÇÃO (Etapa 9A).
 *
 *   node integrations/n8n/scripts/build-contracts-homologacao.mjs
 *
 * Fonte: integrations/n8n/contracts/0{1,2,3}-*.json (versão base, rascunho).
 * Saída: integrations/n8n/contracts/homologacao/0{0,1,2,3}-*.json.
 *
 * O que muda em relação à base (nada de segredo entra no JSON):
 *  · nomes "B2C Contratos HOMOLOG | …" e credenciais próprias da homologação
 *    (ids CONFIGURAR_* — escopos mínimos por workflow);
 *  · host do Finance de HOMOLOGAÇÃO (placeholder) com trava: o endereço precisa
 *    ser HTTPS, configurado, fora da lista de hosts de produção do nó e IGUAL ao
 *    destino autorizado — validado por texto (o Code do n8n não tem `URL`);
 *  · trava de ambiente: toda resposta do Finance precisa trazer
 *    `environment: "staging"` — falar com produção para a execução;
 *  · `enabled=false` continua (liga só depois do pré-voo e dos testes);
 *  · errorWorkflow → "00 Alertas de falha" (só códigos, sem dados pessoais);
 *  · retenção: nenhuma execução bem-sucedida/erro/manual guarda payload.
 * Limites: uma tarefa por execução; concorrência e tentativas ficam no
 * Finance (lease, CONTRACT_AI_MAX_CONCURRENCY, maxAttempts) — nenhum retry
 * HTTP cego no n8n.
 */
import { readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";

// fileURLToPath: `.pathname` mantinha "%20" em caminhos com espaço (ex.: "Bugia 2.0").
const DIR = fileURLToPath(new URL("../contracts/", import.meta.url));
const OUT = join(DIR, "homologacao");
const HOST = "https://configurar-finance-homologacao.invalid/api/v1/contract-automation";
const AMBIENTE = "staging";
const TRAVA_RESPOSTA = `const __amb=$input.first().json?.data?.environment; if(__amb!=='${AMBIENTE}') throw new Error('AMBIENTE_INCORRETO');\n`;
const CONSUMIDORES = ["Resumo sem dados pessoais", "Validar tarefa IA", "Validar contexto e modelo", "Resumo da tarefa IA", "Validar operação permitida", "Resumo da operação"];
const CRED = {
  CONFIGURAR_B2C_CONTRATOS_AGENDA: { id: "CONFIGURAR_B2C_CONTRATOS_HOMOLOG_AGENDA", name: "B2C Contratos HOMOLOG Agenda" },
  CONFIGURAR_B2C_CONTRATOS_IA: { id: "CONFIGURAR_B2C_CONTRATOS_HOMOLOG_IA", name: "B2C Contratos HOMOLOG IA" },
  CONFIGURAR_B2C_CONTRATOS_OPERACOES: { id: "CONFIGURAR_B2C_CONTRATOS_HOMOLOG_OPERACOES", name: "B2C Contratos HOMOLOG Operações" },
  CONFIGURAR_OPENAI_CONTRATOS: { id: "CONFIGURAR_OPENAI_CONTRATOS_HOMOLOG", name: "OpenAI Contratos HOMOLOG" },
};
const CONFIG = `// HOMOLOGAÇÃO: ligar só depois do pré-voo (npm run homologacao:preflight) e dos testes de endpoint.
// O executor Code do n8n NÃO tem o global URL ("URL is not defined", 21/10/2026): nada de new URL aqui.
const enabled = false;
if (!enabled) return [];
const apiBase = '${HOST}';
// Destino AUTORIZADO desta instância: o endereço HTTPS EXATO da homologação (o mesmo texto de apiBase).
const destinoAutorizado = '${HOST}';
// O NOME do host não prova ambiente (Supabase/Vercel usam ids opacos). Aqui só se
// recusa o que é certamente errado; a trava real é a resposta do Finance
// (environment === 'staging'), que só sai com a homologação autorizada.
const hostsDeProducao = ['CONFIGURAR_HOST_DE_PRODUCAO'];
const m = /^https:\\/\\/([a-z0-9-]+(?:\\.[a-z0-9-]+)+)(\\/[A-Za-z0-9._~\\/-]*)?$/.exec(apiBase);
if (!m || m[1].endsWith('.invalid')) throw new Error('HOST_NAO_CONFIGURADO');
if (hostsDeProducao.includes(m[1])) throw new Error('HOST_DE_PRODUCAO');
if (apiBase !== destinoAutorizado) throw new Error('HOST_NAO_AUTORIZADO');
return [{json:{apiBase,protocolVersion:'1',environment:'homologacao'}}];`;

const SETTINGS = {
  executionOrder: "v1",
  timezone: "America/Bahia",
  saveDataSuccessExecution: "none",
  saveDataErrorExecution: "none",
  saveManualExecutions: false,
  saveExecutionProgress: false,
  executionTimeout: 300,
  callerPolicy: "workflowsFromSameOwner",
  errorWorkflow: "CONFIGURAR_ID_WORKFLOW_ALERTAS_HOMOLOG",
};

mkdirSync(OUT, { recursive: true });
const arquivos = [["01-agenda.json", "agenda"], ["02-agentes.json", "agentes"], ["03-operacoes.json", "operacoes"]];
for (const [arq, chave] of arquivos) {
  const w = JSON.parse(readFileSync(join(DIR, arq), "utf8"));
  w.name = w.name.replace(/^B2C Contratos \|/, "B2C Contratos HOMOLOG |").replace(/\| RASCUNHO$/, "| HOMOLOGAÇÃO");
  w.active = false;
  w.settings = { ...SETTINGS };
  w.meta = { ...(w.meta ?? {}), b2cContracts: { ...(w.meta?.b2cContracts ?? {}), environment: "homologacao", basedOn: `contracts/${arq}`, status: "HOMOLOG_DRAFT", kind: chave } };
  for (const n of w.nodes) {
    // Só homologação: pedidos do editor não precisam aguardar o próximo minuto.
    // Uma reserva por execução; C47, limite de concorrência e backoff continuam no Finance.
    if (chave === "agentes" && n.type === "n8n-nodes-base.scheduleTrigger") n.parameters.rule.interval = [{ field: "cronExpression", expression: "*/20 * * * * *" }];
    if (n.name === "Configuração") n.parameters.jsCode = CONFIG;
    if (CONSUMIDORES.includes(n.name) && n.parameters?.jsCode && !n.parameters.jsCode.startsWith("const __amb")) n.parameters.jsCode = TRAVA_RESPOSTA + n.parameters.jsCode;
    for (const c of Object.values(n.credentials ?? {})) {
      const novo = CRED[c.id];
      if (novo) Object.assign(c, novo);
    }
    if (n.type === "n8n-nodes-base.stickyNote" && typeof n.parameters?.content === "string") {
      n.parameters.content = `**HOMOLOGAÇÃO** — host, credenciais e banco de homologação; trava de ambiente em cada resposta.\n\n${n.parameters.content}`;
    }
  }
  writeFileSync(join(OUT, arq), JSON.stringify(w, null, 2) + "\n");
}

// 00 — Alertas de falha (errorWorkflow dos três): só códigos, nunca mensagem/payload.
const sanitizar = `const e=$input.first().json||{};
const nomeWf=String(e.workflow?.name||'');
const workflow=/Agentes/i.test(nomeWf)?'agentes':/Opera|Drive|Clicksign/i.test(nomeWf)?'operacoes':'agenda';
const noBruto=String(e.execution?.lastNodeExecuted||e.execution?.error?.node?.name||'desconhecido');
const node=noBruto.replace(/[^A-Za-zÀ-ÿ0-9 ._—-]/g,'').slice(0,80)||'desconhecido';
const msg=String(e.execution?.error?.message||'');
const http=Number(e.execution?.error?.httpCode||e.execution?.error?.cause?.status||0)||null;
// Só CÓDIGOS dos próprios workflows (ex.: AMBIENTE_INCORRETO, LEASE_EXPIRED) ou HTTP_xxx; texto livre nunca sai.
const codigo=/^[A-Z][A-Z0-9_:.-]{2,79}$/.test(msg)?msg:(http?('HTTP_'+http):'ERRO_NAO_CLASSIFICADO');
return [{json:{protocolVersion:'1',executionId:String(e.execution?.id||'sem-id').replace(/[^A-Za-z0-9._:-]/g,'').slice(0,100)||'sem-id',workflow,node,errorCode:codigo,httpStatus:(http&&http>=100&&http<=599)?http:null,environment:'homologacao'}}];`;
const alertas = {
  name: "B2C Contratos HOMOLOG | 00 Alertas de falha | HOMOLOGAÇÃO",
  nodes: [
    { parameters: { content: "**HOMOLOGAÇÃO** — workflow de erro dos três workflows de contratos. Envia ao Finance só códigos (workflow, nó, código, HTTP). Nenhuma mensagem de erro, payload, documento, CPF ou token sai daqui." , height: 200, width: 380 }, id: "nota-alertas", name: "Sobre os alertas", type: "n8n-nodes-base.stickyNote", typeVersion: 1, position: [-420, -140] },
    { parameters: {}, id: "gatilho-erro", name: "Falha em workflow de contratos", type: "n8n-nodes-base.errorTrigger", typeVersion: 1, position: [-400, 120] },
    { parameters: { jsCode: CONFIG }, id: "config-alertas", name: "Configuração", type: "n8n-nodes-base.code", typeVersion: 2, position: [-180, 120] },
    { parameters: { jsCode: `const cfg=$input.first().json;\nconst e=$('Falha em workflow de contratos').first().json;\n` + sanitizar.replace("const e=$input.first().json||{};", "").replace("return [{json:{", "return [{json:{apiBase:cfg.apiBase,payload:{") .replace("environment:'homologacao'}}];", "environment:'homologacao'}}}];") }, id: "sanitizar", name: "Sanitizar alerta", type: "n8n-nodes-base.code", typeVersion: 2, position: [40, 120] },
    {
      parameters: {
        method: "POST", url: "={{ $json.apiBase }}/alerts", authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
        sendHeaders: true,
        headerParameters: { parameters: [
          { name: "X-B2C-Source", value: "n8n-contracts" },
          { name: "X-Request-Id", value: "={{ 'n8n-contracts-alert-' + $execution.id }}" },
          { name: "Idempotency-Key", value: "={{ 'contracts-alert-' + $json.payload.executionId + '-' + $json.payload.errorCode }}" },
        ] },
        sendBody: true, specifyBody: "json", jsonBody: "={{ JSON.stringify($json.payload) }}",
        options: { timeout: 20000 },
      },
      id: "registrar-alerta", name: "Registrar alerta no Finance", type: "n8n-nodes-base.httpRequest", typeVersion: 4.2, position: [260, 120], retryOnFail: false,
      credentials: { httpHeaderAuth: { id: "CONFIGURAR_B2C_CONTRATOS_HOMOLOG_AGENDA", name: "B2C Contratos HOMOLOG Agenda" } },
    },
  ],
  connections: {
    "Falha em workflow de contratos": { main: [[{ node: "Configuração", type: "main", index: 0 }]] },
    "Configuração": { main: [[{ node: "Sanitizar alerta", type: "main", index: 0 }]] },
    "Sanitizar alerta": { main: [[{ node: "Registrar alerta no Finance", type: "main", index: 0 }]] },
  },
  active: false,
  settings: { ...SETTINGS, errorWorkflow: undefined },
  id: null, versionId: null, pinData: {}, tags: [],
  meta: { b2cContracts: { version: "1", kind: "alertas", status: "HOMOLOG_DRAFT", environment: "homologacao", generatedBy: "integrations/n8n/scripts/build-contracts-homologacao.mjs" } },
};
delete alertas.settings.errorWorkflow;
writeFileSync(join(OUT, "00-alertas.json"), JSON.stringify(alertas, null, 2) + "\n");
console.log(`✔ 4 workflows de homologação em ${OUT}`);
