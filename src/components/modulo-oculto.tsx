import type { ReactElement } from "react";
import Link from "next/link";
import { EyeOff } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { getViewer } from "@/lib/auth/viewer";
import { moduloPorChave } from "@/lib/modulos";
import { moduloVisivel } from "@/lib/modulos-server";

/**
 * Tela exibida no lugar da página de um módulo oculto (lib/modulos.ts).
 * Não é 404 nem redirecionamento: quem chega por link antigo entende o que
 * houve. Só a PÁGINA é bloqueada; a API do módulo continua respondendo.
 */
export async function ModuloOculto({ chave }: { chave: string }) {
  const m = moduloPorChave(chave);
  const viewer = await getViewer();
  const isAdmin = viewer.role === "ADMIN";
  return (
    <div>
      <PageHeader title={m?.nome ?? "Módulo"} description="Módulo oculto" />
      <div className="mx-auto mt-6 max-w-xl rounded-xl border bg-card p-6 text-center">
        <EyeOff className="mx-auto mb-3 h-8 w-8 text-muted-foreground" aria-hidden />
        <h2 className="font-display text-lg font-semibold">Módulo oculto</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          Os dados estão preservados; um administrador pode religar em Configurações.
        </p>
        {isAdmin && (
          <Link
            href="/configuracoes#modulos"
            className="mt-4 inline-flex min-h-[40px] items-center rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            Ir para Configurações → Módulos
          </Link>
        )}
      </div>
    </div>
  );
}

/**
 * Guarda de página: devolve a tela "Módulo oculto" se o módulo estiver
 * oculto, ou null para a página seguir normalmente. Usar DEPOIS de
 * requirePagePermission.
 *
 *   const bloqueio = await guardaDeModulo("upsell");
 *   if (bloqueio) return bloqueio;
 */
export async function guardaDeModulo(chave: string): Promise<ReactElement | null> {
  if (await moduloVisivel(chave)) return null;
  return <ModuloOculto chave={chave} />;
}
