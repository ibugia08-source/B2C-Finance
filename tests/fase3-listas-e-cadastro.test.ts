import { describe, it, expect } from "vitest";
import {
  nomeComModalidade,
  ordenarClientesAtivos,
  textoClientesAtivos,
  linhasRecebimentosDoMes,
  textoRecebimentosDoMes,
  separarPagouFalta,
  textoPagouFalta,
  rotuloDaCompetencia,
  exportacaoDoMes,
} from "@/lib/listas-israel";
import { pendenciasDeCadastro, type EntradaCadastro } from "@/lib/services/data-quality";
import { agruparAtrasados } from "@/lib/services/inicio";
import { NAV_AREAS, visibleAreas, type UserLike } from "@/components/nav-items";
import { mesAtual } from "@/lib/month-param";

/**
 * FASE 3 — funções puras da interface (plano de reestruturação §6.2/§6.3):
 * listas no formato do Israel, sinalização de cadastro incompleto, agrupamento
 * dos atrasados do Início e a ordem do menu.
 */

describe("listas do Israel — nome com modalidade", () => {
  it('prefixa "TCV - " e "MRR - "', () => {
    expect(nomeComModalidade("Ótica Bela", "TCV")).toBe("TCV - Ótica Bela");
    expect(nomeComModalidade("  The   Burger ", "mrr")).toBe("MRR - The Burger");
  });
  it("sem modalidade não inventa prefixo", () => {
    expect(nomeComModalidade("Costa", null)).toBe("Costa");
    expect(nomeComModalidade("Costa", "OUTRO")).toBe("Costa");
  });
  it("ordena TCV, depois MRR, depois sem modalidade; A→Z dentro de cada grupo", () => {
    const r = ordenarClientesAtivos([
      { nome: "Zeta", modalidade: "MRR", valor: 1 },
      { nome: "beta", modalidade: "TCV", valor: 1 },
      { nome: "Alfa", modalidade: "MRR", valor: 1 },
      { nome: "Nada", modalidade: null, valor: null },
      { nome: "Ágata", modalidade: "TCV", valor: 1 },
    ]);
    expect(r.map((c) => c.nome)).toEqual(["Ágata", "beta", "Alfa", "Zeta", "Nada"]);
  });
  it("texto para copiar traz título, linhas e totais", () => {
    const t = textoClientesAtivos(
      [
        { nome: "A", modalidade: "MRR", valor: 1000 },
        { nome: "B", modalidade: "TCV", valor: 6000 },
      ],
      "2026-12"
    );
    const linhas = t.split("\n");
    expect(linhas[0]).toBe("Clientes ativos — dezembro/2026 (2)");
    expect(t).toContain("TCV - B — R$ 6.000,00");
    expect(t).toContain("MRR - A — R$ 1.000,00");
    expect(t.indexOf("TCV - B")).toBeLessThan(t.indexOf("MRR - A"));
    expect(t).toContain("MRR: 1 cliente(s) · R$ 1.000,00/mês");
    // Sem espaço não separável: cola limpo no WhatsApp.
    expect(t).not.toMatch(/ /);
  });
});

describe("listas do Israel — recebimentos do mês", () => {
  const r = {
    esperado: 10000,
    recebidoReferenteAoMes: 7000,
    recuperacaoInadimplentes: 500,
    outrosRecebimentos: { total: 250 },
    inadimplentes: 1000,
    aindaAberto: 2000,
  };
  it("seis linhas na ordem pedida", () => {
    expect(linhasRecebimentosDoMes(r).map((l) => l.rotulo)).toEqual([
      "Esperado",
      "Recebido referente ao mês",
      "Recuperação de inadimplentes",
      "Outros recebimentos",
      "Inadimplentes",
      "Ainda aberto",
    ]);
  });
  it("texto com os valores formatados", () => {
    const t = textoRecebimentosDoMes(r, "2026-11");
    expect(t.split("\n")[0]).toBe("Recebimentos — novembro/2026");
    expect(t).toContain("Esperado: R$ 10.000,00");
    expect(t).toContain("Ainda aberto: R$ 2.000,00");
  });
  it("rótulo e links de exportação de um mês", () => {
    expect(rotuloDaCompetencia("2026-02")).toBe("fevereiro/2026");
    const e = exportacaoDoMes("pagou-falta-mes", 2026, 2);
    expect(e.csv).toBe("/relatorios/pagou-falta-mes/export?formato=csv&date=2026-02-01_2026-02-28&preset=custom");
    expect(e.pdf).toContain("/relatorios/pagou-falta-mes/pdf?date=2026-02-01_2026-02-28");
  });
});

