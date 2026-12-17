/** Prepara cópias INATIVAS e separadas dos workflows validados; não conecta ao n8n. */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
const source = fileURLToPath(new URL("../contracts/homologacao/", import.meta.url));
export const FILES = ["00-alertas.json", "01-agenda.json", "02-agentes.json", "03-operacoes.json"];
const base = "https://finance.b2cgestao.com.br/api/v1/contract-automation";
const config = `// PRODUÇÃO: rascunho INATIVO. Habilitar somente após aprovação da implantação e credenciais próprias.
const enabled = false;
if (!enabled) return [];
const apiBase = '${base}';
const destinoAutorizado = '${base}';
if (apiBase !== destinoAutorizado) throw new Error('HOST_NAO_AUTORIZADO');
return [{json:{apiBase,protocolVersion:'1',environment:'production'}}];`;

export function productionWorkflow(original) {
  // Nomes e referências de credenciais são independentes; nenhum segredo é copiado.
  const text = JSON.stringify(original).replaceAll('HOMOLOGAÇÃO', 'PRODUÇÃO').replaceAll('HOMOLOG_DRAFT', 'PRODUCTION_DRAFT')
    .replaceAll('HOMOLOG', 'PRODUCAO').replaceAll('homologacao', 'production')
    .replaceAll("__amb!=='staging'", "__amb!=='production'");
  const workflow = JSON.parse(text);
  workflow.active = false;
  delete workflow.id;
  delete workflow.versionId;
  delete workflow.pinData;
  workflow.settings = { ...workflow.settings, saveDataSuccessExecution: 'none', saveDataErrorExecution: 'none', saveManualExecutions: false, saveExecutionProgress: false };
  workflow.meta = { b2cContracts: { environment: 'production', status: 'PRODUCTION_DRAFT', generatedBy: 'build-contracts-producao.mjs' } };
  const node = workflow.nodes.find((n) => n.name === 'Configuração');
  if (!node) throw Error('CONFIG_NODE_MISSING');
  node.parameters.jsCode = config;
  // O alerta declara o ambiente no vocabulário do AlertBody (homologacao | producao), não no de effectiveEnv;
  // a troca genérica acima deixaria "production" e a rota responderia 400.
  const alerta = workflow.nodes.find((n) => n.name === 'Sanitizar alerta');
  if (alerta) {
    const antes = alerta.parameters.jsCode;
    alerta.parameters.jsCode = antes.replace("environment:'production'}", "environment:'producao'}");
    if (alerta.parameters.jsCode === antes) throw Error('ALERT_ENVIRONMENT_MISSING');
  }
  for (const n of workflow.nodes) {
    if (n.type === 'n8n-nodes-base.stickyNote') n.parameters.content = 'PRODUÇÃO — rascunho inativo. Usar contas de serviço e credenciais próprias; liberar somente após conferência do ambiente, banco, callbacks e aprovação humana. Nenhum convite ou aprovação é autorizado por este arquivo.';
    for (const credential of Object.values(n.credentials ?? {})) {
      if (!credential.id.startsWith('CONFIGURAR_')) throw Error('CREDENTIAL_MUST_BE_PLACEHOLDER');
    }
  }
  if (/configurar-finance-homolog|b2c-finance-homolog|__amb!==.?staging/.test(JSON.stringify(workflow))) throw Error('STAGING_REFERENCE');
  return workflow;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dest = process.argv[2];
  if (!dest) throw Error('Informe uma pasta local para as cópias inativas. Nada será importado no n8n.');
  mkdirSync(dest, { recursive: true });
  for (const file of FILES) writeFileSync(join(dest, file), JSON.stringify(productionWorkflow(JSON.parse(readFileSync(join(source, file), 'utf8'))), null, 2) + '\n');
  console.log('4 workflows inativos preparados localmente; nenhuma chamada ao n8n.');
}
