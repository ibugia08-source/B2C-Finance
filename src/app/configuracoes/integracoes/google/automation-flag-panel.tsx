"use client";
import { useState, useTransition } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { setContractAutomationFlagAction } from "@/lib/actions/contract-integrations";

/** Mesmo texto de `CONFIRMACAO` (flag-admin): a tela não importa o módulo de servidor. */
const CONFIRMACAO = { ligar: "LIGAR AUTOMAÇÃO", desligar: "DESLIGAR AUTOMAÇÃO" } as const;

/**
 * Automação dos contratos (flag `contract_automation`). Só o estado e a troca confirmada. O texto segue o que
 * o código faz: no `engine.tick` ela controla `dispatchOutbox` + `tickForms` (tarefas novas) — recuperação de
 * leases, `tickRender` e o recálculo de arquivamento rodam com ela desligada; fora do tick, `automationEnabled`
 * barra autorizar envio (send.ts, 423), correção de signatário, recuperação de convite e o avanço de conversão
 * pela tela (contract-render/advance.ts).
 */
export function AutomationFlagPanel({ enabled, updatedAt, workspace, canManage }: { enabled: boolean; updatedAt: string | null; workspace: boolean; canManage: boolean }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [confirmation, setConfirmation] = useState("");
  const [reason, setReason] = useState("");
  const alvo = !enabled;
  const frase = alvo ? CONFIRMACAO.ligar : CONFIRMACAO.desligar;
  return (
    <section className="mb-4 space-y-2 rounded-md border p-4" aria-labelledby="auto-flag">
      <h2 id="auto-flag" className="text-base font-semibold">Automação dos contratos</h2>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Badge variant={enabled ? "success" : "secondary"}>{enabled ? "Ligada" : "Desligada"}</Badge>
        {updatedAt && <span className="text-xs text-muted-foreground">alterada em {new Date(updatedAt).toLocaleString("pt-BR")}</span>}
      </div>
      <p className="text-xs text-muted-foreground">
        Ligada, cada ciclo da agenda (n8n) pode criar NOVAS tarefas da automação de contratos: as janelas de leitura do
        Google Forms e as tarefas que nascem de fatos registrados nos dossiês. Também libera, para quem tem permissão,
        autorizar novos envios para assinatura, corrigir signatário, recuperar convite e avançar pela tela uma
        conversão de documento já pedida.
      </p>
      <p className="text-xs text-muted-foreground">
        Desligada, nada disso começa — mas não é uma parada total: tarefas que já estão na fila ainda podem ser
        concluídas pelos workers, prazos vencidos são recuperados, retornos do conversor de documentos e da Clicksign
        continuam sendo recebidos e o estado de arquivamento segue atualizado. A troca não executa nada na hora e não
        envia convites. Drive, financeiro contratual e Clicksign real têm travas próprias, que esta chave não liga.
      </p>
      {!workspace && <p role="alert" className="text-sm text-destructive">Workspace não encontrado para esta conta.</p>}
      {canManage && workspace && (
        <div className="space-y-2">
          <Input aria-label="Motivo" placeholder="Motivo (obrigatório)" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={300} />
          <Input aria-label="Confirmação" placeholder={`Digite ${frase}`} value={confirmation} onChange={(e) => setConfirmation(e.target.value)} />
          <Button
            size="sm"
            variant={alvo ? "default" : "outline"}
            disabled={pending || confirmation.trim() !== frase || reason.trim().length < 5}
            onClick={() =>
              start(async () => {
                setMsg(null);
                try {
                  const r = await setContractAutomationFlagAction({ enabled: alvo, expectedEnabled: enabled, confirmation, reason });
                  setMsg(r.ok ? { ok: true, text: r.changed ? (alvo ? "Automação ligada." : "Automação desligada.") : "Nada mudou: já estava assim." } : { ok: false, text: r.error });
                  if (r.ok) { setConfirmation(""); setReason(""); }
                } catch {
                  // Falha de rede/servidor: resultado incerto — a pessoa recarrega e confere o estado antes de repetir.
                  setMsg({ ok: false, text: "Não foi possível confirmar a alteração. Recarregue a página e confira o estado antes de repetir." });
                }
              })
            }
          >
            {alvo ? "Ligar automação" : "Desligar automação"}
          </Button>
        </div>
      )}
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-muted-foreground" : "text-destructive"}`}>{msg.text}</p>}
    </section>
  );
}
