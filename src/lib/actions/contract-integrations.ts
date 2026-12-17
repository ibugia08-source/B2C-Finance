"use server";
import { revalidatePath } from "next/cache";
import { NO_PERMISSION, tryPermission } from "@/lib/auth/viewer";
import { disconnectGoogle } from "@/lib/google/connection";
import {
  activateIncremental,
  configureForm,
  ignoreEntry,
  linkEntryToClient,
  openCaseFromEntry,
  pageBusinessKey,
  pauseForm,
  requestFormSync,
  describeSyncResult,
  findPendingSyncTask,
  saveFormMapping,
} from "@/lib/contract-integrations/forms";
import {
  archivePreview,
  chooseHomonymFolder,
  configureDriveRoot,
  createTestArtifact,
  linkClientFolder,
  requestArtifactArchive,
  requestClientFolderCreation,
  unlinkClientFolder,
} from "@/lib/contract-integrations/drive";
import { computeLegacyHash, confirmLegacyFile, continueLegacyInventory, ignoreLegacyFile, startLegacyInventory } from "@/lib/contract-integrations/legacy";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { startContractFromEntry } from "@/lib/contract-integrations/form-responses";
import { prisma } from "@/lib/prisma";

/**
 * Ações de tela da Etapa 3 (Google Forms e Drive) — decisões HUMANAS.
 * Configuração da conexão/formulário/raiz: `integracoes.gerenciar`.
 * Entradas, pastas de cliente, arquivamento e acervo: `contratos.editar`.
 * Nenhuma ação devolve token, segredo ou resposta técnica do Google.
 */

type R = { ok: true; [k: string]: unknown } | { ok: false; error: string; [k: string]: unknown };
const TELA = "/configuracoes/integracoes/google";

async function gestor() {
  const v = await tryPermission("integracoes.gerenciar");
  return v ? { userId: v.id, email: v.email } : null;
}
async function editor() {
  const v = await tryPermission("contratos.editar");
  return v ? { userId: v.id, email: v.email } : null;
}
function refresh() {
  revalidatePath(TELA);
  revalidatePath("/contratos");
  revalidatePath("/contratos/entradas");
  revalidatePath("/contratos/respostas");
  revalidatePath("/contratos/pastas");
  revalidatePath("/contratos/acervo");
}
const done = <T extends R>(r: T): T => {
  if (r.ok) refresh();
  return r;
};

// ----- Conexão -------------------------------------------------------------

export async function disconnectGoogleAction(): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  return done(await disconnectGoogle(a));
}

// ----- Formulário ----------------------------------------------------------

export async function configureFormAction(input: string): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  return done(await configureForm(String(input ?? ""), a));
}

export async function saveFormMappingAction(formConnectionId: string, rows: { questionId: string; fieldPath: string }[]): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  const linhas = Array.isArray(rows) ? rows.slice(0, 200).map((r) => ({ questionId: String(r?.questionId ?? ""), fieldPath: String(r?.fieldPath ?? "") })) : [];
  return done(await saveFormMapping(String(formConnectionId), linhas, a));
}

export async function activateIncrementalAction(formConnectionId: string, cutoffIso: string, confirmed: boolean): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  if (!confirmed) return { ok: false, error: "Confirme a data de corte: respostas anteriores ficam só como histórico." };
  return done(await activateIncremental(String(formConnectionId), new Date(String(cutoffIso)), a));
}

export async function pauseFormAction(formConnectionId: string): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  return done(await pauseForm(String(formConnectionId), a));
}

/** Importar histórico / sincronizar agora: abre a janela na fila e executa já as páginas. */
export async function syncFormNowAction(formConnectionId: string, kind: "history" | "incremental"): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  const w = await requestFormSync(String(formConnectionId), kind === "history" ? "history" : "incremental", a);
  if (!w.ok) return w;
  const t = await prisma.contractAutomationTask.findFirst({ where: { kind: "forms_sync_page", businessKey: pageBusinessKey(w.windowId, 0) }, select: { id: true } });
  const r = t ? await runOperationNow(t.id, a, 20) : { ok: true as const, steps: 0, lastState: "BUSY" as const };
  refresh();
  if (!r.ok) return r;
  return resultadoDaSincronizacao(w.windowId, r);
}