describe("listas do Israel — quem pagou / quem falta", () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  const base = { modalidade: "MRR", dueDate: d("2026-12-10") };
  it("agrupa por cliente: pagou só quando não sobra saldo; parcial é falta", () => {
    const r = separarPagouFalta([
      { ...base, clientId: "a", nome: "Ana", amount: 100, paidTotal: 100, status: "PAID" },
      { ...base, clientId: "b", nome: "Bia", amount: 100, paidTotal: 40, status: "PARTIAL", dueDate: d("2026-12-05") },
      { ...base, clientId: "c", nome: "Caio", amount: 200, paidTotal: 0, status: "OVERDUE", dueDate: d("2026-12-01") },
      { ...base, clientId: "a", nome: "Ana", amount: 50, paidTotal: 50, status: "PAID" },
      // Fora: removida do mês e renegociada.
      { ...base, clientId: "d", nome: "Dino", amount: 300, paidTotal: 0, status: "CANCELED" },
      { ...base, clientId: "e", nome: "Eva", amount: 300, paidTotal: 0, status: "RENEGOTIATED" },
    ]);
    expect(r.pagaram.map((p) => [p.nome, p.pago])).toEqual([["Ana", 150]]);
    // Faltam: do vencimento mais antigo para o mais novo.
    expect(r.faltam.map((f) => [f.nome, f.saldo])).toEqual([["Caio", 200], ["Bia", 60]]);
    const t = textoPagouFalta(r, "2026-12");
    expect(t).toContain("Pagaram (1) · R$ 150,00");
    expect(t).toContain("Faltam (2) · R$ 260,00");
    expect(t).toContain("• MRR - Bia — R$ 60,00 (vence 05/12/2026)");
  });
  it("centavo de arredondamento não deixa ninguém devendo", () => {
    const r = separarPagouFalta([
      { ...base, clientId: "a", nome: "Ana", amount: 100, paidTotal: 99.995, status: "PARTIAL" },
    ]);
    expect(r.faltam).toHaveLength(0);
    expect(r.pagaram).toHaveLength(1);
  });
});

describe("cadastro incompleto — só sinaliza", () => {
  const ok: EntradaCadastro = {
    status: "ACTIVE", modality: "TCV", monthlyValue: null, totalContractValue: 6000,
    contractMonths: 6, contractIndefinite: false, paymentDay: null, desde: "2025-03-10",
  };
  const codigos = (e: EntradaCadastro) => pendenciasDeCadastro(e).map((p) => p.codigo);

  it("cadastro completo não gera pendência", () => {
    expect(codigos(ok)).toEqual([]);
  });
  it("TCV de R$ 1 é sinalizado", () => {
    expect(codigos({ ...ok, totalContractValue: 1 })).toContain("TCV_VALOR_SIMBOLICO");
    expect(codigos({ ...ok, totalContractValue: null })).toContain("TCV_VALOR_SIMBOLICO");
  });
  it('"cliente desde" igual à importação de 04/09/2026 (ou de um lote do cliente)', () => {
    expect(codigos({ ...ok, desde: "2026-09-04" })).toContain("DESDE_IGUAL_IMPORTACAO");
    expect(codigos({ ...ok, desde: "2026-10-01", diasDeImportacao: ["2026-10-01"] })).toContain(
      "DESDE_IGUAL_IMPORTACAO"
    );
    expect(codigos({ ...ok, desde: null })).toContain("SEM_DATA_DE_INICIO");
  });
  it("duração ausente no TCV e vencimento ausente no MRR", () => {
    expect(codigos({ ...ok, contractMonths: null })).toContain("TCV_SEM_PRAZO");
    expect(codigos({ ...ok, contractMonths: null, contractIndefinite: true })).not.toContain("TCV_SEM_PRAZO");
    const mrr = { ...ok, modality: "MRR", monthlyValue: 800, totalContractValue: null, paymentDay: null };
    expect(codigos(mrr)).toEqual(["MRR_SEM_VENCIMENTO"]);
    expect(codigos({ ...mrr, paymentDay: 10, monthlyValue: 0 })).toEqual(["MRR_SEM_VALOR"]);
  });
  it("cliente que não gera receita (perdido, prospecção) não entra", () => {
    expect(codigos({ ...ok, status: "CHURNED", totalContractValue: 1 })).toEqual([]);
    expect(codigos({ ...ok, status: "PROSPECT", desde: null })).toEqual([]);
  });
});

