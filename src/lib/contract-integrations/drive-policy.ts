/**
 * ARQUIVAMENTO DE CONTRATOS NO DRIVE — POLÍTICA CENTRAL (25/10/2026).
 *
 * O Drive saiu da jornada de contratos: assinatura, coleta e conclusão
 * dependem só do armazenamento PRIVADO do Finance. Desligado por padrão; só
 * liga com `CONTRACT_DRIVE_ARCHIVE_ENABLED="true"` (mesmo padrão da
 * integração financeira adiada). Desligado:
 *  · nada novo entra na fila (arquivamento automático da coleta, pedido
 *    manual de artefato/versão, criação de pasta de cliente);
 *  · o n8n não reserva tarefas do Drive (ficam adormecidas, intactas);
 *  · tarefa antiga que chegar a executar (ou cuja reserva venceu) NÃO faz
 *    upload: sem efeito iniciado → CANCELED com DRIVE_ARCHIVE_DISABLED, sem
 *    repetição; efeito iniciado e incerto (operação IN_FLIGHT/UNKNOWN) →
 *    NEEDS_RECONCILIATION, para uma pessoa conferir — nunca repetição cega
 *    nem cancelamento às cegas; operação já concluída → só registra o fim.
 * Continua igual: Forms e importação de modelos (a conexão Google não é
 * revogada), arquivos/vínculos antigos do Drive, histórico e auditoria. O
 * rótulo DRIVE_SYNCED só existe quando os arquivos foram mesmo ao Drive.
 */

export const CONTRACT_DRIVE_ARCHIVE_ENV = "CONTRACT_DRIVE_ARCHIVE_ENABLED";
export const DRIVE_DISABLED_CODE = "DRIVE_ARCHIVE_DISABLED";
export const DRIVE_DISABLED_UNCERTAIN_CODE = "DRIVE_ARCHIVE_DISABLED_UNCERTAIN";
export const DRIVE_DISABLED_NOTICE = "O arquivamento de contratos no Google Drive está desativado: os arquivos ficam no armazenamento privado do Finance.";
export const DRIVE_DISABLED_MESSAGE = `${DRIVE_DISABLED_NOTICE} Nada foi enviado ao Drive.`;

/** Operações da fila que escrevem no Drive para o arquivo de contratos. */
export const CONTRACT_DRIVE_TASK_KINDS: readonly string[] = ["drive_archive_artifact", "drive_ensure_folder"];

export function contractDriveArchiveEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env[CONTRACT_DRIVE_ARCHIVE_ENV] === "true";
}

export const isContractDriveTask = (kind: string) => CONTRACT_DRIVE_TASK_KINDS.includes(kind);

/** Recusa padrão (mesmo formato `{ ok: false, error }` das ações). */
export const driveDisabled = () => ({ ok: false as const, error: DRIVE_DISABLED_MESSAGE, code: DRIVE_DISABLED_CODE });

/**
 * Destino de uma tarefa antiga do Drive com a política desligada, pelo
 * registro da operação no provedor (ContractProviderOperation):
 *  · sem registro / NEW / FAILED → nada em voo: CANCEL;
 *  · SUCCEEDED → o efeito já aconteceu: FINISH (só fecha a tarefa);
 *  · IN_FLIGHT / UNKNOWN → efeito possível e não confirmado: RECONCILE.
 * FAILED é resultado conhecido (inclusive "não aconteceu" decidido por uma pessoa).
 */
export function disabledDriveDisposition(opState: string | null | undefined): "CANCEL" | "FINISH" | "RECONCILE" {
  if (!opState || opState === "NEW" || opState === "FAILED") return "CANCEL";
  if (opState === "SUCCEEDED") return "FINISH";
  return "RECONCILE";
}
