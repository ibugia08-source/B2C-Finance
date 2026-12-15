import { describe, it, expect } from "vitest";
import { alertasDeCoerencia, type EntradaCoerencia } from "@/lib/services/coherence-alerts";

/**
 * REGRA STATUS × COBRANÇA — função pura (plano de reestruturação F1/4.2).
 */

const base = (o: Partial<EntradaCoerencia> = {}): EntradaCoerencia => ({
  status: "ACTIVE",
  statusDesde: "2026-01-01",
  modality: "MRR",
  monthlyValue: 1000,
  contratosVivos: [],
  cobrancasAbertas: [],
  pagamentos: [],
  ...o,
});
const codigos = (e: EntradaCoerencia) => alertasDeCoerencia(e).map((a) => a.codigo).sort();

describe("alertasDeCoerencia", () => {
  it("cliente ativo MRR coerente não gera alerta", () => {
    expect(
      codigos(base({
        contratosVivos: [{ id: "k", type: "MRR" }],
        cobrancasAbertas: [{ competence: "2026-12", amount: 1000 }],
        pagamentos: [{ paidAt: "2026-11-10", competence: "2026-11", amount: 1000 }],
      }))
    ).toEqual([]);
  });

  it("Prospecção com cobrança e pagamento", () => {
    expect(
      codigos(base({
        status: "PROSPECT",
        statusDesde: "2026-10-01",
        cobrancasAbertas: [{ competence: "2026-12", amount: 500 }],
        pagamentos: [{ paidAt: "2026-11-05", competence: "2026-11", amount: 500 }],
      }))
    ).toEqual(["SEM_RECEITA_COM_COBRANCA", "SEM_RECEITA_COM_PAGAMENTO"]);
  });

  it("Lead com contrato ativo fica invisível para a cobrança", () => {
    expect(codigos(base({ status: "LEAD", contratosVivos: [{ id: "k", type: "MRR" }] }))).toEqual([
      "INVISIVEL_PARA_COBRANCA",
    ]);
  });

  it("Perdido: dívida de antes da saída não alerta; cobrança depois da saída alerta", () => {
    const antes = base({
      status: "CHURNED",
      statusDesde: "2026-10-15",
      cobrancasAbertas: [{ competence: "2026-09", amount: 800 }, { competence: "2026-10", amount: 800 }],
      pagamentos: [{ paidAt: "2026-11-20", competence: "2026-09", amount: 800 }],
    });
    expect(codigos(antes)).toEqual([]);
    const depois = base({
      status: "CHURNED",
      statusDesde: "2026-10-15",
      cobrancasAbertas: [{ competence: "2026-11", amount: 800 }],
      pagamentos: [{ paidAt: "2026-12-01", competence: "2026-12", amount: 800 }],
    });
    expect(codigos(depois)).toEqual(["SEM_RECEITA_COM_COBRANCA", "SEM_RECEITA_COM_PAGAMENTO"]);
  });

  it("Pausado com cobrança depois da pausa", () => {
    expect(
      codigos(base({
        status: "PAUSED",
        statusDesde: "2026-08-01",
        cobrancasAbertas: [{ competence: "2026-09", amount: 100 }],
      }))
    ).toEqual(["SEM_RECEITA_COM_COBRANCA"]);
  });

  it("Perdido e Inativo com contrato ativo", () => {
    for (const status of ["CHURNED", "INACTIVE"]) {
      expect(codigos(base({ status, contratosVivos: [{ id: "k", type: "MRR" }] }))).toEqual([
        "INATIVO_COM_CONTRATO_ATIVO",
      ]);
    }
    // Pausado com contrato não é este alerta (a pausa não encerra contrato).
    expect(codigos(base({ status: "PAUSED", contratosVivos: [{ id: "k", type: "MRR" }] }))).toEqual([]);
  });

  it("contrato MRR em cliente TCV", () => {
    const r = alertasDeCoerencia(
      base({ modality: "TCV", monthlyValue: null, contratosVivos: [{ id: "k", type: "MRR", title: "Contrato X — MRR" }] })
    );
    expect(r.map((a) => a.codigo)).toEqual(["CONTRATO_MRR_EM_CLIENTE_TCV"]);
    expect(r[0].mensagem).toContain("Contrato X — MRR");
  });

  it("ativo com contrato e sem modalidade ou sem valor mensal fica invisível", () => {
    expect(codigos(base({ modality: null, contratosVivos: [{ id: "k", type: "MRR" }] }))).toEqual([
      "INVISIVEL_PARA_COBRANCA",
    ]);
    expect(
      codigos(base({ monthlyValue: 0, pagamentos: [{ paidAt: "2026-12-01", competence: "2026-12", amount: 10 }] }))
    ).toEqual(["INVISIVEL_PARA_COBRANCA"]);
    // Sem contrato nem pagamento, cadastro incompleto não é este alerta.
    expect(codigos(base({ modality: null }))).toEqual([]);
  });
});
