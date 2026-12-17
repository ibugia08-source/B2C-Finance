import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * Autorização de envio — TELA (22/10/2026): exceções do domínio e da action
 * viram mensagem no painel (sem nova tentativa automática), e o prazo do
 * convite não desloca o instante entre a exibição e a edição.
 * Sem banco: o domínio (lib/clicksign/send) é simulado aqui; o registro real
 * está coberto em tests/contratos-clicksign.test.ts.
 */

vi.mock("next/cache", () => ({ revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: { id: "u1", email: "pessoa@teste.b2c.local", name: "Pessoa", role: "ADMIN", permissions: [], workspaceOwnerId: null } as any }));
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return { can: (v: any, p: string) => hasPermission(v, p), tryPermission: async () => sessao.viewer, requirePagePermission: async () => sessao.viewer, getViewer: async () => sessao.viewer, NO_PERMISSION: { ok: false, error: "Sem permissão." } };
});
const dominio = vi.hoisted(() => ({ autorizar: vi.fn(), avancar: vi.fn(), corrigir: vi.fn(), bloqueiosDeDados: 0 }));
// Sem banco aqui: só as duas consultas da retomada (reagendar e contar passos parados por DADOS).
vi.mock("@/lib/prisma", () => ({ prisma: { contractAutomationTask: { updateMany: async () => ({ count: 0 }), count: async () => dominio.bloqueiosDeDados } } }));
vi.mock("@/lib/clicksign/signer-correction", () => ({ authorizeSignerCorrection: (...a: unknown[]) => dominio.corrigir(...a) }));
vi.mock("@/lib/clicksign/send", async (orig) => {
  const real = await orig<typeof import("@/lib/clicksign/send")>();
  return { ...real, authorizeSend: (...a: unknown[]) => dominio.autorizar(...a), advanceEnvelope: (...a: unknown[]) => dominio.avancar(...a) };
});

import { authorizeSendAction, correctSignerAction, resumeEnvelopeAction } from "@/lib/actions/clicksign";
import { resultadoDaAcao } from "@/app/contratos/dossies/[caseId]/resultado-da-acao";
import { datetimeLocalParaIso, isoParaDatetimeLocal } from "@/lib/clicksign/deadline";

const entrada = { versionId: "v1", expectedPdfSha256: "a".repeat(64), plan: {} as any };
afterEach(() => {
  dominio.autorizar.mockReset();
  dominio.avancar.mockReset();
  dominio.corrigir.mockReset();
  dominio.bloqueiosDeDados = 0;
  vi.restoreAllMocks();
});

describe("action de autorização de envio", () => {
  it("exceção do domínio (antes/fora do registro) → mensagem recuperável e incerta; nenhum passo no provedor", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dominio.autorizar.mockRejectedValueOnce(Object.assign(new Error("conexão caiu"), { code: "P1017" }));
    const r = await authorizeSendAction("c1", entrada);
    expect(r).toMatchObject({ ok: false, code: "SEND_AUTH_FAILED" });
    expect(String((r as { error: string }).error)).toMatch(/confira a aba Assinatura/);
    expect(String((r as { error: string }).error)).not.toMatch(/NÃO foi registrada|nenhum envelope foi criado/); // incerto: não afirma que nada foi criado
    expect(dominio.autorizar).toHaveBeenCalledTimes(1);
    expect(dominio.avancar).not.toHaveBeenCalled();
  });

  it("falha recuperável devolvida pelo registro (prazo) chega ao painel com o código; nenhum passo no provedor", async () => {
    dominio.autorizar.mockResolvedValueOnce({ ok: false, status: 503, code: "SEND_AUTH_DB_TIMEOUT", error: "O banco demorou demais e a autorização de envio NÃO foi registrada." });
    const r = await authorizeSendAction("c1", entrada);
    expect(r).toMatchObject({ ok: false, code: "SEND_AUTH_DB_TIMEOUT" });
    expect(dominio.avancar).not.toHaveBeenCalled();
  });

  it("autorização GRAVADA e passos no provedor com exceção → avisa que FOI registrada, manda conferir/retomar; uma tentativa só", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dominio.autorizar.mockResolvedValueOnce({ ok: true, authorizationId: "a1", envelopeId: "e1" });
    dominio.avancar.mockRejectedValueOnce(new Error("timeout de rede"));
    const r = await authorizeSendAction("c1", entrada);
    expect(r).toMatchObject({ ok: false, code: "SEND_STEPS_UNCERTAIN", envelopeId: "e1" });
    expect(String((r as { error: string }).error)).toMatch(/FOI registrada.*não autorize de novo/s);
    expect(dominio.autorizar).toHaveBeenCalledTimes(1);
    expect(dominio.avancar).toHaveBeenCalledTimes(1); // nada de repetir o envio sozinho
  });

  it("caminho feliz inalterado", async () => {
    dominio.autorizar.mockResolvedValueOnce({ ok: true, authorizationId: "a1", envelopeId: "e1" });
    dominio.avancar.mockResolvedValueOnce({ ok: true, steps: 6 });
    expect(await authorizeSendAction("c1", entrada)).toEqual({ ok: true, envelopeId: "e1", steps: 6 });
  });
});