/** Só a janela concluída é sucesso; nova tentativa, ocupada e falha voltam como erro explicado. */
async function resultadoDaSincronizacao(windowId: string, r: { steps: number; lastState: string }): Promise<R> {
  const d = await describeSyncResult(windowId, r);
  if (d.resultado === "CONCLUIDA" || d.resultado === "EM_FILA") return { ok: true, resultado: d.resultado, mensagem: d.mensagem, steps: r.steps, lastState: r.lastState };
  return { ok: false, resultado: d.resultado, error: d.mensagem, steps: r.steps, lastState: r.lastState };
}

/** Retoma a sincronização que ficou aberta (mesma janela, mesma tarefa; nada é recriado). */
export async function resumeFormSyncAction(formConnectionId: string): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  const p = await findPendingSyncTask(String(formConnectionId));
  if (!p.ok) return p;
  const r = await runOperationNow(p.taskId, a, 20);
  refresh();
  if (!r.ok) return r;
  return resultadoDaSincronizacao(p.windowId, r);
}

// ----- Drive: raiz ----------------------------------------------------------

export async function configureDriveRootAction(input: string, environment: string): Promise<R> {
  const a = await gestor();
  if (!a) return NO_PERMISSION;
  return done(await configureDriveRoot(String(input ?? ""), environment === "HOMOLOGATION" ? "HOMOLOGATION" : "PRODUCTION", a));
}

// ----- Entradas -------------------------------------------------------------

export async function openCaseFromEntryAction(submissionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await openCaseFromEntry(String(submissionId), a));
}

/** "Gerar contrato com estes dados" / "Continuar contrato vinculado" — idempotente (mesmo dossiê no duplo clique). */
export async function startContractFromEntryAction(submissionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const r = await startContractFromEntry(String(submissionId), a);
  if (r.ok) revalidatePath("/contratos/respostas");
  return done(r);
}

export async function linkEntryToClientAction(submissionId: string, clientId: string, confirmMismatch: boolean): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await linkEntryToClient(String(submissionId), String(clientId), confirmMismatch === true, a));
}

export async function ignoreEntryAction(submissionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await ignoreEntry(String(submissionId), a));
}

// ----- Drive: pastas de cliente ---------------------------------------------

export async function linkClientFolderAction(clientId: string, folderRef: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await linkClientFolder(String(clientId), String(folderRef ?? ""), a));
}

export async function unlinkClientFolderAction(clientId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await unlinkClientFolder(String(clientId), a));
}

export async function createClientFolderAction(clientId: string, confirmNoLegacyFolder: boolean, createDespiteHomonyms: boolean): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const r = await requestClientFolderCreation(String(clientId), { confirmNoLegacyFolder: confirmNoLegacyFolder === true, createDespiteHomonyms: createDespiteHomonyms === true }, a);
  if (!r.ok) {
    refresh();
    return r;
  }
  const run = await runOperationNow(r.taskId, a, 1);
  refresh();
  return run.ok ? { ok: true, lastState: run.lastState } : run;
}

export async function chooseHomonymFolderAction(clientId: string, folderId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await chooseHomonymFolder(String(clientId), String(folderId), a));
}

// ----- Arquivamento (infraestrutura; teste na homologação) -----------------

export async function createTestArtifactAction(clientId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await createTestArtifact(String(clientId), a));
}

export async function archivePreviewAction(artifactId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return archivePreview(String(artifactId));
}

export async function requestArchiveAction(artifactId: string, ackHash: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const r = await requestArtifactArchive(String(artifactId), String(ackHash ?? ""), a);
  if (!r.ok) return r;
  const run = await runOperationNow(r.taskId, a, 1);
  refresh();
  return run.ok ? { ok: true, lastState: run.lastState } : run;
}

// ----- Acervo ---------------------------------------------------------------

