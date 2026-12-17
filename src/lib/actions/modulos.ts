"use server";
import { revalidatePath } from "next/cache";
import { getViewer } from "@/lib/auth/viewer";
import { moduloPorChave } from "@/lib/modulos";
import { definirModuloVisivel } from "@/lib/modulos-server";

/**
 * MÓDULOS — religar/ocultar pela tela (Configurações → Módulos). Só o ADMIN.
 * Grava a linha em FeatureFlag e a trilha em AuditLog (mesma transação).
 * Ocultar nunca apaga dado: só tira o módulo do menu e bloqueia a página.
 */
export async function alternarModuloAction(
  chave: string,
  visivel: boolean
): Promise<{ ok: true } | { ok: false; error: string }> {
  const v = await getViewer();
  if (v.role !== "ADMIN") {
    return { ok: false, error: "Só o administrador pode ligar ou ocultar módulos." };
  }
  const m = moduloPorChave(chave);
  if (!m) return { ok: false, error: "Módulo desconhecido." };
  try {
    await definirModuloVisivel(chave, visivel === true, {
      origin: "UI",
      actorId: v.id,
      actorEmail: v.email,
      reason: `${visivel ? "Religou" : "Ocultou"} o módulo ${m.nome} em Configurações → Módulos`,
    });
  } catch {
    return { ok: false, error: "Não foi possível gravar a alteração. Tente de novo." };
  }
  // O menu mora no layout raiz: revalida tudo.
  revalidatePath("/", "layout");
  return { ok: true };
}
