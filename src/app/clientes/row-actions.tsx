"use client";
import { showUndoToast } from "@/components/undo-toast";
import { confirmAction } from "@/components/ui/confirm-dialog";
import { Button } from "@/components/ui/button";
import { ClientDialog } from "./client-dialog";
import { ClientLossDialog } from "./loss-dialog";
import { MoreVertical, DollarSign, Eye, Pencil, Archive, UserX } from "lucide-react";
import { archiveClients } from "@/lib/actions/clients";
import { useTransition, useState } from "react";
import Link from "next/link";

export function ClientActions({
  client,
}: {
  client: any;
}) {
  const [pending, start] = useTransition();
  const [menuOpen, setMenuOpen] = useState(false);

  return (
    <div className="flex gap-2 justify-end items-center">
      {/* Registrar Pagamento - Primary Action */}
      <Button
        variant="default"
        size="sm"
        asChild
        className="text-xs"
      >
        <Link href={`/cobrancas?cliente=${encodeURIComponent(client.id)}`}>
          <DollarSign className="h-4 w-4 mr-1" />
          Pagamento
        </Link>
      </Button>

      {/* Ver Detalhes - Primary Action */}
      <Button
        variant="outline"
        size="sm"
        asChild
        className="text-xs"
      >
        <Link href={`/clientes/${client.id}`}>
          <Eye className="h-4 w-4 mr-1" />
          Detalhes
        </Link>
      </Button>

      {/* More Actions Dropdown */}
      <div className="relative">
        <Button
          variant="ghost"
          size="icon"
          aria-label="Mais ações do cliente"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen(!menuOpen)}
          className="h-8 w-8"
        >
          <MoreVertical className="h-4 w-4" />
        </Button>

        {menuOpen && (
          <>
            <div
              aria-hidden
              className="fixed inset-0 z-30"
              onClick={() => setMenuOpen(false)}
            />
            <div
              className="absolute right-0 top-8 z-40 w-48 rounded-md border bg-card shadow-lg"
              role="menu"
              onKeyDown={(e) => {
                if (e.key === "Escape") setMenuOpen(false);
              }}
            >
              {/* Edit */}
              <ClientDialog
                initial={client}
                trigger={
                  <button
                    onClick={() => setMenuOpen(false)}
                    className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-muted rounded-t-md"
                  >
                    <Pencil className="h-4 w-4" />
                    Editar
                  </button>
                }
              />

              {/* Mark as churned */}
              {client.status !== "CHURNED" && (
                <ClientLossDialog
                  clientId={client.id}
                  clientName={client.name}
                  trigger={
                    <button
                      onClick={() => setMenuOpen(false)}
                      className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-muted text-amber-600"
                    >
                      <UserX className="h-4 w-4" />
                      Marcar como perdido
                    </button>
                  }
                />
              )}

              {/* Arquivar / Desarquivar — substitui a exclusão (plano 4.6):
                  nada é apagado; cobranças e pagamentos seguem no histórico. */}
              <button
                onClick={async () => {
                  setMenuOpen(false);
                  const arquivado = !!client.archivedAt;
                  if (
                    !(await confirmAction({
                      title: arquivado
                        ? `Desarquivar o cliente "${client.name}"?`
                        : `Arquivar o cliente "${client.name}"?`,
                      description: arquivado
                        ? undefined
                        : "Não apaga nada: cobranças, pagamentos e histórico continuam guardados. Dá para desarquivar depois.",
                      confirmLabel: arquivado ? "Desarquivar" : "Arquivar",
                    }))
                  )
                    return;
                  start(async () => {
                    const res = await archiveClients([client.id], !arquivado);
                    showUndoToast({
                      message: res.ok
                        ? `${client.name}: ${arquivado ? "desarquivado" : "arquivado"}.`
                        : String(res.error),
                    });
                  });
                }}
                disabled={pending}
                className="w-full flex items-center gap-2 px-3 py-2 text-sm text-left hover:bg-muted rounded-b-md"
              >
                <Archive className="h-4 w-4" />
                {client.archivedAt ? "Desarquivar" : "Arquivar"}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
