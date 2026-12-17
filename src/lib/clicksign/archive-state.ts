import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import type { Db } from "@/lib/contract-automation/engine";
import { contractDriveArchiveEnabled } from "@/lib/contract-integrations/drive-policy";

/**
 * ESTADO CONSOLIDADO DO ARQUIVAMENTO DO ENVELOPE ASSINADO (24/10/2026).
 *
 * Incidente do ensaio: PDF assinado e pacote ZIP ficaram SYNCED no Drive, a
 * fila terminou, e o envelope continuou "DRIVE_QUEUED" — o adaptador do
 * Drive atualiza só o artefato; nada recalculava o envelope.
 *
 * O estado do envelope passa a ser DERIVADO dos artefatos que vão para a
 * pasta do cliente (PDF assinado e ZIP; o JSON de eventos é PRIVATE_ONLY e
 * nunca entra) e das tarefas de arquivamento deles. Sem migração: o campo é
 * texto e "DRIVE_SYNCED" é só mais um valor. Só leitura do que já
 * aconteceu: nada é reenviado.
 *  · todos SYNCED → DRIVE_SYNCED;
 *  · algum com falha (ERROR, BLOCKED, ou PENDING com a tarefa parada em
 *    atenção/conciliação/cancelada) → DRIVE_PENDING, com o que falhou e o que
 *    já está no Drive;
 *  · algum na fila (PENDING com tarefa ativa) → DRIVE_QUEUED;
 *  · nenhum pedido → mantém (STORED_PRIVATE ou a pendência já explicada).
 * Esperados SEMPRE entram (revisão de 24/10/2026): ZIP não disponibilizado
 * (`evidenceArtifactId` nulo) ou artefato referenciado e não encontrado é
 * AUSENTE — nunca vira DRIVE_SYNCED; a pendência parcial fica na mensagem
 * ("PDF no Drive; ZIP ausente") até o ZIP chegar e sincronizar.
 * Estados de download (DOWNLOAD_*) e envelope não concluído não são tocados.
 * Transição e auditoria na MESMA transação (compare-and-set no estado lido):
 * falha na auditoria desfaz a troca; concorrência → uma troca, uma trilha.
 */

/** archiveState do artefato, ou MISSING (sem ID no envelope) / NOT_FOUND (ID sem registro elegível). */
export type ArchiveItem = { label: string; archiveState: string; taskState: string | null; lastErrorCode: string | null };
export type ArchiveDecision = { state: "DRIVE_SYNCED" | "DRIVE_PENDING" | "DRIVE_QUEUED" | "STORED_PRIVATE"; error: string | null } | null;

const TAREFA_PARADA = ["NEEDS_ATTENTION", "NEEDS_RECONCILIATION", "CANCELED", "STALE"];
const ATUALIZAVEIS = ["STORED_PRIVATE", "DRIVE_QUEUED", "DRIVE_PENDING", "DRIVE_SYNCED"];

const AUSENTE: Record<string, string> = { MISSING: "não disponibilizado pelo Clicksign (use “Baixar de novo”)", NOT_FOUND: "registro do arquivo não encontrado" };

/**
 * Drive DESLIGADO (drive-policy, 25/10/2026): nada novo vai ao Drive, então "na fila"/"pendência do Drive"
 * deixam de ser verdade. DRIVE_SYNCED só quando TODOS os esperados já estão lá (fato histórico, preservado);
 * resultado incerto de tarefa antiga continua pendência explícita (conciliar); o resto é STORED_PRIVATE —
 * nunca DRIVE_SYNCED por estar desligado. A falta de arquivo privado continua dita na mensagem.
 */
