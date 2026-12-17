"use client";
import { useRef, useState } from "react";
import { useDocumentEditing } from "./document-edit-context";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { approveVersionAction } from "@/lib/actions/contract-review";

/**
 * "APROVAR CONTRATO" (fluxo "modelo aprovado", 26/10/2026). Um botão: ato humano preso à versão e ao PDF que
 * estão na tela (o servidor revalida tudo sob trava, com hash e idempotência). Sem justificativa, sem
 * decisões por cláusula. Mostra só pendências TÉCNICAS reais (versão, PDF, variável sem valor, arquivo,
 * dado substituído de outro cliente). Aprovou → vai para "Envio e assinatura".
 */
export type ApproveView = {
  caseId: string;
  versionId: string;
  versionNumber: number;
  isCurrent: boolean;
  canApprove: boolean;
  eligible: boolean;
  pdfSha256: string | null;
  fingerprint: string | null;
  approvedBy: string | null;
  reasons: { code: string; title: string; details: string[] }[];
  signatureHref: string;
};

const FALHA = "Não foi possível confirmar a aprovação (conexão). Atualize a página e confira antes de aprovar de novo.";

export function ApproveContract(p: ApproveView) {
  const router = useRouter();
  const { editing } = useDocumentEditing();
  const [pending, setPending] = useState(false);
  const inFlight = useRef(false);
  const [erro, setErro] = useState<{ text: string; reasons?: { title: string; details: string[] }[] } | null>(null);
  const [aprovado, setAprovado] = useState(false);

  if (p.approvedBy) {
    return (
      <section aria-labelledby="aprovar-t" className="space-y-2 rounded-md border border-success p-3" data-testid="aprovar-contrato">
        <h2 id="aprovar-t" className="text-base font-semibold">Contrato aprovado — v{p.versionNumber}</h2>
        <p className="text-sm">Aprovado por {p.approvedBy}. Qualquer alteração depois disso cria nova versão e a aprovação deixa de valer.</p>
        {editing ? <p className="text-sm">Salve ou cancele o ajuste do documento antes de continuar.</p> : <Button asChild><a href={p.signatureHref}>Ir para envio e assinatura</a></Button>}
      </section>
    );
  }
  const bloqueado = editing || !p.isCurrent || !p.canApprove || !p.eligible || !p.pdfSha256 || !p.fingerprint;
  const aprovar = async () => {
    if (bloqueado || inFlight.current || aprovado) return;
    inFlight.current = true; setPending(true); setErro(null);
    try {
      const r = await approveVersionAction(p.caseId, { versionId: p.versionId, expectedPdfSha256: p.pdfSha256 ?? "", expectedFingerprint: p.fingerprint ?? "", partialCoverageAck: [] });
      if (r.ok) { setAprovado(true); router.push(p.signatureHref); }
      else { setErro({ text: String(r.error), reasons: (r as any).reasons }); router.refresh(); }
    } catch { setErro({ text: FALHA }); }
    finally { inFlight.current = false; setPending(false); }
  };
  return (
    <section aria-labelledby="aprovar-t" className="space-y-2 rounded-md border p-3" data-testid="aprovar-contrato">
      <h2 id="aprovar-t" className="text-base font-semibold">Confirmar revisão — v{p.versionNumber}</h2>
      <p className="text-xs text-muted-foreground">Confirme a leitura desta versão para seguir aos signatários. O contrato só será enviado na etapa seguinte.</p>
      {!p.isCurrent && <p className="text-sm text-warning-ink">Versão anterior: só a versão atual pode ser aprovada.</p>}
      {p.isCurrent && !p.canApprove && <p className="text-sm text-muted-foreground">Você não tem a permissão para aprovar contratos.</p>}
      {p.isCurrent && p.reasons.length > 0 && (
        <ul className="space-y-1 text-sm text-warning-ink" data-testid="pendencias-tecnicas">
          {p.reasons.map((r) => (
            <li key={r.code}>
              {r.title}
              {r.details.length > 0 && <span className="block text-xs">{r.details.slice(0, 5).join(" · ")}</span>}
            </li>
          ))}
        </ul>
      )}
      {erro && (
        <div role="alert" className="text-sm text-destructive">
          <p>{erro.text}</p>
          {erro.reasons?.map((r, i) => <p key={i} className="text-xs">{r.title}{r.details.length ? `: ${r.details.slice(0, 3).join(" · ")}` : ""}</p>)}
        </div>
      )}
      {editing && <p role="status" className="text-sm text-muted-foreground">Salve ou cancele o ajuste do documento antes de aprovar.</p>}
      <Button onClick={() => void aprovar()} disabled={bloqueado || pending || aprovado}>{pending ? "Confirmando…" : aprovado ? "Aprovado — abrindo a assinatura…" : "Contrato revisado e aprovado"}</Button>
    </section>
  );
}
