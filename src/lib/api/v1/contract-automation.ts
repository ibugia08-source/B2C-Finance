import { z } from "zod";
import { LEASE_SECONDS, PROTOCOL_VERSION } from "@/lib/contract-automation/catalog";
import type { ApiAuth } from "@/lib/api/auth";
import type { Actor } from "@/lib/contract-automation/engine";

/**
 * Schemas da API da automação de contratos (Etapa 2) — os MESMOS que a
 * OpenAPI documenta. Todos `.strict()`: nenhum campo além do protocolo é
 * aceito (nada de URL, ferramenta, SQL, ownerId ou identidade humana).
 */

export const protocolo = z.literal(PROTOCOL_VERSION, {
  error: () => ({ message: `protocolVersion deve ser "${PROTOCOL_VERSION}".` }),
});
const executionId = z.string().trim().min(1).max(100).regex(/^[A-Za-z0-9._:-]+$/, "executionId inválido.");
export const leaseToken = z.string().min(16).max(200).regex(/^[A-Za-z0-9_-]+$/, "leaseToken inválido.");

export const TaskParams = z.object({ id: z.string().trim().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/, "Id inválido.") });

export const TickBody = z.object({ protocolVersion: protocolo, executionId }).strict();

export const ClaimBody = z
  .object({
    protocolVersion: protocolo,
    channel: z.enum(["AI", "OPERATION"]),
    executionId,
    leaseSeconds: z.number().int().min(LEASE_SECONDS.min).max(LEASE_SECONDS.max),
  })
  .strict();

export const LeaseBody = z.object({ protocolVersion: protocolo, leaseToken }).strict();

/** Saída do modelo: até 200 mil caracteres serializados (o resto é validado no domínio). */
const saida = z
  .record(z.string(), z.unknown())
  .nullable()
  .refine((v) => v === null || JSON.stringify(v).length <= 200_000, "output acima do limite.");

export const AiResultBody = z
  .object({
    leaseToken,
    contextHash: z.string().regex(/^[a-f0-9]{64}$/, "contextHash inválido."),
    responseId: z.string().max(200).nullable(),
    providerStatus: z.enum(["completed", "failed", "incomplete", "refused"]),
    output: saida,
    usage: z.record(z.string(), z.unknown()).nullable(),
    failureCode: z.string().max(80).regex(/^[A-Za-z0-9_:-]+$/).nullable(),
    // O workflow não envia, mas o protocolo admite.
    protocolVersion: protocolo.optional(),
  })
  .strict();

/**
 * Alerta interno de falha do n8n (Etapa 9A). Só CÓDIGOS: nenhum texto livre,
 * mensagem de erro, payload, documento, CPF ou token cabe neste schema.
 */
export const AlertBody = z
  .object({
    protocolVersion: protocolo,
    executionId,
    workflow: z.enum(["agenda", "agentes", "operacoes"]),
    node: z.string().trim().min(1).max(80).regex(/^[A-Za-zÀ-ÿ0-9 ._—-]+$/, "Nome de nó inválido."),
    errorCode: z.string().trim().min(1).max(80).regex(/^[A-Z0-9_:.-]+$/, "errorCode deve ser um código."),
    httpStatus: z.number().int().min(100).max(599).nullable(),
    environment: z.enum(["homologacao", "producao"]),
  })
  .strict();

/** Ator da trilha: a conta de serviço (sem pessoa). */
export function atorDaConta(auth: ApiAuth): Actor {
  return { label: `sistema:api:${auth.name}`.slice(0, 120), origin: "API", actorId: null };
}
