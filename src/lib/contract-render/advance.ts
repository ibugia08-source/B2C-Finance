import { prisma } from "@/lib/prisma";
import { automationEnabled } from "@/lib/contract-automation/engine";
import { runOperationNow } from "@/lib/contract-integrations/run-now";
import { collectRenderResult, renderSubmitKey } from "./finance";

/** Avança somente a conversão JÁ enfileirada desta versão. Nada de editor, convite ou arquivo assinado.
 * Executa dentro da requisição, pela mesma reserva/fencing do n8n. Sem setTimeout após a resposta.
 * PDF já congelado, versão antiga ou assinatura iniciada encerram antes de qualquer efeito.
 */
export async function advancePreview(caseId: string, versionId: string, actor: { userId: string; email: string }) {
  const v = await prisma.contractDocumentVersion.findFirst({
    where: { id: versionId, caseId },
    select: { id: true, ownerId: true, status: true, pdfHash: true, case: { select: { signatureState: true } } },
  });
  if (!v) return { state: "NOT_FOUND" as const };
  if (v.pdfHash) return { state: "READY" as const };
  if (v.status === "SIGNED" || v.status === "APPROVED" || v.status === "SUPERSEDED" || v.case.signatureState !== "NOT_SENT") return { state: "STOPPED" as const };
  const current = await prisma.contractDocumentVersion.findFirst({ where: { caseId, status: { not: "SUPERSEDED" } }, orderBy: { versionNumber: "desc" }, select: { id: true } });
  if (current?.id !== v.id) return { state: "STOPPED" as const };

  const job = await prisma.contractRenderJob.findFirst({ where: { versionId }, orderBy: { attempt: "desc" }, select: { jobId: true, state: true } });
  if (job?.state === "FAILED" || job?.state === "STALE") return { state: "STOPPED" as const };
  // Envio sem resposta (UNKNOWN) e o worker não conhece o job (404). Isso não é falha do job: a tarefa de
  // envio já reagendada reenvia o MESMO jobId/hash (idempotente no worker). Segue para ela.
  let reenvio = false;
  // Pedido já enviado: concluir a coleta não exige religar a automação.
  if (job && (job.state === "SUBMITTED" || job.state === "UNKNOWN")) {
    const r = await collectRenderResult(job.jobId);
    // ALREADY também pode ser um job tornado STALE por outra execução; só PDF gravado comprova prontidão.
    if (r.state === "ALREADY") {
      const done = await prisma.contractDocumentVersion.findFirst({ where: { id: versionId, caseId }, select: { pdfHash: true } });
      return { state: done?.pdfHash ? "READY" as const : "STOPPED" as const };
    }
    reenvio = job.state === "UNKNOWN" && r.state === "FAILED" && r.code === "WORKER_JOB_NOT_FOUND";
    if (!reenvio) return { state: r.state === "SUCCEEDED" ? "READY" as const : r.state === "PENDING" ? "PENDING" as const : "STOPPED" as const };
  }
  if (!(await automationEnabled(v.ownerId))) return { state: "STOPPED" as const };
  // Respeita recuo e limite de tentativas. Não cria tarefas nem reabre resultado incerto/parado.
  const vivas = { versionId, kind: "document_render_submit", businessKey: renderSubmitKey(versionId), state: { in: ["PENDING" as const, "RETRY_SCHEDULED" as const] } };
  const task = await prisma.contractAutomationTask.findFirst({ where: { ...vivas, availableAt: { lte: new Date() } }, select: { id: true } });
  if (task) await runOperationNow(task.id, actor, 1);
  // Reenvio sem tarefa viva (tentativas esgotadas → conciliação): para; a decisão volta para a fila de atenção.
  else if (reenvio && !(await prisma.contractAutomationTask.findFirst({ where: vivas, select: { id: true } }))) return { state: "STOPPED" as const };
  return { state: "PENDING" as const };
}