describe("retomar e corrigir cadastro (22/10/2026)", () => {
  const correcao = { envelopeId: "e1", signerId: "s2", expectedBeforeName: "Representante fictício da B2C", expectedPlanHash: "h".repeat(64), newName: "Representante Fictício da Agência", consent: true };

  it("retomar com passo parado por ERRO DE DADOS explica que não resolve (sem loop do mesmo 422)", async () => {
    dominio.bloqueiosDeDados = 1;
    dominio.avancar.mockResolvedValueOnce({ ok: true, steps: 0, lastState: "NENHUM" });
    const r = await resumeEnvelopeAction("c1", "e1");
    expect(r).toMatchObject({ ok: false, code: "DATA_FIX_REQUIRED" });
    expect(String((r as { error: string }).error)).toMatch(/não resolve um erro de DADOS.*corrija o cadastro/s);
    expect(dominio.avancar).toHaveBeenCalledTimes(1);
  });

  it("retomar com exceção: mensagem recuperável que NÃO diz que nada foi criado (o envelope existe)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dominio.avancar.mockRejectedValueOnce(new Error("rede"));
    const r = await resumeEnvelopeAction("c1", "e1");
    expect(r).toMatchObject({ ok: false, code: "RESUME_UNCERTAIN" });
    expect(String((r as { error: string }).error)).toMatch(/envelope continua existindo/);
    expect(String((r as { error: string }).error)).not.toMatch(/nada foi criado/i);
  });

  it("corrigir: recusa por campo chega ao painel; exceção vira mensagem incerta; correção gravada + passos com exceção → 'FOI registrada', uma tentativa", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    dominio.corrigir.mockResolvedValueOnce({ ok: false, status: 422, code: "SIGNER_NAME_INVALID", error: "Novo nome: O nome não pode ter números", field: "newName", problems: ["O nome não pode ter números"] });
    expect(await correctSignerAction("c1", correcao)).toMatchObject({ ok: false, code: "SIGNER_NAME_INVALID", problems: ["O nome não pode ter números"] });
    expect(dominio.avancar).not.toHaveBeenCalled();
    dominio.corrigir.mockRejectedValueOnce(Object.assign(new Error("conexão"), { code: "P1017" }));
    const incerto = await correctSignerAction("c1", correcao);
    expect(incerto).toMatchObject({ ok: false });
    expect(String((incerto as { error: string }).error)).toMatch(/Não foi possível confirmar se a correção foi registrada/);
    dominio.corrigir.mockResolvedValueOnce({ ok: true, correctionId: "k1", taskId: "t1" });
    dominio.avancar.mockRejectedValueOnce(new Error("timeout"));
    const r = await correctSignerAction("c1", correcao);
    expect(r).toMatchObject({ ok: false, code: "SEND_STEPS_UNCERTAIN", correctionId: "k1" });
    expect(String((r as { error: string }).error)).toMatch(/FOI registrada.*não corrija de novo/s);
    expect(dominio.corrigir).toHaveBeenCalledTimes(3);
    expect(dominio.avancar).toHaveBeenCalledTimes(1);
  });
});

