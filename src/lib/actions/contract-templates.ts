"use server";
import { prisma } from "@/lib/prisma";
import { revalidateAgency } from "@/lib/revalidate";
import { z } from "zod";
import crypto from "crypto";
import {
  BillingModel,
  ContractCommercialType,
  ContractDurationType,
  ContractTemplateStatus,
  ClientDocumentType,
  GeneratedContractStatus,
} from "@prisma/client";
import { NO_PERMISSION, requirePermission, tryPermission } from "@/lib/auth/viewer";
import type { TemplateIntakeSummary } from "@/lib/contracts/template-intake";
import { parseBRL, clean } from "@/lib/format";
import {
  extractTemplateVariables,
  type TemplateVariable,
} from "@/lib/docx/template";
import { putFile, removeFile, safeFileName } from "@/lib/storage";
import type { ActionResult } from "./clients";

const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const MAX_UPLOAD_MB = Number(process.env.B2C_MAX_UPLOAD_MB ?? 10);


async function readUpload(
  file: unknown,
  opts: { docxOnly?: boolean } = {}
): Promise<{ buffer: Buffer; name: string; type: string; size: number }> {
  if (!file || typeof file === "string" || !(file instanceof File) || file.size === 0) {
    throw new Error("Selecione um arquivo.");
  }
  if (file.size > MAX_UPLOAD_MB * 1024 * 1024) {
    throw new Error(`Arquivo acima de ${MAX_UPLOAD_MB} MB — envie um arquivo menor.`);
  }
  if (opts.docxOnly && !file.name.toLowerCase().endsWith(".docx")) {
    throw new Error("Envie o modelo em formato .docx (Word).");
  }
  const buffer = Buffer.from(await file.arrayBuffer());
  return { buffer, name: file.name, type: file.type || DOCX_MIME, size: file.size };
}

const VariableSchema = z.object({
  originalToken: z.string().min(1),
  rawName: z.string().min(1),
  key: z.string().min(1),
  label: z.string().min(1),
  type: z.enum(["text", "long_text", "date", "number", "money", "percent", "email", "phone", "document", "postal_code", "choice"]),
  required: z.boolean(),
  clientField: z.string().nullable(),
  documentKind: z.enum(["cpf", "cnpj", "any"]).optional(),
  options: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
});

// ---------- Análise (prévia antes de salvar) ----------

export type TemplateInspection =
  | { ok: true; variables: TemplateVariable[]; warnings: string[]; summary: TemplateIntakeSummary }
  | { ok: false; error: string };

/**
 * Lê o DOCX enviado e devolve a análise do MOTOR VERSIONADO (variáveis distintas, origem sugerida, o que
 * precisa de configuração, cláusulas, alertas e o sha256 do arquivo analisado), sem persistir nada e sem IA.
 * Sem permissão responde no lugar (o diálogo não é derrubado por redirect).
 */
export async function inspectContractTemplateFile(
  formData: FormData
): Promise<TemplateInspection> {
  if (!(await tryPermission("contratos.editar"))) return NO_PERMISSION;
  try {
    const { buffer, name } = await readUpload(formData.get("file"), { docxOnly: true });
    const { inspectTemplateBuffer } = await import("@/lib/contracts/template-versions");
    const r = inspectTemplateBuffer(buffer, name);
    if (!r.ok) return r;
    const warnings = [...r.summary.warnings];
    if (r.summary.variables.length === 0) {
      warnings.push(
        "Nenhuma variável foi identificada neste modelo. Confira se o documento utiliza variáveis no formato {{Nome da variável}}."
      );
    }
    const { variables } = extractTemplateVariables(buffer);
    return { ok: true, variables, warnings, summary: { ...r.summary, warnings } };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Não foi possível ler o modelo." };
  }
}

// ---------- Análise de metadados com IA (pré-preenche o cadastro) ----------

