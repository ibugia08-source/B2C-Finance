import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHash, randomBytes } from "crypto";
import PizZip from "pizzip";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { partesTeste, termosRegressao, limparArquivos } from "./support/contracts";
import { buildTemplateDocx, CNPJ_CONTRATADA_FICTICIA } from "./support/docx-fixtures";
import { FakeGoogle, CLIENT_ID, editarNoDrive } from "./support/fake-google";

/**
 * COMPLEMENTO DA ETAPA 3 (Picker) + DOCUMENTOS DA VERSÃO NO DRIVE (Etapa 4).
 * Google SIMULADO; o lado do navegador (GIS/Picker) não roda aqui — o que é
 * testado é o que o servidor faz com a seleção e a regra do token.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

import { setGoogleHttpForTests } from "@/lib/google/http";
import { completeGoogleAuthorization, startGoogleAuthorization } from "@/lib/google/connection";
import { issuePickerTicket, pickerConfig, pickerTokenScopesOk, readPickerTicket } from "@/lib/google/picker";
import { registerPickedItems } from "@/lib/contract-integrations/picker-selection";
import { configureDriveRoot, linkClientFolder } from "@/lib/contract-integrations/drive";
import { archiveVersionDocuments, checkExternalChange, importExternalEdit, recordVisualCheck, requestGoogleDocsCopy, versionArchivePreview } from "@/lib/contract-integrations/version-documents";
import { createTemplateVersion, publishTemplateVersion, updateTemplateVersionDraft } from "@/lib/contracts/template-versions";
import { generateCaseDocument } from "@/lib/services/contract-generation";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { putFile } from "@/lib/storage";
import { readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { acceptPickerToken, discardPickerToken, newPickerTokenHolder, UNEXPECTED_SCOPES_MESSAGE } from "@/lib/google/picker-token";
import { driveLigadoExplicitamente } from "./support/drive-policy";

const ROOT = "root_picker_teste_00001";
let g: FakeGoogle;
const donos: TestOwner[] = [];
const ator = (o: TestOwner) => ({ userId: o.id, email: o.email });

beforeAll(() => {
  process.env.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID;
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "segredo-de-teste-nao-real";
  process.env.GOOGLE_OAUTH_REDIRECT_URI = "http://localhost:3100/api/integrations/google/callback";
  process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});
beforeEach(() => {
  g = new FakeGoogle();
  setGoogleHttpForTests(g.http);
});
afterEach(() => setGoogleHttpForTests(null));
afterAll(async () => {
  for (const o of donos) await destroyOwner(o);
  await limparArquivos();
});

async function dono() {
  const o = await createOwner();
  donos.push(o);
  return o;
}
async function conectar(o: TestOwner) {
  const s = await asOwner(o, () => startGoogleAuthorization({ ownerId: o.id, userId: o.id, features: ["forms", "drive"] }));
  const state = new URL(s.url).searchParams.get("state")!;
  const r = await asOwner(o, () => completeGoogleAuthorization({ ownerId: o.id, userId: o.id, userEmail: o.email, params: new URLSearchParams({ state, code: g.approve(s.url) }), browserNonce: s.browserNonce }));
  if (!r.ok) throw new Error(r.code);
}

describe("Picker: token restrito, tíquete e revalidação no servidor [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("o token do Picker só serve se trouxer EXCLUSIVAMENTE drive.file", () => {
    const df = "https://www.googleapis.com/auth/drive.file";
    expect(pickerTokenScopesOk(df)).toBe(true);
    expect(pickerTokenScopesOk(`${df} https://www.googleapis.com/auth/forms.responses.readonly`)).toBe(false);
    expect(pickerTokenScopesOk(`${df} openid email`)).toBe(false);
    expect(pickerTokenScopesOk("")).toBe(false);
  });

  it("configuração pública: sem refresh token, segredo OAuth nem chave de criptografia; indisponível sem chave/projeto", async () => {
    const o = await dono();
    await conectar(o);
    const sem = await asOwner(o, () => pickerConfig({ ...process.env, GOOGLE_PICKER_API_KEY: "", GOOGLE_CLOUD_PROJECT_NUMBER: "" }));
    expect(sem).toEqual({ ready: false, missing: ["GOOGLE_PICKER_API_KEY", "GOOGLE_CLOUD_PROJECT_NUMBER"] });
    const cfg = await asOwner(o, () => pickerConfig({ ...process.env, GOOGLE_PICKER_API_KEY: "chave-publica-restrita", GOOGLE_CLOUD_PROJECT_NUMBER: "123456789012" }));
    expect(cfg).toMatchObject({ ready: true, clientId: CLIENT_ID, appId: "123456789012", scope: "https://www.googleapis.com/auth/drive.file", loginHint: "contratos@b2c.test" });
    const texto = JSON.stringify(cfg);
    expect(texto).not.toContain("segredo-de-teste");
    expect(texto).not.toContain(process.env.CONTRACT_INTEGRATION_ENCRYPTION_KEY!);
    for (const t of [...g.refreshTokens.keys(), ...g.accessTokens.keys()]) expect(texto).not.toContain(t);
  });

  it("tíquete: preso ao usuário e ao dono, com prazo; adulterado não vale", () => {
    const t = issuePickerTicket({ userId: "u1", ownerId: "o1", purpose: "legacy" });
    expect(readPickerTicket(t, { userId: "u1", ownerId: "o1" })?.p).toBe("legacy");
    expect(readPickerTicket(t, { userId: "u2", ownerId: "o1" })).toBeNull();
    expect(readPickerTicket(t, { userId: "u1", ownerId: "o2" })).toBeNull();
    expect(readPickerTicket(t, { userId: "u1", ownerId: "o1" }, Date.now() + 11 * 60_000)).toBeNull();
    const [b, s] = t.split(".");
    const outro = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(b, "base64url").toString()), p: "root" })).toString("base64url");
    expect(readPickerTicket(`${outro}.${s}`, { userId: "u1", ownerId: "o1" })).toBeNull();
  });

  it("raiz e pasta do cliente pelo Picker: ID revalidado; item que o Finance não enxerga (outra conta) é recusado", async () => {
    const o = await dono();
    await conectar(o);
    g.addFolder({ id: ROOT, name: "CONTRATOS" });
    const r = await asOwner(o, () => registerPickedItems({ purpose: "root", clientId: null, environment: "HOMOLOGATION" }, [ROOT], ator(o)));
    expect(r).toMatchObject({ ok: true, accepted: [{ id: ROOT }] });
    expect((await asOwner(o, async () => prisma.contractDriveRoot.findFirstOrThrow({}))).folderId).toBe(ROOT);
    const cli = await asOwner(o, async () => prisma.client.create({ data: { name: "Cliente Picker", status: "ACTIVE" } }));
    const outraConta = g.addFolder({ name: "CONTRATO CLIENTE PICKER", parent: ROOT, visible: false });
    const x = await asOwner(o, () => registerPickedItems({ purpose: "client_folder", clientId: cli.id, environment: null }, [outraConta], ator(o)));
    expect(x).toMatchObject({ ok: true, accepted: [], rejected: [{ id: outraConta, reason: expect.stringMatching(/não tem acesso/) }] });
    const certa = g.addFolder({ name: "CONTRATO CLIENTE PICKER", parent: ROOT });
    expect(await asOwner(o, () => registerPickedItems({ purpose: "client_folder", clientId: cli.id, environment: null }, [certa], ator(o)))).toMatchObject({ ok: true, accepted: [{ id: certa }] });
    expect(await asOwner(o, () => registerPickedItems({ purpose: "client_folder", clientId: cli.id, environment: null }, [certa, ROOT], ator(o)))).toMatchObject({ ok: false });
  });

  it("acervo: pasta escolhida NÃO dá acesso recursivo; arquivos antigos precisam ser escolhidos um a um", async () => {
    const o = await dono();
    await conectar(o);
    g.addFolder({ id: ROOT, name: "CONTRATOS" });
    await asOwner(o, () => configureDriveRoot(ROOT, "PRODUCTION", ator(o)));
    const pasta = g.addFolder({ name: "CONTRATO ÓTICA DIAMANTE", parent: ROOT });
    const oculto = g.addFile({ name: "contrato antigo.pdf", parent: pasta, mimeType: "application/pdf", content: Buffer.from("%PDF-antigo"), visible: false });
    const r = await asOwner(o, () => registerPickedItems({ purpose: "legacy", clientId: null, environment: null }, [pasta], ator(o)));
    expect(r).toMatchObject({ ok: true, accepted: [{ id: pasta }] });
    const { continueLegacyInventory } = await import("@/lib/contract-integrations/legacy");
    const imp = await asOwner(o, async () => prisma.contractLegacyImport.findFirstOrThrow({}));
    await asOwner(o, () => continueLegacyInventory(imp.id, 10));
    expect(await asOwner(o, async () => prisma.contractLegacyFile.count())).toBe(0); // o arquivo dentro não ficou visível
    // Escolhido explicitamente (o Google concede drive.file a ele) → entra.
    g.drive.get(oculto)!.visibleToApp = true;
    const r2 = await asOwner(o, () => registerPickedItems({ purpose: "legacy", clientId: null, environment: null }, [oculto, "id_que_nao_existe_123"], ator(o)));
    expect(r2).toMatchObject({ ok: true, accepted: [{ id: oculto }], rejected: [{ id: "id_que_nao_existe_123" }] });
    const f = await asOwner(o, async () => prisma.contractLegacyFile.findFirstOrThrow({}));
    expect(f).toMatchObject({ kind: "PDF", parentFolderName: "CONTRATO ÓTICA DIAMANTE", signatureEvidence: "NOT_ASSESSED", status: "DISCOVERED" });
  });
});

// ===========================================================================
// Documentos da versão no Drive
// ===========================================================================

async function cenario() {
  const o = await dono();
  await conectar(o);
  g.addFolder({ id: ROOT, name: "CONTRATOS — HOMOLOGAÇÃO", permissions: [{ role: "owner", type: "user", emailAddress: "dono@b2c.test" }] });
  await asOwner(o, () => configureDriveRoot(ROOT, "HOMOLOGATION", ator(o)));
  const cli = await asOwner(o, async () => prisma.client.create({ data: { name: "Ótica Teste", status: "ACTIVE" } }));
  const pasta = g.addFolder({ name: "CONTRATO ÓTICA TESTE", parent: ROOT });
  const l = await asOwner(o, () => linkClientFolder(cli.id, pasta, ator(o)));
  if (!l.ok) throw new Error(l.error);
  const docx = buildTemplateDocx();
  const path = `test-contract-templates/${o.id}/${randomBytes(6).toString("hex")}.docx`;
  await putFile(path, docx, "x");
  const t = await asOwner(o, async () => prisma.contractTemplate.create({ data: { name: "Fixture", status: "ACTIVE", originalFileName: "m.docx", filePath: path, mimeType: "x", fileSize: docx.length, fileHash: createHash("sha256").update(docx).digest("hex"), variables: [] } }));
  const v = await asOwner(o, () => createTemplateVersion({ template: t, buffer: docx, fileName: "m.docx", actor: { id: o.id, email: o.email } }));
  if (!v.ok) throw new Error(v.error);
  const row = await asOwner(o, async () => prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: v.versionId } }));
// 25/10/2026: {{Foro}} é texto fixo da VERSÃO do modelo (mesmo texto de antes), não valor livre por contrato.
  await asOwner(o, () => updateTemplateVersionDraft(v.versionId, { blocks: (row.blocks as any[]).map((b) => ({ ...b, confirmed: true })), acknowledgedStatics: [CNPJ_CONTRATADA_FICTICIA], variables: (row.variables as any[]).map((x) => (x.rawName === "Foro" ? { ...x, fixedValue: "Salvador/BA" } : x)) }, { id: o.id, email: o.email }));
  await asOwner(o, () => publishTemplateVersion(v.versionId, { id: o.id, email: o.email }));
  const template = await asOwner(o, async () => prisma.contractTemplate.findFirstOrThrow({ where: { id: t.id } }));
  const gen = await asOwner(o, () => generateCaseDocument({ template, name: "Contrato Drive", clientId: cli.id, parties: partesTeste(), terms: termosRegressao(), freeValues: { "Cidade da assinatura": "Salvador" }, actor: { id: o.id, email: o.email } }));
  if (!gen.ok) throw new Error(gen.error);
  return { o, cli, pasta, gen };
}

describe("Picker: encerrar a seleção NÃO revoga a autorização Google (regressão, Etapa 5)", () => {
  // O revoke do Google Identity Services revoga TODAS as permissões do app para o usuário —
  // inclusive as da conexão de servidor. Simulamos o GIS e garantimos que ele nunca é chamado.
  function gisSimulado() {
    const revoke = vi.fn();
    (globalThis as any).window = { google: { accounts: { oauth2: { revoke } } } };
    return revoke;
  }
  afterEach(() => {
    delete (globalThis as any).window;
  });

  it("escolha concluída, cancelada ou com erro: token só sai da memória; revoke nunca é chamado", () => {
    const revoke = gisSimulado();
    const h = newPickerTokenHolder();
    expect(acceptPickerToken(h, { access_token: "tok-teste", scope: "https://www.googleapis.com/auth/drive.file" })).toEqual({ ok: true });
    expect(h.current).toBe("tok-teste");
    discardPickerToken(h); // fim da seleção (PICKED/CANCEL)
    expect(h.current).toBeNull();
    expect(acceptPickerToken(h, { error: "access_denied" })).toMatchObject({ ok: false, reason: "DENIED" });
    expect(h.current).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("permissões inesperadas: fluxo interrompido, token descartado, explicação ao usuário e NENHUMA revogação silenciosa", () => {
    const revoke = gisSimulado();
    const h = newPickerTokenHolder();
    const r = acceptPickerToken(h, {
      access_token: "tok-amplo",
      scope: "https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/forms.responses.readonly",
    });
    expect(r).toMatchObject({ ok: false, reason: "UNEXPECTED_SCOPES", message: UNEXPECTED_SCOPES_MESSAGE });
    expect(UNEXPECTED_SCOPES_MESSAGE).toMatch(/sem revogar/);
    expect(h.current).toBeNull();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("no código do navegador não há revoke; a única revogação é a ação explícita de desconectar", () => {
    const botao = readFileSync(join(process.cwd(), "src/components/google-picker-button.tsx"), "utf8");
    expect(botao).not.toMatch(/oauth2\s*\??\.\s*revoke|\.revoke\s*\(/);
    // O componente delega o token ao executor desde a correção de reabertura.
    const fluxo = readFileSync(join(process.cwd(), "src/lib/google/picker-flow.ts"), "utf8");
    expect(botao).toMatch(/criarExecutorPicker/);
    expect(fluxo).toMatch(/acceptPickerToken\(holder, resp\.r\)/);
    expect(fluxo).toMatch(/discardPickerToken\(holder\)/);
    expect(fluxo).not.toMatch(/oauth2\s*\??\.\s*revoke|\.revoke\s*\(/);
    // Varre o código-fonte: o endpoint de revogação só é usado por disconnectGoogle.
    const usos: string[] = [];
    const varrer = (d: string) => {
      for (const n of readdirSync(d)) {
        const f = join(d, n);
        if (statSync(f).isDirectory()) varrer(f);
        else if (/\.(ts|tsx)$/.test(n) && /GOOGLE_ENDPOINTS\.revoke|oauth2\.revoke\(/.test(readFileSync(f, "utf8"))) usos.push(f.replace(process.cwd() + "/", ""));
      }
    };
    varrer(join(process.cwd(), "src"));
    expect(usos).toEqual(["src/lib/google/connection.ts"]);
    const conexao = readFileSync(join(process.cwd(), "src/lib/google/connection.ts"), "utf8");
    expect(conexao.match(/GOOGLE_ENDPOINTS\.revoke/g)).toHaveLength(1);
    expect(conexao).toMatch(/export async function disconnectGoogle/);
    // A tela de desconectar explica o alcance antes de confirmar.
    const painel = readFileSync(join(process.cwd(), "src/app/configuracoes/integracoes/google/google-panel.tsx"), "utf8");
    expect(painel).toMatch(/TODAS as permissões dadas ao Finance/);
  });
});

describe("documentos da versão no Drive [Drive LIGADO explicitamente]", () => {
  driveLigadoExplicitamente();
  it("arquiva o DOCX da versão depois da prévia de permissões; sem permissão nova; md5 conferido", async () => {
    const { o, pasta, gen } = await cenario();
    const p = await asOwner(o, () => versionArchivePreview(gen.versionId, ator(o)));
    if (!p.ok) throw new Error(p.error);
    expect(p.inherited.map((x: any) => x.who)).toContain("d…@b2c.test");
    const r = await asOwner(o, () => archiveVersionDocuments(gen.versionId, p.ackHash, ator(o)));
    if (!r.ok) throw new Error(r.error);
    for (const id of r.taskIds) expect(await asOwner(o, () => runOperationNow(id, ator(o), 1))).toMatchObject({ lastState: "COMPLETED" });
    const noDrive = [...g.drive.values()].filter((i) => i.parents.includes(pasta));
    expect(noDrive.map((i) => i.name)).toEqual([expect.stringMatching(/^CONTRATO - ÓTICA TESTE - \d{4}-\d{2}-\d{2} - v001\.docx$/)]);
    expect(noDrive[0].permissions).toEqual([]);
    // Repetir não duplica.
    const r2 = await asOwner(o, () => archiveVersionDocuments(gen.versionId, p.ackHash, ator(o)));
    expect(r2).toMatchObject({ ok: true, taskIds: [] });
  });

  it("cópia Google Docs: conversão identificada, conferência visual pendente; timeout não duplica", async () => {
    const { o, pasta, gen } = await cenario();
    const p = await asOwner(o, () => versionArchivePreview(gen.versionId, ator(o)));
    if (!p.ok) throw new Error(p.error);
    g.fail((m, u) => m === "POST" && u.includes("uploadType=multipart"), "timeout_after");
    const c = await asOwner(o, () => requestGoogleDocsCopy(gen.versionId, p.ackHash, ator(o)));
    if (!c.ok) throw new Error(c.error);
    expect(await asOwner(o, () => runOperationNow(c.taskId!, ator(o), 1))).toMatchObject({ lastState: "RETRY_SCHEDULED" });
    expect(await asOwner(o, () => runOperationNow(c.taskId!, ator(o), 1))).toMatchObject({ lastState: "COMPLETED" });
    const docs = [...g.drive.values()].filter((i) => i.parents.includes(pasta) && i.mimeType === "application/vnd.google-apps.document");
    expect(docs).toHaveLength(1);
    const a = await asOwner(o, async () => prisma.contractArtifact.findFirstOrThrow({ where: { id: c.artifactId } }));
    expect(a).toMatchObject({ format: "GOOGLE_DOC", archiveState: "SYNCED", visualCheckState: "PENDING", driveFileId: docs[0].id });
    expect((a.provenance as any).note).toMatch(/conferir visualmente/);
    expect((await asOwner(o, () => recordVisualCheck(a.id, "CONFIRMED", ator(o)))).ok).toBe(true);
  });

  it("alteração no Google Docs vira NOVA versão candidata; PDF congelado não; assinada nunca muda", async () => {
    const { o, pasta, gen } = await cenario();
    const p = await asOwner(o, () => versionArchivePreview(gen.versionId, ator(o)));
    if (!p.ok) throw new Error(p.error);
    const c = await asOwner(o, () => requestGoogleDocsCopy(gen.versionId, p.ackHash, ator(o)));
    if (!c.ok) throw new Error(c.error);
    await asOwner(o, () => runOperationNow(c.taskId!, ator(o), 1));
    const a = await asOwner(o, async () => prisma.contractArtifact.findFirstOrThrow({ where: { id: c.artifactId } }));
    expect(await asOwner(o, () => checkExternalChange(a.id))).toMatchObject({ ok: true, changed: false });
    // Alguém edita o texto no Google Docs.
    const v1 = await asOwner(o, async () => prisma.contractDocumentVersion.findFirstOrThrow({ where: { id: gen.versionId } }));
    const { getFile } = await import("@/lib/storage");
    const z = new PizZip(await getFile(v1.docxPath!));
    z.file("word/document.xml", z.file("word/document.xml")!.asText().replace("Relatórios mensais de desempenho.", "Relatórios QUINZENAIS de desempenho."));
    editarNoDrive(g, a.driveFileId!, z.generate({ type: "nodebuffer" }) as Buffer);
    expect(await asOwner(o, () => checkExternalChange(a.id))).toMatchObject({ ok: true, changed: true });
    const imp = await asOwner(o, () => importExternalEdit(a.id, ator(o)));
    if (!imp.ok) throw new Error(imp.error);
    const vs = await asOwner(o, async () => prisma.contractDocumentVersion.findMany({ where: { caseId: gen.caseId }, orderBy: { versionNumber: "asc" } }));
    expect(vs.map((v) => [v.versionNumber, v.status, v.origin])).toEqual([[1, "SUPERSEDED", "GENERATED"], [2, "DRAFT", "EXTERNAL_EDIT"]]);
    expect(vs[1].termsId).toBe(vs[0].termsId); // mesmas condições comerciais
    expect(vs[1].docxHash).not.toBe(vs[0].docxHash);
    expect((vs[1].generationFindings as any[]).map((f) => f.code)).toContain("EXTERNAL_EDIT");
    // Versão assinada: alteração externa não é importada.
    await runWithoutScope(async () => prisma.contractDocumentVersion.update({ where: { id: vs[1].id }, data: { status: "SIGNED" } }));
    editarNoDrive(g, a.driveFileId!, z.generate({ type: "nodebuffer", compression: "DEFLATE" }) as Buffer);
    expect(await asOwner(o, () => importExternalEdit(a.id, ator(o)))).toMatchObject({ ok: false, error: expect.stringMatching(/assinado/) });
    void pasta;
  });
});
