import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * NOVO MODELO DE CONTRATO (26/10/2026) — DOCX sintéticos, banco de testes local, sem IA nem provedores reais.
 *  · análise automática pelo motor versionado: variáveis distintas, origem sugerida, o que precisa de
 *    configuração, cláusulas; foro literal do DOCX preservado; {{Foro}} sem texto fixo apontado, nada sugerido;
 *  · salvar = modelo em RASCUNHO + v1 (sem backfill legado, sem publicar), conferindo o sha256 analisado;
 *  · fora da escolha para gerar até uma pessoa publicar; publicação exige o texto fixo do foro;
 *  · falha antes do commit remove só o arquivo novo; commit sem confirmação reconcilia pela leitura e, na
 *    dúvida, preserva o arquivo; permissão `contratos.editar`; modelos já publicados intactos.
 */

const sessao = vi.hoisted(() => ({ viewer: null as any, falharAuditoria: false }));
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
vi.mock("@/lib/audit", async (orig) => {
  const real = await orig<typeof import("@/lib/audit")>();
  return {
    ...real,
    auditEvent: async (...a: Parameters<typeof real.auditEvent>) => {
      if (sessao.falharAuditoria && a[1] === "ContractTemplateVersion") {
        sessao.falharAuditoria = false;
        throw new Error("falha sintética na auditoria da v1");
      }
      return real.auditEvent(...a);
    },
  };
});
// Registra os caminhos gravados no armazenamento (para conferir remoção/preservação do arquivo novo).
const gravados = vi.hoisted(() => [] as string[]);
vi.mock("@/lib/storage", async (orig) => {
  const real = await orig<typeof import("@/lib/storage")>();
  return { ...real, putFile: async (p: string, d: Buffer, t: string) => { gravados.push(p); return real.putFile(p, d, t); } };
});