export type TemplateMetaExtraction =
  | {
      ok: true;
      data: {
        commercialType: string | null;
        billingModel: string | null;
        durationType: string | null;
        durationMonths: number | null;
        monthlyAmount: number | null;
        totalAmount: number | null;
        defaultDueDay: number | null;
        includedServices: string[];
      };
    }
  | { ok: false; error: string };

/**
 * Lê o TEXTO do modelo DOCX e usa a IA configurada para sugerir os metadados
 * comerciais (tipo, prazo, valores, serviços) — o usuário confere antes de
 * salvar; nada é gravado aqui.
 */
export async function extractTemplateMeta(formData: FormData): Promise<TemplateMetaExtraction> {
  await requirePermission("contratos.editar");
  try {
    const { buffer } = await readUpload(formData.get("file"), { docxOnly: true });
    const { getDocxText } = await import("@/lib/docx/template");
    const text = getDocxText(buffer);
    if (text.length < 100) {
      return { ok: false, error: "O modelo tem pouco texto para análise automática." };
    }

    const { getAISettings, isConfigured, chatComplete } = await import("@/lib/ai/provider");
    const settings = await getAISettings();
    if (!isConfigured(settings)) {
      return {
        ok: false,
        error: "IA não configurada — preencha manualmente ou configure o Assistente IA.",
      };
    }

    const system = `Você extrai metadados comerciais de um MODELO de contrato de uma agência de marketing (B2C Gestão). O texto contém variáveis {{assim}} que serão preenchidas depois — ignore-as como valores.
Responda APENAS um JSON válido com estes campos (null quando o contrato não disser):
{"commercialType":"MRR|TCV|ONE_TIME|CUSTOM|null","billingModel":"MONTHLY|UPFRONT|INSTALLMENTS|CUSTOM|null","durationType":"MONTHLY|QUARTERLY|SEMIANNUAL|ANNUAL|CUSTOM|null","durationMonths":number|null,"monthlyAmount":number|null,"totalAmount":number|null,"defaultDueDay":number|null,"includedServices":["..."]}
Regras: MRR = recorrência mensal sem prazo de pagamento único; TCV = valor total fechado do contrato. durationMonths em meses (trimestral=3, semestral=6, anual=12). Valores em número (1200.50), sem R$. includedServices = serviços/entregas listados no objeto do contrato (curtos, ex.: "Tráfego pago"). defaultDueDay entre 1 e 28. Nunca invente valores que não estão no texto.`;

    const result = await chatComplete({
      settings,
      system,
      messages: [{ role: "user", content: `MODELO DE CONTRATO:\n${text.slice(0, 14000)}` }],
      maxTokens: 400,
    });

    const raw = result.text.replace(/```json|```/g, "").trim();
    const json = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));

    const num = (v: unknown): number | null =>
      typeof v === "number" && isFinite(v) && v > 0 ? v : null;
    const oneOf = <T extends string>(v: unknown, opts: readonly T[]): T | null =>
      typeof v === "string" && (opts as readonly string[]).includes(v) ? (v as T) : null;

    return {
      ok: true,
      data: {
        commercialType: oneOf(json.commercialType, ["MRR", "TCV", "ONE_TIME", "CUSTOM"]),
        billingModel: oneOf(json.billingModel, ["MONTHLY", "UPFRONT", "INSTALLMENTS", "CUSTOM"]),
        durationType: oneOf(json.durationType, ["MONTHLY", "QUARTERLY", "SEMIANNUAL", "ANNUAL", "CUSTOM"]),
        durationMonths: num(json.durationMonths),
        monthlyAmount: num(json.monthlyAmount),
        totalAmount: num(json.totalAmount),
        defaultDueDay:
          num(json.defaultDueDay) != null && Number(json.defaultDueDay) <= 28
            ? Math.trunc(Number(json.defaultDueDay))
            : null,
        includedServices: Array.isArray(json.includedServices)
          ? json.includedServices.filter((s: unknown) => typeof s === "string").slice(0, 12)
          : [],
      },
    };
  } catch (e: any) {
    return {
      ok: false,
      error: e?.message ?? "Não foi possível analisar o modelo com IA — preencha manualmente.",
    };
  }
}

