import type { OperationKind } from "./catalog";
import { OPERATION_KINDS } from "./catalog";
import { runFormsSyncPage } from "@/lib/contract-integrations/forms";
import { runDriveArchiveArtifact, runDriveEnsureFolder } from "@/lib/contract-integrations/drive";
import { runRenderCollect, runRenderSubmit } from "@/lib/contract-render/finance";
import { runLegalResearch } from "@/lib/contract-review/legal-research";
import { alreadyRecorded, STEP_ADAPTERS } from "@/lib/clicksign/steps";
import { runCollectArtifacts, runProcessEvent } from "@/lib/clicksign/events";
import { runFinanceLinkSchedule } from "@/lib/contract-finance/adapter";

/**
 * ADAPTADORES DE PROVEDOR (Etapas 2 e 3).
 *
 * Cada `kind` de operação tem um adaptador que dá UM passo externo curto.
 * Implementados: forms_sync_page, drive_ensure_folder, drive_archive_artifact
 * (Etapa 3, Google), document_render_submit/collect (Etapa 4, worker
 * privado) e legal_research (Etapa 5, só fontes oficiais; sem provedor
 * configurado registra "não verificado"). Os outros (Clicksign, vínculo
 * financeiro) respondem NOT_IMPLEMENTED (Clicksign: Etapa 7, steps.ts/events.ts) — a tarefa vai para a
 * fila de atenção com o motivo explícito, sem chamada externa e sem simular
 * sucesso. Os testes simulam o GOOGLE (transporte HTTP), não o adaptador;
 * setOperationAdapterForTests continua para os demais kinds.
 */

export type OperationContext = {
  ownerId: string;
  task: { id: string; kind: OperationKind; caseId: string | null; versionId: string | null; businessKey: string; attempt: number };
  operation: { id: string; requestHash: string; checkpoint: unknown };
};

export type OperationOutcome =
  | { type: "SUCCEEDED"; externalId?: string | null; checkpoint?: Record<string, unknown> }
  /** Job externo aceito; o resultado chega por callback (inbox) ou tarefa de coleta. */
  | { type: "WAITING_EXTERNAL"; externalRef: string; checkpoint?: Record<string, unknown> }
  | { type: "FAILED"; failureClass: "TRANSIENT" | "PERMANENT" | "AUTH" | "DATA" | "SCHEMA"; code: string; checkpoint?: Record<string, unknown> }
  /** Não se sabe se o efeito aconteceu (timeout depois do envio): conciliar, nunca repetir às cegas. */
  | { type: "AMBIGUOUS"; code: string; checkpoint?: Record<string, unknown> };

export type OperationAdapter = {
  implemented: boolean;
  /**
   * O adaptador CONFERE o estado externo antes de escrever (ID pré-alocado,
   * appProperties, deduplicação). Então repetir depois de um timeout não é
   * repetição cega: a operação desconhecida volta para a fila (com limite)
   * em vez de exigir conciliação humana.
   */
  selfReconciling?: boolean;
  /**
   * Para quem NÃO confere sozinho: o efeito já está gravado no domínio (ID
   * persistido antes de a operação concluir)? Se sim, operação SUCCEEDED sem
   * nova chamada e sem conciliação.
   */
  alreadyRecorded?(kind: string, businessKey: string): Promise<string | null>;
  run(ctx: OperationContext): Promise<OperationOutcome>;
};

const NAO_IMPLEMENTADO: OperationAdapter = {
  implemented: false,
  async run() {
    throw new Error("adaptador não implementado não deve ser chamado");
  },
};

const PRODUCAO: Record<OperationKind, OperationAdapter> = {
  ...(Object.fromEntries(OPERATION_KINDS.map((k) => [k, NAO_IMPLEMENTADO])) as Record<OperationKind, OperationAdapter>),
  forms_sync_page: { implemented: true, selfReconciling: true, run: (ctx) => runFormsSyncPage(ctx) },
  drive_ensure_folder: { implemented: true, selfReconciling: true, run: (ctx) => runDriveEnsureFolder(ctx) },
  drive_archive_artifact: { implemented: true, selfReconciling: true, run: (ctx) => runDriveArchiveArtifact(ctx) },
  // Etapa 4: worker privado de renderização (reenvio com o mesmo jobId é idempotente).
  document_render_submit: { implemented: true, selfReconciling: true, run: (ctx) => runRenderSubmit(ctx) },
  document_render_collect: { implemented: true, selfReconciling: true, run: (ctx) => runRenderCollect(ctx) },
  // Etapa 5: timeout depois de chamar o provedor é AMBÍGUO (pode ter sido cobrado) → conciliação.
  legal_research: { implemented: true, selfReconciling: false, run: (ctx) => runLegalResearch(ctx) },
  // Etapa 7: Clicksign API v3 (sandbox). Criar envelope e notificar não se repetem às cegas.
  ...(Object.fromEntries(
    Object.entries(STEP_ADAPTERS).map(([k, a]) => [k, { implemented: true, selfReconciling: a.selfReconciling, alreadyRecorded, run: a.run }])
  ) as Record<keyof typeof STEP_ADAPTERS, OperationAdapter>),
  // Webhook já persistido na inbox: processar é só leitura do payload + estado local (repetível).
  clicksign_process_event: { implemented: true, selfReconciling: true, run: (ctx) => runProcessEvent(ctx) },
  // Download confere hash/tipo/origem e grava em artefato privado (repetível).
  clicksign_collect_artifacts: { implemented: true, selfReconciling: true, run: (ctx) => runCollectArtifacts(ctx) },
  // Etapa 8: só PREPARA a proposta de conciliação (leitura + gravação da prévia). Confirmar é humano.
  finance_link_schedule: { implemented: true, selfReconciling: true, run: (ctx) => runFinanceLinkSchedule(ctx) },
};

const substitutos = new Map<OperationKind, OperationAdapter>();

export function adapterFor(kind: OperationKind): OperationAdapter {
  return substitutos.get(kind) ?? PRODUCAO[kind];
}

/** SÓ para testes: troca o adaptador de um kind por um simulado (null restaura). */
export function setOperationAdapterForTests(kind: OperationKind, adapter: OperationAdapter | null) {
  if (process.env.NODE_ENV === "production" || !process.env.VITEST) {
    throw new Error("Adaptadores simulados só existem na suíte de testes.");
  }
  if (adapter) substitutos.set(kind, adapter);
  else substitutos.delete(kind);
}
