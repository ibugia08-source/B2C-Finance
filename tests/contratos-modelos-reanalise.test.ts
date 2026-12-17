import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * "ANALISAR ESTRUTURA DO ARQUIVO" SÓ NO RASCUNHO (31/10/2026) — banco de testes local, DOCX sintéticos.
 * Antes: a reanálise gravava `analysis` em versão de qualquer estado, sem auditoria nem conferência do
 * rascunho lido. Versão publicada/arquivada (histórico) não muda; no rascunho a gravação é condicional ao
 * que foi lido (mesmo token do editor), com auditoria na mesma transação — e não corre com publicar.
 */

const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  const tryPermission = async (p: string) => (sessao.viewer && hasPermission(sessao.viewer, p) ? sessao.viewer : null);
  return {
    can: (v: any, p: string) => !!v && hasPermission(v, p),
    tryPermission,
    requirePermission: async (p: string) => {
      const v = await tryPermission(p);
      if (!v) throw new Error("NEXT_REDIRECT /acesso-restrito");
      return v;
    },
    getViewer: async () => sessao.viewer,
    requirePagePermission: async () => sessao.viewer,
    NO_PERMISSION: { ok: false, error: "Você não tem permissão para esta ação — fale com o administrador." },
  };
});
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
// Ganchos: outra operação "entra" enquanto a reanálise lê o arquivo; auditoria que falha.
const gancho = vi.hoisted(() => ({ duranteLeitura: null as null | (() => Promise<unknown>), falharAuditoria: false }));
vi.mock("@/lib/storage", async (orig) => {
  const real = await orig<typeof import("@/lib/storage")>();
  return {
    ...real,
    getFile: async (...a: Parameters<typeof real.getFile>) => {
      const buf = await real.getFile(...a);
      const f = gancho.duranteLeitura;
      if (f) {
        gancho.duranteLeitura = null;
        await f();
      }
      return buf;
    },
  };
});
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditUpdate: async (...a: Parameters<typeof real.auditUpdate>) => {
      if (gancho.falharAuditoria && a[1] === "ContractTemplateVersion") throw new Error("auditoria indisponível (teste)");
      return real.auditUpdate(...a);
    },
  };
});

import { createHash, randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, limparArquivos } from "./support/contracts";
import { createContractTemplate } from "@/lib/actions/contract-templates";
import { reanalyzeTemplateVersionAction } from "@/lib/actions/contract-integrations";
import { createDraftFromPublished, publishTemplateVersion, reanalyzeTemplateVersion, updateTemplateVersionDraft, RASCUNHO_MUDOU } from "@/lib/contracts/template-versions";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let A: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });
const admin = (o: TestOwner) => ({ id: o.id, name: "Admin", email: o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] });
const TEXTO = ["CONTRATANTE: {{Nome da empresa}}, CNPJ {{CNPJ}}.", "Fica eleito o foro da {{Foro}}."];

function form(buf: Buffer) {
  const fd = new FormData();
  fd.set("file", new File([new Uint8Array(buf)], "modelo-ficticio.docx", { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" }));
  fd.set("name", `Modelo reanálise ${randomBytes(2).toString("hex")}`);
  fd.set("expectedFileHash", sha(buf));
  return fd;
}
const versao = (id: string) => runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id } }));
const versoes = (templateId: string) => runWithoutScope(async () => prisma.contractTemplateVersion.findMany({ where: { templateId }, orderBy: { version: "asc" } }));
const auditorias = (id: string) => runWithoutScope(async () => prisma.auditLog.count({ where: { entity: "ContractTemplateVersion", entityId: id } }));
/** Versão gravada antes da análise de estrutura existir (backfill antigo): é quando o botão aparece. */
const semEstrutura = (id: string) =>
  runWithoutScope(async () => {
    const v = await prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id } });
    const { structure: _s, ...resto } = v.analysis as any;
    return prisma.contractTemplateVersion.update({ where: { id }, data: { analysis: resto } });
  });
