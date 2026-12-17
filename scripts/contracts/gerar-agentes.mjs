/**
 * Gera src/lib/contract-automation/agent-assets.generated.ts a partir de
 * docs/contracts/agentes (prompts versionados + política comum + schema estrito + registro).
 * Versões anteriores ficam em docs/contracts/agentes/historico/<versão>.
 * Sem rede. Rode após atualizar os arquivos dos agentes:
 *   node scripts/contracts/gerar-agentes.mjs
 * O teste tests/contratos-automacao-workflows.test.ts confere a sincronia.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const raiz = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export function gerar() {
  const dir = join(raiz, "docs/contracts/agentes");
  const registry = JSON.parse(readFileSync(join(dir, "registry.json"), "utf8"));
  const schema = JSON.parse(readFileSync(join(dir, registry.schemaFile), "utf8"));
  // Política comum (b2c-contracts-2 em diante) vai ao fim de TODO perfil.
  const politica = registry.policyFile ? readFileSync(join(dir, registry.policyFile), "utf8").trim() : "";
  const chat = registry.chatPromptFile ? [readFileSync(join(dir, registry.chatPromptFile), "utf8").trim(), politica].filter(Boolean).join("\n\n") : "";
  const prompts = Object.fromEntries(
    registry.profiles.map((p) => [p.id, [readFileSync(join(dir, p.promptFile), "utf8").trim(), politica].filter(Boolean).join("\n\n")])
  );
  return `// GERADO por scripts/contracts/gerar-agentes.mjs a partir de docs/contracts/agentes.
// Não edite à mão: altere os arquivos de origem e gere de novo.
/* eslint-disable */
export const AGENT_REGISTRY = ${JSON.stringify(registry, null, 2)} as const;

export const AGENT_OUTPUT_SCHEMA = ${JSON.stringify(schema, null, 2)} as const;

export const AGENT_PROMPTS: Record<string, string> = ${JSON.stringify(prompts, null, 2)};

/** Respostas do chat (Etapa 6): consultivas, sem schema de alteração. */
export const AGENT_CHAT_PROMPT: string = ${JSON.stringify(chat)};
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(join(raiz, "src/lib/contract-automation/agent-assets.generated.ts"), gerar());
  console.log("✓ agent-assets.generated.ts atualizado");
}
