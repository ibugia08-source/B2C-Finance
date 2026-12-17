import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { installMiniDom, byTestId, byText, click, fieldByLabel, type, type MiniElement } from "./support/mini-dom";
import { computeEndDate, deriveEndDate, isContractDate, validateCommercialTerms, withDerivedEnd, type CommercialTerms } from "@/lib/contracts/terms";
import { TermsSchema } from "@/lib/contracts/input";

/**
 * DATA DIGITADA PELA METADE NA GERAÇÃO (26/10/2026, bloqueio do ensaio de UX). O input de data entrega o ano
 * PARCIAL enquanto a pessoa digita 2026 ("0002-03-01", "0020-03-01", "0202-03-01"). Antes, "0202-11-01" + 4
 * meses virava a chave "203-03-01" e `addDays` lançava `RangeError: Data inválida: 203-03-01` no cálculo
 * derivado — a página inteira caía. Agora: data incompleta ou fora de 2000–2100 deixa término e cronograma
 * PENDENTES, preserva os campos e deixa concluir; o servidor recusa datas absurdas; erros reais continuam a lançar.
 * Dados fictícios.
 */

const PARCIAIS = ["0002-03-01", "0020-03-01", "0202-03-01", "0202-11-01"];

describe("domínio: término derivado com início incompleto", () => {
  it.each([3, 4])("prazo %i meses: ano parcial → término pendente, sem lançar; 2026 → calculado", (meses) => {
    for (const p of PARCIAIS) {
      expect(() => deriveEndDate(p, String(meses), "MONTH")).not.toThrow();
      expect(deriveEndDate(p, String(meses), "MONTH")).toBe("");
      expect(withDerivedEnd({ startDate: "", durationValue: String(meses), durationUnit: "MONTH" as const, endDate: "2026-05-31" }, { startDate: p }).endDate).toBe("");
    }
    expect(deriveEndDate("2026-03-01", String(meses), "MONTH")).toBe(meses === 3 ? "2026-05-31" : "2026-06-30");
  });

  it("apagar a data e datas inválidas → término vazio, nunca exceção", () => {
    for (const d of ["", "2026-02-30", "2026-13-01", "2026-00-10", "abc", "20261-03-01", "2101-01-01", "1999-12-31"]) {
      expect(deriveEndDate(d, "3", "MONTH")).toBe("");
      expect(deriveEndDate(d, "30", "DAY")).toBe("");
    }
  });

  it("fim de mês e ano bissexto continuam exatos", () => {
    expect(deriveEndDate("2026-01-31", "1", "MONTH")).toBe("2026-02-28");
    expect(deriveEndDate("2028-01-31", "1", "MONTH")).toBe("2028-02-29");
    expect(deriveEndDate("2027-11-30", "3", "MONTH")).toBe("2028-02-29");
    expect(deriveEndDate("2028-02-29", "12", "MONTH")).toBe("2029-02-28");
    expect(deriveEndDate("2028-02-01", "29", "DAY")).toBe("2028-02-29");
    expect(deriveEndDate("2100-12-01", "1", "MONTH")).toBe("2100-12-31");
  });

  it("chave sempre com ano de 4 dígitos: o caso que derrubava a tela agora é aritmética correta", () => {
    expect(computeEndDate("0202-11-01", 4, "MONTH")).toBe("0203-02-28");
  });

  it("erros reais NÃO são mascarados: entrada inválida direta no cálculo ainda lança", () => {
    expect(() => computeEndDate("2026-02-30", 3, "MONTH")).toThrow(RangeError);
    expect(() => computeEndDate("203-03-01", 3, "MONTH")).toThrow(/Data inválida: 203-03-01/);
    expect(() => computeEndDate("2026-03-01", 0, "MONTH")).toThrow(RangeError);
  });

  it("intervalo do contrato: 2000–2100", () => {
    expect(isContractDate("2000-01-01")).toBe(true);
    expect(isContractDate("2100-12-31")).toBe(true);
    for (const d of ["1999-12-31", "2101-01-01", "0202-03-01", "2026-02-29", null, 20260301]) expect(isContractDate(d)).toBe(false);
  });
});

const TERMOS: CommercialTerms = {
  modality: "MRR", totalCents: 390_000, monthlyCents: 130_000, installmentCount: 3, upfrontPayment: false, signatureDate: null,
  startDate: "2026-03-01", durationValue: 3, durationUnit: "MONTH", endDate: "2026-05-31", dueDay: 10, businessDayRule: "NONE",
  renewalPolicy: "NONE", renewalNoticeDays: null, paymentMethods: [],
  schedule: [1, 2, 3].map((n) => ({ sequence: n, amountCents: 130_000, originalDueDate: `2026-0${n + 2}-10`, adjustedDueDate: `2026-0${n + 2}-10`, servicePeriodStart: null, servicePeriodEnd: null })),
};