export function deriveArchiveState(items: ArchiveItem[], opts: { driveEnabled?: boolean } = {}): ArchiveDecision {
  if (opts.driveEnabled !== false) return derivarComDrive(items);
  if (items.length === 0) return null;
  const presentes = items.filter((i) => !(i.archiveState in AUSENTE));
  const ok = presentes.filter((i) => i.archiveState === "SYNCED");
  if (presentes.length === items.length && ok.length === items.length) return { state: "DRIVE_SYNCED", error: null };
  const nota = items.filter((i) => i.archiveState in AUSENTE).map((i) => `${i.label} — ${AUSENTE[i.archiveState]}`);
  const ausentes = nota.length ? ` Ausente: ${nota.join("; ")}.` : "";
  const ja = ok.length ? ` Já no Drive (histórico): ${ok.map((i) => i.label).join(", ")}.` : "";
  const incertos = presentes.filter((i) => i.archiveState === "PENDING" && i.taskState === "NEEDS_RECONCILIATION");
  if (incertos.length) {
    return { state: "DRIVE_PENDING", error: `Arquivamento no Drive desligado; conferir o resultado incerto de: ${incertos.map((i) => i.label).join(", ")}.${ja}${ausentes}`.slice(0, 300) };
  }
  const msg = `${ja}${ausentes}`.trim();
  return { state: "STORED_PRIVATE", error: msg ? `Arquivamento no Drive desligado.${ja}${ausentes}`.slice(0, 300) : null };
}

function derivarComDrive(items: ArchiveItem[]): ArchiveDecision {
  if (items.length === 0) return null;
  const ausentes = items.filter((i) => i.archiveState in AUSENTE);
  if (ausentes.length) {
    const presentes = items.filter((i) => !(i.archiveState in AUSENTE));
    const resto = derivarComDrive(presentes);
    if (!resto && presentes.length) return null; // nada pedido ao Drive ainda: mantém a explicação atual
    const nota = `Ausente: ${ausentes.map((i) => `${i.label} — ${AUSENTE[i.archiveState]}`).join("; ")}.`;
    // Nunca DRIVE_SYNCED com arquivo esperado ausente: o que está no Drive fica dito, a pendência também.
    if (!resto || resto.state === "DRIVE_SYNCED") {
      const ok = presentes.filter((i) => i.archiveState === "SYNCED").map((i) => i.label);
      return { state: "DRIVE_PENDING", error: `${ok.length ? `Já no Drive: ${ok.join(", ")}. ` : ""}${nota}`.slice(0, 300) };
    }
    return { state: resto.state, error: `${resto.error ? `${resto.error} ` : ""}${nota}`.slice(0, 300) };
  }
  const falhou = (i: ArchiveItem) => i.archiveState === "ERROR" || i.archiveState === "BLOCKED" || (i.archiveState === "PENDING" && !!i.taskState && TAREFA_PARADA.includes(i.taskState));
  const naFila = (i: ArchiveItem) => i.archiveState === "PENDING" && !falhou(i);
  const ok = items.filter((i) => i.archiveState === "SYNCED");
  if (ok.length === items.length) return { state: "DRIVE_SYNCED", error: null };
  const falhas = items.filter(falhou);
  if (falhas.length) {
    const ja = ok.length ? ` Já no Drive: ${ok.map((i) => i.label).join(", ")}.` : "";
    return { state: "DRIVE_PENDING", error: `Arquivamento no Drive com pendência: ${falhas.map((i) => `${i.label} (${i.lastErrorCode ?? i.taskState ?? i.archiveState})`).join("; ")}.${ja} Use “Arquivar no Drive agora” depois de resolver.`.slice(0, 300) };
  }
  if (items.some(naFila)) return { state: "DRIVE_QUEUED", error: null };
  return null;
}

/**
 * Prazo LOCAL do recálculo: até ~5 idas (envelope, artefatos, tarefas, troca, auditoria); a ~0,41–0,46 s
 * por ida na homologação (RUNBOOK, 20/10/2026) passa de 2 s e encosta no padrão de 5 s em fila. Só aqui.
 */
export const ARCHIVE_STATE_TX = { timeout: 15_000, maxWait: 10_000 };

/** Recalcula e grava (se mudou) o estado do envelope, com auditoria atômica. Idempotente; sem chamada externa. */
export async function refreshEnvelopeArchiveState(envelopeId: string, db?: Db): Promise<string | null> {
  // Já dentro de uma transação de quem chamou: usa o mesmo cliente (tudo ou nada junto com ela).
  if (db) return recalcular(envelopeId, db);
  return (prisma as unknown as { $transaction: <T>(fn: (tx: Db) => Promise<T>, o?: unknown) => Promise<T> }).$transaction((tx) => recalcular(envelopeId, tx), ARCHIVE_STATE_TX);
}

