import { afterEach, describe, expect, it } from "vitest";
import { signerNameProblems } from "@/lib/clicksign/signer-name";
import { planSignerProblems, validatePlan, type SendPlan } from "@/lib/clicksign/plan";

/**
 * Nome de quem assina (22/10/2026). Regras documentadas da Clicksign para
 * `name` no cadastro de signatário: ao menos duas palavras; sem números.
 * Nada é removido nem convertido — o nome inválido é recusado com o motivo.
 */

describe("nome de quem assina", () => {
  it("recusa o nome do incidente (número em “B2C”) e nome de uma palavra", () => {
    expect(signerNameProblems("Representante fictício da B2C").join(" ")).toMatch(/números/);
    expect(signerNameProblems("Representante").join(" ")).toMatch(/duas palavras/);
    expect(signerNameProblems("B2C Gestão").join(" ")).toMatch(/números/);
    expect(signerNameProblems("").join(" ")).toMatch(/Informe/);
    expect(signerNameProblems("   ").join(" ")).toMatch(/Informe/);
  });

  it("aceita nomes legítimos: acentos, partículas, sobrenome composto, hífen, apóstrofo e abreviação", () => {
    for (const n of ["Representante Fictício da Agência", "José da Silva", "Ana-Maria D'Ávila Souza", "João Pedro O’Neil", "Maria S. Souza", "Ângela Müller", "Luíza de Bragança e Orléans", "Çağla Øvergård"]) {
      expect(signerNameProblems(n), n).toEqual([]);
    }
  });

  it("não converte em silêncio: espaços nas pontas, espaço duplo, tabulação e símbolos são recusados com o motivo", () => {
    expect(signerNameProblems(" Maria Souza").join(" ")).toMatch(/início ou do fim/);
    expect(signerNameProblems("Maria  Souza").join(" ")).toMatch(/espaço simples/);
    expect(signerNameProblems("Maria\tSouza").join(" ")).toMatch(/espaço simples/);
    expect(signerNameProblems("Maria Souza (B2C)").join(" ")).toMatch(/números/);
    expect(signerNameProblems("Maria Souza & Cia").join(" ")).toMatch(/Caracteres não aceitos.*&/);
    expect(signerNameProblems("Maria_Souza Lima").join(" ")).toMatch(/Caracteres não aceitos/);
    expect(signerNameProblems("x".repeat(60) + " " + "y".repeat(61)).join(" ")).toMatch(/longo demais/);
  });
});

describe("plano: recusa por signatário antes de qualquer gravação", () => {
  const destinatarios = process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
  afterEach(() => {
    if (destinatarios === undefined) delete process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS;
    else process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = destinatarios;
  });
  const plano = (nomeB2c: string): SendPlan => ({
    environment: "sandbox",
    signers: [
      { partyRole: "CONTRATANTE", name: "Representante Fictício de Homologação", email: "cliente@teste.b2c.local", qualification: "party", auth: "email", group: 1 },
      { partyRole: "CONTRATADA", name: nomeB2c, email: "assinatura@teste.b2c.local", qualification: "party", auth: "email", group: 1 },
    ],
    deadlineAt: new Date(Date.now() + 3 * 86400_000).toISOString(), remindInterval: null, subject: "Teste fictício", message: "Teste com dados fictícios.",
    locale: "pt-BR", autoClose: true, blockAfterRefusal: true, partialPolicy: "canceled",
  });

  it("o plano do incidente agora é recusado, apontando o signatário; corrigido, passa", () => {
    process.env.CLICKSIGN_SANDBOX_TEST_RECIPIENTS = "@teste.b2c.local";
    const erros = validatePlan(plano("Representante fictício da B2C"));
    expect(erros.join(" ")).toMatch(/Contratada \(B2C\) \(assinatura@teste\.b2c\.local\): O nome não pode ter números/);
    expect(planSignerProblems(plano("Representante fictício da B2C"))).toEqual([{ index: 1, partyRole: "CONTRATADA", email: "assinatura@teste.b2c.local", problems: [expect.stringMatching(/números/)] }]);
    expect(validatePlan(plano("Representante Fictício da Agência"))).toEqual([]);
    expect(planSignerProblems(plano("Representante Fictício da Agência"))).toEqual([]);
  });
});