export async function legacyInventoryAction(): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const s = await startLegacyInventory(a);
  if (!s.ok) return s;
  return done(await continueLegacyInventory(s.importId, 5));
}

export async function legacyHashAction(fileId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await computeLegacyHash(String(fileId)));
}

export async function confirmLegacyFileAction(fileId: string, clientId: string, linkParentFolder: boolean): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await confirmLegacyFile(String(fileId), { clientId: String(clientId), linkParentFolder: linkParentFolder === true }, a));
}

export async function ignoreLegacyFileAction(fileId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  return done(await ignoreLegacyFile(String(fileId), a));
}

// ----- Google Picker (complemento da Etapa 3) ------------------------------

/**
 * Configuração PÚBLICA do Picker + tíquete assinado da seleção. Não devolve
 * token: o token de acesso do Picker é obtido no próprio navegador, só com
 * drive.file, e não passa pelo servidor.
 */
export async function pickerSessionAction(purpose: "root" | "client_folder" | "legacy", clientId?: string | null, environment?: string | null) {
  const perm = purpose === "root" ? "integracoes.gerenciar" : "contratos.editar";
  const v = await tryPermission(perm);
  if (!v) return NO_PERMISSION;
  // O seletor só serve ao Drive: desligado, não abre sessão nem emite tíquete.
  const { contractDriveArchiveEnabled, driveDisabled } = await import("@/lib/contract-integrations/drive-policy");
  if (!contractDriveArchiveEnabled()) return driveDisabled();
  const { pickerConfig, issuePickerTicket } = await import("@/lib/google/picker");
  const { resolveOwnerId } = await import("@/lib/auth/owner-scope");
  const ownerId = await resolveOwnerId();
  if (!ownerId) return { ok: false as const, error: "Sessão sem dono." };
  const config = await pickerConfig();
  if (!config.ready) return { ok: false as const, error: `Seletor do Google indisponível: falta ${config.missing.join(", ")}.` };
  if (!["root", "client_folder", "legacy"].includes(purpose)) return { ok: false as const, error: "Finalidade inválida." };
  return { ok: true as const, config, ticket: issuePickerTicket({ userId: v.id, ownerId, purpose, clientId: clientId ?? null, environment: environment ?? null }) };
}

/** IDs escolhidos no Picker: revalidados no servidor com a conexão do Finance. */
export async function registerPickedAction(ticket: string, ids: string[]): Promise<R> {
  const { readPickerTicket } = await import("@/lib/google/picker");
  const { resolveOwnerId } = await import("@/lib/auth/owner-scope");
  const { getViewer } = await import("@/lib/auth/viewer");
  const viewer = await getViewer();
  const ownerId = await resolveOwnerId();
  const t = ownerId ? readPickerTicket(String(ticket ?? ""), { userId: viewer.id, ownerId }) : null;
  if (!t) return { ok: false, error: "Seleção expirada ou de outra sessão — abra o seletor de novo." };
  const v = await tryPermission(t.p === "root" ? "integracoes.gerenciar" : "contratos.editar");
  if (!v) return NO_PERMISSION;
  const { registerPickedItems } = await import("@/lib/contract-integrations/picker-selection");
  return done(await registerPickedItems({ purpose: t.p, clientId: t.c, environment: t.e }, ids, { userId: v.id, email: v.email }));
}

// ----- Etapa 4: versões de modelo ------------------------------------------

export async function uploadTemplateVersionAction(formData: FormData): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const file = formData.get("file");
  const templateId = String(formData.get("templateId") ?? "");
  if (!(file instanceof File) || file.size === 0 || !file.name.toLowerCase().endsWith(".docx")) return { ok: false, error: "Envie o modelo em .docx." };
  if (file.size > 15 * 1024 * 1024) return { ok: false, error: "Arquivo acima de 15 MB." };
  const template = await prisma.contractTemplate.findFirst({ where: { id: templateId } });
  if (!template) return { ok: false, error: "Modelo não encontrado." };
  const { createTemplateVersion } = await import("@/lib/contracts/template-versions");
  const r = await createTemplateVersion({ template, buffer: Buffer.from(await file.arrayBuffer()), fileName: file.name, actor: { id: a.userId, email: a.email }, notes: String(formData.get("notes") ?? "").slice(0, 500) || null });
  if (r.ok) revalidatePath(`/contratos/${templateId}`);
  return r;
}

