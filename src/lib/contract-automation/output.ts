import { z } from "zod";
import { AI_KINDS, ALLOWED_FIELD_PATH, profileOf, type AiKind } from "./catalog";
import { paragraphEditProblems } from "@/lib/docx/paragraph-edit";

/**
 * SAÍDA DOS AGENTES — validação no Finance (Etapa 2).
 *
 * 1. Estrutura: espelho em Zod do schema estrito (docs/contracts/agentes/
 *    output.schema.json). Campo a mais, a menos ou com tipo errado = inválida.
 * 2. Semântica: perfil × tarefa, versão-base, fontes existentes, citação
 *    literal verificável NO LOCAL indicado, localização sem página inventada,
 *    caminhos de campo permitidos, cláusulas alteráveis, valor "antes" igual
 *    ao atual. O schema não prova veracidade; isto é o que o backend confere.
 *    Etapa 5: schema b2c-agent-output-2 (findingType, currentText).
 *
 * `readyForHumanReview` NUNCA vira aprovação.
 */

const Evidence = z.object({ sourceId: z.string(), location: z.string(), quote: z.string() }).strict();

export const AgentOutputSchema = z
  .object({
    agent: z.enum(AI_KINDS),
    baseVersionId: z.string().nullable(),
    summary: z.string(),
    sourcesUsed: z.array(Evidence),
    extractedFields: z.array(
      z
        .object({
          path: z.string(),
          valueJson: z.string(),
          sourceId: z.string(),
          location: z.string(),
          confidence: z.enum(["high", "medium", "low"]),
        })
        .strict()
    ),
    findings: z.array(
      z
        .object({
          code: z.string(),
          severity: z.enum(["BLOCKER", "WARNING", "INFO"]),
          findingType: z.enum(["verifiable_error", "source_divergence", "missing_information", "wording_suggestion", "legal_risk"]),
          category: z.enum(["data", "commercial", "legal", "wording", "layout", "missing_evidence"]),
          target: z.string(),
          description: z.string(),
          evidence: z.array(Evidence),
          impactB2C: z.string(),
          impactClient: z.string(),
          currentText: z.string().nullable(),
          suggestedText: z.string().nullable(),
          requiresHumanDecision: z.boolean(),
        })
        .strict()
    ),
    changes: z.array(
      z
        .object({
          targetType: z.enum(["FIELD", "CLAUSE", "PARAGRAPH"]),
          targetId: z.string(),
          operation: z.enum(["add", "replace", "remove"]),
          beforeValue: z.string().nullable(),
          afterValue: z.string().nullable(),
          reason: z.string(),
          sourceIds: z.array(z.string()),
          materialImpact: z.enum(["none", "price", "term", "scope", "liability", "identity", "multiple"]),
        })
        .strict()
    ),
    questions: z.array(z.string()),
    limitations: z.array(z.string()),
    readyForHumanReview: z.boolean(),
  })
  .strict();

export type AgentOutput = z.infer<typeof AgentOutputSchema>;

export type OutputContext = {
  kind: AiKind;
  /** Versão da tarefa (null para extração de fontes sem versão). */
  versionId: string | null;
  /** Texto (já mascarado, o mesmo que o modelo viu) de cada fonte citável. */
  sources: Record<string, string>;
  /** Valor atual (texto) de cada caminho de campo conhecido. */
  currentValues: Record<string, string | null>;
  /** Trechos por localização (fontes que o backend entregou fatiadas): local → texto. */
  locations?: Record<string, Record<string, string>>;
  /** Cláusulas do plano da versão: id → estado e se o agente pode propor incluir/excluir. */
  clauses?: Record<string, { state: "incluida" | "excluida"; alteravel: boolean }>;
  /** Caminhos de campo que o agente pode propor nesta tarefa (padrão: todos os permitidos). */
  editableFields?: string[];
};

/**
 * Mínimo de uma citação (normalizada) — evita "citações" triviais como "a" ou "R$".
 * A MESMA regra vai ao modelo (política comum dos agentes, `regraDeCitacao`):
 * o teste de sincronia falha se o número do prompt divergir deste.
 */
export const MIN_QUOTE_CHARS = 8;

/** Texto da regra de citação, como o backend a confere (vai para a política comum e para a correção). */
export function regraDeCitacao(): string {
  return (
    `A quote é copiada literalmente do trecho daquele local e tem pelo menos ${MIN_QUOTE_CHARS} caracteres ` +
    `(contando espaços simples, sem os das pontas). Valor curto (ex.: forma de pagamento, número de parcelas, prazo) ` +
    `vai junto das palavras vizinhas do MESMO trecho — por exemplo o rótulo da linha ("chave: valor") ou a frase em que aparece. ` +
    `Só quando o trecho inteiro do local tem menos de ${MIN_QUOTE_CHARS} caracteres, cite o trecho inteiro.`
  );
}
const PAGINA = /\bp[áa]g(?:ina|\.)?s?\b|\bp\.\s*\d|\bfls?\.\s*\d|\bfolhas?\s+\d/i;