async function recalcular(envelopeId: string, db: Db): Promise<string | null> {
  const e = await db.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, select: { id: true, caseId: true, state: true, archiveState: true, archiveError: true, signedArtifactId: true, evidenceArtifactId: true } });
  if (!e || e.state !== "COMPLETED" || !ATUALIZAVEIS.includes(e.archiveState)) return null;
  const esperados = [
    { id: e.signedArtifactId, label: "PDF assinado" },
    { id: e.evidenceArtifactId, label: "pacote Clicksign (ZIP)" },
  ];
  const ids = esperados.map((x) => x.id).filter(Boolean) as string[];
  const arts = ids.length ? await db.contractArtifact.findMany({ where: { id: { in: ids }, visibility: "CLIENT_FOLDER" }, select: { id: true, archiveState: true, lastErrorCode: true } }) : [];
  const tarefas = arts.length ? await db.contractAutomationTask.findMany({ where: { kind: "drive_archive_artifact", businessKey: { in: arts.map((a) => `drive_archive:${a.id}`) } }, select: { businessKey: true, state: true } }) : [];
  const items: ArchiveItem[] = esperados.map((x) => {
    if (!x.id) return { label: x.label, archiveState: "MISSING", taskState: null, lastErrorCode: null };
    const a = arts.find((y) => y.id === x.id);
    if (!a) return { label: x.label, archiveState: "NOT_FOUND", taskState: null, lastErrorCode: null };
    return { label: x.label, archiveState: a.archiveState, lastErrorCode: a.lastErrorCode, taskState: tarefas.find((t) => t.businessKey === `drive_archive:${a.id}`)?.state ?? null };
  });
  const d = deriveArchiveState(items, { driveEnabled: contractDriveArchiveEnabled() });
  if (!d || (d.state === e.archiveState && d.error === e.archiveError)) return d?.state ?? null;
  // Compare-and-set no estado lido: concorrente que já trocou → 0 linhas, sem segunda trilha.
  const u = await db.contractSignatureEnvelope.updateMany({ where: { id: e.id, state: "COMPLETED", archiveState: e.archiveState, archiveError: e.archiveError }, data: { archiveState: d.state, archiveError: d.error } });
  if (u.count !== 1) return null;
  if (d.state !== e.archiveState) {
    await auditUpdate(db as any, "ContractSignatureEnvelope", e.id, { archiveState: e.archiveState }, { archiveState: d.state }, { origin: "JOB", actorEmail: "clicksign-arquivo", correlationId: e.caseId, reason: `SIGNED_ARCHIVE_STATE:${d.state}` });
  }
  return d.state;
}

/** Envelope(s) que usam este artefato (PDF assinado ou ZIP). */
export async function refreshArchiveStateForArtifact(artifactId: string): Promise<void> {
  const envs = await prisma.contractSignatureEnvelope.findMany({ where: { OR: [{ signedArtifactId: artifactId }, { evidenceArtifactId: artifactId }] }, select: { id: true } });
  for (const x of envs) await refreshEnvelopeArchiveState(x.id);
}

