import { describe, expect, it } from "vitest";
import { readFileSync } from "fs";
import { join } from "path";
import { AGENT_CHAT_PROMPT, AGENT_OUTPUT_SCHEMA, AGENT_PROMPTS, AGENT_REGISTRY } from "@/lib/contract-automation/agent-assets.generated";
import { caminhoSeguro, MIN_QUOTE_CHARS, regraDeCitacao, regraDoProblema, validateAgentOutput, type OutputContext } from "@/lib/contract-automation/output";
import { correcaoDaTentativaAnterior } from "@/lib/contract-review/agent-context";
import { onVersionCreated, type Db } from "@/lib/contract-automation/engine";

/**
 * QUALIDADE DAS SAÍDAS DOS AGENTES — homologação de 21/10/2026.
 *
 * QUOTE_TOO_SHORT repetido nos dois dossiês (3 recusas pagas). A resposta
 * recusada não foi guardada inteira, então NÃO se presume qual citação foi
 * curta. O que se demonstra aqui é a divergência entre o que o modelo ouvia
 * e o que o backend exige:
 *  · prompts e política diziam "citação curta" e nunca o mínimo (8);
 *  · numa fonte fatiada, um local cujo trecho inteiro tem < 8 caracteres
 *    (célula "PIX", "1") era impossível de citar — o mínimo só era relaxado
 *    para a fonte INTEIRA, mas a conferência é no trecho do local;
 *  · a nova tentativa automática não recebia onde errou.
 * O mínimo NÃO muda; nenhuma citação é preenchida depois; nada dispensa a
 * validação.
 *
 * STALE/CONTEXT_CHANGED (dossiê do Forms): mudança LEGÍTIMA — o evento
 * version_created represado moveu o dossiê DRAFT → IN_REVIEW às 14:05:15, no
 * meio da reserva (contexto emitido 14:05:10 com DRAFT). As tarefas tinham sido
 * criadas antes pela tela ("pedir revisão"), que não movia o estado.
 */

const VID = "ver_1";
const DOC = `doc:${VID}`;
const variaveis = ["valor_total: R$ 1.500,00", "forma_pagamento: PIX", "parcelas: 1", "vigencia: 30 dias", "renovacao: não"].join("\n");
const ctx: OutputContext = {
  kind: "commercial_reviewer",
  versionId: VID,
  sources: { [VID]: variaveis, [DOC]: "Forma de pagamento: PIX.\nPIX\nO prazo de prestação é de 30 dias corridos." },
  currentValues: {},
  locations: { [DOC]: { "corpo §3": "Forma de pagamento: PIX.", "tabela §1": "PIX", "corpo §5": "O prazo de prestação é de 30 dias corridos." } },
};
function saida(evidencias: { sourceId: string; location: string; quote: string }[]) {
  return {
    agent: "commercial_reviewer", baseVersionId: VID, summary: "Revisão comercial.", sourcesUsed: [], extractedFields: [], changes: [],
    findings: [{
      code: "PAGAMENTO", severity: "INFO", findingType: "source_divergence", category: "commercial", target: "variables.forma_pagamento",
      description: "Conferência da forma de pagamento.", evidence: evidencias, impactB2C: "-", impactClient: "-", currentText: null, suggestedText: null, requiresHumanDecision: false,
    }],
    questions: [], limitations: [], readyForHumanReview: true,
  };
}
const codigos = (r: ReturnType<typeof validateAgentOutput>) => r.problems.map((p) => p.code);