describe("painel", () => {
  it("exceção da action vira mensagem (a página não cai); falha devolvida mostra o texto do servidor", async () => {
    const x = await resultadoDaAcao(() => Promise.reject(new Error("rede")), () => "ok");
    expect(x.ok).toBe(false);
    expect(x.text).toMatch(/Nada foi confirmado/);
    expect(await resultadoDaAcao(async () => ({ ok: false, error: "A autorização de envio FOI registrada…" }), () => "ok")).toEqual({ ok: false, text: "A autorização de envio FOI registrada…" });
    expect(await resultadoDaAcao(async () => ({ ok: true, steps: 2 }), (r) => `Autorizado. ${r.steps} passo(s)`)).toEqual({ ok: true, text: "Autorizado. 2 passo(s)" });
  });
});

describe("prazo do CONVITE: mesmo instante na exibição e na edição", () => {
  const instante = "2026-11-05T21:30:00.000Z";

  it("UTC e America/Sao_Paulo: ida e volta sem deslocar", () => {
    expect(isoParaDatetimeLocal(instante, "UTC")).toBe("2026-11-05T21:30");
    expect(isoParaDatetimeLocal(instante, "America/Sao_Paulo")).toBe("2026-11-05T18:30");
    for (const tz of ["UTC", "America/Sao_Paulo"]) expect(datetimeLocalParaIso(isoParaDatetimeLocal(instante, tz), tz)).toBe(instante);
    // Editar só a hora no campo (São Paulo): 19:00 de parede = 22:00 UTC.
    expect(datetimeLocalParaIso("2026-11-05T19:00", "America/Sao_Paulo")).toBe("2026-11-05T22:00:00.000Z");
  });

  it("o comportamento antigo (fatiar o ISO) deslocava 3 h em São Paulo — o novo não", () => {
    const antigo = instante.slice(0, 16); // "2026-11-05T21:30" exibido como hora LOCAL
    expect(datetimeLocalParaIso(antigo, "America/Sao_Paulo")).toBe("2026-11-06T00:30:00.000Z"); // o bug: +3 h
    expect(datetimeLocalParaIso(isoParaDatetimeLocal(instante, "America/Sao_Paulo"), "America/Sao_Paulo")).toBe(instante);
  });

  it("fuso com horário de verão (America/New_York) e virada de dia; segundos ficam na precisão do campo", () => {
    for (const iso of ["2026-03-08T06:59:00.000Z", "2026-03-08T07:01:00.000Z", "2026-11-01T05:30:00.000Z", "2026-11-01T06:30:00.000Z", "2026-12-31T23:59:00.000Z"]) {
      expect(datetimeLocalParaIso(isoParaDatetimeLocal(iso, "America/Sao_Paulo"), "America/Sao_Paulo")).toBe(iso); // sem horário de verão desde 2019
      if (iso !== "2026-11-01T06:30:00.000Z") expect(datetimeLocalParaIso(isoParaDatetimeLocal(iso, "America/New_York"), "America/New_York")).toBe(iso);
    }
    // Limite do próprio campo: na volta do horário de verão a hora 01:00–01:59 existe DUAS vezes; o valor de
    // parede não distingue — fica a primeira ocorrência (a mais cedo). Não ocorre em America/Sao_Paulo.
    expect(isoParaDatetimeLocal("2026-11-01T06:30:00.000Z", "America/New_York")).toBe("2026-11-01T01:30");
    expect(datetimeLocalParaIso("2026-11-01T01:30", "America/New_York")).toBe("2026-11-01T05:30:00.000Z");
    expect(isoParaDatetimeLocal("2026-11-05T21:30:45.123Z", "America/Sao_Paulo")).toBe("2026-11-05T18:30");
  });

  it("entradas inválidas não viram prazo", () => {
    expect(isoParaDatetimeLocal("não é data", "UTC")).toBe("");
    expect(datetimeLocalParaIso("", "UTC")).toBeNull();
    expect(datetimeLocalParaIso("2026-11-05", "UTC")).toBeNull();
  });
});