/** Agenda: corrige envelopes concluídos cujo rótulo ficou para trás (ex.: o caso anterior a esta correção). */
export async function refreshStaleArchiveStates(limit = 20): Promise<number> {
  const envs = await prisma.contractSignatureEnvelope.findMany({ where: { state: "COMPLETED", archiveState: { in: ["DRIVE_QUEUED", "DRIVE_PENDING"] } }, select: { id: true }, orderBy: { completedAt: "asc" }, take: limit });
  let n = 0;
  for (const x of envs) {
    // Um envelope com problema não impede os outros (cada recálculo é atômico e repetível).
    try {
      if (await refreshEnvelopeArchiveState(x.id)) n++;
    } catch (e) {
      const code = (e as { code?: unknown })?.code;
      console.error(`[arquivo] rótulo não recalculado pela agenda (envelopeId=${x.id}, code=${typeof code === "string" && /^[A-Za-z][A-Za-z0-9_.:-]{1,47}$/.test(code) ? code : (e as Error)?.name ?? "UNKNOWN"})`);
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
// Arquivos PRIVADOS do envelope assinado — conclusão sem Drive (25/10/2026)
// ---------------------------------------------------------------------------

/**
 * Situação dos arquivos no armazenamento privado do Finance, DERIVADA dos
 * registros (sem gravar nada, sem migração): é isto que decide "concluído" na
 * jornada, não o rótulo do Drive.
 *  · NOT_SIGNED — envelope ainda não concluído no Clicksign;
 *  · COLLECTING — assinado; arquivos sendo baixados (NOT_READY/DOWNLOAD_PENDING);
 *  · PENDING    — assinado; falta ou não confere algum dos três (PDF assinado,
 *                 pacote ZIP, log de eventos) ou a coleta falhou;
 *  · COMPLETE   — os três presentes e coerentes com ESTE envelope.
 * Registro "coerente": existe, é do mesmo dossiê/versão, tem o papel/formato
 * esperado, hash registrado e caminho privado do envelope. ZIP ausente,
 * coleta parcial ou registro trocado nunca vira COMPLETE.
 */
export type PrivateFileRef = { id: string; caseId: string | null; versionId: string | null; role: string; format: string; mimeType: string; sha256: string; storagePath: string; ownerId: string };
export type PrivateFilesStatus = { state: "NOT_SIGNED" | "COLLECTING" | "PENDING" | "COMPLETE"; missing: string[]; note: string | null };

const ESPERADOS_PRIVADOS = [
  { key: "signedArtifactId", label: "PDF assinado", role: "SIGNED", format: "PDF", suffix: "-assinado.pdf" },
  { key: "evidenceArtifactId", label: "pacote Clicksign (ZIP)", role: "EVIDENCE", format: "BINARY", suffix: "-evidencias.zip" },
  { key: "eventsLogArtifactId", label: "log de eventos", role: "EVIDENCE", format: "JSON", suffix: "-eventos.json" },
] as const;

export function derivePrivateFiles(
  e: { id: string; ownerId: string; caseId: string; versionId: string; state: string; archiveState: string; archiveError: string | null; signedArtifactId: string | null; evidenceArtifactId: string | null; eventsLogArtifactId: string | null },
  arts: PrivateFileRef[]
): PrivateFilesStatus {
  if (e.state !== "COMPLETED") return { state: "NOT_SIGNED", missing: [], note: null };
  const base = `contract-artifacts/${e.ownerId}/signed/${e.id}`;
  const missing: string[] = [];
  for (const x of ESPERADOS_PRIVADOS) {
    const id = e[x.key];
    const a = id ? arts.find((y) => y.id === id) : undefined;
    const ok = !!a && a.ownerId === e.ownerId && a.caseId === e.caseId && a.versionId === e.versionId && a.role === x.role && a.format === x.format && /^[a-f0-9]{64}$/.test(a.sha256) && a.storagePath === `${base}${x.suffix}`;
    if (!ok) missing.push(!id ? `${x.label} — ainda não guardado` : !a ? `${x.label} — registro não encontrado` : `${x.label} — registro não confere com este envelope`);
  }
  if (missing.length === 0) return { state: "COMPLETE", missing, note: null };
  if (e.archiveState === "NOT_READY" || e.archiveState === "DOWNLOAD_PENDING") return { state: "COLLECTING", missing, note: null };
  return { state: "PENDING", missing, note: e.archiveState === "DOWNLOAD_ERROR" ? e.archiveError : null };
}

/** Leitura (escopada pelo dono) dos registros do envelope e derivação. */
export async function privateFilesStatus(envelopeId: string): Promise<PrivateFilesStatus | null> {
  const e = await prisma.contractSignatureEnvelope.findFirst({ where: { id: envelopeId }, select: { id: true, ownerId: true, caseId: true, versionId: true, state: true, archiveState: true, archiveError: true, signedArtifactId: true, evidenceArtifactId: true, eventsLogArtifactId: true } });
  if (!e) return null;
  const ids = [e.signedArtifactId, e.evidenceArtifactId, e.eventsLogArtifactId].filter(Boolean) as string[];
  const arts = ids.length ? await prisma.contractArtifact.findMany({ where: { id: { in: ids } }, select: { id: true, caseId: true, versionId: true, role: true, format: true, mimeType: true, sha256: true, storagePath: true, ownerId: true } }) : [];
  return derivePrivateFiles(e, arts);
}
