"use server";
import { revalidatePath } from "next/cache";
import { NO_PERMISSION, tryPermission } from "@/lib/auth/viewer";
import { hasPermission } from "@/lib/permissions";
import { confirmReconciliation, refreshProposal, type ConfirmInput } from "@/lib/contract-finance/reconciliation";
import { adjustObligation, cancelOpenBillings, endService, startExpressRenewal } from "@/lib/contract-finance/lifecycle";
import { decideLegacyContract, keepClientsSeparate } from "@/lib/contract-finance/legacy";
import { contractFinanceEnabled, financeDisabled } from "@/lib/contract-finance/config";

/**
 * Ações de tela da Etapa 8 (financeiro, renovação, legado) — decisões HUMANAS.
 *  · confirmar conciliação: `contratos.editar` + `recebimentos.gerar_cobranca`;
 *  · ajustar/cancelar cobrança: `recebimentos.editar` (o motor financeiro confere de novo);
 *  · encerrar prestação, renovação expressa, legado: `contratos.editar`.
 * Nada aqui registra pagamento. Contas de serviço (n8n), chat e agentes não chamam.
 * Integração ADIADA (21/10/2026, contract-finance/config): desligada, conciliação,
 * ajuste/cancelamento de cobrança e legado são recusados antes de qualquer leitura
 * (a camada de domínio recusa de novo). Encerrar prestação e renovação expressa
 * não tocam no financeiro e seguem como estão.
 */

type R = { ok: true; [k: string]: unknown } | { ok: false; error: string; [k: string]: unknown };
const tela = (caseId: string) => {
  revalidatePath(`/contratos/dossies/${caseId}`);
  revalidatePath("/acordos");
  revalidatePath("/cobrancas");
};

export async function refreshFinanceProposalAction(caseId: string, versionId: string): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await refreshProposal(String(versionId));
  tela(caseId);
  return r.ok ? { ok: true, id: r.id } : r;
}

export async function confirmFinanceAction(caseId: string, reconciliationId: string, input: ConfirmInput): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await confirmReconciliation(String(reconciliationId), {
    decision: input?.decision === "LINK_EXISTING" ? "LINK_EXISTING" : "CREATE_NEW",
    financialContractId: input?.financialContractId ? String(input.financialContractId) : null,
    choices: Object.fromEntries(Object.entries(input?.choices ?? {}).map(([k, x]) => [String(k), String(x)])),
    expectedProposalHash: String(input?.expectedProposalHash ?? ""),
    acknowledgeDivergences: !!input?.acknowledgeDivergences,
    note: input?.note ? String(input.note) : null,
  }, { id: v.id, label: v.email, origin: "UI", canEdit: hasPermission(v, "contratos.editar"), canBill: hasPermission(v, "recebimentos.gerar_cobranca") });
  tela(caseId);
  return r.ok ? { ok: true, financialContractId: r.financialContractId, created: r.result.filter((x) => x.action === "CREATED").length, linked: r.result.filter((x) => x.action !== "CREATED").length } : { ok: false, error: r.error, status: r.status };
}

export async function adjustObligationAction(caseId: string, sequence: number, note: string): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("contratos.visualizar");
  if (!v) return NO_PERMISSION;
  const r = await adjustObligation(String(caseId), Number(sequence), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canEditBilling: hasPermission(v, "recebimentos.editar") });
  tela(caseId);
  return r;
}

export async function endServiceAction(caseId: string, input: { kind: "ENDED" | "TERMINATED"; endDate: string; note: string }): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await endService(String(caseId), { kind: input?.kind === "TERMINATED" ? "TERMINATED" : "ENDED", endDate: String(input?.endDate ?? ""), note: String(input?.note ?? "") }, { id: v.id, label: v.email, origin: "UI", canEdit: true });
  tela(caseId);
  return r;
}

export async function cancelOpenBillingsAction(caseId: string, billingIds: string[], reason: string): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("recebimentos.editar");
  if (!v) return NO_PERMISSION;
  const r = await cancelOpenBillings(String(caseId), (billingIds ?? []).map(String), String(reason ?? ""));
  tela(caseId);
  return r.ok ? { ok: true, results: r.results } : { ok: false, error: r.error };
}

export async function startExpressRenewalAction(caseId: string, note: string): Promise<R> {
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await startExpressRenewal(String(caseId), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canEdit: true });
  tela(caseId);
  revalidatePath("/contratos");
  return r;
}

export async function decideLegacyContractAction(financialContractId: string, input: { decision: "LINKED" | "NO_DOCUMENT"; generatedContractId?: string | null; caseId?: string | null; note: string }): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await decideLegacyContract(String(financialContractId), { decision: input?.decision === "LINKED" ? "LINKED" : "NO_DOCUMENT", generatedContractId: input?.generatedContractId ?? null, caseId: input?.caseId ?? null, note: String(input?.note ?? "") }, { id: v.id, label: v.email, origin: "UI", canEdit: true });
  revalidatePath("/contratos/legado-financeiro");
  return r;
}

export async function keepClientsSeparateAction(a: string, b: string, note: string): Promise<R> {
  if (!contractFinanceEnabled()) return financeDisabled();
  const v = await tryPermission("contratos.editar");
  if (!v) return NO_PERMISSION;
  const r = await keepClientsSeparate(String(a), String(b), String(note ?? ""), { id: v.id, label: v.email, origin: "UI", canEdit: true });
  revalidatePath("/contratos/legado-financeiro");
  return r;
}
