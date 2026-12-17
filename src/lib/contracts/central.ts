import { deriveInviteSituation } from "@/lib/clicksign/invite-core";
import { csKey } from "@/lib/clicksign/send";
import type { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { derivePrivateFiles } from "@/lib/clicksign/archive-state";
import { caseSituation, type CaseSituation, type JourneyStage } from "./journey";
import { reviewPolicyOf } from "@/lib/contract-review/policy";

/**
 * CENTRAL DE CONTRATOS (25/10/2026): uma linha por contrato (dossiê), com a
 * versão atual, a situação REAL e a próxima ação. Leitura escopada pelo dono
 * (extensão do Prisma); nada é gravado.
 */

export const CASE_PAGE_SIZE = 20;

export type CaseRow = {
  id: string;
  title: string;
  client: { id: string; name: string } | null;
  origin: string;
  versionNumber: number | null;
  templateName: string | null;
  updatedAt: string;
  situation: CaseSituation;
};

/** Lote da varredura por etapa: memória limitada, sem teto no total (todos os contratos do dono são lidos). */
export const CASE_STAGE_SCAN_BATCH = 250;

const SELECAO = {
  id: true, ownerId: true, title: true, origin: true, documentState: true, signatureState: true, updatedAt: true,
  client: { select: { id: true, name: true } },
  versions: { where: { status: { not: "SUPERSEDED" } }, orderBy: { versionNumber: "desc" }, take: 1, select: { id: true, versionNumber: true, status: true, pdfHash: true, generatedContract: { select: { status: true } }, templateVersionId: true, origin: true, templateVersion: { select: { template: { select: { name: true } } } } } },
  envelopes: { orderBy: { createdAt: "desc" }, take: 1, select: { id: true, ownerId: true, caseId: true, versionId: true, state: true, activatedAt: true, notifiedAt: true, notices: { where: { kind: "INITIAL_INVITE" }, select: { kind: true, origin: true, status: true, providerRef: true } }, archiveState: true, archiveError: true, signedArtifactId: true, evidenceArtifactId: true, eventsLogArtifactId: true } },
  approvals: { where: { state: "ACTIVE" }, take: 1, select: { id: true } },
} satisfies Prisma.ContractCaseSelect;
/** Ordem determinística (empate de data resolvido pelo id), a mesma na varredura e na página. */
const ORDEM: Prisma.ContractCaseOrderByWithRelationInput[] = [{ updatedAt: "desc" }, { id: "desc" }];

async function montarLinhas(cases: Prisma.ContractCaseGetPayload<{ select: typeof SELECAO }>[]): Promise<CaseRow[]> {
  const ids = cases.flatMap((c) => c.envelopes.flatMap((e) => [e.signedArtifactId, e.evidenceArtifactId, e.eventsLogArtifactId])).filter(Boolean) as string[];
  const arts = ids.length ? await prisma.contractArtifact.findMany({ where: { id: { in: ids } }, select: { id: true, caseId: true, versionId: true, role: true, format: true, mimeType: true, sha256: true, storagePath: true, ownerId: true } }) : [];
  // Duas leituras em lote, não três consultas por contrato da página.
  const keys = cases.flatMap((c) => c.envelopes.filter((e) => ["SENT", "PARTIALLY_SIGNED"].includes(e.state)).map((e) => csKey.notify(e.id)));
  const [tasks, operations] = keys.length ? await Promise.all([
    prisma.contractAutomationTask.findMany({ where: { kind: "clicksign_notify", businessKey: { in: keys } }, select: { businessKey: true, state: true } }),
    prisma.contractProviderOperation.findMany({ where: { operationType: "clicksign_notify", businessKey: { in: keys } }, select: { businessKey: true, state: true, checkpoint: true } }),
  ]) : [[], []];
  const taskByKey = new Map(tasks.map((t) => [t.businessKey, t]));
  const operationByKey = new Map(operations.map((o) => [o.businessKey, o]));
  return cases.map((c) => {
    const v = c.versions[0] ?? null;
    const e = c.envelopes[0] ?? null;
    return {
      id: c.id,
      title: c.title,
      client: c.client,
      origin: c.origin,
      versionNumber: v?.versionNumber ?? null,
      templateName: v?.templateVersion?.template.name ?? null,
      updatedAt: c.updatedAt.toISOString(),
      situation: caseSituation({
        archived: v?.generatedContract?.status === "ARCHIVED",
        documentState: c.documentState,
        signatureState: c.signatureState,
        current: v ? { versionNumber: v.versionNumber, status: v.status, hasPdf: !!v.pdfHash, policy: reviewPolicyOf(v) } : null,
        envelope: e ? { state: e.state, invite: deriveInviteSituation(e, taskByKey.get(csKey.notify(e.id)) ?? null, operationByKey.get(csKey.notify(e.id)) ?? null) } : null,
        files: e ? derivePrivateFiles(e, arts).state : null,
        activeApproval: c.approvals.length > 0,
      }),
    };
  });
}

/**
 * Etapa de um contrato a partir do que a decide (documento, assinatura, versão atual, último envelope e
 * aprovação vigente). Os arquivos privados mudam só o rótulo dentro de Assinatura, nunca a etapa — por isso
 * a varredura não precisa lê-los.
 */
function etapaDe(c: { documentState: string; signatureState: string; versions: { versionNumber: number; status: string; pdfHash: string | null; generatedContract: { status: string } | null }[]; envelopes: { state: string }[]; approvals: unknown[] }): JourneyStage {
  const v = c.versions[0] ?? null;
  return caseSituation({
    documentState: c.documentState,
    signatureState: c.signatureState,
    current: v ? { versionNumber: v.versionNumber, status: v.status, hasPdf: !!v.pdfHash } : null,
    envelope: c.envelopes[0] ? { state: c.envelopes[0].state } : null,
    files: null,
    archived: v?.generatedContract?.status === "ARCHIVED",
    activeApproval: c.approvals.length > 0,
  }).stage;
}

export async function listCaseRows(query: { q?: string; etapa?: string; pagina?: string | number }): Promise<{ rows: CaseRow[]; total: number; page: number; pages: number }> {
  const pagina = Math.max(1, Math.min(10_000, Number(query.pagina) || 1));
  const q = (query.q ?? "").trim().slice(0, 120);
  const where: Prisma.ContractCaseWhereInput = q ? { OR: [{ title: { contains: q, mode: "insensitive" } }, { client: { name: { contains: q, mode: "insensitive" } } }] } : {};
  const etapa = (["dados", "revisao", "assinatura"] as const).find((e) => e === query.etapa) ?? null;
  if (!etapa) {
    const [total, cases] = await Promise.all([
      prisma.contractCase.count({ where }),
      prisma.contractCase.findMany({ where, orderBy: ORDEM, skip: (pagina - 1) * CASE_PAGE_SIZE, take: CASE_PAGE_SIZE, select: SELECAO }),
    ]);
    return { rows: await montarLinhas(cases), total, page: pagina, pages: Math.max(1, Math.ceil(total / CASE_PAGE_SIZE)) };
  }
  // Etapa é DERIVADA: varre TODOS os contratos correspondentes em lotes (chave id, mesma ordem), conta os da
  // etapa e guarda só os IDs da página pedida; depois carrega as linhas completas desses IDs.
  const inicio = (pagina - 1) * CASE_PAGE_SIZE;
  const daPagina: string[] = [];
  let total = 0;
  let cursor: string | null = null;
  for (;;) {
    const lote: { id: string; documentState: string; signatureState: string; versions: { versionNumber: number; status: string; pdfHash: string | null; generatedContract: { status: string } | null }[]; envelopes: { state: string }[]; approvals: { id: string }[] }[] = await prisma.contractCase.findMany({
      where,
      orderBy: ORDEM,
      take: CASE_STAGE_SCAN_BATCH,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true, documentState: true, signatureState: true,
        versions: { where: { status: { not: "SUPERSEDED" } }, orderBy: { versionNumber: "desc" }, take: 1, select: { versionNumber: true, status: true, pdfHash: true, generatedContract: { select: { status: true } } } },
        envelopes: { orderBy: { createdAt: "desc" }, take: 1, select: { state: true } },
        approvals: { where: { state: "ACTIVE" }, take: 1, select: { id: true } },
      },
    });
    for (const c of lote) {
      if (etapaDe(c) !== etapa) continue;
      if (total >= inicio && total < inicio + CASE_PAGE_SIZE) daPagina.push(c.id);
      total++;
    }
    if (lote.length < CASE_STAGE_SCAN_BATCH) break;
    cursor = lote[lote.length - 1].id;
  }
  const cases = daPagina.length ? await prisma.contractCase.findMany({ where: { id: { in: daPagina } }, select: SELECAO }) : [];
  const ordem = new Map(daPagina.map((id, i) => [id, i]));
  cases.sort((a, b) => ordem.get(a.id)! - ordem.get(b.id)!);
  return { rows: await montarLinhas(cases), total, page: pagina, pages: Math.max(1, Math.ceil(total / CASE_PAGE_SIZE)) };
}