async function rascunho() {
  const r = await asOwner(A, () => createContractTemplate(form(docx(TEXTO))));
  if (!r.ok) throw new Error(r.error);
  const [v] = await versoes(r.id);
  // Texto fixo do foro: exigido para publicar.
  const comForo = (v.variables as any[]).map((x) => (x.rawName === "Foro" ? { ...x, fixedValue: "Comarca de Cidade Fictícia Ômega/PI" } : x));
  const s = await asOwner(A, () => updateTemplateVersionDraft(v.id, { variables: comForo }, actor(A)));
  if (!s.ok) throw new Error(s.error);
  return { templateId: r.id, v: await semEstrutura(v.id) };
}

beforeAll(async () => {
  A = await createOwner();
  sessao.viewer = admin(A);
});
afterEach(() => {
  gancho.duranteLeitura = null;
  gancho.falharAuditoria = false;
});
afterAll(async () => {
  sessao.viewer = null;
  await destroyOwner(A);
  await limparArquivos();
});

describe("reanálise: versões publicadas e arquivadas não mudam", () => {
  it("PUBLICADA e ARQUIVADA recusadas: analysis, updatedAt e trilha iguais", async () => {
    const { templateId, v } = await rascunho();
    expect((await asOwner(A, () => publishTemplateVersion(v.id, actor(A)))).ok).toBe(true);
    const pub = await semEstrutura(v.id);
    const aud = await auditorias(v.id);
    const r1 = await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A)));
    expect(r1).toMatchObject({ ok: false, code: "NOT_DRAFT", error: expect.stringMatching(/só o rascunho/i) });
    const pub2 = await versao(v.id);
    expect([pub2.status, pub2.updatedAt.toISOString(), JSON.stringify(pub2.analysis)]).toEqual(["PUBLISHED", pub.updatedAt.toISOString(), JSON.stringify(pub.analysis)]);
    expect(await auditorias(v.id)).toBe(aud);

    // Nova versão publicada: a v1 vira ARQUIVADA, e também não é reanalisada.
    const t = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: templateId } }));
    expect((await asOwner(A, () => createDraftFromPublished({ template: t, actor: actor(A) }))).ok).toBe(true);
    const [, v2] = await versoes(templateId);
    expect((await asOwner(A, () => publishTemplateVersion(v2.id, actor(A)))).ok).toBe(true);
    const arq = await semEstrutura(v.id);
    expect(arq.status).toBe("ARCHIVED");
    expect(await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A)))).toMatchObject({ ok: false, code: "NOT_DRAFT" });
    const arq2 = await versao(v.id);
    expect([arq2.updatedAt.toISOString(), JSON.stringify(arq2.analysis)]).toEqual([arq.updatedAt.toISOString(), JSON.stringify(arq.analysis)]);
  });
});

