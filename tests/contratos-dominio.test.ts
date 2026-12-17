import { describe, expect, it } from "vitest";
import {
  adjustDueDate,
  buildSchedule,
  computeEndDate,
  monthlyCycles,
  reviseTotal,
  validateCommercialTerms,
  type CommercialTerms,
} from "@/lib/contracts/terms";
import { formatCentsPlain, parseCents, splitCents } from "@/lib/contracts/money";
import { isValidCnpj, isValidCpf } from "@/lib/contracts/documents";
import {
  canonicalValues,
  effectiveField,
  isPublicFormVariable,
  valuesAfterClientChange,
} from "@/lib/contracts/fields";
import { partiesFromClient, validateParties } from "@/lib/contracts/parties";
import { composeContract } from "@/lib/contracts/compose";
import { allowedGeneratedTransitions, canTransitionGenerated, deleteBlockReason } from "@/lib/contracts/status";
import { prefillValue } from "@/lib/docx/prefill";
import type { TemplateVariable } from "@/lib/docx/template";

/**
 * ETAPA 1 DO MÓDULO DE CONTRATOS — domínio puro (sem banco).
 * Critérios de aceite: docs/contracts/04-HOMOLOGACAO.md (C06–C12, C18, C19).
 * Documentos fiscais abaixo são números de TESTE gerados para passar no
 * dígito verificador — não pertencem a ninguém.
 */

const CNPJ_TESTE = "11222333000181";
const CPF_TESTE = "52998224725";

function termos(over: Partial<CommercialTerms> = {}): CommercialTerms {
  const base: CommercialTerms = {
    modality: "MRR",
    totalCents: 390000,
    monthlyCents: 130000,
    installmentCount: 3,
    upfrontPayment: false,
    signatureDate: "2026-10-10",
    startDate: "2026-10-15",
    durationValue: 3,
    durationUnit: "MONTH",
    endDate: "2027-01-14",
    dueDay: 25,
    businessDayRule: "NONE",
    renewalPolicy: "NONE",
    renewalNoticeDays: null,
    paymentMethods: ["pix"],
    schedule: [],
  };
  const t = { ...base, ...over };
  if (!over.schedule) {
    t.schedule = buildSchedule({
      totalCents: t.totalCents,
      installmentCount: t.installmentCount,
      firstDueDate: "2026-10-25",
      dueDay: t.dueDay,
      service: { startDate: t.startDate, endDate: t.endDate, perInstallment: "MONTH" },
    });
  }
  return t;
}

function variavel(rawName: string, key: string, clientField: string | null, type: TemplateVariable["type"] = "text"): TemplateVariable {
  return { originalToken: `{{${rawName}}}`, rawName, key, label: rawName, type, required: true, clientField };
}

describe("C10 — regressão: 15/10/2026 a 14/01/2027, três parcelas de R$ 1.300", () => {
  it("prazo de 3 meses termina em 14/01/2027 e tem exatamente 3 ciclos", () => {
    expect(computeEndDate("2026-10-15", 3, "MONTH")).toBe("2027-01-14");
    expect(monthlyCycles("2026-10-15", "2027-01-14")).toBe(3);
  });

  it("cronograma: 25/10, 25/11, 25/12 — 130000 cada, total 390000, sem parcela em janeiro", () => {
    const t = termos();
    expect(t.schedule.map((s) => s.originalDueDate)).toEqual(["2026-10-25", "2026-11-25", "2026-12-25"]);
    expect(t.schedule.map((s) => s.amountCents)).toEqual([130000, 130000, 130000]);
    expect(t.schedule.reduce((a, s) => a + s.amountCents, 0)).toBe(390000);
    expect(t.schedule.some((s) => s.originalDueDate.startsWith("2027-01"))).toBe(false);
    expect(t.schedule.map((s) => [s.servicePeriodStart, s.servicePeriodEnd])).toEqual([
      ["2026-10-15", "2026-11-14"],
      ["2026-11-15", "2026-12-14"],
      ["2026-12-15", "2027-01-14"],
    ]);
    expect(validateCommercialTerms(t).filter((i) => i.severity === "BLOCKER")).toEqual([]);
  });

  it("quatro mensalidades para três ciclos é bloqueado (o erro antigo de R$ 5.200)", () => {
    const t = termos({ totalCents: 520000, installmentCount: 4 });
    const codes = validateCommercialTerms(t).map((i) => i.code);
    expect(codes).toContain("INSTALLMENTS_EXCEED_CYCLES");
  });

  it("25/12 cai numa sexta; com 'próximo dia útil' só o vencimento AJUSTADO muda", () => {
    // 25/10/2026 é domingo → segunda 26/10. A data original fica registrada.
    const s = buildSchedule({ totalCents: 390000, installmentCount: 3, firstDueDate: "2026-10-25", dueDay: 25, businessDayRule: "NEXT_BUSINESS_DAY" });
    expect(s[0].originalDueDate).toBe("2026-10-25");
    expect(s[0].adjustedDueDate).toBe("2026-10-26");
    // Feriado configurável (não embutido): 25/12 vira 28/12 (sexta é feriado → seg).
    expect(adjustDueDate("2026-12-25", "NEXT_BUSINESS_DAY", { holidays: ["2026-12-25"] })).toBe("2026-12-28");
    expect(adjustDueDate("2026-12-25", "NEXT_BUSINESS_DAY")).toBe("2026-12-25");
    expect(adjustDueDate("2026-10-25", "PREVIOUS_BUSINESS_DAY")).toBe("2026-10-23");
  });
});