/**
 * Contratos (dossiês) de UM cliente, para a ficha do cliente: mesma linha e situação real da central,
 * escopados pelo dono, os mais recentes primeiro. Quem chama confere `contratos.visualizar` antes.
 */
export async function listClientCaseRows(clientId: string, take = CASE_PAGE_SIZE): Promise<{ rows: CaseRow[]; total: number }> {
  const where: Prisma.ContractCaseWhereInput = { clientId };
  const [total, cases] = await Promise.all([
    prisma.contractCase.count({ where }),
    prisma.contractCase.findMany({ where, orderBy: ORDEM, take, select: SELECAO }),
  ]);
  return { rows: await montarLinhas(cases), total };
}

/**
 * Modelos PUBLICADOS para escolher na jornada (nome, finalidade, versão).
 * Modelo ativo anterior à biblioteca versionada (sem nenhuma versão) conta
 * como v1 publicada — a mesma regra de `ensureLegacyVersion`, sem gravar aqui.
 */
export async function publishedTemplates() {
  const ts = await prisma.contractTemplate.findMany({
    where: { status: "ACTIVE" },
    orderBy: { name: "asc" },
    select: { id: true, name: true, description: true, commercialType: true, templateVersions: { orderBy: { version: "desc" }, select: { id: true, version: true, status: true, publishedAt: true, variables: true } } },
  });
  return ts
    .map((t) => {
      const pub = t.templateVersions.find((v) => v.status === "PUBLISHED") ?? null;
      const legado = t.templateVersions.length === 0;
      return { id: t.id, name: t.name, description: t.description, commercialType: t.commercialType, version: pub?.version ?? (legado ? 1 : null), publishedAt: pub?.publishedAt?.toISOString() ?? null, versionId: pub?.id ?? null, legacy: legado, variables: pub?.variables ?? null };
    })
    .filter((t) => t.version != null);
}