export async function updateTemplateVersionDraftAction(versionId: string, patch: { variables?: unknown; blocks?: unknown; acknowledgedStatics?: unknown }, expectedUpdatedAt?: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { z } = await import("zod");
  const Cond = z.union([
    z.object({ type: z.literal("ALWAYS") }),
    z.object({ type: z.literal("TERMS"), rule: z.enum(["RENEWAL_AUTOMATIC", "RENEWAL_EXPRESS", "NO_RENEWAL", "RENEWAL_NOTICE", "UPFRONT_PAYMENT", "INSTALLMENTS", "MODALITY_MRR", "MODALITY_TCV"]) }),
    z.object({ type: z.literal("MANUAL"), defaultIncluded: z.boolean() }),
  ]);
  const Block = z.object({ id: z.string(), label: z.string().trim().min(1).max(120), parent: z.string().nullable(), numbered: z.boolean(), condition: Cond, confirmed: z.boolean() });
  const Var = z.object({
    originalToken: z.string(), rawName: z.string(), key: z.string(), label: z.string().trim().min(1).max(120),
    type: z.enum(["text", "long_text", "date", "number", "money", "percent", "email", "phone", "document", "postal_code", "choice"]),
    required: z.boolean(), clientField: z.string().nullable(), documentKind: z.enum(["cpf", "cnpj", "any"]).optional(), options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    // Texto fixo do modelo (ex.: foro). Sem este campo o zod o descartaria em silêncio.
    fixedValue: z.string().max(2000).nullable().optional(),
  });
  try {
    const parsed = {
      variables: patch.variables === undefined ? undefined : z.array(Var).parse(patch.variables),
      blocks: patch.blocks === undefined ? undefined : z.array(Block).parse(patch.blocks),
      acknowledgedStatics: patch.acknowledgedStatics === undefined ? undefined : z.array(z.string().regex(/^\d{11,14}$/)).parse(patch.acknowledgedStatics),
    };
    const { updateTemplateVersionDraft } = await import("@/lib/contracts/template-versions");
    return done(await updateTemplateVersionDraft(String(versionId), parsed as any, { id: a.userId, email: a.email }, { expectedUpdatedAt: typeof expectedUpdatedAt === "string" ? expectedUpdatedAt : null }));
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? "Dados inválidos." };
  }
}

/** Novo RASCUNHO a partir da versão publicada, com o MESMO arquivo (sem reenviar o DOCX) — para ajustar metadados como o texto fixo do foro. */
export async function draftFromPublishedVersionAction(templateId: string, notes: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const template = await prisma.contractTemplate.findFirst({ where: { id: String(templateId) } });
  if (!template) return { ok: false, error: "Modelo não encontrado." };
  const { createDraftFromPublished } = await import("@/lib/contracts/template-versions");
  const r = await createDraftFromPublished({ template, actor: { id: a.userId, email: a.email }, notes: String(notes ?? "").slice(0, 500) || null });
  if (r.ok) revalidatePath(`/contratos/${template.id}`);
  return r;
}

export async function publishTemplateVersionAction(versionId: string, expectedUpdatedAt?: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { publishTemplateVersion } = await import("@/lib/contracts/template-versions");
  return done(await publishTemplateVersion(String(versionId), { id: a.userId, email: a.email }, { expectedUpdatedAt: typeof expectedUpdatedAt === "string" ? expectedUpdatedAt : null }));
}

export async function archiveTemplateVersionAction(versionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { archiveTemplateVersion } = await import("@/lib/contracts/template-versions");
  return done(await archiveTemplateVersion(String(versionId), { id: a.userId, email: a.email }));
}

// ----- Etapa 4: documento da versão -----------------------------------------

