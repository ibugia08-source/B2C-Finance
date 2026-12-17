import crypto from "crypto";
import type { ContractTemplate, ContractTemplateVersion, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { putFile, removeFile, safeFileName } from "@/lib/storage";
import { extractTemplateVariables, type TemplateVariable } from "@/lib/docx/template";
import { activeContent, docxStructure, openDocx, partTexts, DocxSafetyError, type DocxBlocker, type DocxStructure } from "@/lib/docx/ooxml";
import { blockPublishProblems, scanBlocks, type BlockScan, type ClauseBlock } from "@/lib/docx/blocks";
import { staticDocumentNumbers } from "@/lib/docx/checks";
import { validateVariableValue } from "@/lib/docx/variables";
import { isDerivedVariable, MAX_FIXED_VALUE_LENGTH, pendingFixedConfig } from "@/lib/contracts/fields";
import { summarizeTemplateIntake, type TemplateIntakeSummary } from "@/lib/contracts/template-intake";

/**
 * BIBLIOTECA VERSIONADA DE MODELOS (Etapa 4) — evolui ContractTemplate, sem
 * módulo paralelo.
 *
 *  · cada envio de arquivo = nova ContractTemplateVersion (DRAFT); o DOCX
 *    original fica guardado como veio e nunca é alterado (gatilho no banco);
 *  · PUBLICAR exige: nenhum conteúdo ativo/externo, blocos bem formados com
 *    condição confirmada e renovação/aviso só pela ficha. Só o que está entre
 *    {{ }} é substituível: CPF/CNPJ escrito no texto do DOCX (ex.: CNPJ da B2C)
 *    é texto fixo e NÃO exige confirmação (26/10/2026) — aparece como
 *    informação; a conferência de resíduos (documento desconhecido e dado de
 *    outro cliente) continua na geração e na revisão;
 *  · uma publicada por modelo; a anterior vira ARQUIVADA (documentos antigos
 *    continuam apontando para a versão que usaram);
 *  · os campos de arquivo/variáveis de ContractTemplate ESPELHAM a versão
 *    publicada: wizard, formulário público e pré-preenchimento seguem iguais;
 *  · modelos antigos ganharam a versão 1 por backfill (mesmo arquivo) e
 *    continuam funcionando sem blocos — a migração é gradual;
 *  · NOVO MODELO (26/10/2026): nasce em RASCUNHO junto com a v1 analisada
 *    (`createTemplateWithDraftVersion`) — só aparece para gerar depois que uma
 *    pessoa publica a versão.
 */

const DOCX_MIME = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
type Actor = { id: string | null; email: string | null };

export type TemplateAnalysis = {
  structure: DocxStructure;
  blockers: DocxBlocker[];
  blockScan: Omit<BlockScan, "blocks"> & { blockIds: string[] };
  staticDocuments: string[];
  warnings: string[];
  analyzedAt: string;
};

export function analyzeTemplateFile(buffer: Buffer, previous: { variables?: TemplateVariable[]; blocks?: ClauseBlock[] } = {}) {
  const zip = openDocx(buffer);
  const { variables: detected, warnings } = extractTemplateVariables(buffer);
  // Compatibilidade gradual: mapeamento/tipos já ajustados na versão anterior são mantidos por rawName.
  const prev = new Map((previous.variables ?? []).map((v) => [v.rawName, v]));
  const variables = detected.map((v) => (prev.has(v.rawName) ? { ...v, ...prev.get(v.rawName)!, originalToken: v.originalToken } : v));
  const doc = partTexts(zip).find((p) => p.part === "word/document.xml")!.paragraphs;
  const scan = scanBlocks(doc, previous.blocks ?? []);
  const structure = docxStructure(zip);
  if (structure.manualReferences.length) {
    warnings.push(`Remissões escritas à mão não se atualizam ao incluir/remover cláusulas: ${structure.manualReferences.slice(0, 5).join("; ")}. Use {{ref:id}}.`);
  }
  const analysis: TemplateAnalysis = {
    structure,
    blockers: activeContent(zip),
    blockScan: { numberedOrder: scan.numberedOrder, refs: scan.refs, problems: scan.problems, blockIds: scan.blocks.map((b) => b.id) },
    staticDocuments: staticDocumentNumbers(zip),
    warnings,
    analyzedAt: new Date().toISOString(),
  };
  return { variables, blocks: scan.blocks, analysis, scan };
}

/** Pendências para publicar (vazio = pode publicar). */
export function publishProblems(v: Pick<ContractTemplateVersion, "analysis" | "blocks" | "acknowledgedStatics" | "variables">, scan: BlockScan): string[] {
  const a = v.analysis as unknown as TemplateAnalysis;
  const out: string[] = [];
  for (const b of a.blockers ?? []) out.push(`Conteúdo não permitido: ${b.detail}`);
  out.push(...blockPublishProblems(scan, v.blocks as unknown as ClauseBlock[]));
  // CPF/CNPJ do texto fixo não bloqueia (26/10/2026): o DOCX fora de {{ }} permanece como está.
  const vars = v.variables as unknown as TemplateVariable[];
  for (const x of vars) if (x.type === "choice" && !x.options?.length) out.push(`A variável "${x.label}" é de escolha e precisa de opções.`);
  // Texto fixo por modelo (foro): a versão publicada precisa defini-lo — nada é sugerido nem herdado.
  for (const x of vars) if (pendingFixedConfig(x)) out.push(`${x.originalToken} é texto fixo do modelo: defina o texto exato nesta versão (Tipos e textos fixos das variáveis) antes de publicar.`);
  return out;
}

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex");

/** Análise do DOCX enviado para a tela de novo modelo (motor versionado; nada é gravado). */
export function inspectTemplateBuffer(buffer: Buffer, fileName: string): { ok: true; summary: TemplateIntakeSummary } | { ok: false; error: string } {
  try {
    const a = analyzeTemplateFile(buffer);
    return { ok: true, summary: summarizeTemplateIntake({ fileHash: sha256(buffer), fileName, variables: a.variables, blocks: a.blocks, analysis: a.analysis }) };
  } catch (e) {
    return { ok: false, error: e instanceof DocxSafetyError || e instanceof Error ? e.message : "DOCX inválido." };
  }
}

export type NewTemplateMeta = {
  name: string;
  description: string | null;
  commercialType: ContractTemplate["commercialType"];
  billingModel: ContractTemplate["billingModel"];
  durationType: ContractTemplate["durationType"];
  durationMonths: number | null;
  monthlyAmount: number | null;
  totalAmount: number | null;
  defaultDueDay: number | null;
  includedServices: string[];
  internalNotes: string | null;
};

/**
 * NOVO MODELO = ContractTemplate em RASCUNHO + v1 (DRAFT, origem UPLOAD) analisada pelo motor versionado,
 * numa transação. `expectedFileHash` é o sha256 do arquivo que a pessoa VIU analisado: se o arquivo enviado
 * para salvar for outro, nada é gravado. Não publica, não ativa, não cria backfill legado; os campos de
 * arquivo/variáveis do modelo espelham a v1 só como rascunho (gerar exige versão publicada).
 * Falha na transação — o arquivo novo tem caminho EXCLUSIVO deste envio; um órfão é preferível a uma
 * referência quebrada:
 *  · erro ANTES do fim do corpo (criação/auditoria): rollback comprovado → remove só esse arquivo
 *    (`FALHA_SEM_GRAVAR`);
 *  · erro DEPOIS do fim do corpo (commit sem confirmação): leitura de reconciliação pelo caminho do arquivo.
 *    Achou o modelo/v1 → foi gravado (devolve os ids); confirmou que não existe → remove; a leitura falhou →
 *    preserva o arquivo e responde `RESULTADO_INCERTO`. Nada é repetido automaticamente.
 */
export async function createTemplateWithDraftVersion(p: { buffer: Buffer; fileName: string; expectedFileHash: string; meta: NewTemplateMeta; actor: Actor }) {
  const fileHash = sha256(p.buffer);
  if (!/^[0-9a-f]{64}$/.test(p.expectedFileHash) || p.expectedFileHash !== fileHash) {
    return { ok: false as const, code: "ARQUIVO_TROCADO" as const, error: "O arquivo enviado não é o que foi analisado. Selecione o arquivo de novo e confira a análise antes de salvar." };
  }
  let analyzed: ReturnType<typeof analyzeTemplateFile>;
  try {
    analyzed = analyzeTemplateFile(p.buffer);
  } catch (e) {
    return { ok: false as const, error: e instanceof DocxSafetyError || e instanceof Error ? e.message : "DOCX inválido." };
  }
  const filePath = `contract-templates/novo-${crypto.randomUUID()}/v1/${safeFileName(p.fileName)}`;
  await putFile(filePath, p.buffer, DOCX_MIME);
  const fileName = p.fileName.slice(0, 200);
  let r: { templateId: string; versionId: string };
  let corpoConcluido = false;
  try {
    r = await prisma.$transaction(async (tx) => {
      const t = await tx.contractTemplate.create({
        data: {
          ...p.meta,
          status: "DRAFT",
          originalFileName: fileName,
          filePath,
          mimeType: DOCX_MIME,
          fileSize: p.buffer.length,
          fileHash,
          variables: analyzed.variables as unknown as Prisma.InputJsonValue,
          warnings: analyzed.analysis.warnings as unknown as Prisma.InputJsonValue,
        },
      });
      if (!t.ownerId) throw new Error("Modelo sem dono.");
      const v = await tx.contractTemplateVersion.create({
        data: {
          ownerId: t.ownerId, templateId: t.id, version: 1, status: "DRAFT", origin: "UPLOAD",
          originalFileName: fileName, filePath, fileSize: p.buffer.length, fileHash,
          variables: analyzed.variables as unknown as Prisma.InputJsonValue,
          blocks: analyzed.blocks as unknown as Prisma.InputJsonValue,
          analysis: analyzed.analysis as unknown as Prisma.InputJsonValue,
          acknowledgedStatics: [],
          notes: "Versão 1 (novo modelo)",
          createdById: p.actor.id,
        },
      });
      await auditEvent(tx as any, "ContractTemplate", t.id, "CREATE", { origin: "UI", actorId: p.actor.id, actorEmail: p.actor.email, reason: "Novo modelo em rascunho (v1 analisada; publicação é decisão separada)" });
      await auditEvent(tx as any, "ContractTemplateVersion", v.id, "CREATE", { origin: "UI", actorId: p.actor.id, actorEmail: p.actor.email, reason: "Versão 1 (rascunho)" });
      corpoConcluido = true;
      return { templateId: t.id, versionId: v.id };
    });
  } catch (e) {
    const erro = (e as any)?.code ?? (e as any)?.name ?? "Error";
    if (!corpoConcluido) {
      await removeFile(filePath).catch(() => undefined);
      console.error("[contratos] novo modelo: transação desfeita, arquivo novo removido", { erro });
      return { ok: false as const, code: "FALHA_SEM_GRAVAR" as const, error: "Não foi possível salvar o modelo agora. Nada foi gravado — tente de novo." };
    }
    // Commit sem confirmação: só a leitura decide; na dúvida o arquivo fica.
    try {
      const [tpl, ver] = await Promise.all([
        prisma.contractTemplate.findFirst({ where: { filePath }, select: { id: true } }),
        prisma.contractTemplateVersion.findFirst({ where: { filePath }, select: { id: true } }),
      ]);
      if (tpl && ver) {
        console.error("[contratos] novo modelo: confirmação falhou, mas o rascunho está gravado", { erro });
        return { ok: true as const, templateId: tpl.id, versionId: ver.id, version: 1 };
      }
      if (!tpl && !ver) {
        await removeFile(filePath).catch(() => undefined);
        console.error("[contratos] novo modelo: confirmação falhou e nada foi gravado (conferido); arquivo novo removido", { erro });
        return { ok: false as const, code: "FALHA_SEM_GRAVAR" as const, error: "Não foi possível salvar o modelo agora. Nada foi gravado — tente de novo." };
      }
    } catch {
      // leitura de reconciliação falhou: segue como incerto
    }
    console.error("[contratos] novo modelo: resultado incerto; arquivo preservado", { erro });
    return { ok: false as const, code: "RESULTADO_INCERTO" as const, error: "Não foi possível confirmar se o modelo foi salvo. Nada é repetido automaticamente: confira a lista de modelos antes de tentar de novo." };
  }
  return { ok: true as const, ...r, version: 1 };
}

/** Versão 1 a partir dos campos do modelo (modelos criados antes da Etapa 4, sem backfill). */
export async function ensureLegacyVersion(template: ContractTemplate): Promise<ContractTemplateVersion | null> {
  const existing = await prisma.contractTemplateVersion.findFirst({ where: { templateId: template.id }, orderBy: { version: "desc" } });
  if (existing || !template.ownerId) return existing;
  await prisma.contractTemplateVersion.createMany({
    data: [
      {
        id: `ctv_${crypto.createHash("md5").update(`${template.id}:1`).digest("hex")}`,
        ownerId: template.ownerId,
        templateId: template.id,
        version: 1,
        status: template.status === "ACTIVE" ? "PUBLISHED" : template.status === "ARCHIVED" ? "ARCHIVED" : "DRAFT",
        originalFileName: template.originalFileName,
        filePath: template.filePath,
        fileSize: template.fileSize,
        fileHash: template.fileHash ?? `sem-hash:${template.id}`,
        variables: template.variables as Prisma.InputJsonValue,
        origin: "LEGACY_BACKFILL",
        publishedAt: template.status === "ACTIVE" ? template.updatedAt : null,
      },
    ],
    skipDuplicates: true,
  });
  return prisma.contractTemplateVersion.findFirst({ where: { templateId: template.id }, orderBy: { version: "desc" } });
}

/** A versão PUBLICADA do modelo (a que gera documentos). */
export async function publishedVersion(template: ContractTemplate): Promise<ContractTemplateVersion | null> {
  await ensureLegacyVersion(template);
  return prisma.contractTemplateVersion.findFirst({ where: { templateId: template.id, status: "PUBLISHED" } });
}

/** Novo arquivo para o modelo → versão em RASCUNHO (não muda o que está publicado). */
export async function createTemplateVersion(p: { template: ContractTemplate; buffer: Buffer; fileName: string; actor: Actor; notes?: string | null }) {
  const ownerId = p.template.ownerId;
  if (!ownerId) return { ok: false as const, error: "Modelo sem dono." };
  await ensureLegacyVersion(p.template);
  const base =
    (await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id, status: "PUBLISHED" } })) ??
    (await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id }, orderBy: { version: "desc" } }));
  let analyzed: ReturnType<typeof analyzeTemplateFile>;
  try {
    analyzed = analyzeTemplateFile(p.buffer, { variables: base?.variables as unknown as TemplateVariable[], blocks: base?.blocks as unknown as ClauseBlock[] });
  } catch (e) {
    return { ok: false as const, error: e instanceof DocxSafetyError || e instanceof Error ? e.message : "DOCX inválido." };
  }
  const fileHash = crypto.createHash("sha256").update(p.buffer).digest("hex");
  const filePath = `contract-templates/${p.template.id}/v-${crypto.randomUUID()}/${safeFileName(p.fileName)}`;
  await putFile(filePath, p.buffer, DOCX_MIME);
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const ultimo = await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id }, orderBy: { version: "desc" }, select: { version: true } });
    try {
      const v = await prisma.contractTemplateVersion.create({
        data: {
          ownerId, templateId: p.template.id, version: (ultimo?.version ?? 0) + 1, status: "DRAFT",
          originalFileName: p.fileName.slice(0, 200), filePath, fileSize: p.buffer.length, fileHash,
          variables: analyzed.variables as unknown as Prisma.InputJsonValue,
          blocks: analyzed.blocks as unknown as Prisma.InputJsonValue,
          analysis: analyzed.analysis as unknown as Prisma.InputJsonValue,
          acknowledgedStatics: ((base?.acknowledgedStatics as unknown as string[]) ?? []).filter((d) => analyzed.analysis.staticDocuments.includes(d)),
          notes: p.notes ?? null,
          createdById: p.actor.id,
        },
      });
      await auditEvent(prisma as any, "ContractTemplateVersion", v.id, "CREATE", { origin: "UI", actorId: p.actor.id, actorEmail: p.actor.email, reason: `Versão ${v.version} (rascunho)` });
      return { ok: true as const, versionId: v.id, version: v.version };
    } catch (e: any) {
      if (e?.code !== "P2002") throw e; // corrida no número da versão: tenta o próximo
    }
  }
  return { ok: false as const, error: "Não foi possível numerar a nova versão — tente de novo." };
}

