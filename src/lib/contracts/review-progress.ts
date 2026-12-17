import { prisma } from "@/lib/prisma";
import { renderConfigured } from "@/lib/contract-render/config";
import { automationEnabled } from "@/lib/contract-automation/engine";
import type { ReviewPolicy } from "@/lib/contract-review/policy";

/**
 * PROGRESSO DE "PREENCHER MODELO E REVISAR COM IA" (25/10/2026).
 *
 * Não existe uma orquestração nova: a geração já grava a versão, enfileira o
 * PDF (conversor), roda as verificações determinísticas e publica o fato que
 * coloca os revisores comercial e de risco — e depois o final — na fila
 * durável (leases, checkpoints, retomada). Aqui só se LÊ o que aconteceu, para
 * a pessoa ver cada etapa sem disparar agente por agente.
 * Falta de credencial, automação desligada, orçamento, falha ou revisão
 * parcial aparecem como PENDÊNCIA — nunca como revisão concluída. Nada aprova.
 */

export type StepState = "done" | "running" | "pending" | "problem";
export type ProgressStep = { key: string; label: string; state: StepState; detail: string | null };

const REVISORES = [
  { kind: "commercial_reviewer", label: "revisor comercial" },
  { kind: "risk_reviewer", label: "revisor de riscos" },
  { kind: "final_reviewer", label: "revisor final" },
] as const;
const PARADO = ["NEEDS_ATTENTION", "NEEDS_RECONCILIATION", "CANCELED", "STALE"];
const EM_CURSO = ["LEASED", "WAITING_EXTERNAL"];

export type ProgressInput = {
  hasPdf: boolean;
  renderConfigured: boolean;
  renderJob: { state: string; failureCode: string | null } | null;
  readiness: string;
  aiTasks: { kind: string; state: string; failureCode: string | null }[];
  automationEnabled: boolean;
  documentState: string;
  /**
   * Última execução de cada revisor (reviewReadiness.agentRuns). Quando informada, tarefa concluída só conta
   * se a execução é VIGENTE (viu o documento/fontes de agora), concluída e INTEGRAL — ou PARCIAL com todas as
   * lacunas conferidas por uma pessoa (`coverageReviewed`, a mesma exigência da aprovação). Contexto anterior,
   * recusada, falha, parcial sem conferência ou cobertura desconhecida não valem como revisão.
   */
  agentRuns?: { profile: string; state: string; fresh: boolean; coverage: string; coverageReviewed?: boolean }[];
  /**
   * Fluxo "modelo aprovado" (contract-review/policy): sem revisores de IA — PDF, verificações técnicas e
   * "Pronto para conferir". Ausente = legado.
   */
  policy?: ReviewPolicy;
};

/** Progresso simples do fluxo "modelo aprovado": preparar o PDF e conferir. Nada aprova. */
function progressoSimples(i: ProgressInput): { steps: ProgressStep[]; problems: string[]; complete: boolean } {
  const steps: ProgressStep[] = [{ key: "documento", label: "Modelo preenchido (nova versão)", state: "done", detail: null }];
  if (i.hasPdf) steps.push({ key: "pdf", label: "PDF pronto", state: "done", detail: null });
  else if (!i.renderConfigured) steps.push({ key: "pdf", label: "Preparando PDF", state: "problem", detail: "Conversor de documentos não configurado neste ambiente: o PDF não é gerado." });
  else if (!i.renderJob || i.renderJob.state === "SUBMITTED") steps.push({ key: "pdf", label: "Preparando PDF", state: "running", detail: "Convertendo o documento em PDF — a prévia aparece sozinha quando terminar." });
  // A versão e o job são lidos em consultas diferentes: o callback pode concluir ENTRE elas.
  // Sem hash no retrato desta leitura não declarar pronto nem falha; manter atualização limitada ativa.
  else if (i.renderJob.state === "SUCCEEDED") steps.push({ key: "pdf", label: "Preparando PDF", state: "running", detail: "Conversão concluída — atualizando a prévia desta versão." });
  // UNKNOWN: o envio não confirmou, mas o conversor pode concluir (caso real de 03/11/2026). Acompanhamento
  // limitado e só de leitura/coleta; reenvio só pela tarefa da fila (mesmo job e hash), nunca às cegas.
  else if (i.renderJob.state === "UNKNOWN") steps.push({ key: "pdf", label: "Preparando PDF", state: "running", detail: "Envio ao conversor sem confirmação: conferindo o resultado, sem reenviar às cegas." });
  else steps.push({ key: "pdf", label: "Preparando PDF", state: "problem", detail: `Conversão falhou (${i.renderJob.failureCode ?? i.renderJob.state}).` });
  const tec: Record<string, [StepState, string | null]> = {
    READY_FOR_HUMAN_REVIEW: ["done", null],
    NOT_RUN: ["running", "Conferindo variáveis e arquivo."],
    OUTDATED: ["running", "Conferindo de novo (o documento mudou)."],
    BLOCKED: ["problem", "Há variável sem valor ou o arquivo/PDF não confere."],
  };
  const [ts, td] = tec[i.readiness] ?? ["pending", null];
  steps.push({ key: "verificacoes", label: "Verificações técnicas (variáveis, arquivo, versão)", state: ts, detail: td });
  const pronto = i.hasPdf && i.readiness === "READY_FOR_HUMAN_REVIEW";
  steps.push({ key: "conferir", label: "Pronto para conferir", state: pronto ? "done" : "pending", detail: i.documentState === "APPROVED" ? "Aprovado por uma pessoa." : null });
  const problems = steps.filter((s) => s.state === "problem").map((s) => `${s.label}: ${s.detail}`);
  return { steps, problems, complete: steps.every((s) => s.state === "done") };
}

