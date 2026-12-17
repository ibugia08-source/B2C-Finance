import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "crypto";
import PizZip from "pizzip";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { buildTemplateDocx, CNPJ_CONTRATADA_FICTICIA } from "./support/docx-fixtures";
import { FakeGoogle, CLIENT_ID, editarNoDrive } from "./support/fake-google";

/**
 * AÇÕES MANUAIS DO DRIVE COM O ARQUIVAMENTO DESLIGADO (31/10/2026).
 * O cenário é montado com o Drive LIGADO (raiz, pasta do cliente, cópia Google Docs arquivada, acervo
 * inventariado, homônimas pendentes); depois a política volta ao padrão DESLIGADO. Cada ação manual que
 * consultaria ou mudaria o Drive é recusada ANTES de qualquer chamada ao Google ou gravação; o que é só
 * local (desvincular, ignorar/confirmar arquivo do acervo sem pasta, leitura privada) continua.
 * Google SIMULADO, banco local descartável; nada real é tocado.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: async () => sessao.viewer }));

import { setGoogleHttpForTests } from "@/lib/google/http";
import { completeGoogleAuthorization, startGoogleAuthorization } from "@/lib/google/connection";
import { registerPickedItems } from "@/lib/contract-integrations/picker-selection";
import { archivePreview, chooseHomonymFolder, configureDriveRoot, linkClientFolder, unlinkClientFolder } from "@/lib/contract-integrations/drive";
import { checkExternalChange, importExternalEdit, requestGoogleDocsCopy, versionArchivePreview } from "@/lib/contract-integrations/version-documents";
import { computeLegacyHash, confirmLegacyFile, continueLegacyInventory, ignoreLegacyFile, startLegacyInventory } from "@/lib/contract-integrations/legacy";
import { createTemplateVersion, publishTemplateVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { CONTRACT_DRIVE_ARCHIVE_ENV, DRIVE_DISABLED_CODE } from "@/lib/contract-integrations/drive-policy";
import { getFile, putFile } from "@/lib/storage";
import { confirmLegacyFileAction, pickerSessionAction } from "@/lib/actions/contract-integrations";

const ROOT = "root_drive_off_000001";
let g: FakeGoogle;
const donos: TestOwner[] = [];
const ator = (o: TestOwner) => ({ userId: o.id, email: o.email });
const ligar = () => (process.env[CONTRACT_DRIVE_ARCHIVE_ENV] = "true");
const desligar = () => delete process.env[CONTRACT_DRIVE_ARCHIVE_ENV];

beforeAll(() => {
  process.env.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "segredo-de-teste-nao-real";
  process.env.GOOGLE_OAUTH_REDIRECT_URI = "http://localhost:3100/api/integrations/google/callback";
  process.env.GOOGLE_PICKER_API_KEY = "chave-publica-restrita";
  process.env.GOOGLE_CLOUD_PROJECT_NUMBER = "123456789012";
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
beforeEach(() => {
  g = new FakeGoogle();
  setGoogleHttpForTests(g.http);
});
afterEach(() => {
  setGoogleHttpForTests(null);
  desligar();
  sessao.viewer = null;
});
afterAll(async () => {
  for (const o of donos) await destroyOwner(o);
  await limparArquivos();
});

async function conectar(o: TestOwner) {
  const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms", "drive"] }));
  const state = new URL(s.url).searchParams.get("state")!;
  const r = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state, code: g.approve(s.url) }), browserNonce: s.browserNonce }));
  if (!r.ok) throw new Error(r.code);
}

/** Tudo que um uso anterior com o Drive ligado deixaria; ao final a política volta a DESLIGADA. */
async function cenarioComDriveAntigo() {
  const o = await createOwner();
  donos.push(o);
  ligar();
  await conectar(o);
  g.addFolder({ id: ROOT, name: "CONTRATOS — HOMOLOGAÇÃO", permissions: [{ role: "owner", type: "user", emailAddress: "dono@b2c.test" }] });
  const raiz = await asOwner(o, () => configureDriveRoot(ROOT, "HOMOLOGATION", ator(o)));
  if (!raiz.ok) throw new Error(raiz.error);
  const cli = await asOwner(o, async () => prisma.client.create({ data: { name: "Ótica Teste", status: "ACTIVE" } }));
  const pasta = g.addFolder({ name: "CONTRATO ÓTICA TESTE", parent: ROOT });
  const l = await asOwner(o, () => linkClientFolder(cli.id, pasta, ator(o)));
  if (!l.ok) throw new Error(l.error);
  // Modelo publicado + contrato gerado + cópia Google Docs arquivada (artefato com driveFileId).
  const docx = buildTemplateDocx();
  const path = `test-contract-templates/${o.id}/${randomBytes(6).toString("hex")}.docx`;
  await putFile(path, docx, "x");
  const t = await asOwner(o, async () => prisma.contractTemplate.create({ data: { name: "Fixture", status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "x", fileSize: docx.length, fileHash: createHash("sha256").update(docx).digest("hex"), variables: [] } }));
  const v = await asOwner(o, () => createTemplateVersion({ template: t, buffer: docx, fileName: "m.docx", actor: { id: o.id, email: o.email } }));
  if (!v.ok) throw new Error(v.error);
  const row = await asOwner(o, async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: v.versionId } }));
  await asOwner(o, () => updateTemplateVersionDraft(v.versionId, { blocks: (row.blocks as any[]).map((b) => ({ ...b, confirmed: true })), acknowledgedStatics: [CNPJ_CONTRATADA_FICTICIA], variables: (row.variables as any[]).map((x) => (x.rawName === "Foro" ? { ...x, fixedValue: "Salvador/BA" } : x)) }, { id: o.id, email: o.email }));
  await asOwner(o, () => publishTemplateVersion(v.versionId, { id: o.id, email: o.email }));
  const template = await asOwner(o, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }));
  const gen = await asOwner(o, () => generateCaseDocument({ template, name: "Contrato Drive", clientId: cli.id, parties: partesTeste(), terms: termosRegressao(), freeValues: { "Cidade da assinatura": "Salvador" }, actor: { id: o.id, email: o.email } }));
  if (!gen.ok) throw new Error(gen.error);
  const p = await asOwner(o, () => versionArchivePreview(gen.versionId, ator(o)));
  if (!p.ok) throw new Error(p.error);
  const c = await asOwner(o, () => requestGoogleDocsCopy(gen.versionId, p.ackHash, ator(o)));
  if (!c.ok) throw new Error(c.error);
  await asOwner(o, () => runOperationNow(c.taskId!, ator(o), 1));
  const artefato = await asOwner(o, async () => prisma.contractArtifact.findFirstOrThrow({ where: { id: c.artifactId } }));
  // Alguém editou o Google Docs depois: com o Drive ligado, isto viraria nova versão candidata.
  const v1 = await asOwner(o, async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { id: gen.versionId } }));
  const z = new PizZip(await getFile(v1.docxPath!));
  z.file("word/document.xml", z.file("word/document.xml")!.asText().replace("Relatórios mensais de desempenho.", "Relatórios QUINZENAIS de desempenho."));
  editarNoDrive(g, artefato.driveFileId!, z.generate({ type: "nodebuffer" }) as Buffer);
  // Acervo inventariado (1 PDF numa pasta antiga) e uma 2ª importação ainda em curso.
  const antiga = g.addFolder({ name: "CONTRATO ANTIGO", parent: ROOT });
  g.addFile({ name: "CONTRATO ANTIGO ASSINADO.pdf", parent: antiga, mimeType: "application/pdf", content: Buffer.from("%PDF-legado") });
  const s = await asOwner(o, () => startLegacyInventory(ator(o)));
  if (!s.ok) throw new Error(s.error);
  await asOwner(o, () => continueLegacyInventory(s.importId, 10));
  // O inventário também lista a cópia Google Docs da pasta do cliente: o arquivo antigo é escolhido pelo nome.
  const legado = await asOwner(o, async () => prisma.contractLegacyFile.findFirstOrThrow({ where: { name: "CONTRATO ANTIGO ASSINADO.pdf" } }));
  // Cliente com homônimas pendentes de escolha.
  const cli2 = await asOwner(o, async () => prisma.client.create({ data: { name: "Cliente Homônimo", status: "ACTIVE" } }));
  const cand = g.addFolder({ name: "CONTRATO CLIENTE HOMÔNIMO", parent: ROOT });
  await runWithoutScope(async () => prisma.clientDriveFolder.create({ data: { ownerId: o.id, clientId: cli2.id, rootFolderId: ROOT, folderName: "CONTRATO CLIENTE HOMÔNIMO", origin: "CREATED", state: "NEEDS_CHOICE", candidates: [{ id: cand, name: "CONTRATO CLIENTE HOMÔNIMO" }] } }));
  const cli3 = await asOwner(o, async () => prisma.client.create({ data: { name: "Cliente Sem Pasta", status: "ACTIVE" } }));
  const outraPasta = g.addFolder({ name: "CONTRATO CLIENTE SEM PASTA", parent: ROOT });
  desligar();
  return { o, cli, cli2, cli3, cand, outraPasta, gen, artefato, legado, importId: s.importId };
}

