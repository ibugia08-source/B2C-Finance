import { NextResponse, type NextRequest } from "next/server";
import { getCurrentUser } from "@/lib/auth/current-user";
import { hasPermission } from "@/lib/permissions";
import { prisma } from "@/lib/prisma";
import { reviewReadiness } from "@/lib/contract-review/runs";
import { reviewProgress } from "@/lib/contracts/review-progress";
import { approvalEligibility } from "@/lib/contract-review/approval";
import { approvalLiveStatus, type LiveSnapshot } from "@/lib/contracts/live-refresh";
import { reviewPolicyOf } from "@/lib/contract-review/policy";

/**
 * ANDAMENTO DA REVISÃO (25/10/2026) — SÓ LEITURA, para a tela atualizar o retrato quando o PDF ou uma
 * etapa termina. Sessão + `contratos.visualizar`, escopo do dono (outro dono = 404), versão do MESMO dossiê.
 * Não gera DOCX/PDF, não enfileira conversão nem revisor, não aprova nada: só lê o que já aconteceu.
 *   ?v=<versionId>
 */
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, props: { params: Promise<{ caseId: string }> }) {
  const params = await props.params;
  const user = await getCurrentUser();
  if (!user) return NextResponse.json({ error: "Não autenticado." }, { status: 401 });
  if (!hasPermission(user, "contratos.visualizar")) return NextResponse.json({ error: "Sem permissão." }, { status: 403 });
  const versionId = req.nextUrl.searchParams.get("v") ?? "";
  const kase = await prisma.contractCase.findFirst({ where: { id: params.caseId }, select: { id: true, ownerId: true, documentState: true } });
  const v = kase && versionId ? await prisma.contractDocumentVersion.findFirst({ where: { id: versionId, caseId: kase.id }, select: { id: true, pdfHash: true, templateVersionId: true, origin: true } }) : null;
  if (!kase || !v) return NextResponse.json({ error: "Não encontrado." }, { status: 404 });
  const atual = await prisma.contractDocumentVersion.findFirst({ where: { caseId: kase.id, status: { not: "SUPERSEDED" } }, orderBy: { versionNumber: "desc" }, select: { id: true } });
  const [pronto, elegib] = await Promise.all([reviewReadiness(v.id), approvalEligibility(v.id)]);
  // Mesma derivação da página (lacunas de cobertura conferidas por pessoa vêm da elegibilidade de aprovação).
  const agentRuns = pronto.agentRuns.map((a) => {
    const lacunas = elegib?.coverageGaps.filter((g) => g.runId === a.id) ?? [];
    return { ...a, coverageReviewed: lacunas.length > 0 && lacunas.every((g) => !!g.review) };
  });
  const p = await reviewProgress({ ownerId: kase.ownerId, caseId: kase.id, versionId: v.id, hasPdf: !!v.pdfHash, readiness: pronto.state, documentState: kase.documentState, agentRuns, policy: reviewPolicyOf(v) });
  const body: LiveSnapshot & { problems: string[] } = {
    versionId: v.id,
    currentVersionId: atual?.id ?? null,
    hasPdf: !!v.pdfHash,
    pdfSha256: v.pdfHash,
    steps: p.steps.map((s) => ({ key: s.key, state: s.state })),
    complete: p.complete,
    ...(reviewPolicyOf(v) === "MODELO_APROVADO" ? { approvalStatus: approvalLiveStatus(elegib) } : {}),
    problems: p.problems,
  };
  return NextResponse.json(body, { headers: { "Cache-Control": "private, no-store" } });
}
