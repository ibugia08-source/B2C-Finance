import type { CommercialTerms } from "@/lib/contracts/terms";

/**
 * BLOCOS DE CLÁUSULA (Etapa 4) — marcados NO PRÓPRIO DOCX, com id estável.
 *
 * Sintaxe (dentro das chaves duplas, como as variáveis):
 *   {{#bloco:renovacao_automatica}} … {{/bloco:renovacao_automatica}}
 *        trecho condicional. Com as marcas em parágrafos próprios, o bloco sai
 *        inteiro (parágrafos, tabelas, quebras) sem tocar no resto do layout;
 *   {{n:renovacao_automatica}}           número da cláusula (1, 2, 3…);
 *   {{n:renovacao_automatica:extenso}}   "PRIMEIRA", "SEGUNDA"…;
 *   {{ref:renovacao_automatica}}         remissão ao número atual (idem :extenso).
 *
 * A numeração conta os {{n:…}} INCLUÍDOS, na ordem do documento — inserir ou
 * remover um bloco renumera tudo e as remissões acompanham. Remissão para
 * cláusula excluída ou inexistente BLOQUEIA a geração. Numeração automática
 * do Word (listas) também é preservada: o Word/LibreOffice renumera sozinho.
 *
 * Condição de cada bloco é EXPLÍCITA e fica na versão do modelo:
 *   · TERMS — decidida pela ficha comercial (renovação automática, aviso
 *     prévio, pagamento antecipado…). Renovação/aviso prévio SÓ entram assim:
 *     o modelo não acrescenta renovação ou aviso que a ficha não prevê;
 *   · MANUAL — a pessoa marca por contrato; a escolha fica no plano daquela
 *     versão do documento e NUNCA altera o modelo (exceção de um cliente não
 *     vira regra geral).
 */

