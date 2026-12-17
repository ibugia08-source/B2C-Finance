/**
 * LIGA OU DESLIGA a automação de contratos (feature flag `contract_automation`,
 * Etapa 9A). Com a flag DESLIGADA a agenda não cria tarefas novas; callbacks
 * (Clicksign, renderizador), histórico e tarefas já existentes são preservados
 * e continuam visíveis/conciliáveis — é o desligamento de emergência (C47).
 *
 * Só em LOCAL ou HOMOLOGAÇÃO (guarda F0.1). Produção é decisão do piloto, por
 * procedimento próprio.
 *
 *   APP_ENV=staging ALLOW_DESTRUCTIVE=true npx tsx scripts/contratos-automacao-flag.ts --on
 *   APP_ENV=staging ALLOW_DESTRUCTIVE=true npx tsx scripts/contratos-automacao-flag.ts --off
 */
import { loadEnv } from "./env";
import { assertDestructiveAllowed } from "./guard";
loadEnv();
assertDestructiveAllowed({ script: "scripts/contratos-automacao-flag.ts", allowEnvs: ["local", "staging"] });

const ligar = process.argv.includes("--on");
const desligar = process.argv.includes("--off");
if (ligar === desligar) {
  console.error("Escolha --on ou --off.");
  process.exit(1);
}

async function main() {
  const { prisma } = await import("@/lib/prisma");
  const { runWithoutScope } = await import("@/lib/auth/owner-scope");
  const { currentWorkspaceId } = await import("@/lib/services/workspace");
  const { AUTOMATION_FLAG } = await import("@/lib/contract-automation/engine");
  const workspaceId = await currentWorkspaceId();
  await runWithoutScope(async () =>
    prisma.featureFlag.upsert({
      where: { workspaceId_key: { workspaceId, key: AUTOMATION_FLAG } },
      create: { workspaceId, key: AUTOMATION_FLAG, enabled: ligar },
      update: { enabled: ligar },
    })
  );
  console.log(`\n  automação de contratos: ${ligar ? "LIGADA" : "DESLIGADA"} (workspace ${workspaceId.slice(0, 8)}…)`);
  if (desligar) console.log("  Callbacks, histórico e tarefas existentes ficam preservados; nada é cancelado no provedor.\n");
  await prisma.$disconnect();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
