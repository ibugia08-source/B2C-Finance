import { describe, expect, it } from "vitest";
import { mapPages, normalized } from "@/lib/contract-edit/mapping";
import { planEdit } from "@/lib/contract-edit/plan";
import { partesTeste, termosRegressao } from "./support/contracts";
const state = () => ({ parties: partesTeste(), terms: termosRegressao(), freeValues: {}, overrides: [], holidays: ["2026-11-10"] });
const target = (text: string, location = "corpo §1") => ({ text, location, label: text });
const box = (text: string) => ({ text, x: 20, y: 30, width: 200, height: 12 });
const page = (items: ReturnType<typeof box>[], n = 1) => ({ page: n, width: 600, height: 800, items });
describe("mapa literal de clique no documento", () => {
  it("mapeia texto quebrado em runs sem alterar posição/layout", () => {
    const pages = mapPages([page([box("Prazo: "), box("três meses.")])], [target("Prazo: três meses.")]);
    expect(pages[0].boxes).toHaveLength(2); expect(pages[0].boxes[0]).toEqual({ ...box("Prazo: "), location: "corpo §1" });
  });
  it("normaliza espaços/quebras e aspas, sem procurar por semelhança", () => {
    expect(normalized('“Novo\u00a0nome”')).toBe('"Novonome"');
    expect(mapPages([page([box("Prazo: tres meses.")])], [target("Prazo: três meses.")])[0].boxes).toEqual([]);
  });
  it("duplicata no DOCX ou PDF não escolhe um parágrafo arbitrário", () => {
    expect(mapPages([page([box("Texto repetido")])], [target("Texto repetido"), target("Texto repetido", "corpo §2")])[0].boxes).toEqual([]);
    expect(mapPages([page([box("Texto repetido"), box("Texto repetido")])], [target("Texto repetido")])[0].boxes).toEqual([]);
  });
  it("parágrafo atravessa páginas removendo apenas cabeçalho exato conhecido", () => {
    const p = mapPages([page([box("Texto com ")]), page([box("Cabeçalho do contrato"), box("continuação.")], 2)], [target("Texto com continuação.")], ["Cabeçalho do contrato"]);
    expect(p.map((x) => x.boxes.length)).toEqual([1,1]); expect(p[1].boxes[0].text).toBe("continuação.");
  });
  it("linha com dois parágrafos e texto desconhecido não ganha alvo errado", () => {
    expect(mapPages([page([box("Nome A Nome B"), box("Desconhecido")])], [target("Nome A"),target("Nome B", "corpo §2")])[0].boxes).toEqual([]);
  });
});
describe("ajuste humano sem IA", () => {
  it("texto literal altera só o override, preserva original e outros dados", () => {
    const base = state(), original = structuredClone(base);
    const n = planEdit(base, "corpo §1", "Entrega semanal de relatórios.", "Entrega quinzenal de relatórios.", []);
    expect(n.overrides).toEqual([{ location: "corpo §1", before: "Entrega semanal de relatórios.", after: "Entrega quinzenal de relatórios.", clause: null }]);
    expect(n.terms).toEqual(base.terms); expect(base).toEqual(original);
  });
  it("nome vinculado muda a parte, sem literal solto na ficha", () => {
    const n = planEdit(state(), "corpo §1", "Empresa Ótica Teste.", "Empresa Cliente Corrigido.", [{ field: "client.name", value: "Ótica Teste", label: "Cliente" }]);
    expect(n.parties.company.tradeName).toBe("Cliente Corrigido"); expect(n.overrides).toEqual([]);
  });
  it("dia de vencimento muda todas as parcelas nos mesmos meses, com feriado preservado", () => {
    const b = state(); b.terms.businessDayRule = "NEXT_BUSINESS_DAY";
    const n = planEdit(b, "corpo §1", "Vencimento dia 25.", "Vencimento dia 10.", [{ field: "contract.dueDay", value: "25", label: "Dia" }]);
    expect(n.terms.dueDay).toBe(10); expect(n.terms.schedule.map((x) => x.originalDueDate)).toEqual(["2026-10-10","2026-11-10","2026-12-10"]);
    expect(n.terms.schedule[1].adjustedDueDate).toBe("2026-11-11"); expect(n.terms.totalCents).toBe(b.terms.totalCents);
  });
  it("início recalcula término e períodos, mantém valores e vencimentos", () => {
    const b = state(), n = planEdit(b, "corpo §1", "Início 15/10/2026.", "Início 20/10/2026.", [{ field: "contract.startDate", value: "15/10/2026", label: "Início" }]);
    expect(n.terms.endDate).toBe("2027-01-19"); expect(n.terms.schedule[0].originalDueDate).toBe(b.terms.schedule[0].originalDueDate);
    expect(n.terms.schedule[0].servicePeriodStart).toBe("2026-10-20");
  });
  it("nova correção do mesmo parágrafo mantém before original", () => {
    const b = state() as any; b.overrides=[{ location: "corpo §1", before: "Original.", after: "Primeiro ajuste.", clause: null }];
    expect(planEdit(b, "corpo §1", "Primeiro ajuste.", "Segundo ajuste.", []).overrides).toEqual([{ location: "corpo §1", before: "Original.", after: "Segundo ajuste.", clause: null }]);
  });
  it.each(["", "Texto\ncom quebra", "Nova {{variável}}"])("recusa formato %j", (after) => { expect(() => planEdit(state(), "corpo §1", "Texto anterior.", after, [])).toThrow(); });
  it("mudança misturada em campo e cláusula pede separação em vez de divergir texto e ficha", () => {
    expect(() => planEdit(state(), "corpo §1", "Vencimento dia 25.", "Novo vencimento todo dia 10.", [{ field: "contract.dueDay", value: "25", label: "Dia" }])).toThrow(/um dado vinculado/);
  });
  it("dia inválido e data inexistente não são aplicados", () => {
    expect(() => planEdit(state(), "corpo §1", "Vencimento dia 25.", "Vencimento dia 42.", [{ field: "contract.dueDay", value: "25", label: "Dia" }])).toThrow(/1 e 31/);
    expect(() => planEdit(state(), "corpo §1", "Início 15/10/2026.", "Início 30/02/2026.", [{ field: "contract.startDate", value: "15/10/2026", label: "Início" }])).toThrow();
  });
});