describe("servidor: datas absurdas recusadas", () => {
  it("TermsSchema aceita 2026 e recusa ano parcial, fora do intervalo e dia inexistente", () => {
    expect(TermsSchema.safeParse(TERMOS).success).toBe(true);
    const msg = (o: Partial<CommercialTerms>) => {
      const r = TermsSchema.safeParse({ ...TERMOS, ...o });
      return r.success ? null : r.error.issues.map((i) => i.message).join(" | ");
    };
    expect(msg({ startDate: "0202-03-01" })).toMatch(/fora do intervalo aceito \(ano entre 2000 e 2100\)/);
    expect(msg({ endDate: "2101-01-01" })).toMatch(/fora do intervalo/);
    expect(msg({ signatureDate: "0020-03-01" })).toMatch(/Data inválida \(use AAAA-MM-DD\)/); // Date.UTC(20) não é o ano 20
    expect(msg({ startDate: "2026-02-30" })).toMatch(/Data inválida \(use AAAA-MM-DD\)/);
    expect(msg({ schedule: [{ ...TERMOS.schedule[0], originalDueDate: "0202-03-10" }, ...TERMOS.schedule.slice(1)] })).toMatch(/fora do intervalo/);
  });

  it("validação de coerência bloqueia (não lança) com datas fora do intervalo", () => {
    const codigos = (o: Partial<CommercialTerms>) => validateCommercialTerms({ ...TERMOS, ...o }).filter((i) => i.severity === "BLOCKER").map((i) => i.code);
    expect(codigos({})).toEqual([]);
    expect(codigos({ startDate: "0202-03-01" })).toContain("START_INVALID");
    expect(codigos({ endDate: "0203-02-28" })).toContain("END_INVALID");
    expect(codigos({ signatureDate: "1999-12-31" })).toContain("SIGNATURE_INVALID");
    expect(codigos({ schedule: [{ ...TERMOS.schedule[0], originalDueDate: "0202-03-10", adjustedDueDate: "0202-03-10" }, ...TERMOS.schedule.slice(1)] })).toContain("SCHEDULE_DATE_INVALID");
  });
});

// ===========================================================================
// Componente DE VERDADE: GenerateWizard montado (react-dom/client + mini-DOM)
// ===========================================================================

installMiniDom();

