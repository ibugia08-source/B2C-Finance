import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Tela do envelope ATIVADO quanto à solicitação inicial (23/10/2026): ativado ≠ solicitado ≠ aceito ≠
 * entregue. O marcador antigo da ativação não aparece como prova; a recuperação só aparece quando
 * não há bloqueio, e o lembrete some enquanto o convite inicial não foi aceito. Componente de verdade.
 */
vi.mock("@/lib/actions/clicksign", () => new Proxy({}, { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : vi.fn()) }));

const { EnvelopeCard } = await import("@/app/contratos/dossies/[caseId]/signature-panel");
type View = Parameters<typeof EnvelopeCard>[0]["e"];

function view(invite: Partial<NonNullable<View["invite"]>>, notices: View["notices"] = []): View {
  return {
    id: "env", state: "SENT", step: "DONE", environment: "sandbox", marker: "B2C-TESTE", externalEnvelopeId: "ext-env", externalDocumentId: "ext-doc",
    sentPdfSha256: "a".repeat(64), activatedAt: "2026-10-23T13:15:27.000Z", notifiedAt: null, completedAt: null, deadlineAt: "2026-10-25T13:53:00.000Z", partialPolicy: "canceled",
    archiveState: "NOT_READY", archiveError: null, attentionReason: null, authorizedBy: "pessoa@teste.b2c.local", authorizedAt: "2026-10-22T14:00:40.000Z", authorizationState: "ACTIVE", versionNumber: 5,
    signers: [
      { id: "s1", partyRole: "CONTRATANTE", name: "Representante Fictício de Homologação", email: "cliente@teste.b2c.local", qualification: "party", auth: "email", state: "PENDING", signedAt: null },
      { id: "s2", partyRole: "CONTRATADA", name: "Representante Fictício da Agência", email: "agencia@teste.b2c.local", qualification: "party", auth: "email", state: "PENDING", signedAt: null },
    ],
    tasks: [], correction: null,
    invite: { situation: "MARKER_ONLY", label: "envelope ativado; só há o marcador da ativação “não verificado” — NÃO é prova de solicitação (nenhum pedido feito pelo Finance)", planHash: "p".repeat(64), externalEnvelopeId: "ext-env", externalDocumentId: "ext-doc", markerNoticeId: "n1", markerObservation: null, recipients: ["cliente@teste.b2c.local", "agencia@teste.b2c.local"], blockers: [], ...invite },
    events: [], signedArtifact: null, evidenceArtifact: null, eventsLogArtifact: null, notices,
  } as View;
}
const render = (e: View, canSend = true) => renderToStaticMarkup(createElement(EnvelopeCard, { e, caseId: "case", canSend, canCancel: false }));
const marcador = { id: "n1", kind: "INITIAL_INVITE", origin: "ACTIVATION", status: "UNVERIFIED", recipient: null, note: "Comportamento não verificado", at: "2026-10-23T13:15:27.000Z", observedAt: null, observedByLabel: null, observedNote: null };

describe("solicitação inicial na tela do envelope", () => {
  it("marcador sem chamada: diz que NÃO é prova, oferece o pedido explícito e esconde o lembrete", () => {
    const html = render(view({}, [marcador]));
    expect(html).toContain("Solicitação inicial de assinatura:");
    expect(html).toContain("NÃO é prova de solicitação");
    expect(html).toContain("marcador da ativação — nenhum pedido feito, não é prova de solicitação");
    expect(html).not.toContain("não verificado ·"); // o status cru não aparece como se fosse um convite
    expect(html).toContain("Pedir solicitação inicial…");
    expect(html).not.toContain("Enviar lembrete");
  });

  it("bloqueios aparecem e o pedido some; sem permissão também não há botão", () => {
    const bloq = render(view({ situation: "MARKER_ONLY", blockers: ["Há lembrete pedido ao provedor (aceito ou incerto): um pedido de notificação já pode ter saído — concilie antes."] }, [marcador]));
    expect(bloq).toContain("concilie antes");
    expect(bloq).not.toContain("Pedir solicitação inicial");
    expect(render(view({}, [marcador]), false)).not.toContain("Pedir solicitação inicial");
  });

  it("incerto e parcial: alerta, sem pedido; aceito: rótulo sem prova de entrega e lembrete disponível", () => {
    const incerto = render(view({ situation: "UNCERTAIN", label: "solicitação INCERTA (o pedido pode ter saído): conciliação, sem reenvio", blockers: ["Situação atual: incerta."] }));
    expect(incerto).toContain("INCERTA");
    expect(incerto).not.toContain("Pedir solicitação inicial");
    expect(incerto).not.toContain("Enviar lembrete");
    const parcial = render(view({ situation: "PARTIAL", label: "solicitação aceita só para parte dos signatários; os demais serão pedidos de novo, um a um", blockers: ["x"] }));
    expect(parcial).toContain("só para parte dos signatários");
    const aceito = render({ ...view({ situation: "ACCEPTED", label: "solicitação inicial aceita pelo provedor (sem prova de entrega)", blockers: ["x"] }), notifiedAt: "2026-10-23T14:00:00.000Z" });
    expect(aceito).toContain("aceita pelo provedor (sem prova de entrega)");
    expect(aceito).toContain("Enviar lembrete");
    expect(aceito).toContain("Ativado / solicitação aceita pelo provedor");
  });
});
