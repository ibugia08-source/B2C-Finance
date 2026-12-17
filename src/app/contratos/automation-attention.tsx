"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  reconcileContractAutomationTask,
  retryContractAutomationTask,
} from "@/lib/actions/contract-automation";
import { AlertTriangle } from "lucide-react";
import Link from "next/link";

export type AttentionItem = {
  id: string;
  kind: string;
  state: string;
  attempt: number;
  maxAttempts: number;
  failureCode: string | null;
  caseTitle: string | null;
  caseId?: string | null;
  updatedAt: string;
};

/** Mensagem humana por código (o código fica visível para suporte). */
function motivo(code: string | null): string {
  if (!code) return "Sem detalhe.";
  if (code === "GOOGLE_TOKEN_REVOKED_OR_EXPIRED" || code === "GOOGLE_NEEDS_RECONNECT") return "O acesso Google expirou. Reconecte a conta e retome a sincronização; as respostas já recebidas continuam salvas.";
  if (code === "AI_BUDGET_EXCEEDED" || code === "AI_CALL_LIMIT") return "O limite de uso de IA deste contrato foi atingido. Repetir sem revisar o limite não resolve; ajustes diretos no documento não usam IA.";
  if (code.startsWith("OPERATION_NOT_IMPLEMENTED")) return "Integração ainda não disponível nesta versão.";
  if (code === "HUMAN_SEND_AUTHORIZATION_REQUIRED") return "Envio exige aprovação humana (etapa futura).";
  if (code === "LEASE_EXPIRED") return "O worker não terminou a tempo e as tentativas acabaram.";
  if (code === "LEASE_EXPIRED_DURING_OPERATION" || code === "PROVIDER_OUTCOME_UNKNOWN") return "Não se sabe se a operação externa aconteceu — confira no provedor.";
  if (code === "CONTEXT_REQUIRES_CHUNKING") return "Fontes grandes demais para uma análise só.";
  return "Saída ou resposta recusada pela validação.";
}

/** Tarefas da automação de contratos que precisam de uma pessoa. */
export function AutomationAttention({ items }: { items: AttentionItem[] }) {
  const [erro, setErro] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [aberta, setAberta] = useState<string | null>(null);
  if (items.length === 0) return null;
  const agir = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setErro(null);
      const r = await fn();
      if (!r.ok) setErro(r.error ?? "Falha.");
    });
  return (
    <Card className="mb-4">
      <CardContent className="p-4 space-y-2">
        <h2 className="text-sm font-semibold flex items-center gap-1.5">
          <AlertTriangle className="h-4 w-4 text-warning-ink" /> Automação: precisa de atenção ({items.length})
        </h2>
        <ul className="divide-y text-sm">
          {items.map((t) => (
            <li key={t.id} className="py-2 flex flex-wrap items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="font-medium">{t.caseTitle ?? "Sem dossiê"}</span>
                <span className="text-xs text-muted-foreground block">
                  {t.kind} · tentativa {t.attempt}/{t.maxAttempts} · {motivo(t.failureCode)}{" "}
                  <code className="text-[11px]">{t.failureCode}</code>
                </span>
              </span>
              <span className="flex gap-2">
                {t.state === "NEEDS_RECONCILIATION" ? (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => setAberta(aberta === t.id ? null : t.id)}>
                    Conciliar
                  </Button>
                ) : t.failureCode === "GOOGLE_TOKEN_REVOKED_OR_EXPIRED" || t.failureCode === "GOOGLE_NEEDS_RECONNECT" ? (
                  <Button size="sm" variant="outline" asChild><Link href="/configuracoes/integracoes/google">Reconectar Google</Link></Button>
                ) : t.failureCode === "AI_BUDGET_EXCEEDED" || t.failureCode === "AI_CALL_LIMIT" ? (
                  t.caseId ? <Button size="sm" variant="outline" asChild><Link href={`/contratos/dossies/${t.caseId}?etapa=revisao`}>Abrir contrato</Link></Button> : null
                ) : (
                  <Button size="sm" variant="outline" disabled={pending} onClick={() => agir(() => retryContractAutomationTask(t.id))}>
                    Tentar de novo
                  </Button>
                )}
              </span>
              {aberta === t.id && (
                <Conciliacao
                  pending={pending}
                  onSubmit={(d) => agir(async () => {
                    const r = await reconcileContractAutomationTask(t.id, d);
                    if (r.ok) setAberta(null);
                    return r;
                  })}
                />
              )}
            </li>
          ))}
        </ul>
        {erro && <p className="text-sm text-destructive">{erro}</p>}
      </CardContent>
    </Card>
  );
}

/**
 * Conciliação: a pessoa conferiu no provedor e registra o que viu. Sem
 * referência e justificativa o servidor recusa. "Aconteceu" não vale para
 * envio/assinatura nem para Drive/Forms (o Finance confere sozinho).
 */
function Conciliacao({
  pending,
  onSubmit,
}: {
  pending: boolean;
  onSubmit: (d: { outcome: "HAPPENED" | "DID_NOT_HAPPEN"; reference: string; note: string }) => void;
}) {
  const [outcome, setOutcome] = useState<"HAPPENED" | "DID_NOT_HAPPEN">("DID_NOT_HAPPEN");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  return (
    <form
      className="basis-full mt-2 space-y-2 rounded-md border p-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ outcome, reference, note });
      }}
    >
      <fieldset className="flex flex-wrap gap-4 text-sm">
        <legend className="text-xs text-muted-foreground mb-1">O que você conferiu no provedor?</legend>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="outcome" checked={outcome === "DID_NOT_HAPPEN"} onChange={() => setOutcome("DID_NOT_HAPPEN")} />
          Não aconteceu (verificar e retomar)
        </label>
        <label className="flex items-center gap-1.5">
          <input type="radio" name="outcome" checked={outcome === "HAPPENED"} onChange={() => setOutcome("HAPPENED")} />
          Aconteceu
        </label>
      </fieldset>
      <Input
        required
        minLength={3}
        maxLength={300}
        placeholder="Referência conferida (id, link ou protocolo)"
        value={reference}
        onChange={(e) => setReference(e.target.value)}
      />
      <Textarea
        required
        minLength={10}
        maxLength={1000}
        placeholder="Justificativa da decisão"
        value={note}
        onChange={(e) => setNote(e.target.value)}
      />
      <Button size="sm" type="submit" disabled={pending}>Registrar conciliação</Button>
    </form>
  );
}