// ---------- Cadastro / edição de modelos ----------

const TemplateMetaSchema = z.object({
  name: z.string().trim().min(1, "Informe o nome do modelo."),
  description: z.string().trim().nullable(),
  commercialType: z.nativeEnum(ContractCommercialType).nullable(),
  billingModel: z.nativeEnum(BillingModel).nullable(),
  durationType: z.nativeEnum(ContractDurationType).nullable(),
  durationMonths: z.number().int().min(1).max(120).nullable(),
  monthlyAmount: z.number().nonnegative().nullable(),
  totalAmount: z.number().nonnegative().nullable(),
  defaultDueDay: z.number().int().min(1).max(28).nullable(),
  includedServices: z.array(z.string().trim().min(1)),
  internalNotes: z.string().trim().nullable(),
  status: z.nativeEnum(ContractTemplateStatus),
});

function parseTemplateMeta(formData: FormData) {
  return TemplateMetaSchema.parse({
    name: String(formData.get("name") ?? "").trim(),
    description: clean(formData.get("description")),
    commercialType: (clean(formData.get("commercialType")) as ContractCommercialType) ?? null,
    billingModel: (clean(formData.get("billingModel")) as BillingModel) ?? null,
    durationType: (clean(formData.get("durationType")) as ContractDurationType) ?? null,
    durationMonths: clean(formData.get("durationMonths"))
      ? parseInt(String(formData.get("durationMonths")), 10)
      : null,
    monthlyAmount: clean(formData.get("monthlyAmount"))
      ? parseBRL(String(formData.get("monthlyAmount")))
      : null,
    totalAmount: clean(formData.get("totalAmount"))
      ? parseBRL(String(formData.get("totalAmount")))
      : null,
    defaultDueDay: clean(formData.get("defaultDueDay"))
      ? parseInt(String(formData.get("defaultDueDay")), 10)
      : null,
    includedServices: (clean(formData.get("includedServices")) ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    internalNotes: clean(formData.get("internalNotes")),
    status: (clean(formData.get("status")) as ContractTemplateStatus) ?? "ACTIVE",
  });
}

/**
 * Cadastra um NOVO modelo: sempre em RASCUNHO, com a v1 analisada pelo motor versionado (revisar variáveis,
 * textos fixos e cláusulas e PUBLICAR é passo humano separado, no detalhe do modelo). Exige o sha256 do
 * arquivo analisado (`expectedFileHash`): arquivo trocado depois da análise não é salvo.
 */
export type NewTemplateResult = { ok: true; id: string; versionId: string } | { ok: false; error: string; code?: "ARQUIVO_TROCADO" | "FALHA_SEM_GRAVAR" | "RESULTADO_INCERTO" };

export async function createContractTemplate(formData: FormData): Promise<NewTemplateResult> {
  const viewer = await tryPermission("contratos.editar");
  if (!viewer) return NO_PERMISSION;
  try {
    const upload = await readUpload(formData.get("file"), { docxOnly: true });
    const { status: _ignorado, ...meta } = parseTemplateMeta(formData);
    const { createTemplateWithDraftVersion } = await import("@/lib/contracts/template-versions");
    const r = await createTemplateWithDraftVersion({
      buffer: upload.buffer, fileName: upload.name, expectedFileHash: String(formData.get("expectedFileHash") ?? ""), meta, actor: { id: viewer.id, email: viewer.email },
    });
    if (!r.ok) return { ok: false, error: r.error, code: "code" in r ? r.code : undefined };
    revalidateAgency();
    return { ok: true, id: r.templateId, versionId: r.versionId };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao salvar o modelo." };
  }
}

/** Edita nome/descrição/metadados/status (o arquivo original não muda). */
export async function updateContractTemplate(formData: FormData): Promise<ActionResult> {
  await requirePermission("contratos.editar");
  try {
    const id = String(formData.get("id") ?? "");
    const existing = await prisma.contractTemplate.findUnique({ where: { id } });
    if (!existing) return { ok: false, error: "Modelo não encontrado." };
    const meta = parseTemplateMeta(formData);
    await prisma.contractTemplate.update({ where: { id }, data: { ...meta } });
    revalidateAgency({ contractId: id });
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao atualizar o modelo." };
  }
}

/** Atualiza o mapeamento das variáveis (label, obrigatório, campo do cliente). */
export async function updateTemplateVariables(formData: FormData): Promise<ActionResult & { updatedAt?: string }> {
  await requirePermission("contratos.editar");
  try {
    const id = String(formData.get("id") ?? "");
    const existing = await prisma.contractTemplate.findUnique({ where: { id } });
    if (!existing) return { ok: false, error: "Modelo não encontrado." };

    const incoming = z.array(VariableSchema).parse(JSON.parse(String(formData.get("variables") ?? "[]")));
    const current = (existing.variables as unknown as TemplateVariable[]) ?? [];
    // Só ajustes de mapeamento: os tokens precisam continuar os do arquivo.
    const known = new Set(current.map((v) => v.rawName));
    if (incoming.length !== current.length || incoming.some((v) => !known.has(v.rawName))) {
      return { ok: false, error: "As variáveis não conferem com o arquivo do modelo." };
    }
    // Etapa 4: a versão publicada é imutável. O novo mapeamento vai para um
    // RASCUNHO (mesmo arquivo) e só vale para novos contratos depois de publicado.
    const viewer = await requirePermission("contratos.editar");
    const { createTemplateVersion, updateTemplateVersionDraft, RASCUNHO_MUDOU } = await import("@/lib/contracts/template-versions");
    const { getFile } = await import("@/lib/storage");
    let draft = await prisma.contractTemplateVersion.findFirst({ where: { templateId: id, status: "DRAFT" }, orderBy: { version: "desc" } });
    // `updatedAt` do rascunho que a tela recebeu ("" = a tela não tinha rascunho). Ausente: sem conferência.
    const esperado = formData.has("expectedDraftUpdatedAt") ? String(formData.get("expectedDraftUpdatedAt") ?? "") : null;
    if (esperado === "" && draft) return { ok: false, error: RASCUNHO_MUDOU };
    if (!draft) {
      const c = await createTemplateVersion({ template: existing, buffer: await getFile(existing.filePath), fileName: existing.originalFileName, actor: { id: viewer.id, email: viewer.email }, notes: "Ajuste de variáveis" });
      if (!c.ok) return { ok: false, error: c.error };
      draft = await prisma.contractTemplateVersion.findFirstOrThrow({ where: { id: c.versionId } });
    }
    const atuais = new Set((draft.variables as unknown as TemplateVariable[]).map((v) => v.rawName));
    if (incoming.length !== atuais.size || incoming.some((v) => !atuais.has(v.rawName))) {
      return { ok: false, error: `O rascunho v${draft.version} tem outro arquivo — ajuste as variáveis direto nele (Versões do modelo).` };
    }
    // Este editor não mexe no texto fixo (Versões do modelo): conserva o do rascunho em vez de apagá-lo.
    const fixos = new Map((draft.variables as unknown as TemplateVariable[]).map((v) => [v.rawName, v.fixedValue]));
    const variaveis = incoming.map((v) => (fixos.get(v.rawName) ? { ...v, fixedValue: fixos.get(v.rawName) } : v)) as TemplateVariable[];
    const u = await updateTemplateVersionDraft(draft.id, { variables: variaveis }, { id: viewer.id, email: viewer.email }, { expectedUpdatedAt: esperado || null });
    if (!u.ok) return { ok: false, error: u.error };
    revalidateAgency({ contractId: id });
    return { ok: true, id, updatedAt: u.updatedAt, warning: `Salvo no rascunho v${draft.version}. Publique a versão (Versões do modelo) para usar nos próximos contratos.` };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao salvar as variáveis." };
  }
}

export async function setContractTemplateStatus(
  id: string,
  status: ContractTemplateStatus
): Promise<ActionResult> {
  await requirePermission("contratos.editar");
  try {
    const existing = await prisma.contractTemplate.findUnique({ where: { id } });
    if (!existing) return { ok: false, error: "Modelo não encontrado." };
    await prisma.contractTemplate.update({ where: { id }, data: { status } });
    revalidateAgency({ contractId: id });
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao alterar o status." };
  }
}

/** Exclui o modelo (apenas sem contratos gerados — senão, arquive). */
export async function deleteContractTemplate(id: string): Promise<ActionResult> {
  await requirePermission("contratos.excluir");
  try {
    const existing = await prisma.contractTemplate.findUnique({
      where: { id },
      include: { _count: { select: { generated: true } } },
    });
    if (!existing) return { ok: false, error: "Modelo não encontrado." };
    if (existing._count.generated > 0) {
      return {
        ok: false,
        error: "Este modelo já gerou contratos — arquive-o em vez de excluir para manter o histórico.",
      };
    }
    const versoes = await prisma.contractTemplateVersion.findMany({ where: { templateId: id }, select: { filePath: true } });
    if (await prisma.contractDocumentVersion.count({ where: { templateId: id } })) {
      return { ok: false, error: "Este modelo tem documentos no dossiê — arquive-o em vez de excluir." };
    }
    await prisma.contractTemplate.delete({ where: { id } });
    for (const f of new Set([existing.filePath, ...versoes.map((v) => v.filePath)])) await removeFile(f).catch(() => undefined);
    revalidateAgency();
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir o modelo." };
  }
}

// ---------- Geração de contrato ----------

const GenerateSchema = z.object({
  templateId: z.string().min(1, "Selecione o modelo."),
  clientId: z.string().nullable(),
  caseId: z.string().nullable(),
  name: z.string().trim().min(1, "Informe o nome do contrato gerado."),
  reason: z.string().trim().max(500).nullable(),
  values: z.record(z.string(), z.string()),
  clauseChoices: z.record(z.string(), z.boolean()).default({}),
});

/**
 * Gera o contrato a partir da FICHA (Etapa 1): partes + termos comerciais +
 * cronograma explícito → DOCX + versão do dossiê. Os valores das variáveis
 * mapeadas são recalculados no servidor a partir da ficha; o que o navegador
 * mandar para elas é ignorado. Modelo em rascunho/arquivado não gera.
 */
export async function generateContractFromTemplate(
  formData: FormData
): Promise<ActionResult & { caseId?: string; blocking?: string[]; versionId?: string; findings?: string[]; conflict?: boolean }> {
  const viewer = await requirePermission("contratos.gerar_contrato");
  try {
    const parsed = GenerateSchema.parse({
      templateId: String(formData.get("templateId") ?? ""),
      clientId: clean(formData.get("clientId")),
      caseId: clean(formData.get("caseId")),
      name: String(formData.get("name") ?? "").trim(),
      reason: clean(formData.get("reason")),
      values: JSON.parse(String(formData.get("values") ?? "{}")),
      clauseChoices: JSON.parse(String(formData.get("clauseChoices") ?? "{}")),
    });
    const { parsePartiesJson, parseTermsJson } = await import("@/lib/contracts/input");
    const parties = parsePartiesJson(String(formData.get("parties") ?? "{}"));
    const terms = parseTermsJson(String(formData.get("terms") ?? "{}"));

    const template = await prisma.contractTemplate.findUnique({
      where: { id: parsed.templateId },
    });
    if (!template) return { ok: false, error: "Modelo não encontrado." };

    if (parsed.clientId) {
      const owned = await prisma.client.findFirst({ where: { id: parsed.clientId }, select: { id: true } });
      if (!owned) return { ok: false, error: "Cliente não encontrado." };
    }

    // Preparação simplificada (04/11/2026): base que a tela abriu e revisão do rascunho dela, conferidas na MESMA
    // transação da versão. Chamadas sem esses campos seguem como antes.
    const base = formData.has("baseVersionId") ? clean(formData.get("baseVersionId")) : undefined;
    const revisaoRascunho = formData.has("draftRevision") ? Number(formData.get("draftRevision")) : null;
    // Versão publicada do modelo que a tela conferiu (R2): outra publicada → nada é gravado.
    // Vínculo do dossiê que a tela viu ("" = sem vínculo): outra aba vinculou outro cliente → nada é gravado.
    const vinculoVisto = formData.has("expectedCaseClientId") ? clean(formData.get("expectedCaseClientId")) ?? null : undefined;
    const modeloConferido = formData.has("expectedTemplateVersionId") ? clean(formData.get("expectedTemplateVersionId")) ?? null : undefined;
    if (revisaoRascunho != null && (!Number.isInteger(revisaoRascunho) || revisaoRascunho < 0)) return { ok: false, error: "Revisão do rascunho inválida." };

    const { generateCaseDocument } = await import("@/lib/services/contract-generation");
    const result = await generateCaseDocument({
      template,
      name: parsed.name,
      clientId: parsed.clientId,
      caseId: parsed.caseId,
      parties,
      terms,
      freeValues: parsed.values,
      clauseChoices: parsed.clauseChoices,
      reason: parsed.reason,
      actor: { id: viewer.id, email: viewer.email },
      ...(base !== undefined ? { expectedCurrentVersionId: base } : {}),
      ...(modeloConferido ? { expectedTemplateVersionId: modeloConferido } : {}),
      ...(vinculoVisto !== undefined && parsed.caseId ? { expectedCaseClientId: vinculoVisto } : {}),
      ...(revisaoRascunho != null ? { preparationDraft: { scope: { caseId: parsed.caseId ?? null, templateId: template.id, userId: viewer.id }, expectedRevision: revisaoRascunho } } : {}),
    });
    if (!result.ok) return { ok: false, error: result.error, blocking: result.blocking, ...(result.code === "CONFLICT" ? { conflict: true } : {}) };

    revalidateAgency({ clientId: parsed.clientId });
    return { ok: true, id: result.id, caseId: result.caseId, versionId: result.versionId, findings: result.findings.filter((f) => f.code !== "CLAUSE_EXCLUDED").map((f) => f.message) };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao gerar o contrato." };
  }
}

// ---------- Link público de formulário (/f/{token}) ----------

/**
 * Cria um link público de formulário para o modelo — geral ou direcionado a
 * um cliente (pré-preenche o cadastro dele). O token é opaco (não listável);
 * quem tem o link responde as perguntas e o contrato é gerado na plataforma.
 */
export async function createFormLink(
  templateId: string,
  clientId?: string | null
): Promise<ActionResult & { url?: string }> {
  const viewer = await requirePermission("contratos.gerar_contrato");
  try {
    const template = await prisma.contractTemplate.findUnique({ where: { id: templateId } });
    if (!template) return { ok: false, error: "Modelo não encontrado." };
    if (template.status !== "ACTIVE") {
      return { ok: false, error: "Ative o modelo antes de criar um link de formulário." };
    }
    if (clientId) {
      const owned = await prisma.client.findUnique({ where: { id: clientId } });
      if (!owned) return { ok: false, error: "Cliente não encontrado." };
    }

    const { generateSecret } = await import("@/lib/auth/session");
    const token = generateSecret(24);
    const link = await prisma.contractFormLink.create({
      data: {
        token,
        templateId,
        clientId: clientId ?? null,
        // Dono explícito (modelo global): o formulário roda no workspace do
        // criador do link.
        ownerId: viewer.workspaceOwnerId ?? viewer.id,
      },
    });
    revalidateAgency({ contractId: templateId });
    return { ok: true, id: link.id, url: `/f/${token}` };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao criar o link." };
  }
}

/** Ativa/desativa um link público (desativado → página indisponível). */
export async function setFormLinkActive(id: string, active: boolean): Promise<ActionResult> {
  const viewer = await requirePermission("contratos.gerar_contrato");
  try {
    const link = await prisma.contractFormLink.findUnique({ where: { id } });
    // Modelo global → checagem explícita de dono (a extensão não cobre).
    const root = viewer.workspaceOwnerId ?? viewer.id;
    if (!link || link.ownerId !== root) return { ok: false, error: "Link não encontrado." };
    await prisma.contractFormLink.update({ where: { id }, data: { active } });
    revalidateAgency({ contractId: link.templateId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao alterar o link." };
  }
}

export async function setGeneratedContractStatus(
  id: string,
  status: GeneratedContractStatus
): Promise<ActionResult> {
  const viewer = await requirePermission("contratos.editar");
  try {
    const existing = await prisma.generatedContract.findUnique({
      where: { id },
      include: { documentVersion: { select: { id: true, caseId: true } } },
    });
    if (!existing) return { ok: false, error: "Contrato não encontrado." };
    const { canTransitionGenerated, integratedStatusBlock } = await import("@/lib/contracts/status");
    const integrado = existing.status !== status ? integratedStatusBlock(status, !!existing.documentVersion) : null;
    if (integrado) return { ok: false, error: integrado };
    if (!canTransitionGenerated(existing.status, status)) {
      return {
        ok: false,
        error:
          existing.status === "SIGNED"
            ? "Contrato assinado não muda de status — só pode ser arquivado."
            : "Mudança de status não permitida para este contrato.",
      };
    }
    if (existing.status === status) return { ok: true, id };

    const { auditUpdate } = await import("@/lib/audit");
    await prisma.$transaction(async (tx) => {
      if (existing.documentVersion) {
        const caseId = existing.documentVersion.caseId;
        await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${caseId} FOR UPDATE`;
        const active = await tx.contractSignatureEnvelope.findFirst({ where: { caseId, state: { in: ["PREPARING", "SENT", "PARTIALLY_SIGNED", "NEEDS_ATTENTION"] } }, select: { id: true } });
        if (active && (status === "ARCHIVED" || status === "CANCELED")) throw new Error("Há um envio em andamento. Cancele e confira o envelope pela etapa Assinatura antes de arquivar o documento.");
        const current = await tx.generatedContract.findUnique({ where: { id }, select: { status: true } });
        if (!current || current.status !== existing.status) throw new Error("O documento mudou. Atualize antes de continuar.");
      }
      await tx.generatedContract.update({ where: { id }, data: { status } });
      // Assinatura marcada à mão NÃO é evidência de provedor: o dossiê fica
      // pendente de reconciliação, nunca FULLY_SIGNED.
      const caseId = existing.documentVersion?.caseId;
      if (caseId) {
        if (status === "SIGNED") {
          await tx.contractCase.update({ where: { id: caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } });
        } else if (status === "CANCELED") {
          await tx.contractCase.update({ where: { id: caseId }, data: { documentState: "CANCELED" } });
        }
      }
      await auditUpdate(
        tx,
        "GeneratedContract",
        id,
        { status: existing.status },
        { status },
        {
          actorId: viewer.id,
          actorEmail: viewer.email,
          reason: status === "SIGNED" ? "Marcado como assinado manualmente (sem evidência do provedor de assinatura)" : null,
        }
      );
    }, { timeout: 15_000, maxWait: 10_000 });
    revalidateAgency({ clientId: existing.clientId });
    return { ok: true, id };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao alterar o status." };
  }
}

export async function deleteGeneratedContract(id: string): Promise<ActionResult> {
  await requirePermission("contratos.excluir");
  try {
    const existing = await prisma.generatedContract.findUnique({
      where: { id },
      include: { documentVersion: { select: { id: true } } },
    });
    if (!existing) return { ok: false, error: "Contrato não encontrado." };
    const { deleteBlockReason } = await import("@/lib/contracts/status");
    const blocked = deleteBlockReason(existing.status, !!existing.documentVersion);
    if (blocked) return { ok: false, error: blocked };
    await prisma.generatedContract.delete({ where: { id } });
    await removeFile(existing.generatedFilePath);
    revalidateAgency({ clientId: existing.clientId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir o contrato gerado." };
  }
}

// ---------- Documentos do cliente ----------

const DOCUMENT_MIMES = new Set([
  DOCX_MIME,
  "application/pdf",
  "application/msword",
  "image/png",
  "image/jpeg",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.ms-excel",
  "text/csv",
  "text/plain",
]);

export async function saveClientDocument(formData: FormData): Promise<ActionResult> {
  await requirePermission("clientes.anexar_documentos");
  try {
    const clientId = String(formData.get("clientId") ?? "");
    const owned = await prisma.client.findUnique({ where: { id: clientId } });
    if (!owned) return { ok: false, error: "Cliente não encontrado." };

    const upload = await readUpload(formData.get("file"));
    if (!DOCUMENT_MIMES.has(upload.type)) {
      return { ok: false, error: "Tipo de arquivo não suportado (use PDF, Word, imagem, planilha ou texto)." };
    }
    const name = clean(formData.get("name")) ?? upload.name;
    const documentType =
      (clean(formData.get("documentType")) as ClientDocumentType) ?? "OTHER";

    const filePath = `client-documents/${clientId}/${crypto.randomUUID()}/${safeFileName(upload.name)}`;
    await putFile(filePath, upload.buffer, upload.type);

    await prisma.clientDocument.create({
      data: {
        clientId,
        name,
        description: clean(formData.get("description")),
        documentType,
        fileName: upload.name,
        filePath,
        mimeType: upload.type,
        size: upload.size,
      },
    });
    revalidateAgency({ clientId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao anexar o documento." };
  }
}

export async function deleteClientDocument(id: string): Promise<ActionResult> {
  await requirePermission("clientes.anexar_documentos");
  try {
    const existing = await prisma.clientDocument.findUnique({ where: { id } });
    if (!existing) return { ok: false, error: "Documento não encontrado." };
    await prisma.clientDocument.delete({ where: { id } });
    await removeFile(existing.filePath);
    revalidateAgency({ clientId: existing.clientId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir o documento." };
  }
}

// ---------- Contexto do cliente (observações internas) ----------

const NoteSchema = z.object({
  id: z.string().optional(),
  clientId: z.string().min(1),
  title: z.string().trim().min(1, "Informe o título."),
  content: z.string().trim().min(1, "Escreva o conteúdo."),
  type: z.string().nullable(),
});

export async function saveClientNote(formData: FormData): Promise<ActionResult> {
  await requirePermission("clientes.editar");
  try {
    const parsed = NoteSchema.parse({
      id: clean(formData.get("id")) ?? undefined,
      clientId: String(formData.get("clientId") ?? ""),
      title: String(formData.get("title") ?? "").trim(),
      content: String(formData.get("content") ?? "").trim(),
      type: clean(formData.get("type")),
    });
    const owned = await prisma.client.findUnique({ where: { id: parsed.clientId } });
    if (!owned) return { ok: false, error: "Cliente não encontrado." };

    if (parsed.id) {
      const existing = await prisma.clientNote.findUnique({ where: { id: parsed.id } });
      if (!existing) return { ok: false, error: "Observação não encontrada." };
      await prisma.clientNote.update({
        where: { id: parsed.id },
        data: { title: parsed.title, content: parsed.content, type: parsed.type },
      });
    } else {
      await prisma.clientNote.create({
        data: {
          clientId: parsed.clientId,
          title: parsed.title,
          content: parsed.content,
          type: parsed.type,
        },
      });
    }
    revalidateAgency({ clientId: parsed.clientId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.issues?.[0]?.message ?? e?.message ?? "Falha ao salvar a observação." };
  }
}

export async function deleteClientNote(id: string): Promise<ActionResult> {
  await requirePermission("clientes.editar");
  try {
    const existing = await prisma.clientNote.findUnique({ where: { id } });
    if (!existing) return { ok: false, error: "Observação não encontrada." };
    await prisma.clientNote.delete({ where: { id } });
    revalidateAgency({ clientId: existing.clientId });
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message ?? "Falha ao excluir a observação." };
  }
}
