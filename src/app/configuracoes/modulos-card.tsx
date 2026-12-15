"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { alternarModuloAction } from "@/lib/actions/modulos";

export type ModuloLinha = {
  chave: string;
  nome: string;
  descricao: string;
  rotas: string[];
  visivel: boolean;
  ocultoPorPadrao: boolean;
};

/**
 * MÓDULOS (Fase 2 da reestruturação). Só o ADMIN vê. Cada módulo pode ser
 * religado ou ocultado; ocultar tira do menu e bloqueia a página, mas os
 * dados, a API (/api/v1), os bots, o n8n e os crons continuam funcionando.
 */
export function ModulosCard({ modulos }: { modulos: ModuloLinha[] }) {
  const [pending, start] = useTransition();
  const [erro, setErro] = useState<string | null>(null);
  const [emCurso, setEmCurso] = useState<string | null>(null);
  const router = useRouter();

  function alternar(m: ModuloLinha) {
    setErro(null);
    setEmCurso(m.chave);
    start(async () => {
      const r = await alternarModuloAction(m.chave, !m.visivel);
      setEmCurso(null);
      if (!r.ok) setErro(r.error);
      else router.refresh();
    });
  }

  return (
    <section id="modulos" className="mt-8" aria-labelledby="modulos-titulo">
      <div className="mb-3">
        <h2 id="modulos-titulo" className="font-display text-lg font-semibold tracking-[-0.01em]">
          Módulos
        </h2>
        <p className="text-sm text-muted-foreground">
          Ocultar um módulo tira do menu e bloqueia a página. Os dados ficam preservados e a
          API, os bots, o n8n e as rotinas automáticas continuam funcionando. Toda mudança
          fica registrada na trilha de auditoria.
        </p>
      </div>
      {erro && (
        <p role="alert" className="mb-2 text-sm text-destructive">
          {erro}
        </p>
      )}
      <ul className="divide-y rounded-xl border bg-card">
        {modulos.map((m) => (
          <li key={m.chave} className="flex flex-wrap items-center justify-between gap-3 p-3">
            <div className="min-w-0 flex-1">
              {/* <div>, não <p>: o Badge renderiza <div>, e <div> dentro de <p>
                  é HTML inválido — o navegador fecha o <p> antes e a hidratação
                  do React quebra (erros #418/#422 em /configuracoes). */}
              <div className="flex flex-wrap items-center gap-2 text-sm font-medium">
                {m.nome}
                <Badge variant={m.visivel ? "default" : "outline"}>
                  {m.visivel ? "Visível" : "Oculto"}
                </Badge>
                {m.rotas.length > 0 && (
                  <span className="text-caption text-muted-foreground">{m.rotas.join(", ")}</span>
                )}
              </div>
              <p className="text-caption text-muted-foreground">
                {m.descricao}
                {m.ocultoPorPadrao ? " Oculto por padrão." : ""}
              </p>
            </div>
            <Button
              size="sm"
              variant={m.visivel ? "outline" : "default"}
              disabled={pending}
              onClick={() => alternar(m)}
            >
              {emCurso === m.chave ? "Gravando…" : m.visivel ? "Ocultar" : "Religar"}
            </Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