/**
 * Novo RASCUNHO a partir da versão PUBLICADA, reaproveitando o MESMO arquivo guardado (mesmo caminho e
 * hash, conferidos) e os metadados dela — para ajustar tipos, blocos ou texto fixo (ex.: foro) sem reenviar
 * o DOCX. A publicada continua gerando até o rascunho ser publicado; documentos já gerados não mudam.
 */
export async function createDraftFromPublished(p: { template: ContractTemplate; actor: Actor; notes?: string | null }) {
  const ownerId = p.template.ownerId;
  if (!ownerId) return { ok: false as const, error: "Modelo sem dono." };
  await ensureLegacyVersion(p.template);
  const base = await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id, status: "PUBLISHED" } });
  if (!base) return { ok: false as const, error: "Este modelo não tem versão publicada." };
  if (await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id, status: "DRAFT" }, select: { id: true } })) {
    return { ok: false as const, error: "Já existe um rascunho deste modelo: ajuste-o ou arquive-o antes." };
  }
  const { getFile } = await import("@/lib/storage");
  const buf = await getFile(base.filePath);
  if (crypto.createHash("sha256").update(buf).digest("hex") !== base.fileHash && base.origin !== "LEGACY_BACKFILL") {
    return { ok: false as const, error: "O arquivo da versão publicada não confere com o hash registrado." };
  }
  for (let tentativa = 0; tentativa < 3; tentativa++) {
    const ultimo = await prisma.contractTemplateVersion.findFirst({ where: { templateId: p.template.id }, orderBy: { version: "desc" }, select: { version: true } });
    try {
      const v = await prisma.contractTemplateVersion.create({
        data: {
          ownerId, templateId: p.template.id, version: (ultimo?.version ?? 0) + 1, status: "DRAFT",
          originalFileName: base.originalFileName, filePath: base.filePath, fileSize: base.fileSize,
          fileHash: base.origin === "LEGACY_BACKFILL" ? crypto.createHash("sha256").update(buf).digest("hex") : base.fileHash,
          variables: base.variables as Prisma.InputJsonValue, blocks: base.blocks as Prisma.InputJsonValue,
          analysis: (base.analysis ?? undefined) as Prisma.InputJsonValue | undefined, acknowledgedStatics: base.acknowledgedStatics as Prisma.InputJsonValue,
          notes: p.notes ?? `Ajuste de metadados a partir da v${base.version}`, createdById: p.actor.id,
        },
      });
      await auditEvent(prisma as any, "ContractTemplateVersion", v.id, "CREATE", { origin: "UI", actorId: p.actor.id, actorEmail: p.actor.email, reason: `Versão ${v.version} (rascunho a partir da v${base.version}, mesmo arquivo)` });
      return { ok: true as const, versionId: v.id, version: v.version };
    } catch (e: any) {
      if (e?.code !== "P2002") throw e;
    }
  }
  return { ok: false as const, error: "Não foi possível numerar a nova versão — tente de novo." };
}