import { createHash, randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { docx, partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { createContractTemplate, inspectContractTemplateFile } from "@/lib/actions/contract-templates";
import { inspectTemplateBuffer, publishedVersion, publishTemplateVersion, updateTemplateVersionDraft, ensureLegacyVersion } from "@/lib/contracts/template-versions";
import { publishedTemplates } from "@/lib/contracts/central";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { getFile, removeFile } from "@/lib/storage";
import { openDocx, partTexts } from "@/lib/docx/ooxml";

const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
let A: TestOwner;
const actor = (o: TestOwner) => ({ id: o.id, email: o.email });
const admin = (o: TestOwner) => ({ id: o.id, name: "Admin", email: o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] });
const semEditar = (o: TestOwner) => ({ ...admin(o), role: "CUSTOM", permissions: ["contratos.visualizar"] });

const COM_FORO_VARIAVEL = [
  "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}.",
  "A {{Razão social}} declara ciência.",
  "Observação: {{Observação}}.",
  "{{#bloco:extra}}",
  "Cláusula opcional fictícia.",
  "{{/bloco:extra}}",
  "Fica eleito o foro da {{Foro}}.",
];
const COM_FORO_LITERAL = ["CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}.", "Fica eleito o foro da Comarca de Cidade Fictícia Sigma/TO."];

const arquivo = (buf: Buffer, nome = "modelo-ficticio.docx") => new File([new Uint8Array(buf)], nome, { type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
function form(buf: Buffer, over: Record<string, string> = {}, nome?: string) {
  const fd = new FormData();
  fd.set("file", arquivo(buf, nome));
  fd.set("name", `Modelo novo ${randomBytes(2).toString("hex")}`);
  fd.set("expectedFileHash", sha(buf));
  for (const [k, v] of Object.entries(over)) fd.set(k, v);
  return fd;
}
const criar = (fd: FormData) => asOwner(A, () => createContractTemplate(fd));
const modelosDoDono = () => runWithoutScope(async () => prisma.contractTemplate.count({ where: { ownerId: A.id } }));
const existe = (p: string) => getFile(p).then(() => true, () => false);
const textoDe = async (versionId: string) => {
  const v = await runWithoutScope(async () => prisma.contractDocumentVersion.findUniqueOrThrow({ where: { id: versionId } }));
  return partTexts(openDocx(await getFile(v.docxPath!))).find((p) => p.part === "word/document.xml")!.paragraphs.join("\n");
};
const gerar = (template: any) =>
  asOwner(A, () => generateCaseDocument({ template, name: "Contrato fictício", clientId: null, parties: partesTeste(), terms: termosRegressao(), freeValues: { "Observação": "nenhuma" }, caseId: null, actor: actor(A) } as any));

beforeAll(async () => {
  A = await createOwner();
});
afterAll(async () => {
  sessao.viewer = null;
  await destroyOwner(A);
  for (const p of gravados.splice(0)) await removeFile(p).catch(() => undefined);
  await limparArquivos();
});

describe("análise automática do DOCX (motor versionado, sem IA, sem gravar)", () => {
  it("variáveis DISTINTAS, origem sugerida, foro sem texto apontado como configuração pendente, cláusula e hash do arquivo", () => {
    const buf = docx(COM_FORO_VARIAVEL);
    const r = inspectTemplateBuffer(buf, "m.docx");
    if (!r.ok) throw new Error(r.error);
    const s = r.summary;
    expect(s.fileHash).toBe(sha(buf));
    expect(s.variables.map((v) => v.rawName)).toEqual(["Razão social", "CNPJ", "Observação", "Foro"]);
    const por = Object.fromEntries(s.variables.map((v) => [v.rawName, v]));
    expect(por["Razão social"]).toMatchObject({ status: "MAPEADA", field: "client.legalName", family: "company" });
    expect(por["CNPJ"]).toMatchObject({ status: "MAPEADA", field: "client.document" });
    expect(por["Observação"]).toMatchObject({ status: "LIVRE", field: null });
    expect(por["Foro"]).toMatchObject({ status: "TEXTO_FIXO_PENDENTE", field: null });
    // Nenhum valor sugerido para o foro.
    expect(JSON.stringify(por["Foro"])).not.toMatch(/Comarca|cidade do cliente/i);
    expect(s.blocks.map((b) => b.id)).toEqual(["extra"]);
    expect(s.needsConfig).toBe(2); // foro + condição da cláusula a confirmar
  });

  it("foro escrito no próprio DOCX: não vira variável nem pendência (o texto fica como está)", () => {
    const r = inspectTemplateBuffer(docx(COM_FORO_LITERAL), "m.docx");
    if (!r.ok) throw new Error(r.error);
    expect(r.summary.variables.map((v) => v.rawName)).toEqual(["Razão social", "CNPJ"]);
    expect(r.summary.needsConfig).toBe(0);
  });

  it("ação: exige contratos.editar (responde no lugar, sem redirect); arquivo inválido volta como erro recuperável", async () => {
    sessao.viewer = semEditar(A);
    const fd = new FormData();
    fd.set("file", arquivo(docx(COM_FORO_VARIAVEL)));
    expect(await asOwner(A, () => inspectContractTemplateFile(fd))).toMatchObject({ ok: false, error: expect.stringMatching(/permissão/) });
    sessao.viewer = admin(A);
    const ok = await asOwner(A, () => inspectContractTemplateFile(fd));
    expect(ok).toMatchObject({ ok: true, summary: { fileHash: sha(docx(COM_FORO_VARIAVEL)) } });
    const ruim = new FormData();
    ruim.set("file", arquivo(Buffer.from("não é um docx"), "quebrado.docx"));
    expect(await asOwner(A, () => inspectContractTemplateFile(ruim))).toMatchObject({ ok: false });
    expect(await modelosDoDono()).toBe(0);
  });
});

describe("salvar novo modelo = RASCUNHO + v1; publicar é decisão humana separada", () => {
  it("rascunho com v1 (origem UPLOAD, sem backfill), fora da escolha para gerar; publicação exige texto fixo do foro; publicado gera com o foro da versão", async () => {
    sessao.viewer = admin(A);
    // Modelo já publicado de antes: não pode ser tocado pelo novo cadastro.
    const antigo = await criar(form(docx(COM_FORO_LITERAL)));
    if (!antigo.ok) throw new Error(antigo.error);
    await asOwner(A, () => publishTemplateVersion(antigo.versionId, actor(A)));
    const fotoAntigo = await runWithoutScope(async () => ({
      t: await prisma.contractTemplate.findUniqueOrThrow({ where: { id: antigo.id } }),
      v: await prisma.contractTemplateVersion.findMany({ where: { templateId: antigo.id }, orderBy: { version: "asc" } }),
    }));

    const buf = docx(COM_FORO_VARIAVEL);
    const r = await criar(form(buf, { status: "ACTIVE" })); // status vindo de fora é ignorado
    if (!r.ok) throw new Error(r.error);
    const t = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: r.id } }));
    const vs = await runWithoutScope(async () => prisma.contractTemplateVersion.findMany({ where: { templateId: r.id } }));
    expect(t).toMatchObject({ status: "DRAFT", ownerId: A.id, fileHash: sha(buf) });
    expect(vs.map((v) => [v.version, v.status, v.origin])).toEqual([[1, "DRAFT", "UPLOAD"]]);
    expect(vs[0]).toMatchObject({ id: r.versionId, filePath: t.filePath, fileHash: sha(buf) });
    expect((vs[0].blocks as any[]).map((b) => b.id)).toEqual(["extra"]);
    // Abrir o detalhe (ensureLegacyVersion) não cria backfill nem publica.
    await asOwner(A, () => ensureLegacyVersion(t));
    expect(await runWithoutScope(async () => prisma.contractTemplateVersion.count({ where: { templateId: r.id } }))).toBe(1);
    // Fora da escolha para gerar e recusado na geração direta (mesmo se alguém "ativar" o status).
    expect((await asOwner(A, () => publishedTemplates())).map((x) => x.id)).not.toContain(r.id);
    expect(await asOwner(A, () => publishedVersion(t))).toBeNull();
    expect(await gerar(t)).toMatchObject({ ok: false, error: expect.stringMatching(/rascunho/) });
    await runWithoutScope(async () => prisma.contractTemplate.update({ where: { id: r.id }, data: { status: "ACTIVE" } }));
    expect(await gerar({ ...t, status: "ACTIVE" })).toMatchObject({ ok: false, error: expect.stringMatching(/não tem versão publicada/) });
    await runWithoutScope(async () => prisma.contractTemplate.update({ where: { id: r.id }, data: { status: "DRAFT" } }));

    // Publicar com o foro sem texto e a cláusula sem condição confirmada: recusado com as pendências.
    const p1 = await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)));
    expect(p1.ok).toBe(false);
    expect((p1 as any).problems.join("\n")).toMatch(/\{\{Foro\}\} é texto fixo do modelo/);
    // A pessoa define o texto fixo DESTA versão e confirma a cláusula; aí publica.
    const vars = (vs[0].variables as any[]).map((v) => (v.rawName === "Foro" ? { ...v, fixedValue: "Comarca de Cidade Fictícia Tau/AC" } : v));
    const blocks = (vs[0].blocks as any[]).map((b) => ({ ...b, confirmed: true }));
    expect((await asOwner(A, () => updateTemplateVersionDraft(r.versionId, { variables: vars, blocks }, actor(A)))).ok).toBe(true);
    expect((await asOwner(A, () => publishTemplateVersion(r.versionId, actor(A)))).ok).toBe(true);
    const publicado = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: r.id } }));
    expect(publicado.status).toBe("ACTIVE");
    expect((await asOwner(A, () => publishedTemplates())).find((x) => x.id === r.id)).toMatchObject({ version: 1 });
    const g = await gerar(publicado);
    if (!g.ok) throw new Error(g.error);
    expect(await textoDe(g.versionId)).toContain("Fica eleito o foro da Comarca de Cidade Fictícia Tau/AC.");

    // Modelo com foro LITERAL: publicado e gerado com o texto do DOCX.
    const tl = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: antigo.id } }));
    const gl = await gerar(tl);
    if (!gl.ok) throw new Error(gl.error);
    expect(await textoDe(gl.versionId)).toContain("Comarca de Cidade Fictícia Sigma/TO.");
    // O modelo publicado antes continua idêntico (registro e versões).
    const depois = await runWithoutScope(async () => ({
      t: await prisma.contractTemplate.findUniqueOrThrow({ where: { id: antigo.id } }),
      v: await prisma.contractTemplateVersion.findMany({ where: { templateId: antigo.id }, orderBy: { version: "asc" } }),
    }));
    expect(depois).toEqual(fotoAntigo);
  });

  it("arquivo trocado depois da análise (hash diferente) ou hash ausente: nada é gravado", async () => {
    sessao.viewer = admin(A);
    const antes = await modelosDoDono();
    const n = gravados.length;
    const analisado = docx(COM_FORO_VARIAVEL);
    const outro = docx([...COM_FORO_VARIAVEL, "Parágrafo a mais."]);
    const fd = form(outro);
    fd.set("expectedFileHash", sha(analisado));
    expect(await criar(fd)).toMatchObject({ ok: false, code: "ARQUIVO_TROCADO" });
    const semHash = form(analisado);
    semHash.delete("expectedFileHash");
    expect(await criar(semHash)).toMatchObject({ ok: false, code: "ARQUIVO_TROCADO" });
    expect(await modelosDoDono()).toBe(antes);
    expect(gravados.length).toBe(n); // nem o arquivo chegou ao armazenamento
  });

  it("sem contratos.editar: recusado no lugar, nada gravado", async () => {
    sessao.viewer = semEditar(A);
    const antes = await modelosDoDono();
    expect(await criar(form(docx(COM_FORO_LITERAL)))).toMatchObject({ ok: false, error: expect.stringMatching(/permissão/) });
    expect(await modelosDoDono()).toBe(antes);
    sessao.viewer = admin(A);
  });
});

