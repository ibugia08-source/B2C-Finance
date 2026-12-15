"use client";
import { useState } from "react";
import { Check, Copy, FileDown, FileText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";

/**
 * Cartão de LISTA NO FORMATO DO ISRAEL (plano §6.3): título, conteúdo, e os
 * três gestos que ele usa — "Copiar lista" (texto pronto para o WhatsApp),
 * CSV e PDF (reaproveitam /relatorios/[tipo]/export e /pdf).
 */
export function ListaCopiavel({
  titulo,
  descricao,
  texto,
  csvHref,
  pdfHref,
  children,
}: {
  titulo: string;
  descricao?: string;
  /** Texto exato que vai para a área de transferência. */
  texto: string;
  csvHref?: string;
  pdfHref?: string;
  children: React.ReactNode;
}) {
  const [copiado, setCopiado] = useState(false);
  const [erro, setErro] = useState(false);

  async function copiar() {
    setErro(false);
    try {
      await navigator.clipboard.writeText(texto);
    } catch {
      // Navegador sem permissão de área de transferência: cópia à moda antiga.
      const ta = document.createElement("textarea");
      ta.value = texto;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      document.body.removeChild(ta);
      if (!ok) {
        setErro(true);
        return;
      }
    }
    setCopiado(true);
    setTimeout(() => setCopiado(false), 2000);
  }

  return (
    <Card className="h-full">
      <CardContent className="flex h-full flex-col gap-3 p-4">
        <div>
          <h3 className="font-semibold">{titulo}</h3>
          {descricao ? <p className="text-caption text-muted-foreground">{descricao}</p> : null}
        </div>
        <div className="min-w-0 flex-1">{children}</div>
        <div className="flex flex-wrap items-center gap-2 border-t pt-3 print:hidden">
          <Button type="button" size="sm" onClick={copiar}>
            {copiado ? <Check className="mr-1 h-4 w-4" /> : <Copy className="mr-1 h-4 w-4" />}
            {copiado ? "Copiado!" : "Copiar lista"}
          </Button>
          {csvHref ? (
            <Button asChild type="button" size="sm" variant="outline">
              <a href={csvHref}>
                <FileDown className="mr-1 h-4 w-4" /> CSV
              </a>
            </Button>
          ) : null}
          {pdfHref ? (
            <Button asChild type="button" size="sm" variant="outline">
              <a href={pdfHref} target="_blank" rel="noopener">
                <FileText className="mr-1 h-4 w-4" /> PDF
              </a>
            </Button>
          ) : null}
          {erro ? (
            <span className="text-caption text-destructive">
              Não foi possível copiar — selecione o texto e copie manualmente.
            </span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
