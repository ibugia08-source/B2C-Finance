"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { ignoreEntryAction, linkEntryToClientAction, startContractFromEntryAction } from "@/lib/actions/contract-integrations";

/**
 * Ações sobre UMA resposta: gerar/continuar o contrato (idempotente no
 * servidor), vincular a um cliente existente (escolha explícita; CNPJ
 * divergente pede confirmação) e ignorar. Novo contrato intencional para o
 * mesmo cliente é uma ação SEPARADA (fluxo manual), nunca uma reimportação.
 */
export function ResponseActions({
  submissionId, state, isLatest, linkedCase, linkedClient, candidates, clients, canEdit,
}: {
  submissionId: string;
  state: string;
  isLatest: boolean;
  linkedCase: { id: string; title: string } | null;
  linkedClient: { id: string; name: string } | null;
  candidates: { clientId: string; name: string; reason: string }[];
  clients: { id: string; name: string }[];
  canEdit: boolean;
}) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [msg, setMsg] = useState<string | null>(null);
  const [cliente, setCliente] = useState(candidates[0]?.clientId ?? "");
  const [confirmar, setConfirmar] = useState(false);
  const gerar = () =>
    start(async () => {
      setMsg(null);
      const r = await startContractFromEntryAction(submissionId);
      if (r.ok) router.push(`/contratos/dossies/${String(r.caseId)}?etapa=dados`);
      else setMsg(r.error);
    });
  const run = (fn: () => Promise<{ ok: boolean; error?: string; needsConfirmation?: unknown }>) =>
    start(async () => {
      setMsg(null);
      const r = await fn();
      if (!r.ok) {
        setMsg(r.error ?? "Falha.");
        if (r.needsConfirmation) setConfirmar(true);
      } else router.refresh();
    });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {linkedCase ? (
          <Button asChild>
            <Link href={`/contratos/dossies/${linkedCase.id}`}>Continuar contrato vinculado</Link>
          </Button>
        ) : (
          canEdit && isLatest && state === "PENDING_REVIEW" && (
            <Button onClick={gerar} disabled={pending}>{pending ? "Abrindo…" : "Gerar contrato com estes dados"}</Button>
          )
        )}
        {canEdit && !linkedCase && state === "PENDING_REVIEW" && (
          <Button variant="ghost" size="sm" disabled={pending} onClick={() => run(() => ignoreEntryAction(submissionId))}>Ignorar resposta</Button>
        )}
        {linkedCase && linkedClient && (
          <Link className="text-sm underline" href={`/contratos/novo?cliente=${linkedClient.id}`}>Novo contrato separado para {linkedClient.name}</Link>
        )}
      </div>
      {linkedCase && <p className="text-xs text-muted-foreground">Contrato desta resposta: {linkedCase.title}. Repetir a importação ou clicar de novo não cria outro.</p>}

      <div className="text-sm">
        {linkedClient ? (
          <p>Cliente vinculado: <Link className="font-medium underline" href={`/clientes/${linkedClient.id}`}>{linkedClient.name}</Link></p>
        ) : (
          <>
            <p className="text-xs text-muted-foreground">
              {candidates.length > 0
                ? `Sugestões (confira antes de vincular): ${candidates.map((c) => `${c.name} (${c.reason === "MESMO_DOCUMENTO" ? "mesmo CNPJ/CPF" : "nome parecido"})`).join("; ")}`
                : "Nenhum cliente cadastrado parecido. O contrato pode seguir sem vínculo; a resposta não cria nem altera cadastro."}
            </p>
            {canEdit && state !== "SUPERSEDED" && state !== "IGNORED" && clients.length > 0 && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <select aria-label="Cliente existente" className="h-9 max-w-xs rounded-md border border-input bg-background px-2 text-sm" value={cliente} onChange={(e) => { setCliente(e.target.value); setConfirmar(false); }}>
                  <option value="">Vincular a cliente existente…</option>
                  {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
                <Button size="sm" variant="outline" disabled={pending || !cliente} onClick={() => run(() => linkEntryToClientAction(submissionId, cliente, confirmar))}>
                  {confirmar ? "Confirmar vínculo mesmo assim" : "Vincular"}
                </Button>
              </div>
            )}
          </>
        )}
      </div>
      {msg && <p role="alert" className="text-sm text-destructive">{msg}</p>}
      {!canEdit && <p className="text-xs text-muted-foreground">Somente leitura.</p>}
    </div>
  );
}