/** Retrato de tudo que as ações poderiam gravar para o dono (linhas inteiras, incluindo updatedAt). */
async function retrato(o: TestOwner) {
  return runWithoutScope(async () => {
    const w = { where: { ownerId: o.id }, orderBy: { id: "asc" as const } };
    return JSON.stringify({
      raiz: await prisma.contractDriveRoot.findMany(w),
      pastas: await prisma.clientDriveFolder.findMany(w),
      importacoes: await prisma.contractLegacyImport.findMany(w),
      legado: await prisma.contractLegacyFile.findMany(w),
      artefatos: await prisma.contractArtifact.findMany(w),
      versoes: await prisma.contractDocumentVersion.findMany(w),
      tarefas: await prisma.contractAutomationTask.findMany(w),
      auditoria: await prisma.auditLog.count({ where: { actorId: o.id } }),
    });
  });
}
const recusada = { ok: false, code: DRIVE_DISABLED_CODE, error: expect.stringMatching(/desativado/) };

describe("Drive DESLIGADO: ações manuais recusadas antes de chamar o Google ou gravar", () => {
  it("raiz, pasta do cliente, homônima, prévia de permissões, acervo, conferência e importação externa", async () => {
    const x = await cenarioComDriveAntigo();
    const { o } = x;
    const antes = await retrato(o);
    const chamadas = g.calls.length;
    const tentativas: [string, () => Promise<unknown>][] = [
      ["configureDriveRoot", () => configureDriveRoot(ROOT, "HOMOLOGATION", ator(o))],
      ["linkClientFolder", () => linkClientFolder(x.cli3.id, x.outraPasta, ator(o))],
      ["chooseHomonymFolder", () => chooseHomonymFolder(x.cli2.id, x.cand, ator(o))],
      ["archivePreview", () => archivePreview(x.artefato.id)],
      ["versionArchivePreview", () => versionArchivePreview(x.gen.versionId, ator(o))],
      ["startLegacyInventory", () => startLegacyInventory(ator(o))],
      ["continueLegacyInventory", () => continueLegacyInventory(x.importId, 10)],
      ["computeLegacyHash", () => computeLegacyHash(x.legado.id)],
      ["confirmLegacyFile+pasta", () => confirmLegacyFile(x.legado.id, { clientId: x.cli3.id, linkParentFolder: true }, ator(o))],
      ["checkExternalChange", () => checkExternalChange(x.artefato.id)],
      ["importExternalEdit", () => importExternalEdit(x.artefato.id, ator(o))],
      ["registerPickedItems:root", () => registerPickedItems({ purpose: "root", clientId: null, environment: "HOMOLOGATION" }, [ROOT], ator(o))],
      ["registerPickedItems:client_folder", () => registerPickedItems({ purpose: "client_folder", clientId: x.cli3.id, environment: null }, [x.outraPasta], ator(o))],
      ["registerPickedItems:legacy", () => registerPickedItems({ purpose: "legacy", clientId: null, environment: null }, [x.outraPasta], ator(o))],
    ];
    for (const [nome, f] of tentativas) {
      const n = g.calls.length;
      const r = await asOwner(o, f);
      expect.soft(r, nome).toMatchObject(recusada);
      expect.soft(g.calls.length - n, `${nome}: chamadas ao Google`).toBe(0);
    }
    expect(g.calls.length).toBe(chamadas);
    expect(await retrato(o)).toBe(antes);
  });

  it("seletor do Google (Picker): não abre sessão nem emite tíquete", async () => {
    const x = await cenarioComDriveAntigo();
    sessao.viewer = { id: x.o.id, name: "ADMIN", email: x.o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    const chamadas = g.calls.length;
    for (const purpose of ["root", "client_folder", "legacy"] as const) {
      const r: any = await asOwner(x.o, () => pickerSessionAction(purpose, purpose === "client_folder" ? x.cli3.id : null, purpose === "root" ? "HOMOLOGATION" : null));
      expect(r).toMatchObject(recusada);
      expect(r.ticket).toBeUndefined();
      expect(r.config).toBeUndefined();
    }
    expect(g.calls.length).toBe(chamadas);
    // Com a política ligada de propósito, o mesmo pedido abre a sessão (a guarda é só a política).
    ligar();
    expect(await asOwner(x.o, () => pickerSessionAction("legacy", null, null))).toMatchObject({ ok: true, ticket: expect.any(String) });
  });

  it("acervo: 'usar a pasta do arquivo' recusado mesmo quando a pasta já é a do cliente (serviço e ação)", async () => {
    const x = await cenarioComDriveAntigo();
    const { o } = x;
    // Estado que pulava a guarda: a pasta-mãe do arquivo antigo JÁ é a pasta ACTIVE do cliente.
    await runWithoutScope(async () => prisma.clientDriveFolder.create({ data: { ownerId: o.id, clientId: x.cli3.id, rootFolderId: ROOT, folderId: x.legado.parentFolderId!, folderName: "CONTRATO ANTIGO", origin: "LINKED", state: "ACTIVE", canAddChildren: true } }));
    // Arquivo antigo SEM pasta-mãe: pedir o vínculo também é recusado (não vira "só o cliente" em silêncio).
    const semPasta = await runWithoutScope(async () => prisma.contractLegacyFile.create({ data: { ownerId: o.id, importId: x.importId, driveFileId: "arquivo-sem-pasta", name: "solto.pdf", mimeType: "application/pdf", kind: "PDF", parentFolderId: null, parentFolderName: null } }));
    const antes = await retrato(o);
    const chamadas = g.calls.length;
    expect(await asOwner(o, () => confirmLegacyFile(x.legado.id, { clientId: x.cli3.id, linkParentFolder: true }, ator(o)))).toMatchObject(recusada);
    expect(await asOwner(o, () => confirmLegacyFile(semPasta.id, { clientId: x.cli3.id, linkParentFolder: true }, ator(o)))).toMatchObject(recusada);
    sessao.viewer = { id: o.id, name: "ADMIN", email: o.email, role: "ADMIN", personId: null, workspaceOwnerId: null, permissions: [] };
    expect(await asOwner(o, () => confirmLegacyFileAction(x.legado.id, x.cli3.id, true))).toMatchObject(recusada);
    expect(g.calls.length).toBe(chamadas);
    expect(await retrato(o)).toBe(antes);
    expect(await asOwner(o, async () => prisma.contractLegacyFile.findFirstOrThrow({ where: { id: x.legado.id } }))).toMatchObject({ status: "DISCOVERED", confirmedFolderId: null, confirmedClientId: null });
    // Só o cliente (sem pasta) continua, pela ação também.
    expect(await asOwner(o, () => confirmLegacyFileAction(x.legado.id, x.cli3.id, false))).toMatchObject({ ok: true });
    expect(await asOwner(o, async () => prisma.contractLegacyFile.findFirstOrThrow({ where: { id: x.legado.id } }))).toMatchObject({ status: "LINKED", confirmedClientId: x.cli3.id, confirmedFolderId: null });
    expect(g.calls.length).toBe(chamadas);
  });

  it("o que é só local continua: desvincular, ignorar e confirmar arquivo do acervo sem pasta; leitura privada", async () => {
    const x = await cenarioComDriveAntigo();
    const { o } = x;
    const chamadas = g.calls.length;
    const docx = await asOwner(o, async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { id: x.gen.versionId } }));
    expect((await getFile(docx.docxPath!)).length).toBeGreaterThan(0);
    expect(await asOwner(o, () => confirmLegacyFile(x.legado.id, { clientId: x.cli3.id, linkParentFolder: false }, ator(o)))).toMatchObject({ ok: true });
    expect(await asOwner(o, async () => prisma.contractLegacyFile.findFirstOrThrow({ where: { id: x.legado.id } }))).toMatchObject({ status: "LINKED", confirmedClientId: x.cli3.id, confirmedFolderId: null });
    expect(await asOwner(o, () => unlinkClientFolder(x.cli.id, ator(o)))).toMatchObject({ ok: true });
    expect(await asOwner(o, async () => prisma.clientDriveFolder.count({ where: { clientId: x.cli.id } }))).toBe(0);
    const outro = await runWithoutScope(async () => prisma.contractLegacyFile.create({ data: { ownerId: o.id, importId: x.importId, driveFileId: "arquivo-antigo-2", name: "outro.pdf", mimeType: "application/pdf", kind: "PDF", parentFolderId: ROOT, parentFolderName: "raiz" } }));
    expect(await asOwner(o, () => ignoreLegacyFile(outro.id, ator(o)))).toMatchObject({ ok: true });
    expect(g.calls.length).toBe(chamadas);
    // O artefato arquivado e as versões continuam como estavam (histórico preservado).
    expect(await asOwner(o, async () => prisma.contractArtifact.findFirstOrThrow({ where: { id: x.artefato.id } }))).toMatchObject({ driveFileId: x.artefato.driveFileId, archiveState: x.artefato.archiveState });
    expect(await asOwner(o, async () => prisma.contractDocumentVersion.count({ where: { caseId: x.gen.caseId } }))).toBe(1);
  });
});