export const CLAUSE_ID = /^[a-z0-9][a-z0-9_]{1,59}$/;
const TOKEN_RE = /\{\{\s*([#/])?\s*(bloco|n|ref):([a-z0-9_]+)(?::(extenso))?\s*\}\}/g;

export const TERMS_RULES = {
  RENEWAL_AUTOMATIC: "Ficha com renovação automática",
  RENEWAL_EXPRESS: "Ficha com renovação expressa",
  NO_RENEWAL: "Ficha sem renovação",
  RENEWAL_NOTICE: "Ficha com prazo de aviso prévio informado",
  UPFRONT_PAYMENT: "Pagamento integral antecipado (TCV à vista)",
  INSTALLMENTS: "Pagamento em mais de uma parcela",
  MODALITY_MRR: "Modalidade MRR",
  MODALITY_TCV: "Modalidade TCV",
} as const;
export type TermsRule = keyof typeof TERMS_RULES;

export type ClauseCondition = { type: "ALWAYS" } | { type: "TERMS"; rule: TermsRule } | { type: "MANUAL"; defaultIncluded: boolean };

export type ClauseBlock = {
  id: string;
  label: string;
  /** Bloco dentro de outro (sai junto com o pai). */
  parent: string | null;
  /** Tem {{n:id}} — conta na numeração. */
  numbered: boolean;
  condition: ClauseCondition;
  /** Uma pessoa confirmou a condição (exigido para publicar). */
  confirmed: boolean;
};

export type BlockScan = {
  blocks: ClauseBlock[];
  /** Cláusulas numeradas na ordem do documento (com ou sem bloco). */
  numberedOrder: string[];
  refs: string[];
  /** Problemas estruturais: marca sem par, id inválido, aninhamento cruzado… */
  problems: string[];
};

/** Assunto que só pode ser decidido pela ficha (nunca manual). */
export function isRenewalTopic(id: string): boolean {
  return /renov|aviso_previo|aviso_de_nao_renovacao|prorrog/.test(id);
}

/** Condição sugerida pelo id (a pessoa confirma ou troca antes de publicar). */
export function suggestedCondition(id: string): ClauseCondition {
  if (/renovacao_automatica|renova_automatic/.test(id)) return { type: "TERMS", rule: "RENEWAL_AUTOMATIC" };
  if (/renovacao_expressa/.test(id)) return { type: "TERMS", rule: "RENEWAL_EXPRESS" };
  if (/aviso_previo|aviso_de_nao_renovacao/.test(id)) return { type: "TERMS", rule: "RENEWAL_NOTICE" };
  if (/sem_renovacao/.test(id)) return { type: "TERMS", rule: "NO_RENEWAL" };
  if (/antecipad|a_vista|tcv/.test(id)) return { type: "TERMS", rule: "UPFRONT_PAYMENT" };
  if (/parcel/.test(id)) return { type: "TERMS", rule: "INSTALLMENTS" };
  if (/mrr|mensal/.test(id)) return { type: "TERMS", rule: "MODALITY_MRR" };
  return { type: "MANUAL", defaultIncluded: false };
}

const humanize = (id: string) => id.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());

/** Varre os parágrafos (na ordem) atrás das marcas de bloco, numeração e remissão. */
export function scanBlocks(paragraphTexts: string[], previous: ClauseBlock[] = []): BlockScan {
  const prev = new Map(previous.map((b) => [b.id, b]));
  const stack: string[] = [];
  const blocks = new Map<string, ClauseBlock>();
  const numbered: string[] = [];
  const refs = new Set<string>();
  const problems: string[] = [];
  const fechados = new Set<string>();
  for (const text of paragraphTexts) {
    for (const m of text.matchAll(TOKEN_RE)) {
      const [, sign, kind, id] = m;
      if (!CLAUSE_ID.test(id)) {
        problems.push(`ID de cláusula inválido: ${id}`);
        continue;
      }
      if (kind === "bloco") {
        if (sign === "#") {
          if (blocks.has(id)) problems.push(`Bloco repetido: ${id}`);
          const p = prev.get(id);
          blocks.set(id, {
            id,
            label: p?.label ?? humanize(id),
            parent: stack[stack.length - 1] ?? null,
            numbered: false,
            condition: p?.condition ?? suggestedCondition(id),
            confirmed: p?.confirmed ?? false,
          });
          stack.push(id);
        } else if (sign === "/") {
          if (stack[stack.length - 1] !== id) problems.push(`Fechamento fora de ordem: ${id}`);
          else {
            stack.pop();
            fechados.add(id);
          }
        } else problems.push(`Marca de bloco sem # ou /: ${id}`);
      } else if (kind === "n") {
        if (!numbered.includes(id)) numbered.push(id);
        const dono = stack[stack.length - 1];
        if (dono === id && blocks.has(id)) blocks.get(id)!.numbered = true;
      } else if (kind === "ref") refs.add(id);
    }
  }
  for (const id of stack) problems.push(`Bloco aberto e não fechado: ${id}`);
  for (const r of refs) if (!numbered.includes(r)) problems.push(`Remissão para cláusula sem número: ${r}`);
  return { blocks: [...blocks.values()], numberedOrder: numbered, refs: [...refs], problems };
}

/** Pendências para PUBLICAR a versão do modelo. */
export function blockPublishProblems(scan: BlockScan, configured: ClauseBlock[]): string[] {
  const out = [...scan.problems];
  const conf = new Map(configured.map((b) => [b.id, b]));
  for (const b of scan.blocks) {
    const c = conf.get(b.id);
    if (!c?.confirmed) out.push(`Confirme a condição da cláusula "${b.label}" (${b.id}).`);
    else if (isRenewalTopic(b.id) && c.condition.type !== "TERMS") {
      out.push(`A cláusula "${b.label}" trata de renovação/aviso prévio: só pode depender da ficha comercial.`);
    }
  }
  return out;
}

export function termsRuleHolds(rule: TermsRule, t: CommercialTerms): boolean {
  switch (rule) {
    case "RENEWAL_AUTOMATIC": return t.renewalPolicy === "AUTOMATIC";
    case "RENEWAL_EXPRESS": return t.renewalPolicy === "EXPRESS";
    case "NO_RENEWAL": return t.renewalPolicy === "NONE";
    case "RENEWAL_NOTICE": return t.renewalPolicy !== "NONE" && t.renewalNoticeDays != null;
    case "UPFRONT_PAYMENT": return t.upfrontPayment;
    case "INSTALLMENTS": return t.installmentCount > 1;
    case "MODALITY_MRR": return t.modality === "MRR";
    case "MODALITY_TCV": return t.modality === "TCV";
  }
}

const UNI = ["", "PRIMEIRA", "SEGUNDA", "TERCEIRA", "QUARTA", "QUINTA", "SEXTA", "SÉTIMA", "OITAVA", "NONA"];
const DEZ = ["", "DÉCIMA", "VIGÉSIMA", "TRIGÉSIMA", "QUADRAGÉSIMA", "QUINQUAGÉSIMA", "SEXAGÉSIMA", "SEPTUAGÉSIMA", "OCTOGÉSIMA", "NONAGÉSIMA"];
/** 1 → "PRIMEIRA", 21 → "VIGÉSIMA PRIMEIRA" (cláusula, feminino). */
export function ordinalExtenso(n: number): string {
  if (n < 1 || n > 99) return String(n);
  return [DEZ[Math.floor(n / 10)], UNI[n % 10]].filter(Boolean).join(" ");
}

export type ClausePlan = {
  included: string[];
  excluded: { id: string; reason: string }[];
  numbers: Record<string, number>;
  /** Escolhas MANUAIS desta versão do documento (não alteram o modelo). */
  manualChoices: Record<string, boolean>;
  blocking: string[];
};

/**
 * Plano de cláusulas para UMA versão do documento: quais blocos entram,
 * a numeração resultante e o que bloqueia.
 */
export function planClauses(
  scan: BlockScan,
  configured: ClauseBlock[],
  terms: CommercialTerms,
  manualChoices: Record<string, boolean> = {}
): ClausePlan {
  const conf = new Map(configured.map((b) => [b.id, b]));
  const incluido = new Map<string, boolean>();
  const excluded: ClausePlan["excluded"] = [];
  const blocking: string[] = [...scan.problems];
  const escolhas: Record<string, boolean> = {};
  for (const b of scan.blocks) {
    const c = conf.get(b.id)?.condition ?? { type: "MANUAL", defaultIncluded: false };
    let inc: boolean;
    let motivo = "";
    if (b.parent && incluido.get(b.parent) === false) {
      inc = false;
      motivo = `dentro de ${b.parent}, que foi excluída`;
    } else if (c.type === "ALWAYS") inc = true;
    else if (c.type === "TERMS") {
      inc = termsRuleHolds(c.rule, terms);
      motivo = inc ? "" : `ficha: ${TERMS_RULES[c.rule]} — não`;
      if (manualChoices[b.id] !== undefined && manualChoices[b.id] !== inc) {
        blocking.push(`A cláusula "${b.label}" depende da ficha comercial — não pode ser ligada/desligada à mão.`);
      }
    } else {
      inc = manualChoices[b.id] ?? c.defaultIncluded;
      escolhas[b.id] = inc;
      motivo = inc ? "" : "desmarcada para este contrato";
    }
    incluido.set(b.id, inc);
    if (!inc) excluded.push({ id: b.id, reason: motivo });
  }
  for (const id of Object.keys(manualChoices)) if (!incluido.has(id)) blocking.push(`Cláusula desconhecida no modelo: ${id}`);
  const numbers: Record<string, number> = {};
  let k = 0;
  for (const id of scan.numberedOrder) {
    if (incluido.get(id) === false) continue;
    numbers[id] = ++k;
  }
  for (const r of scan.refs) {
    if (incluido.get(r) === false) blocking.push(`Remissão para a cláusula "${r}", que não entra neste contrato — ajuste o texto ou a seleção.`);
  }
  return { included: scan.blocks.filter((b) => incluido.get(b.id)).map((b) => b.id), excluded, numbers, manualChoices: escolhas, blocking };
}

/** Valores estruturais para o preenchimento (seções e números). */
export function planScope(scan: BlockScan, plan: ClausePlan): Record<string, string | boolean> {
  const scope: Record<string, string | boolean> = {};
  const inc = new Set(plan.included);
  for (const b of scan.blocks) scope[`bloco:${b.id}`] = inc.has(b.id);
  for (const [id, n] of Object.entries(plan.numbers)) {
    scope[`n:${id}`] = String(n);
    scope[`n:${id}:extenso`] = ordinalExtenso(n);
    scope[`ref:${id}`] = String(n);
    scope[`ref:${id}:extenso`] = ordinalExtenso(n);
  }
  return scope;
}

/** Token estrutural (não é variável de dado). */
export function isStructuralToken(rawName: string): boolean {
  return /^\s*[#/]?\s*(bloco|n|ref):/.test(rawName);
}
