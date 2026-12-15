import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { randomUUID } from "crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { prisma, runWithoutScope, createOwner, destroyOwner, type TestOwner } from "./support/db";
import type { Principal } from "@/lib/auth/owner-scope";

/**
 * FASE 2 — MÓDULOS OCULTOS (plano de reestruturação, 3.2/3.3).
 *
 * Ocultar = sair do menu/paleta e a PÁGINA mostrar "Módulo oculto". A API
 * desses módulos continua respondendo e religar via FeatureFlag devolve o
 * item ao menu. Nenhum dado é apagado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { NAV_AREAS, visibleAreas, type UserLike } from "@/components/nav-items";
import { visibleCommands } from "@/lib/commands";
import { MODULOS, resolverModulos, estadoPadrao } from "@/lib/modulos";
import { estadoDosModulos, definirModuloVisivel } from "@/lib/modulos-server";
import { currentWorkspaceId } from "@/lib/services/workspace";
import { criarIntegracao } from "@/lib/services/service-accounts";
import * as upsellsRoute from "@/app/api/v1/upsells/route";

const OCULTAS = [
  "/upsell", "/servicos", "/ofertas", "/dre", "/regras",
  "/configuracoes/emails", "/configuracoes/relatorios",
];
const AVANCADO = [
  "/fechamento", "/fechamento/fotografia", "/projecoes", "/comparativo", "/avaliacoes",
  "/retencao", "/rotina", "/rotina/semana", "/assistente", "/notificacoes",
];

const adminUser = (modulos?: Record<string, boolean>): UserLike => ({
  name: "Admin", email: "a@x", role: "ADMIN", permissions: [], modulos,
});
const hrefs = (u: UserLike) => visibleAreas(u).flatMap((a) => a.pages.map((p) => p.href));

describe("menu e paleta escondem os módulos ocultos por padrão", () => {
  it("nenhum dos 7 módulos aparece no menu, nem para o ADMIN", () => {
    const vis = hrefs(adminUser());
    for (const h of OCULTAS) expect(vis).not.toContain(h);
    // As páginas continuam declaradas (religáveis).
    const todas = NAV_AREAS.flatMap((a) => a.pages.map((p) => p.href));
    for (const h of OCULTAS) expect(todas).toContain(h);
  });

  it("usuário comum com a permissão também não vê", () => {
    const u: UserLike = {
      name: "U", email: "u@x", role: "USER",
      permissions: ["upsell.visualizar", "contabil.visualizar", "regras.visualizar"],
    };
    const vis = hrefs(u);
    expect(vis).not.toContain("/upsell");
    expect(vis).not.toContain("/dre");
    expect(vis).not.toContain("/regras");
  });

  it("a paleta de comandos segue o mesmo filtro", () => {
    const ids = visibleCommands(adminUser()).map((c) => c.href);
    for (const h of OCULTAS) expect(ids).not.toContain(h);
    expect(ids).toContain("/cobrancas");
  });

  it("candidatos fracos NÃO foram ocultados: estão no grupo Avançado, recolhido", () => {
    const av = visibleAreas(adminUser()).find((a) => a.key === "avancado");
    expect(av?.collapsed).toBe(true);
    expect(av?.pages.map((p) => p.href).sort()).toEqual([...AVANCADO].sort());
  });
});

describe("religar volta a mostrar", () => {
  it("flag modulo.<chave> ligada → aparece no menu e na paleta", () => {
    const estado = resolverModulos({ "modulo.upsell": true, "modulo.dre": true });
    expect(hrefs(adminUser(estado))).toEqual(expect.arrayContaining(["/upsell", "/dre"]));
    expect(hrefs(adminUser(estado))).not.toContain("/regras");
    expect(visibleCommands(adminUser(estado)).map((c) => c.href)).toContain("/upsell");
  });

  it("B2C_MODULOS_VISIVEIS religa; linha em FeatureFlag tem precedência", () => {
    const env = resolverModulos({}, "regras, emails");
    expect(env.regras).toBe(true);
    expect(env.emails).toBe(true);
    expect(env.upsell).toBe(false);
    expect(resolverModulos({}, "*").planos).toBe(true);
    expect(resolverModulos({ "modulo.regras": false }, "regras").regras).toBe(false);
  });

  it("grupo.avancado desligado tira só o grupo do menu", () => {
    const estado = resolverModulos({ "grupo.avancado": false });
    expect(visibleAreas(adminUser(estado)).some((a) => a.key === "avancado")).toBe(false);
    expect(estadoPadrao().avancado).toBe(true);
  });
});

describe("guarda nas páginas, nunca na API", () => {
  const ler = (p: string) => readFileSync(join(process.cwd(), p), "utf8");
  const arquivos = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? arquivos(p) : [p];
    });

  it("cada módulo oculto tem a guarda na página da rota", () => {
    for (const m of MODULOS.filter((x) => x.tipo === "modulo")) {
      for (const rota of m.rotas) {
        const f = `src/app${rota}/page.tsx`;
        expect(existsSync(f), f).toBe(true);
        expect(ler(f)).toContain(`guardaDeModulo("${m.chave}")`);
      }
    }
  });

  it("nenhuma rota de API importa a guarda de módulo", () => {
    const comGuarda = arquivos(join(process.cwd(), "src/app/api")).filter((f) =>
      /modulo-oculto|lib\/modulos/.test(readFileSync(f, "utf8"))
    );
    expect(comGuarda).toEqual([]);
  });
});

describe("banco local: flag gravada + auditoria + API segue respondendo", () => {
  const TAG = randomUUID().slice(0, 6);
  let A: TestOwner;
  let ws: string;
  let antes: { key: string; enabled: boolean }[] = [];

  beforeAll(async () => {
    A = await createOwner();
    ws = await currentWorkspaceId();
    antes = await runWithoutScope(async () =>
      prisma.featureFlag.findMany({ where: { workspaceId: ws, key: "modulo.upsell" }, select: { key: true, enabled: true } })
    );
  });
  afterAll(async () => {
    // Devolve a flag ao estado anterior (sem apagar dado de ninguém).
    await runWithoutScope(async () => {
      if (antes.length === 0) await prisma.featureFlag.deleteMany({ where: { workspaceId: ws, key: "modulo.upsell" } });
      else await prisma.featureFlag.updateMany({ where: { workspaceId: ws, key: "modulo.upsell" }, data: { enabled: antes[0].enabled } });
    });
    await destroyOwner(A);
  });

  it("religar e ocultar gravam FeatureFlag e AuditLog", async () => {
    await definirModuloVisivel("upsell", true, { actorEmail: `teste-${TAG}@x`, reason: `teste ${TAG}` });
    expect((await estadoDosModulos(ws)).upsell).toBe(true);
    await definirModuloVisivel("upsell", false, { actorEmail: `teste-${TAG}@x`, reason: `teste ${TAG}` });
    expect((await estadoDosModulos(ws)).upsell).toBe(false);

    const trilha = await runWithoutScope(async () =>
      prisma.auditLog.findMany({ where: { entity: "FeatureFlag", reason: `teste ${TAG}`, field: "enabled" } })
    );
    expect(trilha.map((t) => t.newValue)).toEqual(expect.arrayContaining(["true", "false"]));
  });

  it("com o módulo Upsell oculto, GET /api/v1/upsells continua respondendo", async () => {
    expect((await estadoDosModulos(ws)).upsell).toBe(false);
    const principal: Principal = {
      kind: "user", origin: "UI",
      user: { id: A.id, name: "Admin", email: A.email, role: "ADMIN", permissions: [], workspaceOwnerId: null },
    };
    const r = await criarIntegracao({ ownerId: A.id, principal }, { name: `mod-${TAG}`, scopes: ["upsells.read"], expiresInDays: null });
    if (!r.ok) throw new Error(r.error);
    const res = await upsellsRoute.GET(
      new Request("http://localhost/api/v1/upsells", { headers: { authorization: `Bearer ${r.token}` } })
    );
    expect(res.status).toBe(200);
  });
});
