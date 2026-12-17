import { AsyncLocalStorage } from "async_hooks";

/**
 * Contexto de "dono" (multiusuário) por requisição/execução.
 *
 * A extensão do Prisma (em lib/prisma.ts) usa este contexto para injetar
 * automaticamente `ownerId` em toda leitura/criação das entidades privadas —
 * garantindo que cada usuário só veja/crie os próprios dados, sem precisar
 * passar ownerId manualmente em cada query.
 *
 * Fontes do dono, nesta ordem:
 *   1. contexto explícito (runWithOwner) — usado por jobs sem
 *      sessão e por scripts;
 *   2. sessão do usuário logado (cookie), resolvida sob demanda.
 */

/**
 * QUEM está agindo nesta execução (27/09/2026 — preparação da API).
 *
 * A sessão do navegador era a única fonte de identidade; uma chamada de
 * máquina (API, webhook, job) não tem cookie. O principal diz, sem cookie:
 *  · "user"   — uma pessoa (interface hoje; API com delegação no futuro).
 *    `getCurrentUser`, as guardas dos motores e a auditoria usam este
 *    usuário como se fosse o da sessão — mesmo RBAC, mesmo recorte.
 *  · "system" — o próprio sistema (webhook, cron, script). Não há pessoa,
 *    então não há permissão de pessoa a conferir; a auditoria sai com a
 *    origem certa em vez de "UI".
 */
export type PrincipalUser = {
  id: string;
  name: string;
  email: string;
  role: string;
  permissions: { permission: string; enabled: boolean }[];
  workspaceOwnerId: string | null;
};

/**
 * Conta de serviço da API (28/09/2026 — docs/API_AUTHENTICATION.md). Quando
 * presente num principal "system", ele NÃO é mais "o sistema pode tudo": o
 * que ele pode é exatamente a lista de scopes (ver `scopePermite`).
 */
export type PrincipalServiceAccount = { id: string; name: string; scopes: string[] };

export type Principal =
  | { kind: "user"; user: PrincipalUser; origin: "UI" | "API" }
  | {
      kind: "system";
      name: string;
      origin: "JOB" | "API" | "IMPORT";
      serviceAccount?: PrincipalServiceAccount;
    };

export type OwnerContext = {
  ownerId: string | null;
  /** true → ignora o escopo (scripts de manutenção / seed). */
  bypass?: boolean;
  /** Quem age (ver `Principal`). Ausente = a sessão do cookie decide. */
  principal?: Principal;
};

// SINGLETON GLOBAL de propósito: em dev o bundler pode instanciar este
// módulo mais de uma vez (camadas de compilação distintas). Com duas
// instâncias, runWithOwner escreve num AsyncLocalStorage e a extensão do
// Prisma lê noutro — dentro de unstable_cache (onde cookies() lança) o
// escopo caía no fail-closed e TODA métrica cacheada zerava. Ancorar o
// storage em globalThis garante UMA instância por processo (produção
// já era única; segue idêntica).
const g = globalThis as unknown as { __b2cOwnerScope?: AsyncLocalStorage<OwnerContext> };
const storage = (g.__b2cOwnerScope ??= new AsyncLocalStorage<OwnerContext>());

/**
 * Executa `fn` com um dono fixado (jobs sem sessão, testes, migração).
 *
 * ATENÇÃO: passe uma função `async` que faça `await` das queries DENTRO
 * dela. Retornar uma PrismaPromise sem await (`() => prisma.x.create(...)`)
 * faz a query executar FORA do contexto do AsyncLocalStorage — o dono não
 * resolve e o escopo cai no fail-closed (`__no_owner__`).
 */
export function runWithOwner<T>(ownerId: string | null, fn: () => Promise<T>): Promise<T> {
  // O principal de fora continua valendo (ex.: ownerCached dentro de uma
  // chamada de sistema): trocar o dono não troca QUEM age.
  return storage.run({ ownerId, principal: storage.getStore()?.principal }, fn);
}

/**
 * Executa `fn` com dono E principal explícitos — a porta de entrada de toda
 * execução sem sessão de navegador (webhook, cron, futura API).
 */
export function runWithPrincipal<T>(
  ownerId: string,
  principal: Principal,
  fn: () => Promise<T>
): Promise<T> {
  return storage.run({ ownerId, principal }, fn);
}

/** Principal de sistema (webhook, cron, script). */
export function systemPrincipal(name: string, origin: "JOB" | "API" | "IMPORT" = "JOB"): Principal {
  return { kind: "system", name, origin };
}

/** Principal declarado nesta execução (undefined = decide a sessão). */
export function getPrincipal(): Principal | undefined {
  return storage.getStore()?.principal;
}

/** Executa `fn` ignorando totalmente o escopo (acesso completo). */
export function runWithoutScope<T>(fn: () => Promise<T>): Promise<T> {
  return storage.run({ ownerId: null, bypass: true }, fn);
}

export function getOwnerContext(): OwnerContext | undefined {
  return storage.getStore();
}

/**
 * Resolve o dono efetivo para a query atual:
 *   - contexto explícito (runWithOwner) tem prioridade;
 *   - senão, lê o uid do cookie de sessão (sem tocar o banco → barato e sem
 *     recursão dentro da extensão do Prisma).
 * Retorna null quando não há sessão (fora de request, build, webhook sem contexto).
 */
export async function resolveOwnerId(): Promise<string | null> {
  const ctx = storage.getStore();
  if (ctx) return ctx.ownerId; // explícito (inclui null intencional)

  try {
    const { cookies } = await import("next/headers");
    const { SESSION_COOKIE, verifySessionToken } = await import("./session");
    const token = (await cookies()).get(SESSION_COOKIE)?.value;
    const payload = verifySessionToken(token);
    if (!payload) return null;
    // Equipe/workspace: o claim `own` aponta para o dono dos dados que o
    // usuário enxerga (fixado no login). Tokens antigos não têm o claim →
    // cai no próprio uid, preservando o comportamento pré-equipe.
    return payload.own ?? payload.uid;
  } catch {
    return null;
  }
}
