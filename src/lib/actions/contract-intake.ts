"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { NO_PERMISSION, tryPermission } from "@/lib/auth/viewer";
import { hasPermission } from "@/lib/permissions";
import { domainContextFor } from "@/lib/auth/domain-session";
import { createClientFromIntake, INTAKE_ERROR_TEXT, type IntakeClientResult } from "@/lib/services/contract-intake-client";

/**
 * "Criar cliente com os dados do formulário" (geração de contrato, 25/10/2026). Exige `clientes.editar` E
 * `contratos.gerar_contrato`; o servidor confere dono, origem e confirmação — o botão não decide nada.
 * Campos fora do esquema são descartados (status, contrato financeiro, cobrança… não existem aqui).
 * Nunca lança: exceção inesperada vira resultado INCERTO (sem texto do banco); falha ao revalidar depois do
 * sucesso não desfaz nem esconde o que foi gravado.
 */
const Entrada = z.object({
  caseId: z.string().min(1).max(64),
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
  modality: z.enum(["MRR", "TCV"]).nullable(),
  monthlyValue: z.number().finite().nullable(),
  totalContractValue: z.number().finite().nullable(),
  contractMonths: z.number().int().nullable(),
  paymentDay: z.number().int().nullable(),
  startedAt: z.string().max(10).nullable(),
});

export async function createClientFromIntakeAction(input: unknown): Promise<IntakeClientResult> {
  const viewer = await tryPermission("clientes.editar");
  if (!viewer || !hasPermission(viewer, "contratos.gerar_contrato")) return NO_PERMISSION;
  const parsed = Entrada.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Dados inválidos." };
  let r: IntakeClientResult;
  try {
    r = await createClientFromIntake(await domainContextFor(viewer), parsed.data);
  } catch (e) {
    console.error("[contratos] ação criar cliente do formulário", { caseId: parsed.data.caseId, erro: (e as any)?.code ?? (e as any)?.name ?? "Error" });
    return { ok: false, code: "RESULTADO_INCERTO", error: INTAKE_ERROR_TEXT.RESULTADO_INCERTO };
  }
  if (r.ok) {
    try {
      revalidatePath("/clientes");
      revalidatePath(`/contratos/dossies/${parsed.data.caseId}`);
    } catch {
      // Cache: a lista se atualiza na próxima navegação; o cliente JÁ está gravado e vinculado.
    }
  }
  return r;
}