/** Renderiza agora (mesma fila; se o n8n já reservou, não duplica). */
export async function renderVersionNowAction(versionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { requestRender } = await import("@/lib/contract-render/finance");
  const r = await requestRender(String(versionId));
  if (!r.ok) return r;
  const run = await runOperationNow(r.taskId, a, 1);
  refresh();
  return run.ok ? { ok: true, lastState: run.lastState } : run;
}

export async function versionArchivePreviewAction(versionId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { versionArchivePreview } = await import("@/lib/contract-integrations/version-documents");
  return versionArchivePreview(String(versionId), a);
}

export async function archiveVersionDocumentsAction(versionId: string, ackHash: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { archiveVersionDocuments } = await import("@/lib/contract-integrations/version-documents");
  const r = await archiveVersionDocuments(String(versionId), String(ackHash ?? ""), a);
  if (!r.ok) return r;
  const estados: string[] = [];
  for (const id of r.taskIds) {
    const run = await runOperationNow(id, a, 1);
    estados.push(run.ok ? String(run.lastState) : "ERRO");
  }
  refresh();
  return { ok: true, states: estados };
}

export async function googleDocsCopyAction(versionId: string, ackHash: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { requestGoogleDocsCopy } = await import("@/lib/contract-integrations/version-documents");
  const r = await requestGoogleDocsCopy(String(versionId), String(ackHash ?? ""), a);
  if (!r.ok) return r;
  const run = r.taskId ? await runOperationNow(r.taskId, a, 1) : null;
  refresh();
  return { ok: true, lastState: run?.ok ? run.lastState : "PENDENTE" };
}

export async function visualCheckAction(artifactId: string, result: "CONFIRMED" | "REJECTED"): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { recordVisualCheck } = await import("@/lib/contract-integrations/version-documents");
  return done(await recordVisualCheck(String(artifactId), result === "CONFIRMED" ? "CONFIRMED" : "REJECTED", a));
}

export async function checkExternalChangeAction(artifactId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { checkExternalChange } = await import("@/lib/contract-integrations/version-documents");
  return checkExternalChange(String(artifactId));
}

export async function importExternalEditAction(artifactId: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { importExternalEdit } = await import("@/lib/contract-integrations/version-documents");
  return done(await importExternalEdit(String(artifactId), a));
}

export async function reanalyzeTemplateVersionAction(versionId: string, expectedUpdatedAt?: string): Promise<R> {
  const a = await editor();
  if (!a) return NO_PERMISSION;
  const { reanalyzeTemplateVersion } = await import("@/lib/contracts/template-versions");
  return done(await reanalyzeTemplateVersion(String(versionId), { id: a.userId, email: a.email }, { expectedUpdatedAt: typeof expectedUpdatedAt === "string" ? expectedUpdatedAt : null }));
}

/**
 * Liga/desliga a automação dos contratos (flag `contract_automation` do workspace da sessão). Só ADMIN
 * (`integracoes.gerenciar`); muda apenas a flag, com confirmação digitada, motivo e auditoria.
 */
export async function setContractAutomationFlagAction(input: { enabled: boolean; expectedEnabled: boolean; confirmation: string; reason: string }): Promise<R> {
  // Só sessão humana: principal declarado que não seja usuário da interface (API delegada, JOB, sistema) é recusado
  // antes de qualquer leitura — mesmo critério da rota de edição de documentos.
  const { getPrincipal } = await import("@/lib/auth/owner-scope");
  const p = getPrincipal();
  if (p && (p.kind !== "user" || p.origin !== "UI")) return NO_PERMISSION;
  const v = await tryPermission("integracoes.gerenciar");
  if (!v) return NO_PERMISSION;
  const { setAutomationFlag } = await import("@/lib/contract-automation/flag-admin");
  const r = await setAutomationFlag(
    { enabled: input?.enabled, expectedEnabled: input?.expectedEnabled, confirmation: input?.confirmation, reason: input?.reason },
    { id: v.id, email: v.email, origin: "UI", ownerId: v.workspaceOwnerId ?? v.id }
  );
  if (r.ok) revalidatePath(TELA);
  return r;
}
