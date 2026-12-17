import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

/**
 * Tela do envelope DEPOIS de aplicar a correção do cadastro (revisão de 22/10/2026). O signatário saiu
 * de `blocked`; a linha imutável guarda o nome do plano autorizado (recusado); a correção vigente e
 * aplicada traz o nome que a Clicksign usa. Renderiza o componente de verdade (sem servidor).
 */
vi.mock("@/lib/actions/clicksign", () => new Proxy({}, { get: (_t, k) => (k === "then" || typeof k === "symbol" ? undefined : vi.fn()) }));

const { EnvelopeCard } = await import("@/app/contratos/dossies/[caseId]/signature-panel");

const ORIGINAL = "Representante fictício da B2C";
const CORRIGIDO = "Representante Fictício da Agência";

type View = Parameters<typeof EnvelopeCard>[0]["e"];
function envelopeView(over: { corrections?: View["correction"] extends infer C ? (C extends { corrections: infer L } ? L : never) : never; blocked?: any[]; state?: string; signedAt?: string | null } = {}): View {
  return {
    id: "env", state: over.state ?? "SENT", step: "DONE", environment: "sandbox", marker: "B2C-TESTE", externalEnvelopeId: "ext-env", externalDocumentId: "ext-doc",
    sentPdfSha256: "a".repeat(64), activatedAt: "2026-10-22T18:00:00.000Z", notifiedAt: null, completedAt: null, deadlineAt: "2026-11-05T18:00:00.000Z", partialPolicy: "canceled",
    archiveState: "NOT_READY", archiveError: null, attentionReason: null, authorizedBy: "pessoa@teste.b2c.local", authorizedAt: "2026-10-22T12:00:00.000Z", authorizationState: "ACTIVE", versionNumber: 5,
    signers: [
      { id: "s1", partyRole: "CONTRATANTE", name: "Representante Fictício de Homologação", email: "cliente@teste.b2c.local", qualification: "party", auth: "email", state: "PENDING", signedAt: null },
      { id: "s2", partyRole: "CONTRATADA", name: ORIGINAL, email: "ibugia08@teste.b2c.local", qualification: "party", auth: "email", state: over.signedAt ? "SIGNED" : "PENDING", signedAt: over.signedAt ?? null },
    ],
    tasks: [],
    correction: {
      planHash: "p".repeat(64), externalEnvelopeId: "ext-env", externalDocumentId: "ext-doc", preserved: [], blocked: over.blocked ?? [],
      corrections: over.corrections ?? [],
    },
    events: [], signedArtifact: null, evidenceArtifact: null, eventsLogArtifact: null, notices: [],
  } as View;
}
const aplicada = { id: "c1", signerId: "s2", before: ORIGINAL, after: CORRIGIDO, state: "ACTIVE", consentedByLabel: "pessoa@teste.b2c.local", consentedAt: "2026-10-22T17:00:00.000Z", appliedAt: "2026-10-22T17:05:00.000Z", appliedExternalSignerId: "ext-signer-2", revokedAt: null, revokedReason: null };
const render = (e: View) => renderToStaticMarkup(createElement(EnvelopeCard, { e, caseId: "case", canSend: true, canCancel: true }));
const linhaDe = (html: string, email: string) => {
  const corpo = html.slice(html.indexOf("<tbody>"), html.indexOf("</tbody>")); // só as linhas da tabela de signatários
  const linhas = corpo.split("<tr").filter((l) => l.includes(email));
  expect(linhas).toHaveLength(1);
  return linhas[0];
};

