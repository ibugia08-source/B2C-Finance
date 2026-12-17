"use server";
import { prisma } from "@/lib/prisma";
import { runWithOwner } from "@/lib/auth/owner-scope";
import { revalidateAgency } from "@/lib/revalidate";
import { createCaseFromFormSubmission } from "@/lib/services/contract-generation";
import { isCommercialVariable } from "@/lib/contracts/fields";
import type { TemplateVariable } from "@/lib/docx/template";

/**
 * ÚNICA server action PÚBLICA do sistema (sem getViewer, de propósito):
 * recebe a resposta do formulário /f/{token}.
 *
 * Etapa 1 do módulo de contratos: a resposta vira uma ENTRADA no dossiê do
 * contrato (dados da empresa e do representante + resposta original
 * preservada). O formulário NÃO define preço, prazo, datas nem escopo — se o
 * envio trouxer qualquer campo comercial, é recusado (C19). A equipe completa
 * a ficha comercial e gera o documento pelo wizard interno.
 *
 * Segurança em camadas:
 *  - o token é opaco/inadivinhável e revalidado aqui (ativo + modelo ativo);
 *  - o dono vem do PRÓPRIO link (runWithOwner) — nunca de input do usuário;
 *  - só variáveis CADASTRAIS conhecidas do modelo entram (limite de tamanho);
 *  - reenvio idêntico não duplica a entrada (hash da resposta);
 *  - POSTs em /f/ passam pelo rate limit de IP do middleware;
 *  - quem responde não recebe arquivo algum.
 */
export async function submitPublicContractForm(
  formData: FormData
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const token = String(formData.get("token") ?? "");
    if (!token || token.length > 128) return { ok: false, error: "Link inválido." };

    let raw: unknown;
    try {
      raw = JSON.parse(String(formData.get("values") ?? "{}"));
    } catch {
      return { ok: false, error: "Não foi possível ler as respostas — tente novamente." };
    }
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return { ok: false, error: "Não foi possível ler as respostas — tente novamente." };
    }

    const link = await prisma.contractFormLink.findUnique({ where: { token } });
    if (!link || !link.active) {
      return { ok: false, error: "Este link não está mais disponível. Fale com a equipe B2C." };
    }

    return await runWithOwner(link.ownerId, async () => {
      const template = await prisma.contractTemplate.findUnique({
        where: { id: link.templateId },
      });
      if (!template || template.status !== "ACTIVE") {
        return {
          ok: false as const,
          error: "Este link não está mais disponível. Fale com a equipe B2C.",
        };
      }

      const variables = (template.variables as unknown as TemplateVariable[]) ?? [];
      const byRaw = new Map(variables.map((v) => [v.rawName, v]));
      const answers: Record<string, string> = {};
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        const variable = byRaw.get(k);
        if (!variable || typeof v !== "string") continue; // desconhecida: ignorada
        if (isCommercialVariable(variable)) {
          // Recusa explícita: condição comercial nunca vem do formulário.
          return {
            ok: false as const,
            error: "Este formulário não aceita alteração de preço, prazo, datas ou escopo. Fale com a equipe B2C.",
          };
        }
        answers[k] = v.slice(0, 500);
      }

      const client = link.clientId
        ? await prisma.client.findUnique({
            where: { id: link.clientId },
            select: {
              name: true, legalName: true, document: true, email: true, phone: true,
              address: true, legalRepresentative: true, city: true, state: true, segment: true,
            },
          })
        : null;

      const result = await createCaseFromFormSubmission({
        formLinkId: link.id,
        clientId: link.clientId,
        template,
        answers,
        client,
      });
      if (!result.ok) return result;

      if (!result.duplicate) {
        await prisma.contractFormLink.update({
          where: { id: link.id },
          data: { submissions: { increment: 1 } },
        });
      }
      revalidateAgency({ clientId: link.clientId ?? undefined });
      return { ok: true as const };
    });
  } catch {
    // Nunca vazar detalhes internos para o formulário público.
    return { ok: false, error: "Algo deu errado ao enviar os dados. Tente novamente." };
  }
}
