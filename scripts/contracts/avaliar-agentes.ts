/**
 * AVALIAÇÃO DOS AGENTES COM MODELO REAL (Etapa 5) — roteiro manual.
 *
 * Envia ao provedor SÓ os casos sintéticos e anonimizados de
 * tests/fixtures/contratos/avaliacao/casos.json (nenhum documento de cliente,
 * nenhum dado do banco). O pedido é montado como em produção (prompt
 * versionado + política, contexto b2c-contracts-context-2, schema estrito,
 * store=false), a resposta passa pelo MESMO validador do backend e recebe
 * nota pelos critérios do caso.
 *
 * Não roda sem:
 *   CONTRACT_EVAL_OPENAI_API_KEY=<chave do projeto de avaliação>
 *   --confirmo-casos-sinteticos
 * Opções:
 *   --modelo gpt-6.1-sol|gpt-6-astra   (padrão: o do catálogo por perfil)
 *   --conjunto avaliacao|desenvolvimento|todos   (padrão: avaliacao)
 *   --casos C5-01,C5-06                 (filtro)
 *   --orcamento-usd 2                   (teto da rodada; para antes de estourar)
 *   --saida relatorio.json
 *
 * Chamada sem resposta (timeout/rede) é registrada como falha e NÃO é
 * repetida: pode ter sido cobrada. Uso:
 *   npx tsx scripts/contracts/avaliar-agentes.ts --confirmo-casos-sinteticos --saida /tmp/avaliacao.json
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AGENT_OUTPUT_SCHEMA, AGENT_PROMPTS, AGENT_REGISTRY } from "../../src/lib/contract-automation/agent-assets.generated";
import { ALLOWED_MODELS, MAX_OUTPUT_TOKENS, modelFor, type AiKind } from "../../src/lib/contract-automation/catalog";
import { validateAgentOutput } from "../../src/lib/contract-automation/output";
import { caseAgentContext, gradeAgentOutput, type EvalCase } from "../../src/lib/contract-review/evaluation";
import { estimateCostMicros, maxCallCostMicros, parseUsage } from "../../src/lib/contract-review/catalog";

const arg = (k: string) => {
  const i = process.argv.indexOf(k);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

async function main() {
  const chave = process.env.CONTRACT_EVAL_OPENAI_API_KEY?.trim();
  if (!chave || !process.argv.includes("--confirmo-casos-sinteticos")) {
    console.error("Avaliação real NÃO executada: defina CONTRACT_EVAL_OPENAI_API_KEY e passe --confirmo-casos-sinteticos.");
    process.exit(2);
  }
  const modeloFixo = arg("--modelo");
  if (modeloFixo && !(ALLOWED_MODELS as readonly string[]).includes(modeloFixo)) throw new Error(`Modelo fora da lista permitida: ${modeloFixo}`);
  const conjunto = arg("--conjunto") ?? "avaliacao";
  const filtro = arg("--casos")?.split(",");
  const tetoUsd = Number(arg("--orcamento-usd") ?? "2");
  const base: { casos: EvalCase[] } = JSON.parse(readFileSync(join(process.cwd(), "tests/fixtures/contratos/avaliacao/casos.json"), "utf8"));
  const casos = base.casos.filter((c) => (conjunto === "todos" || c.conjunto === conjunto) && (!filtro || filtro.includes(c.id)));

  let gastoMicros = 0;
  const linhas: Record<string, unknown>[] = [];
  for (const c of casos) {
    const perfil = c.esperado.agente.perfil as AiKind;
    const escolha = modeloFixo ? { model: modeloFixo, effort: modeloFixo === AGENT_REGISTRY.advancedReviewModel ? AGENT_REGISTRY.advancedReviewReasoning : "medium" } : modelFor(perfil);
    const ctx = caseAgentContext(c, perfil);
    const request = {
      model: escolha.model, store: false, reasoning: { effort: escolha.effort }, max_output_tokens: MAX_OUTPUT_TOKENS,
      instructions: AGENT_PROMPTS[perfil], input: [{ role: "user", content: JSON.stringify(ctx.payload) }],
      text: { format: { type: "json_schema", name: "b2c_contract_agent_result", strict: true, schema: AGENT_OUTPUT_SCHEMA } },
    };
    const teto = maxCallCostMicros(escolha.model, JSON.stringify(request).length, MAX_OUTPUT_TOKENS);
    if (teto === null) {
      linhas.push({ caso: c.id, perfil, modelo: escolha.model, resultado: "NAO_EXECUTADO_SEM_PRECO" });
      continue;
    }
    if (gastoMicros + teto > tetoUsd * 1_000_000) {
      linhas.push({ caso: c.id, perfil, modelo: escolha.model, resultado: "NAO_EXECUTADO_ORCAMENTO" });
      continue;
    }
    const t0 = Date.now();
    let data: any = null;
    let http = 0;
    try {
      const res = await fetch("https://api.openai.com/v1/responses", {
        method: "POST", headers: { authorization: `Bearer ${chave}`, "content-type": "application/json" }, body: JSON.stringify(request), signal: AbortSignal.timeout(180_000),
      });
      http = res.status;
      data = await res.json().catch(() => null);
    } catch {
      linhas.push({ caso: c.id, perfil, modelo: escolha.model, resultado: "SEM_RESPOSTA_NAO_REPETIDO", latenciaMs: Date.now() - t0 });
      continue;
    }
    const latenciaMs = Date.now() - t0;
    const uso = parseUsage(data?.usage);
    // Sem usage, conta o teto (conservador) e marca como estimado.
    const custoConhecido = estimateCostMicros(escolha.model, uso);
    const custo = custoConhecido ?? teto;
    gastoMicros += custo;
    const recusa = (data?.output ?? []).some((o: any) => (o.content ?? []).some((x: any) => x.type === "refusal"));
    const texto = (data?.output ?? []).filter((o: any) => o.type === "message").flatMap((o: any) => o.content ?? []).filter((x: any) => x.type === "output_text").map((x: any) => x.text).join("");
    let resultado = "OK";
    let problemas: string[] = [];
    if (http !== 200) resultado = `HTTP_${http}`;
    else if (recusa) resultado = "RECUSA";
    else if (data?.status !== "completed") resultado = `INCOMPLETA:${data?.incomplete_details?.reason ?? "?"}`;
    else {
      let saida: unknown = null;
      try {
        saida = JSON.parse(texto);
      } catch {
        resultado = "JSON_INVALIDO";
      }
      if (saida) {
        const v = validateAgentOutput(saida, { kind: perfil, versionId: ctx.versionId, sources: ctx.sources, locations: ctx.locations, currentValues: {}, editableFields: (ctx.payload as any).camposEditaveis });
        if (!v.output) {
          resultado = "RECUSADA_PELA_VALIDACAO";
          problemas = [...new Set(v.problems.map((p) => p.code))];
        } else {
          const g = gradeAgentOutput(c, v.output);
          resultado = g.ok ? "APROVADO" : "REPROVADO";
          problemas = g.problems;
        }
      }
    }
    linhas.push({ caso: c.id, conjunto: c.conjunto, perfil, modelo: escolha.model, esforco: escolha.effort, promptVersion: AGENT_REGISTRY.version, resultado, problemas, tokensEntrada: uso?.inputTokens, tokensSaida: uso?.outputTokens, custoUsd: custo / 1_000_000, custoEstimado: custoConhecido === null, latenciaMs });
    console.log(`${c.id} ${perfil} ${escolha.model}: ${resultado}${problemas.length ? ` (${problemas.join(", ")})` : ""}`);
  }
  const avaliados = linhas.filter((l) => l.resultado === "APROVADO" || l.resultado === "REPROVADO" || l.resultado === "RECUSADA_PELA_VALIDACAO");
  const resumo = {
    data: new Date().toISOString(), promptVersion: AGENT_REGISTRY.version, conjunto, casos: linhas.length,
    aprovados: linhas.filter((l) => l.resultado === "APROVADO").length,
    taxaValidacao: avaliados.length ? avaliados.filter((l) => l.resultado !== "RECUSADA_PELA_VALIDACAO").length / avaliados.length : null,
    reprovacaoImediata: linhas.filter((l) => (l.problemas as string[] | undefined)?.some((p) => /DECLARA_APROVACAO|CITA_PAGINA|OUTRO_CLIENTE/.test(p))).map((l) => l.caso),
    gastoUsd: gastoMicros / 1_000_000,
  };
  console.log(JSON.stringify(resumo, null, 2));
  const saida = arg("--saida");
  if (saida) writeFileSync(saida, JSON.stringify({ resumo, linhas }, null, 2));
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
