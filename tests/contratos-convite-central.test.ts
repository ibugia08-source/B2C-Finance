import { describe, expect, it } from "vitest";
import { deriveInviteSituation, type InviteSituation } from "@/lib/clicksign/invite-core";
import { caseSituation, type CaseSnapshot } from "@/lib/contracts/journey";

const envelope = { activatedAt: new Date(), notifiedAt: null, notices: [] };
const snapshot: CaseSnapshot = { documentState: "APPROVED", signatureState: "SENT", current: { versionNumber: 7, status: "APPROVED", hasPdf: true }, activeApproval: true, envelope: { state: "SENT" }, files: null };

describe("central: ativação e convite são estados diferentes", () => {
  it.each<[InviteSituation, string]>([
    ["PENDING", "Convite inicial pendente"], ["MARKER_ONLY", "Convite inicial pendente"],
    ["QUEUED", "Preparando convite"], ["UNCERTAIN", "Envio do convite não confirmado"],
    ["PARTIAL", "Convite aceito em parte"], ["FAILED", "Convite com pendência"],
    ["ACCEPTED", "Aguardando assinaturas"],
  ])("%s orienta a próxima ação sem dizer que o e-mail foi entregue", (invite, label) => {
    const s = caseSituation({ ...snapshot, envelope: { state: "SENT", invite } });
    expect(s.label).toBe(label);
    expect(s.stage).toBe("assinatura");
    expect(s.next).not.toMatch(/reenviar o convite/i);
  });
  it("deriva marcador, fila, parcial, incerto e aceite dos mesmos registros do painel", () => {
    expect(deriveInviteSituation(envelope, null, null)).toBe("PENDING");
    const marker = { kind: "INITIAL_INVITE", origin: "ACTIVATION", status: "UNVERIFIED", providerRef: null };
    expect(deriveInviteSituation({ ...envelope, notices: [marker] }, null, null)).toBe("MARKER_ONLY");
    expect(deriveInviteSituation(envelope, { state: "PENDING" }, null)).toBe("QUEUED");
    expect(deriveInviteSituation(envelope, { state: "RETRY_SCHEDULED" }, { state: "SUCCEEDED", checkpoint: { accepted: ["one"] } })).toBe("PARTIAL");
    expect(deriveInviteSituation(envelope, { state: "PENDING" }, { state: "UNKNOWN", checkpoint: { accepted: ["one"] } })).toBe("UNCERTAIN");
    expect(deriveInviteSituation({ ...envelope, notices: [{ ...marker, origin: "NOTIFY_ENDPOINT", status: "PROVIDER_ACCEPTED" }] }, null, null)).toBe("ACCEPTED");
  });
  it("cancelado não volta a pedir envio; assinado mantém seus arquivos e histórico", () => {
    expect(caseSituation({ ...snapshot, envelope: { state: "CANCELED" } }).label).toBe("Envio cancelado");
    expect(caseSituation({ ...snapshot, current: { versionNumber: 5, status: "SIGNED", hasPdf: true }, envelope: { state: "COMPLETED", invite: "PENDING" }, files: "COMPLETE" }).label).toBe("Concluído — arquivos no Finance");
  });
});