/** Ajustes do RASCUNHO: tipos/mapeamento das variáveis, condição dos blocos, dados fixos reconhecidos. */
/**
 * Rascunho alterado depois que a tela carregou (outra aba ou o outro editor da mesma página): gravar ou
 * publicar o que a tela tem desfaria a outra alteração em silêncio. `expectedUpdatedAt` é o `updatedAt`
 * do rascunho que a tela recebeu; mesmo sem ele, a gravação é condicional à leitura feita aqui.
 */
export const RASCUNHO_MUDOU = "O rascunho foi alterado depois que esta tela carregou (outra aba ou o outro editor desta página). Nada foi gravado: recarregue a página, confira e tente de novo.";
const mudouDesde = (atual: Date, esperado?: string | null) => !!esperado && atual.getTime() !== new Date(esperado).getTime();

export async function updateTemplateVersionDraft(
  versionId: string,
  patch: { variables?: TemplateVariable[]; blocks?: ClauseBlock[]; acknowledgedStatics?: string[] },
  actor: Actor,
  opts: { expectedUpdatedAt?: string | null } = {}
) {
  const v = await prisma.contractTemplateVersion.findFirst({ where: { id: versionId } });
  if (!v) return { ok: false as const, error: "Versão não encontrada." };
  if (v.status !== "DRAFT") return { ok: false as const, error: "Só rascunho pode ser ajustado — crie uma nova versão." };
  if (mudouDesde(v.updatedAt, opts.expectedUpdatedAt)) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
  const data: Prisma.ContractTemplateVersionUpdateManyMutationInput = {};
  if (patch.variables) {
    const atuais = new Set((v.variables as unknown as TemplateVariable[]).map((x) => x.rawName));
    if (patch.variables.length !== atuais.size || patch.variables.some((x) => !atuais.has(x.rawName))) {
      return { ok: false as const, error: "As variáveis não conferem com o arquivo desta versão." };
    }
    // Texto fixo do modelo: só em variável livre, limpo, dentro do limite e válido para o tipo dela.
    const variaveis: TemplateVariable[] = [];
    for (const x of patch.variables) {
      const fixo = typeof x.fixedValue === "string" ? x.fixedValue.trim() : "";
      if (!fixo) {
        const { fixedValue: _semFixo, ...resto } = x;
        variaveis.push(resto);
        continue;
      }
      if (isDerivedVariable(x)) return { ok: false as const, error: `${x.label}: vem da ficha/cadastro e não pode ter texto fixo no modelo.` };
      if (fixo.length > MAX_FIXED_VALUE_LENGTH) return { ok: false as const, error: `${x.label}: texto fixo acima de ${MAX_FIXED_VALUE_LENGTH} caracteres.` };
      const invalido = validateVariableValue(x, fixo);
      if (invalido) return { ok: false as const, error: invalido };
      variaveis.push({ ...x, fixedValue: fixo });
    }
    data.variables = variaveis as unknown as Prisma.InputJsonValue;
  }
  if (patch.blocks) {
    const ids = new Set((v.blocks as unknown as ClauseBlock[]).map((b) => b.id));
    if (patch.blocks.length !== ids.size || patch.blocks.some((b) => !ids.has(b.id))) return { ok: false as const, error: "Os blocos não conferem com o arquivo desta versão." };
    data.blocks = patch.blocks as unknown as Prisma.InputJsonValue;
  }
  if (patch.acknowledgedStatics) {
    const estaticos = new Set((v.analysis as unknown as TemplateAnalysis).staticDocuments ?? []);
    data.acknowledgedStatics = patch.acknowledgedStatics.filter((d) => estaticos.has(d)) as unknown as Prisma.InputJsonValue;
  }
  // Token DESTA gravação: definido aqui (nunca relido, para não devolver o de outra escrita que entre
  // depois) e sempre posterior ao anterior, mesmo no mesmo milissegundo. Gravação e auditoria juntas.
  const token = new Date(Math.max(Date.now(), v.updatedAt.getTime() + 1));
  data.updatedAt = token;
  const conflito = new Error(RASCUNHO_MUDOU);
  try {
    await prisma.$transaction(async (tx) => {
      const n = await tx.contractTemplateVersion.updateMany({ where: { id: v.id, status: "DRAFT", updatedAt: v.updatedAt }, data });
      if (n.count !== 1) throw conflito;
      await auditUpdate(tx as any, "ContractTemplateVersion", v.id, {}, { ajustado: Object.keys(patch).join(",") }, { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "Rascunho ajustado" });
    });
  } catch (e) {
    if (e === conflito) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
    throw e;
  }
  return { ok: true as const, updatedAt: token.toISOString() };
}

