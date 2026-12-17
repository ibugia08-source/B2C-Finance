import { redirect } from "next/navigation";
import { requirePagePermission } from "@/lib/auth/viewer";

/**
 * ENTRADAS → RESPOSTAS DO FORMULÁRIO (25/10/2026). A caixa antiga virou a
 * consulta completa em /contratos/respostas; links salvos continuam valendo.
 */
export const dynamic = "force-dynamic";

export default async function EntradasPage() {
  await requirePagePermission("contratos.visualizar", "/contratos/entradas");
  redirect("/contratos/respostas?situacao=pendentes");
}