describe("reanálise do rascunho: gravação condicional e auditada", () => {
  it("rascunho: grava a estrutura, devolve o token DESTA gravação e audita", async () => {
    const { v } = await rascunho();
    const aud = await auditorias(v.id);
    const r = await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A), { expectedUpdatedAt: v.updatedAt.toISOString() }));
    expect(r).toMatchObject({ ok: true, updatedAt: expect.any(String) });
    const depois = await versao(v.id);
    expect((depois.analysis as any).structure).toBeTruthy();
    expect(depois.updatedAt.toISOString()).toBe((r as any).updatedAt);
    expect(depois.updatedAt.getTime()).toBeGreaterThan(v.updatedAt.getTime());
    expect(JSON.stringify([depois.variables, depois.blocks, depois.acknowledgedStatics])).toBe(JSON.stringify([v.variables, v.blocks, v.acknowledgedStatics]));
    expect(await auditorias(v.id)).toBe(aud + 1);
    // Publicar com o token de ANTES da reanálise é recusado; com o devolvido, publica.
    expect(await asOwner(A, () => publishTemplateVersion(v.id, actor(A), { expectedUpdatedAt: v.updatedAt.toISOString() }))).toMatchObject({ ok: false, code: "DRAFT_CHANGED" });
    expect((await asOwner(A, () => publishTemplateVersion(v.id, actor(A), { expectedUpdatedAt: (r as any).updatedAt }))).ok).toBe(true);
  });

  it("token antigo (rascunho alterado depois que a tela carregou): recusa sem gravar", async () => {
    const { v } = await rascunho();
    const antigo = new Date(v.updatedAt.getTime() - 1000).toISOString();
    expect(await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A), { expectedUpdatedAt: antigo }))).toMatchObject({ ok: false, code: "DRAFT_CHANGED", error: RASCUNHO_MUDOU });
    const d = await versao(v.id);
    expect([d.updatedAt.toISOString(), JSON.stringify(d.analysis)]).toEqual([v.updatedAt.toISOString(), JSON.stringify(v.analysis)]);
  });

  it("corrida com publicar: publicada no meio da reanálise → reanálise recusada, publicada intacta", async () => {
    const { v } = await rascunho();
    gancho.duranteLeitura = async () => {
      const p = await publishTemplateVersion(v.id, actor(A));
      if (!p.ok) throw new Error(p.error);
    };
    const r = await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A)));
    expect(r).toMatchObject({ ok: false, code: "DRAFT_CHANGED" });
    const pub = await versao(v.id);
    expect(pub.status).toBe("PUBLISHED");
    expect((pub.analysis as any).structure).toBeUndefined(); // a análise publicada é a de antes
  });

  it("corrida com outro salvamento do rascunho: a escrita do outro editor fica; a reanálise é recusada", async () => {
    const { v } = await rascunho();
    gancho.duranteLeitura = async () => {
      await runWithoutScope(async () => prisma.contractTemplateVersion.update({ where: { id: v.id }, data: { notes: "salvo em outra aba" } }));
    };
    expect(await asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A), { expectedUpdatedAt: v.updatedAt.toISOString() }))).toMatchObject({ ok: false, code: "DRAFT_CHANGED" });
    const d = await versao(v.id);
    expect(d.notes).toBe("salvo em outra aba");
    expect((d.analysis as any).structure).toBeUndefined();
  });

  it("auditoria falha → análise não gravada", async () => {
    const { v } = await rascunho();
    gancho.falharAuditoria = true;
    await expect(asOwner(A, () => reanalyzeTemplateVersion(v.id, actor(A)))).rejects.toThrow(/auditoria/);
    const d = await versao(v.id);
    expect([d.updatedAt.toISOString(), JSON.stringify(d.analysis)]).toEqual([v.updatedAt.toISOString(), JSON.stringify(v.analysis)]);
  });

  it("ação da tela: envia o token do editor e a pessoa; publicada recusada pela ação também", async () => {
    const { v } = await rascunho();
    const r: any = await asOwner(A, () => reanalyzeTemplateVersionAction(v.id, v.updatedAt.toISOString()));
    expect(r).toMatchObject({ ok: true, updatedAt: expect.any(String) });
    const ultima = await runWithoutScope(async () => prisma.auditLog.findFirstOrThrow({ where: { entity: "ContractTemplateVersion", entityId: v.id }, orderBy: { createdAt: "desc" } }));
    expect(ultima).toMatchObject({ actorId: A.id, actorEmail: A.email, reason: "Rascunho reanalisado" });
    expect(await asOwner(A, () => reanalyzeTemplateVersionAction(v.id, v.updatedAt.toISOString()))).toMatchObject({ ok: false, code: "DRAFT_CHANGED" });
    expect((await asOwner(A, () => publishTemplateVersion(v.id, actor(A)))).ok).toBe(true);
    expect(await asOwner(A, () => reanalyzeTemplateVersionAction(v.id, r.updatedAt))).toMatchObject({ ok: false, code: "NOT_DRAFT" });
  });
});