/** Publica o rascunho: passa a gerar documentos; a publicada anterior é arquivada. */
export async function publishTemplateVersion(versionId: string, actor: Actor, opts: { expectedUpdatedAt?: string | null } = {}) {
  const v = await prisma.contractTemplateVersion.findFirst({ where: { id: versionId } });
  if (!v) return { ok: false as const, error: "Versão não encontrada." };
  if (v.status !== "DRAFT") return { ok: false as const, error: "Só rascunho pode ser publicado." };
  if (mudouDesde(v.updatedAt, opts.expectedUpdatedAt)) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
  const { getFile } = await import("@/lib/storage");
  const buf = await getFile(v.filePath);
  if (crypto.createHash("sha256").update(buf).digest("hex") !== v.fileHash) return { ok: false as const, error: "O arquivo guardado não confere com o hash da versão." };
  const scan = scanBlocks(partTexts(openDocx(buf)).find((p) => p.part === "word/document.xml")!.paragraphs, v.blocks as unknown as ClauseBlock[]);
  const problems = publishProblems(v, scan);
  if (problems.length) return { ok: false as const, error: "Pendências antes de publicar.", problems };
  const conflito = new Error(RASCUNHO_MUDOU);
  try {
  await prisma.$transaction(async (tx) => {
    // Arquiva a anterior antes (índice: uma publicada por modelo) e publica exatamente o rascunho conferido
    // acima; se ele mudou no meio do caminho, a transação desfaz tudo.
    const anterior = await tx.contractTemplateVersion.findFirst({ where: { templateId: v.templateId, status: "PUBLISHED" } });
    if (anterior) await tx.contractTemplateVersion.update({ where: { id: anterior.id }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    const pub = await tx.contractTemplateVersion.updateMany({ where: { id: v.id, status: "DRAFT", updatedAt: v.updatedAt }, data: { status: "PUBLISHED", publishedAt: new Date(), publishedById: actor.id } });
    if (pub.count !== 1) throw conflito;
    await tx.contractTemplate.update({
      where: { id: v.templateId },
      data: { status: "ACTIVE", filePath: v.filePath, fileHash: v.fileHash, fileSize: v.fileSize, originalFileName: v.originalFileName, variables: v.variables as Prisma.InputJsonValue, warnings: ((v.analysis as any)?.warnings ?? []) as Prisma.InputJsonValue },
    });
    await auditUpdate(tx as any, "ContractTemplateVersion", v.id, { status: "DRAFT" }, { status: "PUBLISHED" }, { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: anterior ? `Publicada; v${anterior.version} arquivada` : "Publicada" });
  });
  } catch (e) {
    if (e === conflito) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
    throw e;
  }
  return { ok: true as const };
}

/** Arquiva uma versão. Arquivar a publicada deixa o modelo sem gerar documentos. */
export async function archiveTemplateVersion(versionId: string, actor: Actor) {
  const v = await prisma.contractTemplateVersion.findFirst({ where: { id: versionId } });
  if (!v) return { ok: false as const, error: "Versão não encontrada." };
  if (v.status === "ARCHIVED") return { ok: false as const, error: "Versão já arquivada." };
  await prisma.$transaction(async (tx) => {
    await tx.contractTemplateVersion.update({ where: { id: v.id }, data: { status: "ARCHIVED", archivedAt: new Date() } });
    if (v.status === "PUBLISHED") await tx.contractTemplate.update({ where: { id: v.templateId }, data: { status: "ARCHIVED" } });
    await auditUpdate(tx as any, "ContractTemplateVersion", v.id, { status: v.status }, { status: "ARCHIVED" }, { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "Arquivada" });
  });
  return { ok: true as const };
}

/**
 * (Re)analisa o arquivo do RASCUNHO — só o inventário; variáveis e blocos não mudam. Publicada e arquivada
 * são histórico: ficam como estão. A gravação é condicional ao rascunho lido (mesmo token do editor e
 * de publicar), com auditoria na mesma transação; publicar ou salvar no meio da análise a recusa.
 */
export async function reanalyzeTemplateVersion(versionId: string, actor: Actor, opts: { expectedUpdatedAt?: string | null } = {}) {
  const v = await prisma.contractTemplateVersion.findFirst({ where: { id: versionId } });
  if (!v) return { ok: false as const, error: "Versão não encontrada." };
  if (v.status !== "DRAFT") return { ok: false as const, error: "Só o rascunho é reanalisado: versão publicada ou arquivada fica como está. Crie um rascunho para analisar de novo.", code: "NOT_DRAFT" as const };
  if (mudouDesde(v.updatedAt, opts.expectedUpdatedAt)) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
  const { getFile } = await import("@/lib/storage");
  let analysis: Prisma.InputJsonValue;
  try {
    const a = analyzeTemplateFile(await getFile(v.filePath), { variables: v.variables as unknown as TemplateVariable[], blocks: v.blocks as unknown as ClauseBlock[] });
    analysis = a.analysis as unknown as Prisma.InputJsonValue;
  } catch (e) {
    return { ok: false as const, error: e instanceof Error ? e.message : "DOCX inválido." };
  }
  const token = new Date(Math.max(Date.now(), v.updatedAt.getTime() + 1));
  const conflito = new Error(RASCUNHO_MUDOU);
  try {
    await prisma.$transaction(async (tx) => {
      const n = await tx.contractTemplateVersion.updateMany({ where: { id: v.id, status: "DRAFT", updatedAt: v.updatedAt }, data: { analysis, updatedAt: token } });
      if (n.count !== 1) throw conflito;
      await auditUpdate(tx as any, "ContractTemplateVersion", v.id, {}, { ajustado: "analysis" }, { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "Rascunho reanalisado" });
    });
  } catch (e) {
    if (e === conflito) return { ok: false as const, error: RASCUNHO_MUDOU, code: "DRAFT_CHANGED" as const };
    throw e;
  }
  return { ok: true as const, updatedAt: token.toISOString() };
}