describe("Início — atrasados por cliente", () => {
  const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
  it("soma por cliente, marca meses anteriores e ordena pelo maior saldo", () => {
    const r = agruparAtrasados(
      [
        { clientId: "a", nome: "Ana", saldo: 100, dueDate: d("2026-12-05"), competenceYear: 2026, competenceMonth: 12 },
        { clientId: "a", nome: "Ana", saldo: 300, dueDate: d("2026-10-05"), competenceYear: 2026, competenceMonth: 10 },
        { clientId: "b", nome: "Bia", saldo: 250, dueDate: d("2026-12-01"), competenceYear: 2026, competenceMonth: 12 },
        { clientId: "c", nome: "Caio", saldo: 0, dueDate: d("2026-12-01"), competenceYear: 2026, competenceMonth: 12 },
      ],
      { year: 2026, month: 12 }
    );
    expect(r.map((c) => [c.nome, c.saldo, c.mesesAnteriores, c.cobrancas])).toEqual([
      ["Ana", 400, true, 2],
      ["Bia", 250, false, 1],
    ]);
    expect(r[0].vencimentoMaisAntigo.toISOString().slice(0, 10)).toBe("2026-10-05");
  });
});

describe("menu na ordem do uso real (Fase 3, plano 6.1)", () => {
  const admin: UserLike = { name: "A", email: "a@x", role: "ADMIN", permissions: [] };
  it("ordem das áreas", () => {
    expect(NAV_AREAS.map((a) => a.label)).toEqual([
      "Início", "Recebimentos", "Clientes", "Inadimplência", "Contas a Pagar",
      "Folha", "Caixa", "Relatórios", "Comercial", "Avançado", "Sistema",
    ]);
  });
  it("barra inferior do celular: 4 atalhos (+ Mais)", () => {
    const primarias = visibleAreas(admin).filter((a) => a.primary).map((a) => a.href);
    expect(primarias).toEqual(["/dashboard", "/cobrancas", "/clientes", "/despesas"]);
  });
  it("Comercial mostra Contratos e Renovações; Upsell/Serviços/Planos seguem ocultos", () => {
    const com = visibleAreas(admin).find((a) => a.key === "comercial")!;
    expect(com.pages.map((p) => p.href)).toEqual(["/contratos", "/renovacoes"]);
  });
  it("RBAC continua: sem permissão, a área some", () => {
    const u: UserLike = { name: "U", email: "u@x", role: "USER", permissions: ["clientes.visualizar"] };
    const keys = visibleAreas(u).map((a) => a.key);
    expect(keys).toContain("clientes");
    expect(keys).not.toContain("pagar");
    expect(keys).not.toContain("folha");
  });
});

describe("mês corrente sem depender do fuso da máquina (hidratação)", () => {
  it("31/12 às 22h na Bahia (01/01 01:00 UTC) ainda é dezembro", () => {
    expect(mesAtual(new Date("2027-01-01T01:00:00.000Z"))).toEqual({ year: 2026, month: 12 });
  });
});
