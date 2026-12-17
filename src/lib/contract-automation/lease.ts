import { createHash, createHmac, timingSafeEqual } from "crypto";
import { ApiError } from "@/lib/api/auth";

/**
 * TOKEN DE LEASE (Etapa 2; segredo próprio na Etapa 3).
 *
 * Opaco para o worker e derivado da RESERVA: HMAC(segredo, claimId:taskId).
 * Cada claim novo gera outro token, então quem reservou antes (lease vencido
 * e tarefa reassumida) fica com um token que não confere mais — é o fencing.
 * O banco guarda só o sha256 do token. Derivar (em vez de sortear) permite
 * devolver a MESMA reserva quando o claim é repetido com a mesma chave.
 *
 * SEGREDO — `CONTRACT_AUTOMATION_LEASE_SECRET` (≥ 32 caracteres):
 *  · produção (NODE_ENV=production): OBRIGATÓRIO. Ausente ou curto → o claim
 *    responde 503 `automation_not_configured` antes de gravar qualquer coisa.
 *    Não há queda para SESSION_SECRET: girar a sessão não pode mexer na
 *    fila, e vice-versa;
 *  · fora de produção (dev/testes): ausente → usa SESSION_SECRET, para o
 *    ambiente local funcionar sem configuração extra.
 *
 * ROTAÇÃO — sem derrubar reservas em andamento:
 *  1. CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS = segredo atual;
 *     CONTRACT_AUTOMATION_LEASE_SECRET = segredo novo; publicar.
 *  2. Reservas já feitas continuam valendo: a conferência compara o hash
 *     gravado, não o segredo. Só a REPETIÇÃO de um claim antigo re-deriva
 *     o token — tenta o segredo novo e, depois, o anterior.
 *  3. Passado o maior lease (15 min) com folga, remover o _PREVIOUS.
 */

const MIN = 32;

function segredos(): { atual: string; anterior: string | null } {
  const dedicado = process.env.CONTRACT_AUTOMATION_LEASE_SECRET;
  const prev = process.env.CONTRACT_AUTOMATION_LEASE_SECRET_PREVIOUS;
  const anterior = prev && prev.length >= MIN ? prev : null;
  if (dedicado && dedicado.length >= MIN) return { atual: dedicado, anterior };
  if (process.env.NODE_ENV !== "production") {
    const sessao = process.env.SESSION_SECRET;
    if (sessao && sessao.length >= MIN) return { atual: sessao, anterior };
  }
  throw new ApiError(
    503,
    "automation_not_configured",
    "Automação de contratos sem segredo de reserva configurado (CONTRACT_AUTOMATION_LEASE_SECRET)."
  );
}

/** De onde vem o segredo em uso — para a tela de saúde, sem revelar valor. */
export function leaseSecretSource(): "dedicated" | "session_fallback" | "missing" {
  if ((process.env.CONTRACT_AUTOMATION_LEASE_SECRET?.length ?? 0) >= MIN) return "dedicated";
  if (process.env.NODE_ENV !== "production" && (process.env.SESSION_SECRET?.length ?? 0) >= MIN) return "session_fallback";
  return "missing";
}

function derivar(secret: string, claimId: string, taskId: string) {
  return `lt_${createHmac("sha256", secret).update(`${claimId}:${taskId}`).digest("base64url")}`;
}

export function leaseTokenFor(claimId: string, taskId: string): string {
  return derivar(segredos().atual, claimId, taskId);
}

/**
 * Token de uma reserva JÁ gravada (repetição do claim): precisa conferir com
 * o hash do banco. Tenta o segredo atual e, durante a rotação, o anterior.
 * Sem correspondência → null (nunca devolve um token que não vale).
 */
export function leaseTokenForStored(claimId: string, taskId: string, storedHash: string | null): string | null {
  const { atual, anterior } = segredos();
  for (const s of anterior ? [atual, anterior] : [atual]) {
    const t = derivar(s, claimId, taskId);
    if (leaseTokenMatches(t, storedHash)) return t;
  }
  return null;
}

export function hashLeaseToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function leaseTokenMatches(token: string, storedHash: string | null): boolean {
  if (!storedHash) return false;
  const a = Buffer.from(hashLeaseToken(token), "hex");
  const b = Buffer.from(storedHash, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
