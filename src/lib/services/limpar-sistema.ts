import { prisma } from "@/lib/prisma";
import { runWithoutScope } from "@/lib/auth/owner-scope";

/**
 * LIMPEZA TOTAL DO SISTEMA — serviço de domínio.
 *
 * Zera os DADOS DE OPERAÇÃO preservando o que faz o sistema funcionar e a
 * configuração que o dono montou. É a mesma regra do scripts/inicio-limpo.ts
 * — e a lista mora AQUI, numa fonte única, exatamente porque uma lista
 * dessas divergindo entre script e botão seria o pior tipo de bug.
 *
 * A conferência roda NOS DOIS SENTIDOS: movimento zerado E estrutura com as
 * mesmas contagens de antes — só verificar que o movimento sumiu deixaria
 * passar o caso ruim: o CASCADE do banco levar junto uma tabela de estrutura.
 */

/** O que FICA. Apagar qualquer uma destas produz um sistema quebrado. */
export const ESTRUTURA = new Set([
  "_prisma_migrations",
  // Quem entra e o que cada um pode
  "User",
  "UserPermission",
  // Organização
  "Workspace",
  "LegalEntity",
  "Agency",
  "EconomicGroup",
  // Motor contábil e de métricas
  "AccountingAccount",
  "PostingRule",
  "MetricDefinition",
  "FeatureFlag",
  // Configuração que o dono montou e não quer remontar
  "Category",
  "CategorizationRule",
  "ContractTemplate",
  "ImportTemplate",
  "SavedView",
  "AISetting",
  "AnnualTarget",
]);

export type ResultadoLimpeza =
  | {
      ok: true;
      tabelasApagadas: number;
      registrosApagados: number;
      estrutura: { tabelas: number; registros: number };
    }
  | { ok: false; error: string; estruturaPerdida?: string[] };

/**
 * Contagem por tabela (SÓ LEITURA) — a prévia que a tela mostra antes da
 * confirmação: o que sai (movimento) e o que fica (estrutura).
 */
export async function contagemParaLimpeza(): Promise<{
  apagar: { tabela: string; registros: number }[];
  manter: { tabela: string; registros: number }[];
}> {
  return runWithoutScope(async () => {
    const tables: { tablename: string }[] = await prisma.$queryRawUnsafe(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const apagar: { tabela: string; registros: number }[] = [];
    const manter: { tabela: string; registros: number }[] = [];
    for (const { tablename: t } of tables) {
      const r: any = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "${t}"`);
      const linha = { tabela: t, registros: Number(r[0]?.n ?? 0) };
      (ESTRUTURA.has(t) ? manter : apagar).push(linha);
    }
    return { apagar, manter };
  });
}

export async function limparSistema(opts: {
  actorEmail: string | null;
  /** Data do backup confirmada pelo administrador ("AAAA-MM-DD"). */
  backupConfirmadoEm?: string | null;
}): Promise<ResultadoLimpeza> {
  // Trava de ambiente TAMBÉM no serviço (defesa em profundidade, plano 4.6):
  // em produção não apaga nada, venha o pedido de onde vier.
  const { ehProducao, MSG_PRODUCAO } = await import("@/lib/limpar-sistema-guarda");
  if (ehProducao()) return { ok: false, error: MSG_PRODUCAO };
  return runWithoutScope(async () => {
    const tables: { tablename: string }[] = await prisma.$queryRawUnsafe(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
    );
    const nomes = tables.map((t) => t.tablename);
    // Etapa 9A: em PRODUÇÃO, assinatura com evidência e conciliação confirmada são
    // prova jurídica/financeira — a limpeza geral não as apaga (decisão própria, fora do app).
    const { effectiveEnv } = await import("@/lib/env/environment");
    if (effectiveEnv() === "production") {
      const existe = async (t: string, cond: string) =>
        nomes.includes(t) ? Number(((await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "${t}" WHERE ${cond}`)) as any)[0]?.n ?? 0) : 0;
      const provas =
        (await existe("ContractSignatureEnvelope", `"state" = 'COMPLETED'`)) +
        (await existe("ContractDocumentVersion", `"status" = 'SIGNED'`)) +
        (await existe("ContractFinancialReconciliation", `"state" = 'CONFIRMED'`));
      if (provas > 0) {
        return { ok: false, error: `Limpeza recusada em produção: há ${provas} registro(s) de contrato assinado ou conciliação confirmada. Esses registros não são apagados pelo sistema.` };
      }
    }
    const apagar = nomes.filter((t) => !ESTRUTURA.has(t));
    const manter = nomes.filter((t) => ESTRUTURA.has(t));

    const contar = async (t: string) => {
      const r: any = await prisma.$queryRawUnsafe(`SELECT COUNT(*)::int AS n FROM "${t}"`);
      return Number(r[0]?.n ?? 0);
    };
    const antes: Record<string, number> = {};
    for (const t of nomes) antes[t] = await contar(t);
    const registrosApagados = apagar.reduce((s, t) => s + antes[t], 0);
    const registrosEstrutura = manter.reduce((s, t) => s + antes[t], 0);

    await prisma.$executeRawUnsafe(
      `TRUNCATE TABLE ${apagar.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`
    );

    let sobrou = 0;
    for (const t of apagar) sobrou += await contar(t);
    const perdidas: string[] = [];
    for (const t of manter) {
      const agora = await contar(t);
      if (agora !== antes[t]) perdidas.push(`${t}: ${antes[t]} → ${agora}`);
    }
    if (perdidas.length > 0 || sobrou > 0) {
      return {
        ok: false,
        error:
          sobrou > 0
            ? `Sobraram ${sobrou} registro(s) de movimento — a limpeza não completou.`
            : "O banco levou junto tabela(s) de ESTRUTURA — restaure o backup mais recente antes de usar o sistema.",
        estruturaPerdida: perdidas,
      };
    }

    // Primeiro registro do sistema recém-limpo: QUEM limpou e quando. O
    // AuditLog acabou de ser zerado — este é o marco zero da nova história.
    const { auditEvent } = await import("@/lib/audit");
    await auditEvent(prisma, "Sistema", "workspace", "DELETE", {
      origin: "UI",
      reason:
        "Limpeza total pelo botão de Configurações — dados de operação zerados." +
        (opts.backupConfirmadoEm
          ? ` Backup confirmado pelo administrador: feito em ${opts.backupConfirmadoEm}.`
          : ""),
      actorEmail: opts.actorEmail,
    });

    return {
      ok: true,
      tabelasApagadas: apagar.length,
      registrosApagados,
      estrutura: { tabelas: manter.length, registros: registrosEstrutura },
    };
  });
}