describe("falhas na gravação: rollback comprovado × resultado incerto (órfão é preferível a referência quebrada)", () => {
  it("falha ANTES do commit (auditoria da v1): nada gravado, só o arquivo novo removido", async () => {
    sessao.viewer = admin(A);
    const antes = await modelosDoDono();
    sessao.falharAuditoria = true;
    const r = await criar(form(docx(COM_FORO_LITERAL)));
    expect(r).toMatchObject({ ok: false, code: "FALHA_SEM_GRAVAR", error: expect.stringMatching(/Nada foi gravado/) });
    expect((r as any).error).not.toMatch(/sintética/);
    expect(await modelosDoDono()).toBe(antes);
    expect(await existe(gravados[gravados.length - 1])).toBe(false);
  });

  it("corpo concluído mas a transação desfeita (sem commit): a reconciliação confirma que nada existe e remove o arquivo", async () => {
    sessao.viewer = admin(A);
    const antes = await modelosDoDono();
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce(((fn: any, opts: any) =>
      (original as any)(async (tx: any) => {
        await fn(tx);
        throw new Error("falha no commit (desfeita)");
      }, opts)) as any);
    const r = await criar(form(docx(COM_FORO_LITERAL)));
    spy.mockRestore();
    expect(r).toMatchObject({ ok: false, code: "FALHA_SEM_GRAVAR" });
    expect(await modelosDoDono()).toBe(antes);
    expect(await existe(gravados[gravados.length - 1])).toBe(false);
  });

  it("commit aplicado e confirmação falhou: a leitura acha o rascunho, devolve os ids e o arquivo FICA", async () => {
    sessao.viewer = admin(A);
    const original = prisma.$transaction.bind(prisma);
    const spy = vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...a: any[]) => {
      await (original as any)(...a);
      throw new Error("conexão caiu depois do COMMIT");
    }) as any);
    const r = await criar(form(docx(COM_FORO_LITERAL)));
    spy.mockRestore();
    if (!r.ok) throw new Error(r.error);
    const t = await runWithoutScope(async () => prisma.contractTemplate.findUniqueOrThrow({ where: { id: r.id } }));
    expect(t.status).toBe("DRAFT");
    expect(await existe(t.filePath)).toBe(true);
    expect(await runWithoutScope(async () => prisma.contractTemplateVersion.findUniqueOrThrow({ where: { id: r.versionId } }))).toMatchObject({ filePath: t.filePath });
  });

  it("commit aplicado, confirmação E leitura de reconciliação falharam: RESULTADO_INCERTO, arquivo preservado, sem repetir", async () => {
    sessao.viewer = admin(A);
    const original = prisma.$transaction.bind(prisma);
    let chamadas = 0;
    const spy = vi.spyOn(prisma, "$transaction").mockImplementation((async (...a: any[]) => {
      chamadas++;
      await (original as any)(...a);
      throw new Error("conexão caiu depois do COMMIT");
    }) as any);
    const leitura = vi.spyOn(prisma.contractTemplate, "findFirst").mockRejectedValueOnce(new Error("sem conexão para ler"));
    const r = await criar(form(docx(COM_FORO_LITERAL)));
    spy.mockRestore();
    leitura.mockRestore();
    expect(r).toMatchObject({ ok: false, code: "RESULTADO_INCERTO", error: expect.stringMatching(/Não foi possível confirmar/) });
    expect((r as any).error).not.toMatch(/conexão caiu|sem conexão/);
    expect(chamadas).toBe(1);
    const caminho = gravados[gravados.length - 1];
    expect(await existe(caminho)).toBe(true);
    // O rascunho de fato existe e aponta para o arquivo preservado.
    expect(await runWithoutScope(async () => prisma.contractTemplateVersion.count({ where: { filePath: caminho } }))).toBe(1);
  });
});
