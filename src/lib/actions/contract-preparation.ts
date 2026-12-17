"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { NO_PERMISSION, tryPermission } from "@/lib/auth/viewer";
import { hasPermission } from "@/lib/permissions";
import { domainContextFor } from "@/lib/auth/domain-session";
import { CLIENT_FIELDS } from "@/lib/contracts/preparation";
import { MANUAL_CLIENT_UNCERTAIN } from "@/lib/services/contract-intake-client";

/**
 * Ações da preparação simplificada ("Dados e modelo", 04/11/2026). Todas exigem sessão e `contratos.gerar_contrato`
 * (atualizar o cadastro exige também `clientes.editar`); o escopo do dono vem da sessão, o usuário do rascunho é
 * quem chama. Nunca lançam: falha inesperada vira resultado seguro, sem texto do banco nem dado da pessoa.
 */

type Falha = { ok: false; error: string; code?: string; revision?: number };
const Id = z.string().min(8).max(64).regex(/^[a-zA-Z0-9_-]+$/);
const Contexto = z.object({ templateVersionId: Id.nullable(), templateVersion: z.number().int().nullable(), caseVersionNumber: z.number().int().nullable(), clientId: Id.nullable() });

async function seguro<T>(rotulo: string, fn: () => Promise<T>): Promise<T | Falha> {
  try {
    return await fn();
  } catch (e) {
    console.error(`[contratos/preparação] ${rotulo} falhou`, { erro: (e as { code?: string })?.code ?? (e as Error)?.name ?? "Error" });
    return { ok: false, code: "FALHA", error: "Não foi possível concluir agora. Nada foi alterado além do que já estava salvo; tente de novo." };
  }
}

const SalvarEntrada = z.object({ caseId: Id.nullable(), templateId: Id, expectedRevision: z.number().int().min(0), data: z.unknown(), context: Contexto });

export async function saveGenerationDraftAction(input: unknown) {
  const v = await tryPermission("contratos.gerar_contrato");
  if (!v) return NO_PERMISSION;
  const p = SalvarEntrada.safeParse(input);
  if (!p.success) return { ok: false as const, code: "INVALID", error: "Rascunho inválido." };
  return seguro("salvar rascunho", async () => {
    const { saveDraft } = await import("@/lib/contracts/preparation-draft");
    return saveDraft({ caseId: p.data.caseId, templateId: p.data.templateId, userId: v.id }, { expectedRevision: p.data.expectedRevision, data: p.data.data, context: p.data.context });
  });
}

const DescartarEntrada = z.object({ caseId: Id.nullable(), templateId: Id, expectedRevision: z.number().int().min(0) });

export async function discardGenerationDraftAction(input: unknown) {
  const v = await tryPermission("contratos.gerar_contrato");
  if (!v) return NO_PERMISSION;
  const p = DescartarEntrada.safeParse(input);
  if (!p.success) return { ok: false as const, code: "INVALID", error: "Pedido inválido." };
  return seguro("descartar rascunho", async () => {
    const { discardDraft } = await import("@/lib/contracts/preparation-draft");
    return discardDraft({ caseId: p.data.caseId, templateId: p.data.templateId, userId: v.id }, p.data.expectedRevision);
  });
}

export async function searchClientsForContractAction(input: unknown) {
  const v = await tryPermission("contratos.gerar_contrato");
  if (!v) return NO_PERMISSION;
  const p = z.object({ q: z.string().max(120), page: z.number().int().min(0).max(50).optional() }).safeParse(input);
  if (!p.success) return { ok: false as const, error: "Busca inválida." };
  return seguro("buscar clientes", async () => {
    const { searchClients } = await import("@/lib/contracts/client-lookup");
    const r = await searchClients(p.data.q, p.data.page ?? 0);
    return "error" in r ? { ok: false as const, error: r.error } : { ok: true as const, ...r };
  });
}

export async function clientForContractAction(id: unknown) {
  const v = await tryPermission("contratos.gerar_contrato");
  if (!v) return NO_PERMISSION;
  return seguro("ler cliente", async () => {
    const { clientForContract } = await import("@/lib/contracts/client-lookup");
    const c = await clientForContract(id);
    return c ? { ok: true as const, client: c } : { ok: false as const, error: "Cliente não encontrado." };
  });
}

const Mudancas = z.object({
  clientId: Id,
  caseId: Id.nullable().optional(),
  changes: z.array(z.object({ field: z.enum(CLIENT_FIELDS), from: z.string().max(400), to: z.string().max(400) })).min(1).max(CLIENT_FIELDS.length),
});

export async function updateClientFromContractAction(input: unknown) {
  const v = await tryPermission("clientes.editar");
  if (!v || !hasPermission(v, "contratos.gerar_contrato")) return NO_PERMISSION;
  const p = Mudancas.safeParse(input);
  if (!p.success) return { ok: false as const, code: "INVALIDO", error: "Mudanças inválidas." };
  const r = await seguro("atualizar cadastro", async () => {
    const { updateClientFromContract } = await import("@/lib/services/client-from-contract");
    return updateClientFromContract(await domainContextFor(v), { clientId: p.data.clientId, changes: p.data.changes, caseId: p.data.caseId ?? null });
  });
  if (r.ok) {
    try {
      revalidatePath(`/clientes/${p.data.clientId}`);
    } catch {
      // Cache: a ficha do cliente se atualiza na próxima navegação; a mudança JÁ está gravada.
    }
  }
  return r;
}

const FichaCliente = z.object({
  attemptId: z.string().regex(/^[a-zA-Z0-9-]{16,64}$/),
  confirmed: z.boolean(),
  permitirNomeRepetido: z.boolean().optional(),
  name: z.string().max(200),
  legalName: z.string().max(200).nullable(),
  document: z.string().max(32).nullable(),
  email: z.string().max(200).nullable(),
  phone: z.string().max(40).nullable(),
  address: z.string().max(400).nullable(),
  city: z.string().max(120).nullable(),
  state: z.string().max(2).nullable(),
  legalRepresentative: z.string().max(200).nullable(),
});

/**
 * "Criar cliente com estes dados" no contrato MANUAL (R2): mesma ficha, sem caso e sem comercial (campos fora do
 * esquema são descartados). Exige `clientes.editar` + `contratos.gerar_contrato`; o servidor deduplica e confirma.
 */
export async function createClientFromContractSheetAction(input: unknown) {
  const v = await tryPermission("clientes.editar");
  if (!v || !hasPermission(v, "contratos.gerar_contrato")) return NO_PERMISSION;
  const p = FichaCliente.safeParse(input);
  if (!p.success) return { ok: false as const, error: p.error.issues[0]?.message ?? "Dados inválidos." };
  // Exceção inesperada aqui pode ter sido depois do commit: a resposta é INCERTA (repetir a mesma tentativa é seguro).
  const r = await seguro("criar cliente pela ficha", async () => {
    const { createClientForManualContract } = await import("@/lib/services/contract-intake-client");
    return createClientForManualContract(await domainContextFor(v), {
      ...p.data, permitirNomeRepetido: !!p.data.permitirNomeRepetido,
      modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null, paymentDay: null, startedAt: null,
    });
  }).then((x) => (!x.ok && (x as { code?: string }).code === "FALHA" ? { ok: false as const, code: "RESULTADO_INCERTO" as const, error: MANUAL_CLIENT_UNCERTAIN } : x));
  if (r.ok) {
    try {
      revalidatePath("/clientes");
    } catch {
      // Cache: a lista se atualiza na próxima navegação; o cliente JÁ está gravado.
    }
  }
  return r;
}
