import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { formatCents } from "@/lib/contracts/money";
import { dateToDateKey, formatDateKey } from "@/lib/competence";
import type { Db } from "@/lib/contract-automation/engine";
import { contractFinanceEnabled, financeDisabled } from "./config";
import type { Actor } from "./reconciliation";

/**
 * CONCILIAÇÃO ASSISTIDA DOS CONTRATOS EXISTENTES (Etapa 8).
 *
 * Aproveita o que já está cadastrado (acordos financeiros, documentos gerados,
 * dossiês) — sem recadastro geral. Mostra INVENTÁRIO e PRÉVIA com candidatos
 * e critérios explicados; a pessoa decide cada vínculo e cada duplicidade.
 * Nunca: envia contrato, cria cobrança, renova, mescla clientes, inventa ID do
 * Clicksign ou evidência de assinatura. Status manual antigo ("assinado")
 * continua identificado como DECLARAÇÃO LEGADA.
 */

const cents = (d: unknown) => Math.round(Number(d ?? 0) * 100);
const soDigitos = (s: string | null | undefined) => (s ?? "").replace(/\D+/g, "");
const nomeNorm = (s: string | null | undefined) => (s ?? "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\b(ltda|me|eireli|epp|s\/?a)\b/g, "").replace(/[^a-z0-9]+/g, " ").trim();

export type LegacyCandidate = { kind: "GENERATED_CONTRACT" | "CASE"; id: string; label: string; criteria: string[]; mismatches: string[]; legacySigned: boolean };

export async function legacyInventory() {
  const decididos = await prisma.contractLegacyLink.findMany({ where: { kind: "FINANCIAL_CONTRACT" }, select: { financialContractId: true } });
  const jaDecidido = new Set(decididos.map((d) => d.financialContractId));
  const contratos = await prisma.contract.findMany({
    where: { isTest: false, contractCases: { none: {} } },
    include: { client: { select: { id: true, name: true, document: true } } },
    orderBy: { startDate: "desc" },
    take: 200,
  });
  const pend = contratos.filter((c) => !jaDecidido.has(c.id));
  const clientes = [...new Set(pend.map((c) => c.clientId))];
  const [docs, casos] = await Promise.all([
    prisma.generatedContract.findMany({ where: { clientId: { in: clientes } }, include: { documentVersion: { select: { caseId: true } } } }),
    prisma.contractCase.findMany({ where: { clientId: { in: clientes }, financialContractId: null }, select: { id: true, title: true, clientId: true, signatureState: true } }),
  ]);
  const usados = new Set((await prisma.contractLegacyLink.findMany({ where: { generatedContractId: { not: null } }, select: { generatedContractId: true } })).map((x) => x.generatedContractId));
  const itens = pend.map((c) => {
    const cand: LegacyCandidate[] = [];
    for (const g of docs.filter((d) => d.clientId === c.clientId && !usados.has(d.id))) {
      const criteria = ["mesmo cliente (vínculo por id)"];
      const mismatches: string[] = [];
      if (g.commercialType && g.commercialType === c.type) criteria.push(`mesma modalidade (${c.type})`);
      else if (g.commercialType) mismatches.push(`modalidade ${g.commercialType} ≠ ${c.type}`);
      const v = cents(g.amount);
      if (v && (v === cents(c.totalValue) || v === cents(c.monthlyValue))) criteria.push(`valor igual (${formatCents(v)})`);
      else if (v) mismatches.push(`valor ${formatCents(v)} ≠ acordo ${formatCents(cents(c.totalValue))}`);
      if (g.startDate) {
        const dias = Math.abs(g.startDate.getTime() - c.startDate.getTime()) / 86400_000;
        if (dias <= 31) criteria.push("início próximo (até 31 dias)");
        else mismatches.push(`início ${formatDateKey(dateToDateKey(g.startDate))} distante de ${formatDateKey(dateToDateKey(c.startDate))}`);
      }
      cand.push({ kind: "GENERATED_CONTRACT", id: g.id, label: `${g.name} (${g.status === "SIGNED" ? "marcado como assinado — declaração legada" : g.status.toLowerCase()})`, criteria, mismatches, legacySigned: g.status === "SIGNED" });
    }
    for (const k of casos.filter((x) => x.clientId === c.clientId)) {
      cand.push({ kind: "CASE", id: k.id, label: `Dossiê ${k.title}`, criteria: ["mesmo cliente (vínculo por id)", "dossiê sem acordo financeiro vinculado"], mismatches: [], legacySigned: k.signatureState === "NEEDS_RECONCILIATION" });
    }
    return {
      contract: { id: c.id, title: c.title, type: c.type, status: c.status, startDate: dateToDateKey(c.startDate), endDate: c.endDate ? dateToDateKey(c.endDate) : null, totalCents: cents(c.totalValue), monthlyCents: cents(c.monthlyValue), autoRenew: c.autoRenew },
      client: c.client,
      candidates: cand,
      needsChoice: cand.length > 1,
    };
  });
  return { contracts: itens, duplicates: await duplicateClients(), legacyDeclarations: await legacyDeclarations() };
}

/** Clientes possivelmente duplicados (mesmo CNPJ/CPF ou mesmo nome normalizado), sem decisão registrada. */
export async function duplicateClients() {
  const cs = await prisma.client.findMany({ select: { id: true, name: true, document: true, legalName: true } });
  const decididos = new Set((await prisma.contractLegacyLink.findMany({ where: { kind: "DUPLICATE_CLIENTS" }, select: { clientId: true, otherClientId: true } })).map((d) => `${d.clientId}|${d.otherClientId}`));
  const pares: { a: { id: string; name: string }; b: { id: string; name: string }; reasons: string[] }[] = [];
  for (let i = 0; i < cs.length; i++) {
    for (let j = i + 1; j < cs.length; j++) {
      const [a, b] = cs[i].id < cs[j].id ? [cs[i], cs[j]] : [cs[j], cs[i]];
      if (decididos.has(`${a.id}|${b.id}`)) continue;
      const r: string[] = [];
      const da = soDigitos(a.document);
      if (da.length >= 11 && da === soDigitos(b.document)) r.push("mesmo CPF/CNPJ");
      const na = nomeNorm(a.legalName || a.name);
      if (na && na === nomeNorm(b.legalName || b.name)) r.push("mesmo nome (normalizado)");
      if (r.length) pares.push({ a: { id: a.id, name: a.name }, b: { id: b.id, name: b.name }, reasons: r });
    }
  }
  return pares.slice(0, 100);
}

/** Documentos marcados como "assinados" à mão: identificados como declaração legada, nunca como prova do provedor. */
export async function legacyDeclarations() {
  const g = await prisma.generatedContract.findMany({ where: { status: "SIGNED" }, select: { id: true, name: true, clientId: true, updatedAt: true, documentVersion: { select: { caseId: true } } }, take: 200 });
  return g.map((x) => ({ id: x.id, name: x.name, clientId: x.clientId, caseId: x.documentVersion?.caseId ?? null, evidence: "LEGACY_DECLARATION" as const, note: "Status manual antigo: sem envelope, sem ID do Clicksign, sem evidência do provedor." }));
}

export async function decideLegacyContract(
  financialContractId: string,
  input: { decision: "LINKED" | "NO_DOCUMENT"; generatedContractId?: string | null; caseId?: string | null; note: string },
  actor: Actor & { canEdit: boolean }
) {
  if (!contractFinanceEnabled()) return financeDisabled(); // integração adiada: nada é gravado
  if (actor.origin !== "UI" || !actor.id || !actor.canEdit) return { ok: false as const, error: "Decisão de legado é de uma pessoa com “Editar contratos”." };
  const nota = String(input.note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Explique a decisão (mínimo 10 caracteres)." };
  const inv = await legacyInventory();
  const item = inv.contracts.find((c) => c.contract.id === financialContractId);
  if (!item) return { ok: false as const, error: "Acordo não está pendente de decisão (ou não existe para este dono)." };
  const cand = input.decision === "LINKED" ? item.candidates.find((c) => (input.generatedContractId && c.kind === "GENERATED_CONTRACT" && c.id === input.generatedContractId) || (input.caseId && c.kind === "CASE" && c.id === input.caseId)) : null;
  if (input.decision === "LINKED" && !cand) return { ok: false as const, error: "Escolha um dos candidatos listados (mesmo cliente)." };
  try {
    await prisma.$transaction(async (txRaw) => {
      const tx = txRaw as unknown as Db;
      const c = (await tx.contract.findFirst({ where: { id: financialContractId } }))!;
      let caseId: string | null = cand?.kind === "CASE" ? cand.id : null;
      if (cand?.kind === "GENERATED_CONTRACT") {
        const g = await tx.generatedContract.findFirst({ where: { id: cand.id }, include: { documentVersion: { select: { caseId: true } } } });
        if (!g || g.clientId !== c.clientId) throw new Error("CLIENT_MISMATCH");
        caseId = g.documentVersion?.caseId ?? null;
      }
      if (caseId) {
        const k = await tx.contractCase.findFirst({ where: { id: caseId } });
        if (!k || k.clientId !== c.clientId) throw new Error("CLIENT_MISMATCH");
        if (k.financialContractId && k.financialContractId !== c.id) throw new Error("CASE_ALREADY_LINKED");
        if (!k.financialContractId) {
          await tx.contractCase.update({ where: { id: k.id }, data: { financialContractId: c.id } });
          await auditUpdate(tx as any, "ContractCase", k.id, { financialContractId: null }, { financialContractId: c.id }, { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: k.id, reason: "LEGACY_FINANCIAL_LINK" });
        }
      }
      const l = await tx.contractLegacyLink.create({
        data: {
          ownerId: c.ownerId!, kind: "FINANCIAL_CONTRACT", clientId: c.clientId, financialContractId: c.id, decision: input.decision,
          generatedContractId: cand?.kind === "GENERATED_CONTRACT" ? cand.id : null, caseId,
          criteria: (cand ? [...cand.criteria, ...cand.mismatches.map((m) => `divergência: ${m}`)] : []) as any,
          signatureEvidence: cand ? (cand.legacySigned ? "LEGACY_DECLARATION" : "NONE") : "NOT_ASSESSED",
          note: nota.slice(0, 1000), decidedById: actor.id!, decidedByLabel: actor.label,
        },
      });
      await auditEvent(tx as any, "ContractLegacyLink", l.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.label, correlationId: caseId ?? c.id, reason: `LEGACY_${input.decision}` });
    });
  } catch (e) {
    const m = String((e as Error).message);
    if (m === "CLIENT_MISMATCH") return { ok: false as const, error: "Cliente diferente: o vínculo é sempre pelo mesmo cliente." };
    if (m === "CASE_ALREADY_LINKED") return { ok: false as const, error: "O dossiê já está vinculado a outro acordo." };
    if (/Unique|P2002|unique/i.test(m)) return { ok: false as const, error: "Este acordo ou documento já tem decisão registrada." };
    throw e;
  }
  return { ok: true as const };
}

export async function keepClientsSeparate(clientA: string, clientB: string, note: string, actor: Actor & { canEdit: boolean }) {
  if (!contractFinanceEnabled()) return financeDisabled(); // integração adiada: nada é gravado
  if (actor.origin !== "UI" || !actor.id || !actor.canEdit) return { ok: false as const, error: "Decisão de uma pessoa com “Editar contratos”." };
  const nota = String(note ?? "").trim();
  if (nota.length < 10) return { ok: false as const, error: "Explique a decisão (mínimo 10 caracteres)." };
  const [a, b] = clientA < clientB ? [clientA, clientB] : [clientB, clientA];
  const cs = await prisma.client.findMany({ where: { id: { in: [a, b] } }, select: { id: true, ownerId: true } });
  if (cs.length !== 2) return { ok: false as const, error: "Clientes não encontrados." };
  try {
    await prisma.contractLegacyLink.create({ data: { ownerId: cs[0].ownerId!, kind: "DUPLICATE_CLIENTS", clientId: a, otherClientId: b, decision: "KEEP_SEPARATE", note: nota.slice(0, 1000), decidedById: actor.id!, decidedByLabel: actor.label } });
  } catch {
    return { ok: false as const, error: "Decisão já registrada para este par." };
  }
  return { ok: true as const };
}