describe("tela do envelope com correção aplicada", () => {
  it("fora de `blocked`: a linha do signatário mostra o nome APLICADO, o original como histórico, quem consentiu, quando e a aplicação", () => {
    const html = render(envelopeView({ corrections: [aplicada] }));
    expect(html).not.toContain("Cadastro do signatário parado"); // a caixa de correção sumiu (não está mais bloqueado)
    const linha = linhaDe(html, "ibugia08@teste.b2c.local");
    expect(linha).toContain(`<span class="font-medium">${CORRIGIDO}</span>`);
    expect(linha).toContain("nome corrigido");
    expect(linha).toContain(`Nome no plano autorizado: <span class="line-through">${ORIGINAL}</span>`);
    expect(linha).toContain("Correção consentida por pessoa@teste.b2c.local em");
    expect(linha).toContain("aplicada na Clicksign em");
    expect(linha).toContain("(cadastro ext-signer-2)");
    // O 1º signatário, sem correção, segue como antes.
    expect(linhaDe(html, "cliente@teste.b2c.local")).toContain("Representante Fictício de Homologação &lt;cliente@teste.b2c.local&gt;");
    // Histórico sempre visível, sem tocar plano/hash/aprovação.
    expect(html).toContain("Correções de cadastro (consentimento específico deste envio)");
    expect(html).toContain(`nome “${ORIGINAL}” → “${CORRIGIDO}”`);
  });

  it("depois da assinatura continua mostrando o nome aplicado e o histórico", () => {
    const html = render(envelopeView({ corrections: [aplicada], state: "COMPLETED", signedAt: "2026-10-23T10:00:00.000Z" }));
    const linha = linhaDe(html, "ibugia08@teste.b2c.local");
    expect(linha).toContain(CORRIGIDO);
    expect(linha).toContain("assinou em");
    expect(html).toContain("Correções de cadastro");
  });

  it("correção vigente ainda NÃO aplicada é dita como tal; revogada não troca o nome e fica no histórico", () => {
    const pendente = { ...aplicada, appliedAt: null, appliedExternalSignerId: null };
    const l1 = linhaDe(render(envelopeView({ corrections: [pendente] })), "ibugia08@teste.b2c.local");
    expect(l1).toContain("correção ainda não aplicada");
    expect(l1).toContain("o cadastro na Clicksign ainda não foi feito com este nome");
    const revogada = { ...pendente, state: "REVOKED", revokedAt: "2026-10-22T17:02:00.000Z", revokedReason: "nome digitado errado" };
    const html = render(envelopeView({ corrections: [revogada] }));
    const l2 = linhaDe(html, "ibugia08@teste.b2c.local");
    expect(l2).toContain(`${ORIGINAL} &lt;ibugia08@teste.b2c.local&gt;`);
    expect(l2).not.toContain("nome corrigido");
    expect(html).toContain("revogada em");
    expect(html).toContain("(nome digitado errado)");
  });

  it("ANTES de corrigir (bloqueado por nome): caixa de correção com o motivo; tabela com o nome do plano; sem histórico", () => {
    const bloqueado = { signerId: "s2", taskId: "t2", name: ORIGINAL, email: "ibugia08@teste.b2c.local", partyRole: "CONTRATADA", failureCode: "CLICKSIGN_VALIDATION:name não está em um formato válido", correctable: true, activeCorrection: null };
    const html = render(envelopeView({ state: "NEEDS_ATTENTION", blocked: [bloqueado] }));
    expect(html).toContain("Cadastro do signatário parado");
    expect(html).toContain("a Clicksign recusou o NOME (name não está em um formato válido)");
    expect(linhaDe(html, "ibugia08@teste.b2c.local")).toContain(`${ORIGINAL} &lt;ibugia08@teste.b2c.local&gt;`);
    expect(html).not.toContain("nome corrigido");
    expect(html).not.toContain("Correções de cadastro");
  });

  it("sem correção: nada muda na tabela e não há histórico", () => {
    const html = render(envelopeView());
    expect(linhaDe(html, "ibugia08@teste.b2c.local")).toContain(`${ORIGINAL} &lt;ibugia08@teste.b2c.local&gt;`);
    expect(html).not.toContain("Correções de cadastro");
  });
});