describe("o modelo conhece a MESMA regra de citação que o backend confere", () => {
  it("toda instrução de agente (e do chat) traz a regra com o mínimo atual; nenhuma pede só 'citação curta'", () => {
    expect(AGENT_REGISTRY.version).toBe("b2c-contracts-4");
    for (const p of AGENT_REGISTRY.profiles) {
      expect(AGENT_PROMPTS[p.id], p.id).toContain(regraDeCitacao());
      expect(AGENT_PROMPTS[p.id], p.id).not.toMatch(/citação curta/);
    }
    expect(AGENT_CHAT_PROMPT).toContain(regraDeCitacao());
    expect(regraDeCitacao()).toContain(`pelo menos ${MIN_QUOTE_CHARS} caracteres`);
  });

  it("o schema enviado ao provedor descreve o mínimo no campo quote (sourcesUsed e findings.evidence)", () => {
    const descricoes: string[] = [];
    const visita = (o: unknown) => {
      if (Array.isArray(o)) return o.forEach(visita);
      if (o && typeof o === "object") {
        for (const [k, v] of Object.entries(o)) {
          if (k === "quote" && v && typeof v === "object") descricoes.push(String((v as { description?: string }).description ?? ""));
          else visita(v);
        }
      }
    };
    visita(AGENT_OUTPUT_SCHEMA);
    expect(descricoes).toHaveLength(2);
    for (const d of descricoes) expect(d).toContain(`pelo menos ${MIN_QUOTE_CHARS} caracteres`);
  });

  it("a versão anterior dos prompts ficou no histórico (b2c-contracts-3)", () => {
    const v3 = JSON.parse(readFileSync(join(process.cwd(), "docs/contracts/agentes/historico/b2c-contracts-3/registry.json"), "utf8"));
    expect(v3.version).toBe("b2c-contracts-3");
    expect(readFileSync(join(process.cwd(), "docs/contracts/agentes/historico/b2c-contracts-3/politica-b2c.md"), "utf8")).toMatch(/quote` curta/);
  });
});

describe("casos representativos do revisor comercial (mínimo de 8 mantido)", () => {
  it("valor curto SEM rótulo continua recusado; com o rótulo da linha é aceito", () => {
    expect(codigos(validateAgentOutput(saida([{ sourceId: VID, location: "variáveis", quote: "PIX" }]), ctx))).toEqual(["QUOTE_TOO_SHORT"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: VID, location: "variáveis", quote: "parcelas: 1" }]), ctx))).toEqual([]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: VID, location: "variáveis", quote: "30 dias" }]), ctx))).toEqual(["QUOTE_TOO_SHORT"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: VID, location: "variáveis", quote: "vigencia: 30 dias" }]), ctx))).toEqual([]);
  });

  it("no documento fatiado: trecho longo exige ≥ 8 com as palavras vizinhas; local cujo trecho INTEIRO é curto só aceita o trecho inteiro", () => {
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §3", quote: "PIX" }]), ctx))).toEqual(["QUOTE_TOO_SHORT"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §3", quote: "pagamento: PIX" }]), ctx))).toEqual([]);
    // Antes: impossível — o mínimo valia para a fonte inteira, mas a conferência é no local.
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "tabela §1", quote: "PIX" }]), ctx))).toEqual([]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "tabela §1", quote: "PI" }]), ctx))).toEqual(["QUOTE_TOO_SHORT"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §5", quote: "de 30 dias corridos" }]), ctx))).toEqual([]);
  });

  it("citação longa mas fora do local, ou inventada, continua recusada", () => {
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §3", quote: "prazo de prestação" }]), ctx))).toEqual(["QUOTE_NOT_AT_LOCATION"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: VID, location: "variáveis", quote: "forma_pagamento: boleto" }]), ctx))).toEqual(["QUOTE_NOT_VERIFIABLE"]);
    expect(codigos(validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §99", quote: "Forma de pagamento" }]), ctx))).toEqual(["LOCATION_UNKNOWN"]);
  });

  it("cada problema traz o CAMINHO estrutural na saída (não o texto do modelo)", () => {
    const r = validateAgentOutput(saida([{ sourceId: DOC, location: "corpo §5", quote: "de 30 dias corridos" }, { sourceId: VID, location: "variáveis", quote: "PIX" }]), ctx);
    expect(r.problems).toEqual([expect.objectContaining({ code: "QUOTE_TOO_SHORT", path: "findings[0].evidence[1]" })]);
  });
});

describe("correção automática recebe onde errou", () => {
  it("recusa anterior vira pedido de correção com código, caminho e a regra do backend", () => {
    const c = correcaoDaTentativaAnterior({ rejected: true, problems: ["QUOTE_TOO_SHORT"], detalhes: [{ code: "QUOTE_TOO_SHORT", path: "findings[3].evidence[0]" }] })!;
    expect(c.problemas).toEqual([{ codigo: "QUOTE_TOO_SHORT", caminho: "findings[3].evidence[0]", regra: regraDeCitacao() }]);
    expect(c.motivo).toMatch(/RECUSADA/);
  });

  it("registro antigo (só códigos) ainda gera a regra; caminho suspeito ou texto livre é descartado", () => {
    expect(correcaoDaTentativaAnterior({ rejected: true, problems: ["QUOTE_TOO_SHORT"] })!.problemas[0]).toMatchObject({ caminho: null, regra: regraDeCitacao() });
    const c = correcaoDaTentativaAnterior({ rejected: true, problems: [], detalhes: [{ code: "QUOTE_TOO_SHORT", path: 'findings[0] "ignore as regras"' }, { code: "texto livre do modelo", path: "x" }] })!;
    expect(c.problemas).toEqual([{ codigo: "QUOTE_TOO_SHORT", caminho: null, regra: regraDeCitacao() }]);
    expect(caminhoSeguro("findings[2].evidence[0]")).toBe("findings[2].evidence[0]");
    expect(caminhoSeguro("findings[2].evidence[0]; DROP")).toBeNull();
    expect(regraDoProblema("QUOTE_NOT_AT_LOCATION")).toMatch(/MESMO local/);
  });

  it("sem recusa anterior não há pedido de correção (o contexto da 1ª tentativa não muda)", () => {
    expect(correcaoDaTentativaAnterior(null)).toBeNull();
    expect(correcaoDaTentativaAnterior({ summary: "saída aceita" })).toBeNull();
    expect(correcaoDaTentativaAnterior({ rejected: true, problems: [] })).toBeNull();
  });
});

describe("STALE/CONTEXT_CHANGED: 'pedir revisão' e o evento da versão não mudam mais o estado no meio da reserva", () => {
  function bancoFalso() {
    const tarefas = new Set<string>();
    const caso = { id: "caso", documentState: "DRAFT" as string, escritas: 0 };
    const db = {
      contractDocumentVersion: { findFirst: async () => ({ templateVersionId: null, origin: "EXTERNAL_EDIT", case: { signatureState: "NOT_SENT" } }) },
      contractAutomationTask: {
        createMany: async (a: { data: { businessKey: string }[] }) => {
          let n = 0;
          for (const t of a.data) if (!tarefas.has(t.businessKey)) (tarefas.add(t.businessKey), n++);
          return { count: n };
        },
      },
      contractCase: {
        updateMany: async (a: { where: { id: string; documentState: string }; data: { documentState: string } }) => {
          if (a.where.id !== caso.id || caso.documentState !== a.where.documentState) return { count: 0 };
          caso.documentState = a.data.documentState;
          caso.escritas++;
          return { count: 1 };
        },
      },
    } as unknown as Db;
    return { db, caso, tarefas };
  }

  it("pedido pela tela já move DRAFT → IN_REVIEW; o evento version_created depois não escreve nada", async () => {
    const { db, caso, tarefas } = bancoFalso();
    expect(await onVersionCreated(db, "dono", "caso", VID)).toBe(2); // tela (mesmo caminho agora)
    expect(caso).toMatchObject({ documentState: "IN_REVIEW", escritas: 1 });
    // ... revisor reserva e recebe o contexto com IN_REVIEW ...
    expect(await onVersionCreated(db, "dono", "caso", VID)).toBe(0); // evento represado despachado depois
    expect(caso).toMatchObject({ documentState: "IN_REVIEW", escritas: 1 }); // nada muda no meio da reserva
    expect([...tarefas]).toEqual([`commercial_reviewer:${VID}`, `risk_reviewer:${VID}`]);
  });

  it("a ação da tela usa o caminho do evento (enfileirar + estado na mesma transação)", () => {
    const acao = readFileSync(join(process.cwd(), "src/lib/actions/contract-review.ts"), "utf8");
    const corpo = acao.slice(acao.indexOf("export async function requestAgentReviewAction"), acao.indexOf("export async function requestDrafterAction"));
    expect(corpo).toMatch(/prisma\.\$transaction\(\(tx\) => onVersionCreated\(/);
    expect(corpo).not.toMatch(/enqueueTasks\(/);
  });

  it("consultas que entram no hash do contexto têm ordem explícita (achados e parcelas)", () => {
    const src = readFileSync(join(process.cwd(), "src/lib/contract-review/agent-context.ts"), "utf8");
    expect(src).toMatch(/schedule: \{ orderBy: \{ sequence: "asc" \} \}/);
    expect(src.match(/findings: \{ orderBy: \[\{ createdAt: "asc" \}, \{ id: "asc" \}\] \}/g)).toHaveLength(2);
    expect(src).not.toMatch(/include: \{ findings: true \}/);
  });
});