const mocks = vi.hoisted(() => ({ push: vi.fn(), gerar: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn(), push: mocks.push, replace: vi.fn(), back: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("next/link", async () => {
  const { createElement } = await import("react");
  return { default: ({ href, children, ...p }: any) => createElement("a", { href, ...p }, children) };
});
vi.mock("@/lib/actions/contract-intake", () => ({ createClientFromIntakeAction: vi.fn() }));
vi.mock("@/lib/actions/contract-preparation", () => ({ saveGenerationDraftAction: vi.fn(async () => ({ ok: true, revision: 1, savedAt: new Date().toISOString() })), discardGenerationDraftAction: vi.fn(), searchClientsForContractAction: vi.fn(), clientForContractAction: vi.fn(), updateClientFromContractAction: vi.fn() }));
vi.mock("@/lib/actions/contract-templates", () => ({ generateContractFromTemplate: mocks.gerar }));

let React: typeof import("react");
let ReactDOM: typeof import("react-dom/client");
let GenerateWizard: typeof import("@/app/contratos/[id]/gerar/generate-wizard").GenerateWizard;

beforeAll(async () => {
  React = await import("react");
  ReactDOM = await import("react-dom/client");
  ({ GenerateWizard } = await import("@/app/contratos/[id]/gerar/generate-wizard"));
});

const act = async (fn: () => unknown) => {
  await (React as any).act(async () => {
    await fn();
  });
};

let roots: { root: any }[] = [];
afterEach(async () => {
  for (const r of roots) await act(() => r.root.unmount());
  roots = [];
  mocks.push.mockReset();
  mocks.gerar.mockReset();
});

const PARTES = {
  company: { tradeName: "Fantasia Fictícia", legalName: "Empresa Fictícia LTDA", documentNumber: "11222333000181", email: "contato@ficticia.teste", phone: "7130000000", address: "Rua Fictícia, 10", postalCode: "40000000", city: "Cidade Fictícia", state: "BA", segment: "Segmento" },
  representative: { name: "Pessoa Fictícia", cpf: "52998224725", email: "assinatura@ficticia.teste", phone: "71999990000", role: "sócia" },
};
const TEMPLATE = { id: "tpl-1", name: "Modelo Fictício", description: null, commercialType: null, variables: [], blocks: [], templateVersion: 1 };
const CLIENTE = { id: "cli-1", name: "Cliente Fictício", legalName: "Empresa Fictícia LTDA", document: "11222333000181", email: "contato@ficticia.teste", phone: null, address: null, legalRepresentative: null, city: null, state: null, segment: null, paymentDay: null };
const caso = () => ({ id: "case-forms-1", title: "Forms — Empresa Fictícia", origin: "FORM", currentVersionNumber: 0, parties: structuredClone(PARTES), terms: null, values: {} });

async function montar() {
  const el = (globalThis as any).document.createElement("div") as MiniElement;
  (globalThis as any).document.body.appendChild(el);
  const root = ReactDOM.createRoot(el as any);
  await act(() => root.render(React.createElement(GenerateWizard, { template: TEMPLATE as any, clients: [CLIENTE], preselectedClientId: CLIENTE.id, caseData: caso() as any })));
  roots.push({ root });
  return el;
}
const campo = (el: MiniElement, rotulo: string) => fieldByLabel(el, new RegExp(`^${rotulo}`))!;
const termino = (el: MiniElement) => byTestId(el, "termino-calculado")!.textContent;
const pendente = (el: MiniElement) => byTestId(el, "termino-pendente")?.textContent ?? "";

describe("GenerateWizard montado: digitar o ano do início aos poucos não derruba a página", () => {
  it.each([3, 4])("prazo %i meses: 0002 → 0020 → 0202 → 2026; término pendente até a data completar; campos preservados; gera", async (meses) => {
    const erros = vi.spyOn(console, "error").mockImplementation(() => {});
    const el = await montar();
    // MRR usual: mensalidade e prazo em meses; total e parcelas são derivados (nada a redigitar).
    await act(() => type(campo(el, "Mensalidade"), "1.300,00"));
    await act(() => type(campo(el, "Prazo"), String(meses)));
    // Primeiro o que derrubava a tela (contraprova: sem a correção, a árvore some em "0202-03-01"); depois o aviso.
    const avisos: string[] = [];
    for (const parcial of ["0002-03-01", "0020-03-01", "0202-03-01"]) {
      await act(() => type(campo(el, "Início da prestação"), parcial));
      expect(byTestId(el, "termino-calculado"), `tela caiu em ${parcial}`).not.toBeNull();
      expect(termino(el)).toBe("—");
      expect(campo(el, "Início da prestação").value).toBe(parcial); // o que a pessoa digitou fica
      expect(campo(el, "Mensalidade").value).toBe("1.300,00");
      expect(campo(el, "Prazo").value).toBe(String(meses));
      avisos.push(pendente(el));
    }
    for (const a of avisos) expect(a).toMatch(/Complete a data de início \(dd\/mm\/aaaa, ano entre 2000 e 2100\)/);
    await act(() => type(campo(el, "Início da prestação"), "2026-03-01"));
    expect(termino(el)).toBe(meses === 3 ? "31/05/2026" : "30/06/2026");
    expect(byTestId(el, "termino-pendente")).toBeNull();
    // 1º vencimento também digitado aos poucos: cronograma só espera.
    await act(() => type(campo(el, "1º vencimento"), "0202-03-10"));
    expect(byTestId(el, "termino-calculado")).not.toBeNull();
    await act(() => type(campo(el, "1º vencimento"), "2026-03-10"));
    mocks.gerar.mockResolvedValue({ ok: true, id: "doc-1", caseId: "case-forms-1", versionId: "v-1" });
    await act(() => click(byText(el, "button", /Gerar e visualizar/)!));
    expect(mocks.gerar).toHaveBeenCalledTimes(1);
    const terms = JSON.parse(String((mocks.gerar.mock.calls[0][0] as FormData).get("terms")));
    expect(terms).toMatchObject({ startDate: "2026-03-01", endDate: meses === 3 ? "2026-05-31" : "2026-06-30", durationValue: meses, installmentCount: meses, monthlyCents: 130_000, totalCents: 130_000 * meses });
    expect(terms.schedule.map((s: any) => s.originalDueDate)).toEqual(["2026-03-10", "2026-04-10", "2026-05-10", "2026-06-10"].slice(0, meses));
    expect(erros.mock.calls.map((c) => String(c[0])).filter((m) => /RangeError|Data inválida|uncaught|error occurred/i.test(m))).toEqual([]);
    erros.mockRestore();
  });

  it("apagar a data, data inválida, fim de mês e bissexto na tela", async () => {
    const el = await montar();
    await act(() => type(campo(el, "Prazo"), "1"));
    await act(() => type(campo(el, "Início da prestação"), "2026-01-31"));
    expect(termino(el)).toBe("28/02/2026");
    await act(() => type(campo(el, "Início da prestação"), "2028-01-31"));
    expect(termino(el)).toBe("29/02/2028");
    await act(() => type(campo(el, "Início da prestação"), ""));
    expect(termino(el)).toBe("—");
    expect(pendente(el)).toMatch(/Informe início e prazo para calcular/);
    await act(() => type(campo(el, "Início da prestação"), "2026-02-30"));
    expect(termino(el)).toBe("—");
    await act(() => type(campo(el, "Início da prestação"), "2101-01-01"));
    expect(termino(el)).toBe("—");
    expect(pendente(el)).toMatch(/ano entre 2000 e 2100/);
    await act(() => type(campo(el, "Prazo"), "3"));
    await act(() => type(campo(el, "Início da prestação"), "2027-11-30"));
    expect(termino(el)).toBe("29/02/2028");
  });
});