/**
 * Estados do documento em que a revisão humana já foi ALCANÇADA: pronto para revisão humana e, depois,
 * aprovado por uma pessoa (o envio/assinatura mantêm APPROVED). Isto só fecha a etapa "humana": PDF,
 * verificações e revisores continuam conferidos um a um — o rótulo APPROVED não conclui o que faltar.
 * Revogação ou documento alterado tiram o caso daqui (volta a IN_REVIEW/CHANGES_REQUIRED/NOT_RUN…).
 */
const REVISAO_HUMANA_ALCANCADA = ["READY_FOR_APPROVAL", "APPROVED"];

export function deriveReviewProgress(i: ProgressInput): { steps: ProgressStep[]; problems: string[]; complete: boolean } {
  if (i.policy === "MODELO_APROVADO") return progressoSimples(i);
  const steps: ProgressStep[] = [{ key: "documento", label: "Modelo preenchido (nova versão)", state: "done", detail: null }];

  if (i.hasPdf) steps.push({ key: "pdf", label: "PDF integral", state: "done", detail: null });
  else if (!i.renderConfigured) steps.push({ key: "pdf", label: "PDF integral", state: "problem", detail: "Conversor de documentos não configurado neste ambiente: o PDF não é gerado (sem ele a revisão humana não começa)." });
  else if (!i.renderJob || i.renderJob.state === "SUBMITTED") steps.push({ key: "pdf", label: "PDF integral", state: "running", detail: "Convertendo o DOCX em PDF." });
  else if (i.renderJob.state === "SUCCEEDED") steps.push({ key: "pdf", label: "PDF integral", state: "running", detail: "Conversão concluída — atualizando a prévia desta versão." });
  else if (i.renderJob.state === "UNKNOWN") steps.push({ key: "pdf", label: "PDF integral", state: "running", detail: "Envio ao conversor sem confirmação: conferindo o resultado, sem reenviar às cegas." });
  else steps.push({ key: "pdf", label: "PDF integral", state: "problem", detail: `Conversão falhou (${i.renderJob.failureCode ?? i.renderJob.state}).` });

  const verif: Record<string, [StepState, string | null]> = {
    READY_FOR_HUMAN_REVIEW: ["done", null],
    NOT_RUN: ["pending", "Verificações ainda não executadas nesta versão."],
    OUTDATED: ["pending", "O documento mudou depois da última verificação: rode de novo."],
    BLOCKED: ["problem", "Problemas de integridade do documento (variável sem valor, PDF ausente ou divergente)."],
  };
  const [vs, vd] = verif[i.readiness] ?? ["pending", null];
  steps.push({ key: "verificacoes", label: "Verificações automáticas (dados, variáveis, valores, datas)", state: vs, detail: vd });

  for (const r of REVISORES) {
    const t = i.aiTasks.filter((x) => x.kind === r.kind);
    const label = `Revisão com IA — ${r.label}`;
    const run = i.agentRuns?.find((a) => a.profile === r.kind);
    const parcialConferida = !!run && run.coverage === "PARTIAL" && run.coverageReviewed === true;
    if (t.some((x) => x.state === "COMPLETED") && i.agentRuns && (!run || !run.fresh || run.state !== "COMPLETED" || (run.coverage !== "FULL" && !parcialConferida))) {
      steps.push({
        key: r.kind, label, state: "pending",
        detail: !run ? "Tarefa concluída sem execução registrada para esta versão — não vale como revisão."
          : !run.fresh ? "Revisão feita sobre um contexto anterior (documento ou fontes mudaram): precisa rodar de novo."
          : run.state !== "COMPLETED" ? "A última execução não foi concluída — não vale como revisão."
          : run.coverage === "PARTIAL" ? "Revisão PARCIAL: há trechos não analisados pelo agente que exigem conferência humana registrada."
          : `Cobertura da revisão não reconhecida (${run.coverage}) — não vale como revisão integral.`,
      });
    } else if (t.some((x) => x.state === "COMPLETED")) {
      steps.push({ key: r.kind, label, state: "done", detail: parcialConferida ? "Revisão PARCIAL do agente; os trechos não analisados foram conferidos por uma pessoa (não é revisão integral)." : null });
    }
    else if (t.some((x) => EM_CURSO.includes(x.state))) steps.push({ key: r.kind, label, state: "running", detail: "Em execução." });
    else if (t.some((x) => PARADO.includes(x.state))) {
      const f = t.find((x) => PARADO.includes(x.state))!;
      steps.push({ key: r.kind, label, state: "problem", detail: `Parou: ${f.failureCode ?? f.state}. Revisão incompleta — não vale como revisão.` });
    } else if (t.some((x) => x.state === "PENDING" || x.state === "RETRY_SCHEDULED")) {
      steps.push({ key: r.kind, label, state: i.automationEnabled ? "running" : "problem", detail: i.automationEnabled ? "Na fila da automação." : "Na fila, mas a automação de contratos está desligada: não será executada." });
    } else if (r.kind === "final_reviewer") steps.push({ key: r.kind, label, state: "pending", detail: "Começa quando os revisores comercial e de riscos terminam." });
    else steps.push({ key: r.kind, label, state: i.automationEnabled ? "pending" : "problem", detail: i.automationEnabled ? "Aguardando entrar na fila." : "Automação de contratos desligada: revisão com IA não executada." });
  }

  const pronto = REVISAO_HUMANA_ALCANCADA.includes(i.documentState);
  steps.push({
    key: "humana",
    label: "Pronto para revisão humana (não é aprovação)",
    state: pronto ? "done" : i.documentState === "CHANGES_REQUIRED" ? "problem" : "pending",
    detail: i.documentState === "CHANGES_REQUIRED" ? "Há impedimentos a resolver no documento." : i.documentState === "APPROVED" ? "Aprovado por uma pessoa — decisão separada da revisão." : null,
  });

  const problems = steps.filter((s) => s.state === "problem").map((s) => `${s.label}: ${s.detail}`);
  return { steps, problems, complete: steps.every((s) => s.state === "done") };
}

export async function reviewProgress(p: { ownerId: string; caseId: string; versionId: string; hasPdf: boolean; readiness: string; documentState: string; agentRuns?: ProgressInput["agentRuns"]; policy?: ReviewPolicy }) {
  const [job, tasks, ligado] = await Promise.all([
    prisma.contractRenderJob.findFirst({ where: { versionId: p.versionId }, orderBy: { attempt: "desc" }, select: { state: true, failureCode: true } }),
    prisma.contractAutomationTask.findMany({ where: { versionId: p.versionId, channel: "AI", kind: { in: REVISORES.map((r) => r.kind) } }, select: { kind: true, state: true, failureCode: true } }),
    automationEnabled(p.ownerId),
  ]);
  return deriveReviewProgress({ hasPdf: p.hasPdf, renderConfigured: renderConfigured(), renderJob: job, readiness: p.readiness, aiTasks: tasks, automationEnabled: ligado, documentState: p.documentState, agentRuns: p.agentRuns, policy: p.policy });
}
