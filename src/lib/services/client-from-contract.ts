import { prisma } from "@/lib/prisma";
import { auditUpdate } from "@/lib/audit";
import { type DomainContext, domainActor, inDomain } from "@/lib/engines/domain";
import type { Db } from "@/lib/contract-automation/engine";
import { CLIENT_FIELDS, CLIENT_FIELD_LABEL, type ClientField } from "@/lib/contracts/preparation";

/**
 * ATUALIZAR O CADASTRO A PARTIR DA FICHA DO CONTRATO (04/11/2026) — ação SEPARADA e explícita.
 *  · nunca acontece ao gerar, selecionar ou salvar rascunho: a pessoa vê o antes/depois e confirma;
 *  · só os campos de identificação/contato da empresa e o representante legal (lista fechada); nada comercial,
 *    status, financeiro, resposta do Forms, versões ou documentos;
 *  · concorrência: cada mudança diz o valor que a tela viu (`from`). Se o cadastro mudou depois (outra pessoa,
 *    outra aba), NADA é gravado e a resposta traz os valores atuais — edição alheia não se perde;
 *  · dono: cliente de outro dono não é encontrado; documento novo não pode ser de outro cliente deste dono;
 *  · documento: a MESMA trava por documento da criação pelo Forms/ficha (`intake-client:<dono>:<dígitos>`), pega
 *    ANTES da linha do cliente (ordem única: documento → cliente; ninguém pega o cliente e depois o documento).
 *    Duas atualizações, ou criação × atualização, do mesmo documento e dono têm um vencedor só;
 *  · transação com o cliente travado; auditoria do antes/depois.
 */

export type ClientChange = { field: ClientField; from: string; to: string };
export type ClientUpdateResult =
  | { ok: true; clientId: string; changed: ClientField[] }
  | { ok: false; code: "INVALIDO" | "NAO_ENCONTRADO" | "CONFLITO" | "DOCUMENTO_DE_OUTRO" | "SEM_MUDANCA"; error: string; current?: Partial<Record<ClientField, string>> };

const digitos = (s: string) => s.replace(/\D+/g, "");
function normalizar(f: ClientField, v: string | null | undefined): string {
  const s = (v ?? "").trim();
  if (f === "document") return digitos(s);
  if (f === "state") return s.toUpperCase();
  if (f === "email") return s.toLowerCase();
  return s.replace(/\s+/g, " ");
}
const LIMITE: Record<ClientField, number> = { name: 200, legalName: 200, document: 14, email: 200, phone: 40, address: 400, city: 120, state: 2, legalRepresentative: 200 };

export async function updateClientFromContract(ctx: DomainContext, input: { clientId: string; changes: ClientChange[]; caseId?: string | null }): Promise<ClientUpdateResult> {
  return inDomain(ctx, async () => {
    const changes = Array.isArray(input.changes) ? input.changes : [];
    if (!changes.length) return { ok: false, code: "SEM_MUDANCA", error: "Nenhuma mudança escolhida." };
    if (changes.length > CLIENT_FIELDS.length || new Set(changes.map((c) => c.field)).size !== changes.length) return { ok: false, code: "INVALIDO", error: "Mudanças inválidas." };
    for (const c of changes) {
      if (!CLIENT_FIELDS.includes(c.field)) return { ok: false, code: "INVALIDO", error: "Campo não pode ser alterado por aqui." };
      const to = normalizar(c.field, c.to);
      if (!to || to.length > LIMITE[c.field]) return { ok: false, code: "INVALIDO", error: `${CLIENT_FIELD_LABEL[c.field]}: valor inválido.` };
      if (c.field === "document" && to.length !== 11 && to.length !== 14) return { ok: false, code: "INVALIDO", error: "CNPJ/CPF com quantidade de dígitos inválida." };
      if (c.field === "state" && !/^[A-Z]{2}$/.test(to)) return { ok: false, code: "INVALIDO", error: "UF inválida." };
      if (c.field === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { ok: false, code: "INVALIDO", error: "E-mail de contato inválido." };
    }
    const c0 = await prisma.client.findFirst({ where: { id: String(input.clientId) }, select: { id: true } });
    if (!c0) return { ok: false, code: "NAO_ENCONTRADO", error: "Cliente não encontrado." };
    return prisma.$transaction(async (txRaw): Promise<ClientUpdateResult> => {
      const tx = txRaw as unknown as Db;
      const docNovo = changes.find((c) => c.field === "document");
      if (docNovo) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`intake-client:${ctx.ownerId}:${normalizar("document", docNovo.to)}`}))::text AS "ok"`;
      await tx.$queryRaw`SELECT "id" FROM "Client" WHERE "id" = ${c0.id} AND "ownerId" = ${ctx.ownerId} FOR UPDATE`;
      const atual = await tx.client.findFirst({ where: { id: c0.id }, select: { id: true, name: true, legalName: true, document: true, email: true, phone: true, address: true, city: true, state: true, legalRepresentative: true } });
      if (!atual) return { ok: false, code: "NAO_ENCONTRADO", error: "Cliente não encontrado." };
      const valorAtual = (f: ClientField) => (atual as Record<ClientField, string | null>)[f];
      const mudou = changes.filter((c) => normalizar(c.field, valorAtual(c.field)) !== normalizar(c.field, c.from));
      if (mudou.length) {
        return {
          ok: false, code: "CONFLITO", error: "O cadastro foi alterado depois que esta tela abriu. Nada foi gravado: confira os valores atuais.",
          current: Object.fromEntries(mudou.map((c) => [c.field, (valorAtual(c.field) ?? "").trim()])),
        };
      }
      if (docNovo) {
        const d = normalizar("document", docNovo.to);
        // Igualdade dos DÍGITOS no banco (cadastro antigo pode estar com máscara), só deste dono.
        const outros = await tx.$queryRaw<{ id: string; name: string }[]>`SELECT "id", "name" FROM "Client" WHERE "ownerId" = ${ctx.ownerId} AND "id" <> ${atual.id} AND regexp_replace(COALESCE("document", ''), '[^0-9]', '', 'g') = ${d} LIMIT 1`;
        const de = outros[0];
        if (de) return { ok: false, code: "DOCUMENTO_DE_OUTRO", error: `Esse CNPJ/CPF já pertence a "${de.name}". Nada foi gravado.` };
      }
      const data = Object.fromEntries(changes.map((c) => [c.field, normalizar(c.field, c.to)])) as Partial<Record<ClientField, string>>;
      const r = await tx.client.updateMany({ where: { id: atual.id }, data });
      if (r.count !== 1) throw new Error("CLIENT_UPDATE_RACE");
      const actor = domainActor(ctx);
      await auditUpdate(
        tx as any, "Client", atual.id,
        Object.fromEntries(changes.map((c) => [c.field, valorAtual(c.field)])), data,
        { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "CLIENT_UPDATED_FROM_CONTRACT_PREPARATION", correlationId: input.caseId ?? undefined },
      );
      return { ok: true, clientId: atual.id, changed: changes.map((c) => c.field) };
    }, { timeout: 15_000, maxWait: 10_000 });
  });
}