/** `path`: caminho ESTRUTURAL na saída (ex.: "findings[2].evidence[0]") — nunca texto do modelo. */
export type OutputProblem = { code: string; message: string; path?: string };

const normaliza = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

function evidenciaValida(e: { sourceId: string; location: string; quote: string }, ctx: OutputContext, problems: OutputProblem[], onde: string) {
  const texto = ctx.sources[e.sourceId];
  if (texto === undefined) {
    problems.push({ code: "UNKNOWN_SOURCE", path: onde, message: `${onde}: fonte inexistente (${e.sourceId.slice(0, 40)}).` });
    return;
  }
  // Nenhuma fonte entregue tem número de página: página citada é inventada.
  if (PAGINA.test(e.location)) {
    problems.push({ code: "PAGE_NOT_PROVIDED", path: onde, message: `${onde}: localização com página, que a fonte não fornece.` });
    return;
  }
  const q = normaliza(e.quote);
  const locais = ctx.locations?.[e.sourceId];
  // A unidade conferida é o trecho do LOCAL quando a fonte vem fatiada; senão, a fonte inteira.
  // Trecho inteiro menor que o mínimo só pode ser citado por inteiro (a regra continua literal).
  const trecho = locais ? locais[e.location] : texto;
  if (locais && trecho === undefined) {
    problems.push({ code: "LOCATION_UNKNOWN", path: onde, message: `${onde}: localização inexistente na fonte.` });
    return;
  }
  if (q.length < Math.min(MIN_QUOTE_CHARS, normaliza(trecho!).length)) {
    problems.push({ code: "QUOTE_TOO_SHORT", path: onde, message: `${onde}: citação curta demais para ser conferida.` });
    return;
  }
  if (locais) {
    if (!normaliza(trecho!).includes(q)) {
      problems.push({ code: "QUOTE_NOT_AT_LOCATION", path: onde, message: `${onde}: citação não está no trecho indicado.` });
    }
    return;
  }
  if (!normaliza(texto).includes(q)) {
    problems.push({ code: "QUOTE_NOT_VERIFIABLE", path: onde, message: `${onde}: citação não encontrada literalmente na fonte.` });
  }
}

/** Regra que a tentativa de CORREÇÃO recebe para cada código recusado (texto fixo do Finance). */
export function regraDoProblema(code: string): string {
  const r: Record<string, string> = {
    QUOTE_TOO_SHORT: regraDeCitacao(),
    QUOTE_NOT_AT_LOCATION: "A quote tem de estar literalmente no trecho do MESMO local indicado em location.",
    QUOTE_NOT_VERIFIABLE: "A quote tem de estar literalmente na fonte indicada (copie, não resuma nem traduza).",
    LOCATION_UNKNOWN: "Use em location um `local` que existe nos trechos daquela fonte, exatamente como recebido.",
    UNKNOWN_SOURCE: "Use em sourceId um `id` de fonte recebido; não invente IDs.",
    PAGE_NOT_PROVIDED: "As fontes não têm número de página: não escreva página em location.",
    SCHEMA_INVALID: "Respeite exatamente o schema: campos, tipos e valores permitidos.",
    BEFORE_VALUE_MISMATCH: "beforeValue tem de ser exatamente o valor atual recebido.",
    FIELD_PATH_NOT_ALLOWED: "Use só caminhos de campo permitidos para esta tarefa.",
  };
  return r[code] ?? "Corrija este ponto conforme as instruções e a política comum.";
}

/** Caminho estrutural seguro para guardar/devolver (descarta qualquer coisa que não seja caminho de campos/índices). */
export function caminhoSeguro(path: string | undefined): string | null {
  return path && /^[A-Za-z]+(\[\d{1,3}\])?(\.[A-Za-z]+(\[\d{1,3}\])?){0,4}$/.test(path) ? path : null;
}