describe("C12 — calendário: fim de mês, bissexto, 1 mês × 30 dias", () => {
  it("início dia 31: 31/01 + 1 mês termina no último dia de fevereiro", () => {
    expect(computeEndDate("2026-01-31", 1, "MONTH")).toBe("2026-02-28");
    expect(computeEndDate("2028-01-31", 1, "MONTH")).toBe("2028-02-29"); // bissexto
    expect(computeEndDate("2026-03-31", 1, "MONTH")).toBe("2026-04-30");
    expect(computeEndDate("2026-08-31", 1, "MONTH")).toBe("2026-09-30");
  });

  it("vencimento dia 31 faz clamp por mês e volta a 31 quando o mês tem 31", () => {
    const s = buildSchedule({ totalCents: 300, installmentCount: 3, firstDueDate: "2026-01-31", dueDay: 31 });
    expect(s.map((x) => x.originalDueDate)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31"]);
  });

  it("ano bissexto: 29/02/2028 + 12 meses termina em 28/02/2029; 01/03/2027 + 12 em 29/02/2028", () => {
    expect(computeEndDate("2028-02-29", 12, "MONTH")).toBe("2029-02-28");
    expect(computeEndDate("2027-03-01", 12, "MONTH")).toBe("2028-02-29");
  });

  it("1 mês ≠ 30 dias", () => {
    expect(computeEndDate("2026-02-01", 1, "MONTH")).toBe("2026-02-28");
    expect(computeEndDate("2026-02-01", 30, "DAY")).toBe("2026-03-02");
    expect(computeEndDate("2026-10-15", 1, "MONTH")).toBe("2026-11-14");
    expect(computeEndDate("2026-10-15", 30, "DAY")).toBe("2026-11-13");
  });

  it("datas civis não escorregam com o fuso do processo", () => {
    const anterior = process.env.TZ;
    try {
      process.env.TZ = "America/Sao_Paulo";
      const a = computeEndDate("2026-10-15", 3, "MONTH");
      process.env.TZ = "UTC";
      const b = computeEndDate("2026-10-15", 3, "MONTH");
      expect(a).toBe("2027-01-14");
      expect(b).toBe(a);
    } finally {
      process.env.TZ = anterior;
    }
  });
});

describe("C09 — prazo e término incompatíveis viram pendência, sem correção silenciosa", () => {
  it("1 mês, início 01/10, fim 05/10", () => {
    const t = termos({
      modality: "TCV", monthlyCents: null, totalCents: 300000, installmentCount: 1, upfrontPayment: true,
      startDate: "2026-10-01", durationValue: 1, endDate: "2026-10-05", dueDay: null,
      schedule: buildSchedule({ totalCents: 300000, installmentCount: 1, firstDueDate: "2026-10-01" }),
    });
    const issues = validateCommercialTerms(t);
    const mismatch = issues.find((i) => i.code === "END_MISMATCH");
    expect(mismatch?.severity).toBe("BLOCKER");
    expect(mismatch?.message).toContain("31/10/2026");
    expect(mismatch?.message).toContain("05/10/2026");
    expect(t.endDate).toBe("2026-10-05"); // nada foi corrigido
  });
});

describe("C11 — TCV e coerência valor × parcelas × duração", () => {
  it("TCV antecipado: parcela única do total, no ato", () => {
    const t = termos({
      modality: "TCV", monthlyCents: null, totalCents: 300000, installmentCount: 1, upfrontPayment: true, dueDay: null,
      schedule: buildSchedule({ totalCents: 300000, installmentCount: 1, firstDueDate: "2026-10-15" }),
    });
    expect(validateCommercialTerms(t)).toEqual([]);
    const c = canonicalValues(
      [variavel("Valor total", "valor_total", "contract.totalAmount", "money"), variavel("Mensalidade", "mensalidade", "contract.monthlyAmount", "money")],
      partiesFromClient(null),
      t
    );
    expect(c.values["Valor total"]).toBe("3.000,00");
    // R$ 3.000 total NUNCA vira "R$ 3.000 por mês": mensalidade num TCV é conflito.
    expect(c.values["Mensalidade"]).toBeUndefined();
    expect(c.conflicts[0].message).toMatch(/mensalidade/i);
  });

  it("TCV antecipado em 3 parcelas é bloqueado", () => {
    const t = termos({ modality: "TCV", monthlyCents: null, upfrontPayment: true });
    expect(validateCommercialTerms(t).map((i) => i.code)).toContain("TCV_UPFRONT_INSTALLMENTS");
  });

  it("mensalidade × parcelas diferente do total é bloqueado", () => {
    const t = termos({ monthlyCents: 150000 });
    expect(validateCommercialTerms(t).map((i) => i.code)).toContain("MONTHLY_TOTAL_MISMATCH");
  });

  it("parcelas que não somam o total são bloqueadas", () => {
    const t = termos();
    t.schedule = t.schedule.map((s, i) => (i === 2 ? { ...s, amountCents: 120000 } : s));
    expect(validateCommercialTerms(t).map((i) => i.code)).toContain("SCHEDULE_TOTAL_MISMATCH");
  });

  it("preço total alterado (R$ 5.700 → R$ 3.000): total, parcelas e mensalidade acompanham", () => {
    const antes = termos({ totalCents: 570000, monthlyCents: 190000 });
    expect(validateCommercialTerms(antes).filter((i) => i.severity === "BLOCKER")).toEqual([]);
    const depois = reviseTotal(antes, 300000);
    expect(depois.totalCents).toBe(300000);
    expect(depois.monthlyCents).toBe(100000);
    expect(depois.schedule.map((s) => s.amountCents)).toEqual([100000, 100000, 100000]);
    expect(depois.schedule.map((s) => s.originalDueDate)).toEqual(antes.schedule.map((s) => s.originalDueDate));
    expect(validateCommercialTerms(depois).filter((i) => i.severity === "BLOCKER")).toEqual([]);
  });

  it("total que não divide em parcelas iguais: resíduo na última, sem mensalidade inventada", () => {
    const depois = reviseTotal(termos(), 100000);
    expect(depois.schedule.map((s) => s.amountCents)).toEqual([33333, 33333, 33334]);
    expect(depois.monthlyCents).toBeNull();
    expect(validateCommercialTerms(depois).map((i) => i.code)).toContain("MONTHLY_MISSING");
  });

  it("centavos: parse e formatação exatos", () => {
    expect(parseCents("1.300,00")).toBe(130000);
    expect(parseCents("R$ 3.900")).toBe(390000);
    expect(parseCents("0,1")).toBe(10);
    expect(parseCents("")).toBeNull();
    expect(formatCentsPlain(130000)).toBe("1.300,00");
    expect(splitCents(390000, 3)).toEqual([130000, 130000, 130000]);
  });
});

describe("C08 — data de assinatura ≠ início da prestação", () => {
  it("cada variável recebe a própria data", () => {
    const vars = [
      variavel("Data de assinatura", "data_de_assinatura", "contract.signatureDate", "date"),
      variavel("Data de início", "data_de_inicio", "contract.startDate", "date"),
      variavel("Data de término", "data_de_termino", "contract.endDate", "date"),
    ];
    const { values } = canonicalValues(vars, partiesFromClient(null), termos());
    expect(values).toEqual({
      "Data de assinatura": "10/10/2026",
      "Data de início": "15/10/2026",
      "Data de término": "14/01/2027",
    });
  });

  it("mapeamento antigo gravado (assinatura → início) é corrigido na leitura", () => {
    expect(effectiveField({ key: "data_de_assinatura", clientField: "contract.startDate" })).toBe("contract.signatureDate");
    expect(effectiveField({ key: "data_de_inicio", clientField: "contract.startDate" })).toBe("contract.startDate");
  });

  it("assinatura depois do início é alerta, não bloqueio", () => {
    const issues = validateCommercialTerms(termos({ signatureDate: "2026-10-20" }));
    expect(issues.find((i) => i.code === "SIGNATURE_AFTER_START")?.severity).toBe("WARNING");
  });
});

describe("C07 — empresa e representante separados; CPF ≠ CNPJ", () => {
  const cliente = {
    name: "Ótica Teste", legalName: "Ótica Teste LTDA", document: CNPJ_TESTE, email: "contato@teste.local",
    phone: "71999990000", address: "Rua A, 1", legalRepresentative: "Maria Teste", city: "Salvador", state: "BA",
    segment: "Ótica", paymentDay: 10,
  };

  it("dígitos verificadores", () => {
    expect(isValidCpf(CPF_TESTE)).toBe(true);
    expect(isValidCpf("52998224724")).toBe(false);
    expect(isValidCpf("11111111111")).toBe(false);
    expect(isValidCnpj(CNPJ_TESTE)).toBe(true);
    expect(isValidCnpj("11222333000182")).toBe(false);
  });

  it("{{CPF}} nunca recebe o CNPJ da empresa (nem com o mapeamento antigo gravado)", () => {
    const cpfLegado = variavel("CPF", "cpf", "client.document", "document");
    expect(effectiveField(cpfLegado)).toBe("representative.cpf");
    expect(prefillValue(cpfLegado, cliente)).toBe("");
    const cnpj = variavel("CNPJ", "cnpj", "client.document", "document");
    expect(prefillValue(cnpj, cliente)).toBe("11.222.333/0001-81");
    // CPF/CNPJ genérico continua sendo do contratante.
    expect(effectiveField(variavel("CPF/CNPJ", "cpf_cnpj", "client.document"))).toBe("client.document");
  });

  it("representante herda só o nome do cadastro; CPF e e-mail de assinatura começam vazios", () => {
    const p = partiesFromClient(cliente);
    expect(p.company.legalName).toBe("Ótica Teste LTDA");
    expect(p.company.tradeName).toBe("Ótica Teste");
    expect(p.representative).toEqual({ name: "Maria Teste", cpf: "", email: "", phone: "", role: "" });
  });

  it("CNPJ digitado no CPF do representante é bloqueado com mensagem própria", () => {
    const p = partiesFromClient(cliente);
    p.representative.cpf = CNPJ_TESTE;
    expect(validateParties(p).map((i) => i.code)).toContain("REPRESENTATIVE_CPF_IS_CNPJ");
    p.representative.cpf = CPF_TESTE;
    expect(validateParties(p).filter((i) => i.severity === "BLOCKER")).toEqual([]);
  });

  it("preço, prazo e data não são mais pré-preenchidos (nem pelos metadados do modelo, nem por 'hoje')", () => {
    expect(prefillValue(variavel("Valor total", "valor_total", "contract.totalAmount", "money"), cliente)).toBe("");
    expect(prefillValue(variavel("Data de início", "data_de_inicio", "contract.startDate", "date"), cliente)).toBe("");
    expect(prefillValue(variavel("Vencimento", "vencimento", "contract.dueDay", "number"), cliente)).toBe("");
  });
});

describe("C06 — trocar o cliente não mistura dados", () => {
  const vars = [
    variavel("Razão social", "razao_social", "client.legalName"),
    variavel("Endereço", "endereco", "client.address"),
    variavel("Representante", "representante_legal", "client.legalRepresentative"),
    variavel("Observação do cliente", "observacao_do_cliente", null),
    variavel("Plataformas", "plataformas", null), // livre, comercial
  ];
  const A = { name: "A", legalName: "A LTDA", document: CNPJ_TESTE, email: "a@a.local", phone: null, address: "Rua de A", legalRepresentative: "Ana", city: "X", state: "BA", segment: null, paymentDay: null };
  const B = { name: "B", legalName: "B LTDA", document: null, email: null, phone: null, address: null, legalRepresentative: null, city: null, state: null, segment: null, paymentDay: null };

  it("valores livres cadastrais de A somem; comerciais livres ficam", () => {
    const next = valuesAfterClientChange(vars, {
      "Razão social": "A LTDA", "Endereço": "Rua de A", "Representante": "Ana",
      "Observação do cliente": "só de A", "Plataformas": "Meta Ads",
    });
    expect(next).toEqual({ Plataformas: "Meta Ads" });
  });

  it("partes recalculadas de B não guardam nada de A", () => {
    const pB = partiesFromClient(B);
    const { values } = canonicalValues(vars, pB, termos());
    expect(values["Razão social"]).toBe("B LTDA");
    expect(values["Endereço"]).toBe("");
    expect(values["Representante"]).toBe("");
    expect(JSON.stringify(pB)).not.toMatch(/Rua de A|Ana|A LTDA|11222333000181/);
  });
});

describe("C19 — formulário público só pergunta dados cadastrais", () => {
  it("campos comerciais (mapeados ou com cara de comerciais) ficam fora", () => {
    const publicas = [
      variavel("Razão social", "razao_social", "client.legalName"),
      variavel("CPF", "cpf", "client.document", "document"),
      variavel("Cargo", "cargo_do_representante", "representative.role"),
      variavel("Nome do responsável pelo marketing", "nome_do_responsavel_pelo_marketing", null),
    ];
    const comerciais = [
      variavel("Valor total", "valor_total", "contract.totalAmount", "money"),
      variavel("Prazo", "prazo", "contract.durationMonths", "number"),
      variavel("Data de início", "data_de_inicio", "contract.startDate", "date"),
      variavel("Valor", "valor", null, "money"),
      variavel("Plataformas do escopo", "plataformas_do_escopo", null),
      variavel("Renovação", "renovacao", null),
      variavel("Quantidade de criativos", "quantidade_de_criativos", null, "number"),
    ];
    expect(publicas.every(isPublicFormVariable)).toBe(true);
    expect(comerciais.filter(isPublicFormVariable).map((v) => v.rawName)).toEqual([]);
  });
});

describe("composição: o texto sai da ficha, não do que o navegador mandou", () => {
  it("valor digitado para variável mapeada é ignorado; obrigatória vazia bloqueia", () => {
    const vars = [
      variavel("Valor total", "valor_total", "contract.totalAmount", "money"),
      variavel("Razão social", "razao_social", "client.legalName"),
      variavel("Cláusula extra", "clausula_extra", null),
    ];
    const p = partiesFromClient({ name: "X", legalName: "X LTDA", document: null, email: null, phone: null, address: null, legalRepresentative: null, city: null, state: null });
    const r = composeContract(vars, p, termos(), { "Valor total": "1,00", "Cláusula extra": "" });
    expect(r.values["Valor total"]).toBe("3.900,00");
    expect(r.blocking.some((b) => b.includes("Cláusula extra"))).toBe(true);
    const ok = composeContract(vars, p, termos(), { "Cláusula extra": "texto" });
    expect(ok.blocking).toEqual([]);
  });
});

describe("documento gerado: transições e exclusão", () => {
  it("assinado só arquiva; cancelado/arquivado nunca viram assinado", () => {
    expect(allowedGeneratedTransitions("SIGNED")).toEqual(["ARCHIVED"]);
    expect(canTransitionGenerated("CANCELED", "SIGNED")).toBe(false);
    expect(canTransitionGenerated("ARCHIVED", "SIGNED")).toBe(false);
    expect(canTransitionGenerated("SIGNED", "GENERATED")).toBe(false);
    expect(canTransitionGenerated("GENERATED", "SENT")).toBe(true);
  });

  it("assinado ou versão do dossiê não é excluído fisicamente", () => {
    expect(deleteBlockReason("SIGNED", false)).toMatch(/arquive/);
    expect(deleteBlockReason("GENERATED", true)).toMatch(/versão do dossiê/);
    expect(deleteBlockReason("GENERATED", false)).toBeNull();
  });
});