/** Confere a saída; lista vazia = aceita. */
export function validateAgentOutput(raw: unknown, ctx: OutputContext): { output: AgentOutput | null; problems: OutputProblem[] } {
  const parsed = AgentOutputSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      output: null,
      problems: parsed.error.issues.slice(0, 20).map((i) => ({ code: "SCHEMA_INVALID", path: i.path.join(".") || "(raiz)", message: `${i.path.join(".") || "(raiz)"}: ${i.message}` })),
    };
  }
  const o = parsed.data;
  const problems: OutputProblem[] = [];
  const perfil = profileOf(ctx.kind);

  if (o.agent !== ctx.kind) problems.push({ code: "AGENT_MISMATCH", message: `Saída de "${o.agent}" para tarefa "${ctx.kind}".` });
  if (o.baseVersionId !== ctx.versionId) problems.push({ code: "BASE_VERSION_MISMATCH", message: "baseVersionId diferente da versão da tarefa." });
  if (!perfil.mayExtract && o.extractedFields.length > 0) problems.push({ code: "EXTRACTION_NOT_ALLOWED", message: "Este perfil não extrai campos." });
  if (!perfil.mayProposeChanges && o.changes.length > 0) problems.push({ code: "CHANGES_NOT_ALLOWED", message: "Este perfil não propõe alterações." });

  o.sourcesUsed.forEach((e, i) => evidenciaValida(e, ctx, problems, `sourcesUsed[${i}]`));
  o.findings.forEach((f, i) => f.evidence.forEach((e, j) => evidenciaValida(e, ctx, problems, `findings[${i}].evidence[${j}]`)));
  o.extractedFields.forEach((f, i) => {
    if (!ALLOWED_FIELD_PATH.test(f.path)) problems.push({ code: "FIELD_PATH_NOT_ALLOWED", path: `extractedFields[${i}]`, message: `extractedFields[${i}]: caminho não permitido.` });
    try {
      JSON.parse(f.valueJson);
    } catch {
      problems.push({ code: "VALUE_NOT_JSON", path: `extractedFields[${i}]`, message: `extractedFields[${i}]: valueJson não é JSON.` });
    }
    if (ctx.sources[f.sourceId] === undefined) problems.push({ code: "UNKNOWN_SOURCE", path: `extractedFields[${i}]`, message: `extractedFields[${i}]: fonte inexistente.` });
  });
  o.changes.forEach((c, i) => {
    if (c.targetType === "PARAGRAPH") {
      // Etapa 6: texto de um parágrafo do corpo, conferido contra o trecho que o agente recebeu.
      const local = c.targetId.startsWith("paragraph:") ? c.targetId.slice(10) : "";
      const trecho = ctx.versionId ? ctx.locations?.[`doc:${ctx.versionId}`]?.[local] : undefined;
      if (trecho === undefined || !local.startsWith("corpo §")) {
        problems.push({ code: "PARAGRAPH_TARGET_UNKNOWN", path: `changes[${i}]`, message: `changes[${i}]: parágrafo inexistente no documento desta versão.` });
        return;
      }
      if (c.operation === "add") {
        problems.push({ code: "PARAGRAPH_ADD_NOT_SUPPORTED", path: `changes[${i}]`, message: `changes[${i}]: parágrafo novo não é criado por texto; use bloco de cláusula.` });
        return;
      }
      if (c.beforeValue !== trecho) {
        problems.push({ code: "BEFORE_VALUE_MISMATCH", path: `changes[${i}]`, message: `changes[${i}]: beforeValue não é o texto atual do parágrafo.` });
        return;
      }
      for (const code of paragraphEditProblems(trecho, c.operation === "remove" ? "" : c.afterValue ?? "")) {
        problems.push({ code, path: `changes[${i}]`, message: `changes[${i}]: edição de texto recusada (${code}).` });
      }
      return;
    }
    if (c.targetType === "CLAUSE") {
      // Etapa 5: só incluir/excluir bloco MANUAL do plano. Texto de cláusula muda no modelo, não aqui.
      const id = c.targetId.startsWith("clause:") ? c.targetId.slice(7) : null;
      const cl = id ? ctx.clauses?.[id] : undefined;
      if (!cl) {
        problems.push({ code: "CLAUSE_TARGET_UNKNOWN", path: `changes[${i}]`, message: `changes[${i}]: cláusula inexistente no plano desta versão.` });
        return;
      }
      if (!cl.alteravel) {
        problems.push({ code: "CLAUSE_NOT_EDITABLE", path: `changes[${i}]`, message: `changes[${i}]: esta cláusula depende da ficha comercial ou é fixa.` });
        return;
      }
      if (c.operation === "replace") {
        problems.push({ code: "CLAUSE_REPLACE_NOT_SUPPORTED", path: `changes[${i}]`, message: `changes[${i}]: redação nova de cláusula vai em findings.suggestedText.` });
        return;
      }
      const esperado = c.operation === "add" ? "excluida" : "incluida";
      if (c.beforeValue !== cl.state || cl.state !== esperado) {
        problems.push({ code: "BEFORE_VALUE_MISMATCH", path: `changes[${i}]`, message: `changes[${i}]: estado atual da cláusula não confere.` });
      }
      c.sourceIds.forEach((s) => {
        if (ctx.sources[s] === undefined) problems.push({ code: "UNKNOWN_SOURCE", path: `changes[${i}]`, message: `changes[${i}]: fonte inexistente.` });
      });
      return;
    }
    if (!ALLOWED_FIELD_PATH.test(c.targetId) || (ctx.editableFields && !ctx.editableFields.includes(c.targetId))) {
      problems.push({ code: "FIELD_PATH_NOT_ALLOWED", path: `changes[${i}]`, message: `changes[${i}]: caminho não permitido.` });
      return;
    }
    const atual = c.targetId in ctx.currentValues ? ctx.currentValues[c.targetId] : undefined;
    if (atual === undefined || (c.beforeValue ?? null) !== (atual ?? null)) {
      problems.push({ code: "BEFORE_VALUE_MISMATCH", path: `changes[${i}]`, message: `changes[${i}]: beforeValue não confere com a versão atual.` });
    }
    c.sourceIds.forEach((s) => {
      if (ctx.sources[s] === undefined) problems.push({ code: "UNKNOWN_SOURCE", path: `changes[${i}]`, message: `changes[${i}]: fonte inexistente.` });
    });
  });

  return { output: problems.length === 0 ? o : null, problems };
}
