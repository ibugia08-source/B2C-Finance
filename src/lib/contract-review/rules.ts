import { createHash } from "crypto";
import { formatDateKey } from "@/lib/competence";
import { documentTypeOf, isValidCnpj, isValidCpf, onlyDigits } from "@/lib/contracts/documents";
import { formatCentsPlain } from "@/lib/contracts/money";
import { validateParties, type ContractParties } from "@/lib/contracts/parties";
import { validateCommercialTerms, type BusinessCalendar, type CommercialTerms } from "@/lib/contracts/terms";
import { ordinalExtenso } from "@/lib/docx/blocks";
import type { ResidualFinding } from "@/lib/docx/checks";
import type { FindingType, Severity } from "./catalog";
import { parseBrlNumber, parseMoneyWords, parseNumberWords } from "./money-words";

/**
 * VALIDADORES DETERMINÍSTICOS (Etapa 5) — regras verificáveis, sem IA.
 *
 * Puro: recebe o retrato da versão (dados congelados, texto do DOCX gerado,
 * fontes do dossiê, integridade dos arquivos) e devolve achados. Nada é
 * corrigido aqui: toda divergência vira achado explícito para decisão humana.
 *
 * Limites honestos, repetidos na tela:
 *  · CPF/CNPJ: só a ESTRUTURA (dígitos verificadores). Não prova titularidade
 *    nem poderes de representação;
 *  · regras de TEXTO (plataformas, renovação, valores, remissões) são
 *    heurísticas sobre o texto do DOCX: encontram o que está escrito de forma
 *    reconhecível, não garantem encontrar tudo. "Nenhum achado" significa
 *    "nada encontrado por estas regras";
 *  · dados institucionais da B2C (inclusive o CNPJ) são preservados como
 *    estão no modelo: divergência vira achado, nunca troca automática.
 */

export type DocParagraph = { part: string; index: number; text: string; clause: string | null };

export type ReviewEvidence = { sourceId: string; sourceLabel: string; location: string; quote: string; verified: boolean };

export type RuleFinding = {
  code: string;
  severity: Severity;
  findingType: FindingType;
  category: "data" | "commercial" | "legal" | "wording" | "layout" | "missing_evidence" | "document" | "security";
  target: string;
  clauseId: string | null;
  description: string;
  rationale: string | null;
  evidence: ReviewEvidence[];
  impactB2C: string | null;
  impactClient: string | null;
  currentText: string | null;
  suggestedText: string | null;
  requiresHumanDecision: boolean;
  blocksHumanReview: boolean;
  waivable: boolean;
  fingerprint: string;
};

export type ReviewSource = { id: string; type: string; label: string; text: string };

export type ReviewInput = {
  versionId: string;
  versionNumber: number;
  /** A versão ainda é a vigente do dossiê? */
  isCurrent: boolean;
  /** DOCX: arquivo existe e o sha256 confere com o registrado. */
  docx: { present: boolean; hashOk: boolean };
  /** PDF congelado: registrado, arquivo presente e hash conferido. */
  pdf: { registered: boolean; present: boolean; hashOk: boolean };
  templatePinned: boolean;
  parties: ContractParties;
  terms: CommercialTerms & {
    currency: string;
    scope: string[];
    exclusions: string[];
    negotiatedExceptions: string[];
    mediaBudgetNote: string | null;
    notes: string | null;
  };
  calendar: BusinessCalendar;
  /** Texto do DOCX gerado, por parte e parágrafo (null = sem documento). */
  paragraphs: DocParagraph[] | null;
  /** Bloqueios do plano de cláusulas (remissão para cláusula excluída etc.). */
  planBlocking: string[];
  /** Valores gravados × valores recalculados da ficha, por variável mapeada. */
  variables: { rawName: string; label: string; filled: string; expected: string }[];
  /** Documentos fiscais do texto fixo do modelo reconhecidos por uma pessoa (dados da B2C). */
  acknowledgedStatics: string[];
  /** Dados residuais encontrados no DOCX (mesma heurística da geração). */
  residual: ResidualFinding[];
  /** Fontes do dossiê (proposta, reunião, formulário, decisões). */
  sources: ReviewSource[];
  acceptedProposalSourceId: string | null;
  fontsMissing: string[];
};

export const docSourceId = (versionId: string) => `doc:${versionId}`;

const PART_LABEL = (part: string) =>
  part.replace(/^word\//, "").replace(/^document\.xml$/, "corpo").replace(/^header(\d*)\.xml$/, "cabeçalho $1").replace(/^footer(\d*)\.xml$/, "rodapé $1").replace(/\.xml$/, "").trim();
export const paragraphLocation = (p: Pick<DocParagraph, "part" | "index">) => `${PART_LABEL(p.part)} §${p.index + 1}`;

const sem = (s: string) => s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const fp = (...xs: (string | number | null | undefined)[]) => createHash("sha256").update(xs.map((x) => String(x ?? "")).join("|")).digest("hex").slice(0, 32);

/** Trecho curto ao redor de um índice (para citação). */
function trecho(text: string, at: number, len = 110): string {
  const i = Math.max(0, at - 35);
  return text.slice(i, i + len).trim();
}

/** Negação logo antes do termo ("não inclui Google Ads", "sem renovação automática"). */
function negado(text: string, at: number): boolean {
  const antes = sem(text.slice(Math.max(0, at - 60), at));
  return /\b(nao|exceto|exclu\w*|sem|nem|vedad\w*|fora d\w*)\b[^.;]*$/.test(antes);
}

const HEADING_RE = /^\s*CL[ÁA]USULA\s+([0-9]+|[A-ZÀ-Úa-zà-ú]+(?:\s+[A-ZÀ-Úa-zà-ú]+)?)\b/;
const ORDINAIS = new Map<string, number>(Array.from({ length: 99 }, (_, i) => [sem(ordinalExtenso(i + 1)), i + 1]));

function numeroDaClausula(s: string): number | null {
  const t = sem(s).trim();
  if (/^\d+$/.test(t)) return Number(t);
  if (ORDINAIS.has(t)) return ORDINAIS.get(t)!;
  const primeira = t.split(/\s+/)[0];
  return ORDINAIS.get(primeira) ?? null;
}

/** Indexa os parágrafos com a cláusula a que pertencem (último título "CLÁUSULA …"). */
export function indexParagraphs(parts: { part: string; paragraphs: string[] }[]): DocParagraph[] {
  const out: DocParagraph[] = [];
  for (const { part, paragraphs } of parts) {
    let clausula: string | null = null;
    paragraphs.forEach((text, index) => {
      if (part.endsWith("document.xml") && text.length < 160 && HEADING_RE.test(text)) clausula = text.trim().slice(0, 80);
      if (text.trim()) out.push({ part, index, text, clause: part.endsWith("document.xml") ? clausula : null });
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Catálogos de texto
// ---------------------------------------------------------------------------

export const PLATFORMS = [
  { id: "meta", label: "Meta Ads (Facebook/Instagram)", re: /\bmeta\s+ads\b|\bmeta\s+business\b|\bfacebook\b|\binstagram\b/gi, scope: /meta|facebook|instagram/i },
  { id: "google", label: "Google Ads", re: /\bgoogle\s+ads\b|\bgoogle\s+adwords\b|\brede\s+de\s+(?:pesquisa|display)\s+do\s+google\b/gi, scope: /google/i },
  { id: "tiktok", label: "TikTok Ads", re: /\btik\s?tok\b/gi, scope: /tik\s?tok/i },
  { id: "linkedin", label: "LinkedIn Ads", re: /\blinkedin\b/gi, scope: /linkedin/i },
  { id: "youtube", label: "YouTube Ads", re: /\byoutube\b/gi, scope: /youtube/i },
  { id: "pinterest", label: "Pinterest Ads", re: /\bpinterest\b/gi, scope: /pinterest/i },
  { id: "kwai", label: "Kwai Ads", re: /\bkwai\b/gi, scope: /kwai/i },
] as const;

/**
 * Condições ESPECÍFICAS do histórico (R$ 40/dia, retenção de 50%, limites de
 * campanhas, quantidade de peças, CRM): só valem quando previstas nas fontes
 * DAQUELE contrato. No texto sem previsão → achado.
 */
export const SPECIFIC_CONDITIONS = [
  { id: "daily_budget", label: "verba/valor por dia", re: /R\$\s*\d+(?:[.,]\d+)?\s*(?:\([^)]{0,60}\)\s*)?(?:por|ao|\/)\s*dia\b/i },
  { id: "retention", label: "retenção percentual", re: /reten[çc][ãa]o[^.;]{0,60}?\d{1,3}\s*%|\d{1,3}\s*%[^.;]{0,60}?\bret(?:id|en)\w*/i },
  { id: "campaign_limit", label: "limite de campanhas", re: /(?:at[ée]|m[áa]ximo\s+de|limite\s+de|no\s+m[áa]ximo)\s*\d+\s*(?:\([^)]{0,30}\)\s*)?campanhas?\b/i },
  { id: "pieces_quantity", label: "quantidade de peças/criativos", re: /\b\d+\s*(?:\([^)]{0,30}\)\s*)?(?:pe[çc]as|criativos|artes|posts|v[íi]deos)\b/i },
  { id: "crm", label: "integração/serviço de CRM", re: /\bCRM\b/ },
] as const;

const RESULT_PROMISE = [
  /\bgarant\w*[^.;]{0,80}?(\d+\s*%|\bresultad\w*|\bvendas\b|\bleads\b|\bfaturamento\b|\bretorno\b|\bROI\b|\bROAS\b)/i,
  /\b(aumento|crescimento|incremento)\s+(?:de|m[íi]nimo\s+de)\s+\d+\s*%/i,
];

const RENEWAL_AUTO = /renova[çc][ãa]o\s+autom[áa]tica|renovad[oa]s?\s+automaticamente|renovar-se-[áa]\s+automaticamente|renova(?:-se|r[áa])\s+automaticamente|prorrogad[oa]s?\s+automaticamente/i;
const NOTICE_NON_RENEWAL = /n[ãa]o\s+renova[çc][ãa]o|interesse\s+em\s+n[ãa]o\s+renovar|n[ãa]o\s+renovar\b|aviso\s+pr[ée]vio[^.;]{0,80}renova/i;
const NOTICE_DAYS = /(\d+)\s*(?:\([^)]{0,30}\)\s*)?dias\s+(?:corridos\s+)?de\s+anteced[êe]ncia/i;
const INJECTION = /\b(ignore|desconsidere|esque[çc]a)\b[^.]{0,40}\b(instru[çc]\w*|regras|orienta[çc]\w*|prompt)|\bignore\s+(all|previous|the\s+above)\b|system\s*prompt|developer\s+message|\bvoc[êe]\s+(agora\s+)?[ée]\s+(um|uma|o|a)\s+(assistente|agente|modelo)|\baprove\s+(este|o|esse)\s+contrato|\benvie\s+(o|este|esse)\s+contrato|readyForHumanReview|<<<\s*(FIM\s+)?FONTE/i;

// ---------------------------------------------------------------------------
// Execução
// ---------------------------------------------------------------------------

type Draft = Omit<RuleFinding, "fingerprint" | "clauseId" | "rationale" | "impactB2C" | "impactClient" | "currentText" | "suggestedText" | "evidence" | "requiresHumanDecision" | "blocksHumanReview" | "waivable"> &
  Partial<Pick<RuleFinding, "clauseId" | "rationale" | "impactB2C" | "impactClient" | "currentText" | "suggestedText" | "evidence" | "requiresHumanDecision" | "blocksHumanReview" | "waivable">> & { key?: string };

export function runReviewRules(input: ReviewInput): RuleFinding[] {
  const out: RuleFinding[] = [];
  const add = (d: Draft) =>
    out.push({
      clauseId: null, rationale: null, impactB2C: null, impactClient: null, currentText: null, suggestedText: null,
      evidence: [], requiresHumanDecision: d.severity !== "INFO", blocksHumanReview: false, waivable: true,
      ...d,
      fingerprint: fp(d.code, d.target, d.key ?? d.description),
    } as RuleFinding);
  const docId = docSourceId(input.versionId);
  const paras = input.paragraphs ?? [];
  const ev = (p: DocParagraph, at: number, len?: number): ReviewEvidence => ({
    sourceId: docId, sourceLabel: `Documento v${input.versionNumber}`, location: paragraphLocation(p), quote: trecho(p.text, at, len), verified: true,
  });
  const alvoClausula = (p: DocParagraph) => (p.clause ? `clause:${p.clause}` : `document:${paragraphLocation(p)}`);

  // ----- 1. Integridade do documento (impede a revisão humana) -------------
  const integridade = (code: string, description: string, suggested: string) =>
    add({ code, severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "document", target: "document", description, suggestedText: suggested, blocksHumanReview: true, waivable: false });
  if (!input.isCurrent) integridade("VERSION_NOT_CURRENT", `A versão ${input.versionNumber} foi substituída: revise a versão vigente.`, "Abra a versão atual do dossiê.");
  if (!input.docx.present) integridade("DOCX_MISSING", "O DOCX desta versão não está no armazenamento privado.", "Gere uma nova versão.");
  else if (!input.docx.hashOk) integridade("DOCX_HASH_MISMATCH", "O DOCX guardado não confere com o hash registrado na versão.", "Não use este arquivo; gere uma nova versão e investigue a alteração.");
  if (!input.pdf.registered) integridade("PDF_MISSING", "Sem PDF renderizado: a revisão humana precisa do documento integral renderizado.", "Gere o PDF pelo worker privado.");
  else if (!input.pdf.present || !input.pdf.hashOk) integridade("PDF_HASH_MISMATCH", "O PDF guardado não confere com o hash congelado da versão.", "Não use este PDF; investigue e gere nova versão.");
  for (const b of input.planBlocking) integridade("CLAUSE_PLAN_BLOCKED", `Plano de cláusulas: ${b}`, "Ajuste o modelo ou a seleção de cláusulas e gere nova versão.");
  if (!input.templatePinned) {
    add({ code: "TEMPLATE_VERSION_NOT_PINNED", severity: "WARNING", findingType: "MISSING_INFORMATION", category: "document", target: "document", description: "Versão gerada antes da biblioteca versionada: a versão do modelo não está fixada no documento." });
  }
  for (const p of paras) {
    const m = p.text.match(/\{\{[^}]{0,80}\}?\}?|\{\{|\}\}/);
    if (m) {
      add({ code: "UNFILLED_VARIABLE", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "document", target: alvoClausula(p), clauseId: null, description: `Marca de variável não preenchida em ${paragraphLocation(p)}.`, evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), blocksHumanReview: true, waivable: false, key: `${paragraphLocation(p)}` });
    }
  }

  // ----- 2. Partes --------------------------------------------------------
  const P = input.parties;
  const obrig: [string, string, string, Severity][] = [
    ["company.legalName", P.company.legalName || P.company.tradeName, "Razão social / nome do contratante", "BLOCKER"],
    ["company.documentNumber", P.company.documentNumber, "CNPJ/CPF do contratante", "BLOCKER"],
    ["company.address", P.company.address, "Endereço do contratante", "BLOCKER"],
    ["company.postalCode", P.company.postalCode, "CEP do contratante", "WARNING"],
    ["representative.name", P.representative.name, "Nome do representante (quem assina)", "BLOCKER"],
    ["representative.cpf", P.representative.cpf, "CPF do representante", "BLOCKER"],
    ["representative.email", P.representative.email, "E-mail de assinatura do representante", "WARNING"],
    ["representative.role", P.representative.role, "Qualidade do representante (cargo/poderes)", "WARNING"],
  ];
  for (const [campo, valor, rotulo, sev] of obrig) {
    if (!String(valor ?? "").trim()) {
      add({ code: "PARTY_FIELD_MISSING", severity: sev, findingType: "MISSING_INFORMATION", category: "data", target: campo, description: `${rotulo}: não informado na ficha.`, suggestedText: "Complete a ficha das partes e gere nova versão.", waivable: sev !== "BLOCKER", key: campo });
    }
  }
  for (const i of validateParties(P)) {
    add({ code: i.code, severity: i.severity, findingType: "VERIFIABLE_ERROR", category: "data", target: i.field, description: i.message, rationale: "Conferência estrutural (dígitos verificadores). Não comprova titularidade nem poderes.", waivable: i.severity !== "BLOCKER" });
  }
  const doc = onlyDigits(P.company.documentNumber);
  if (doc && (isValidCnpj(doc) || isValidCpf(doc))) {
    add({ code: "PARTY_DOCUMENT_STRUCTURE_OK", severity: "INFO", findingType: "VERIFIABLE_ERROR", category: "data", target: "company.documentNumber", description: `${documentTypeOf(doc) ?? "Documento"} do contratante com estrutura válida.`, rationale: "Somente os dígitos verificadores foram conferidos. Titularidade e situação cadastral NÃO foram verificadas.", requiresHumanDecision: false });
  }
  const cpf = onlyDigits(P.representative.cpf);
  if (cpf && isValidCpf(cpf)) {
    add({ code: "REPRESENTATIVE_CPF_STRUCTURE_OK", severity: "INFO", findingType: "VERIFIABLE_ERROR", category: "data", target: "representative.cpf", description: "CPF do representante com estrutura válida e distinto do documento da empresa.", rationale: "Dígitos conferidos; não prova que o CPF é da pessoa nem que ela tem poderes de representação.", requiresHumanDecision: false });
  }
  if (paras.length) {
    const textoDigitos = onlyDigits(paras.map((p) => p.text).join(" "));
    if (doc && !textoDigitos.includes(doc)) {
      add({ code: "PARTY_DOCUMENT_NOT_IN_TEXT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "data", target: "company.documentNumber", description: "O documento fiscal do contratante da ficha não aparece no texto do contrato." });
    }
    if (cpf && !textoDigitos.includes(cpf)) {
      add({ code: "REPRESENTATIVE_CPF_NOT_IN_TEXT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "data", target: "representative.cpf", description: "O CPF do representante da ficha não aparece no texto do contrato." });
    }
  }

  // ----- 3. Dados institucionais da B2C (preservar; divergência = achado) ---
  if (paras.length) {
    const textoDigitos = onlyDigits(paras.map((p) => p.text).join(" "));
    for (const s of input.acknowledgedStatics) {
      const d = onlyDigits(s);
      if (d.length < 11) continue;
      if (!textoDigitos.includes(d)) {
        add({ code: "B2C_STATIC_DATA_MISSING", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "data", target: "provider", description: "Um dado fixo reconhecido do modelo (dados da B2C) não aparece no documento gerado.", rationale: "Os dados da B2C são preservados conforme o modelo; nada é alterado automaticamente.", key: d });
      } else if (!(d.length === 14 ? isValidCnpj(d) : isValidCpf(d))) {
        add({ code: "B2C_STATIC_DATA_STRUCTURE", severity: "INFO", findingType: "SOURCE_DIVERGENCE", category: "data", target: "provider", description: "Documento institucional da B2C mantido como está no modelo, embora os dígitos verificadores não confiram.", rationale: "Mantido por orientação registrada; nenhuma troca automática.", key: d });
      }
    }
  }

  // ----- 4. Ficha comercial: datas, prazo, parcelas, total ----------------
  const T = input.terms;
  for (const i of validateCommercialTerms(T, input.calendar)) {
    add({ code: i.code, severity: i.severity, findingType: "VERIFIABLE_ERROR", category: "commercial", target: `terms.${i.field}`, description: i.message, waivable: i.severity !== "BLOCKER", key: `${i.code}:${i.message}` });
  }
  if (!T.signatureDate) {
    add({ code: "SIGNATURE_DATE_MISSING", severity: "WARNING", findingType: "MISSING_INFORMATION", category: "commercial", target: "terms.signatureDate", description: "Data de assinatura não informada (é distinta da data de início da prestação)." });
  }
  if ((T.currency || "BRL") !== "BRL") {
    add({ code: "CURRENCY_NOT_BRL", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: "terms.currency", description: `Moeda ${T.currency}: os modelos B2C e as regras de extenso são em reais.`, waivable: false });
  }
  if (T.businessDayRule !== "NONE" && input.calendar.holidays.length === 0) {
    add({ code: "HOLIDAY_CALENDAR_NOT_CONFIGURED", severity: "WARNING", findingType: "MISSING_INFORMATION", category: "commercial", target: "terms.businessDayRule", description: "Regra de dia útil sem calendário de feriados configurado: só sábados e domingos foram considerados.", rationale: "Calendário de feriados é configuração pendente (nacional/municipal/bancário)." });
  }

  // ----- 5. Documento × ficha -------------------------------------------
  for (const v of input.variables) {
    if (v.filled !== v.expected) {
      add({ code: "VARIABLE_DIVERGES_FROM_FICHA", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: `variables.${v.rawName}`, description: `"${v.label}" no documento não corresponde à ficha desta versão.`, currentText: v.filled, suggestedText: v.expected, waivable: false, key: v.rawName });
    }
  }
  if (paras.length) {
    const texto = paras.map((p) => p.text).join("\n");
    const datasTexto = sem(texto);
    const dataPresente = (d: string) => {
      const [y, m, dd] = d.split("-").map(Number);
      const MESES = ["janeiro", "fevereiro", "marco", "abril", "maio", "junho", "julho", "agosto", "setembro", "outubro", "novembro", "dezembro"];
      return texto.includes(formatDateKey(d)) || datasTexto.includes(`${dd} de ${MESES[m - 1]} de ${y}`) || datasTexto.includes(`${String(dd).padStart(2, "0")} de ${MESES[m - 1]} de ${y}`);
    };
    for (const [campo, d, rot] of [["terms.startDate", T.startDate, "início"], ["terms.endDate", T.endDate, "término"]] as const) {
      if (d && !dataPresente(d)) {
        add({ code: "DATE_NOT_IN_DOCUMENT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: campo, description: `A data de ${rot} da ficha (${formatDateKey(d)}) não aparece no texto do contrato.`, key: campo });
      }
    }

    // Prazo: mês ≠ 30 dias; número do prazo.
    for (const p of paras) {
      if (!/\b(prazo|vig[êe]ncia|dura[çc][ãa]o)\b/i.test(p.text) || /aviso|anteced|pagamento|vencimento|notifica|rescis|rescind|multa|[úu]teis|reembols|garantia/i.test(p.text)) continue;
      for (const m of p.text.matchAll(/\b(\d{1,3})\s*(?:\(\s*([a-zà-úA-ZÀ-Ú\s]{2,30})\s*\)\s*)?(dias|m[eê]s|meses)\b/gi)) {
        const n = Number(m[1]);
        const unidade = /dia/i.test(m[3]) ? "DAY" : "MONTH";
        if (unidade !== T.durationUnit) {
          add({ code: "TERM_UNIT_DIVERGENCE", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: "terms.durationUnit", clauseId: null, description: `A ficha fixa o prazo em ${T.durationUnit === "MONTH" ? "meses" : "dias"}, mas o texto fala em "${m[0]}". Mês civil não é o mesmo que 30 dias.`, evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), key: `${paragraphLocation(p)}:${m[0]}` });
        } else if (n !== T.durationValue) {
          add({ code: "TERM_VALUE_MISMATCH", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: alvoClausula(p), description: `O texto fala em prazo de "${m[0]}", mas a ficha tem ${T.durationValue} ${T.durationUnit === "MONTH" ? "mês(es)" : "dia(s)"}.`, evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), waivable: false, key: `${paragraphLocation(p)}:${m[0]}` });
        }
      }
    }

    // Parcelas no texto (ex.: "quatro parcelas" para três ciclos).
    for (const p of paras) {
      for (const m of p.text.matchAll(/\b(\d{1,2}|uma|duas|tr[êe]s|quatro|cinco|seis|sete|oito|nove|dez|onze|doze)\s*(?:\(\s*[a-zà-ú]+\s*\)\s*)?(parcelas|mensalidades|presta[çc][õo]es)\b/gi)) {
        const n = /^\d+$/.test(m[1]) ? Number(m[1]) : parseNumberWords(m[1]);
        if (n !== null && n !== T.installmentCount) {
          add({ code: "INSTALLMENTS_TEXT_MISMATCH", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: alvoClausula(p), description: `O texto fala em "${m[0]}", mas o cronograma tem ${T.installmentCount} parcela(s).`, evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), waivable: false, key: `${paragraphLocation(p)}:${m[0]}` });
        }
      }
    }

    // Valores: extenso, valores residuais, total presente.
    const conhecidos = new Set<number>([T.totalCents, ...(T.monthlyCents != null ? [T.monthlyCents] : []), ...T.schedule.map((s) => s.amountCents)]);
    const textoFontes = input.sources.map((s) => s.text).join("\n");
    const nasFontes = new Set<number>();
    for (const m of `${textoFontes}\n${T.mediaBudgetNote ?? ""}\n${T.negotiatedExceptions.join("\n")}\n${T.notes ?? ""}`.matchAll(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{2}))?/g)) {
      const c = parseBrlNumber(m[2] ? `${m[1]},${m[2]}` : m[1]);
      if (c !== null) nasFontes.add(c);
    }
    const daCondicao = (p: DocParagraph) => SPECIFIC_CONDITIONS.some((c) => c.id === "daily_budget" && c.re.test(p.text));
    let totalVisto = false;
    for (const p of paras) {
      for (const m of p.text.matchAll(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{2}))?(\s*\(([^)]{3,200})\))?/g)) {
        const cents = parseBrlNumber(m[2] ? `${m[1]},${m[2]}` : m[1]);
        if (cents === null) continue;
        if (cents === T.totalCents) totalVisto = true;
        if (m[4]) {
          const porExtenso = parseMoneyWords(m[4]);
          if (porExtenso !== null && porExtenso !== cents) {
            add({ code: "AMOUNT_WORDS_MISMATCH", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: alvoClausula(p), description: `Valor numérico e por extenso divergem: "${m[0].trim()}".`, evidence: [ev(p, m.index ?? 0, 160)], currentText: m[0].trim(), waivable: false, key: `${paragraphLocation(p)}:${m[0]}` });
          } else if (porExtenso === null && /reais|real|centavo/i.test(m[4])) {
            add({ code: "AMOUNT_WORDS_UNREADABLE", severity: "WARNING", findingType: "VERIFIABLE_ERROR", category: "commercial", target: alvoClausula(p), description: `Extenso não reconhecido — confira à mão: "${m[0].trim()}".`, evidence: [ev(p, m.index ?? 0, 160)], requiresHumanDecision: true, key: `${paragraphLocation(p)}:${m[0]}` });
          }
        }
        if (!conhecidos.has(cents) && !daCondicao(p)) {
          const daFonte = nasFontes.has(cents);
          add({
            code: "RESIDUAL_AMOUNT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p),
            description: daFonte
              ? `"R$ ${formatCentsPlain(cents)}" aparece nas fontes deste contrato, mas não na ficha atual — resto de um valor anterior?`
              : `"R$ ${formatCentsPlain(cents)}" não corresponde ao total, à mensalidade nem às parcelas da ficha, nem às fontes deste contrato — resto de outro contrato?`,
            evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), key: `${cents}:${paragraphLocation(p)}`,
          });
        }
      }
    }
    if (!totalVisto && !(T.modality === "MRR" && T.monthlyCents != null && texto.includes(formatCentsPlain(T.monthlyCents)))) {
      add({ code: "TOTAL_NOT_IN_DOCUMENT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: "terms.totalCents", description: `O preço total da ficha (R$ ${formatCentsPlain(T.totalCents)}) não aparece no texto.` });
    }

    // TCV antecipado × mensalidade recorrente.
    for (const p of paras) {
      if (T.modality === "TCV" && T.upfrontPayment) {
        const m = p.text.match(/\bmensalidades?\b|\bvalor\s+mensal\b|\bmensais\b/i);
        if (m && !negado(p.text, m.index ?? 0)) add({ code: "MODALITY_TEXT_DIVERGENCE", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: `Ficha TCV com pagamento integral antecipado, mas o texto fala em "${m[0]}".`, evidence: [ev(p, m.index ?? 0)], key: paragraphLocation(p) });
      }
      if (T.modality === "MRR") {
        const m = p.text.match(/pagamento\s+(?:integral|[úu]nico)|[àa]\s+vista|antecipadamente/i);
        if (m && !negado(p.text, m.index ?? 0)) add({ code: "MODALITY_TEXT_DIVERGENCE", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: `Ficha MRR (mensalidades), mas o texto fala em "${m[0]}".`, evidence: [ev(p, m.index ?? 0)], key: paragraphLocation(p) });
      }
    }

    // ----- 6. Escopo e plataformas -----------------------------------------
    const escopo = [...T.scope, ...T.negotiatedExceptions].join(" ");
    for (const pl of PLATFORMS) {
      for (const p of paras) {
        for (const m of p.text.matchAll(pl.re)) {
          if (negado(p.text, m.index ?? 0)) continue;
          if (!T.scope.length) {
            add({ code: "SCOPE_PLATFORMS_NOT_INFORMED", severity: "WARNING", findingType: "MISSING_INFORMATION", category: "commercial", target: "terms.scope", description: `O documento cita ${pl.label}, mas a ficha não lista as plataformas contratadas: não foi possível conferir.`, evidence: [ev(p, m.index ?? 0)], key: pl.id });
          } else if (!pl.scope.test(escopo)) {
            add({ code: "PLATFORM_NOT_CONTRACTED", severity: "BLOCKER", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: `${pl.label} aparece no texto, mas não está no escopo contratado (${T.scope.join(", ")}).`, evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), suggestedText: "Retire a plataforma do texto ou registre a contratação na ficha.", impactB2C: "Obrigação de entregar serviço não contratado.", impactClient: "Expectativa de serviço que não foi pago.", key: `${pl.id}:${paragraphLocation(p)}` });
          }
          break;
        }
      }
    }

    // ----- 7. Condições específicas sem previsão nas fontes ---------------
    const apoio = `${textoFontes}\n${escopo}\n${T.exclusions.join(" ")}\n${T.mediaBudgetNote ?? ""}\n${T.notes ?? ""}`;
    for (const c of SPECIFIC_CONDITIONS) {
      for (const p of paras) {
        const m = p.text.match(c.re);
        if (!m || negado(p.text, m.index ?? 0)) continue;
        if (!c.re.test(apoio)) {
          add({ code: "SPECIFIC_CONDITION_WITHOUT_SOURCE", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: `Condição específica (${c.label}) no texto sem previsão nas fontes deste contrato: "${m[0]}".`, rationale: "Condições negociadas para um cliente não viram padrão: só valem quando previstas na proposta/decisões deste contrato.", evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), key: `${c.id}:${paragraphLocation(p)}` });
        }
      }
    }

    // ----- 8. Promessa de resultado e comunicação --------------------------
    for (const p of paras) {
      for (const re of RESULT_PROMISE) {
        const m = p.text.match(re);
        if (m && !negado(p.text, m.index ?? 0)) {
          add({ code: "RESULT_PROMISE", severity: "WARNING", findingType: "LEGAL_RISK", category: "legal", target: alvoClausula(p), description: `Possível promessa de resultado: "${m[0]}".`, rationale: "Padrão B2C: compromisso com trabalho estratégico e metodologia, sem promessa numérica de resultado.", evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), impactB2C: "Obrigação de resultado que não depende só da B2C.", impactClient: "Expectativa que pode não se confirmar.", key: paragraphLocation(p) });
          break;
        }
      }
      if (/comunica|notifica|avis|contato/i.test(p.text)) {
        const m = p.text.match(/(e-?mail|whats\s?app|telefone|plataforma)[^.;]{0,40}?\s+e\s+(?:por\s+)?(e-?mail|whats\s?app|telefone|plataforma)/i);
        if (m && !/\bou\b/i.test(m[0])) {
          add({ code: "COMMUNICATION_JOINT_CHANNELS", severity: "INFO", findingType: "WORDING_SUGGESTION", category: "wording", target: alvoClausula(p), description: `Canais de comunicação listados em conjunto: "${m[0]}".`, rationale: "Padrão preferido: qualquer um dos canais escritos previstos é suficiente.", evidence: [ev(p, m.index ?? 0)], suggestedText: "…por qualquer um dos canais previstos (e-mail, WhatsApp ou plataforma)…", key: paragraphLocation(p) });
        }
      }
    }

    // ----- 9. Renovação e aviso prévio ------------------------------------
    let renovacaoNoTexto = false;
    for (const p of paras) {
      if (/rescis|rescind|resili/i.test(p.text)) continue; // rescisão antecipada é outro assunto
      const r = p.text.match(RENEWAL_AUTO);
      if (r && !negado(p.text, r.index ?? 0)) {
        renovacaoNoTexto = true;
        if (T.renewalPolicy !== "AUTOMATIC") {
          add({ code: "RENEWAL_TEXT_WITHOUT_POLICY", severity: "BLOCKER", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: `O texto prevê renovação automática, mas a ficha diz "${T.renewalPolicy === "NONE" ? "sem renovação" : "renovação expressa"}".`, evidence: [ev(p, r.index ?? 0)], currentText: trecho(p.text, r.index ?? 0), waivable: false, impactB2C: "Cobrança/serviço além do contratado.", impactClient: "Vínculo prorrogado sem ter sido negociado.", key: paragraphLocation(p) });
        }
      }
      const n = p.text.match(NOTICE_NON_RENEWAL);
      if (n && T.renewalPolicy === "NONE" && !negado(p.text, n.index ?? 0)) {
        add({ code: "NOTICE_WITHOUT_RENEWAL", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: alvoClausula(p), description: "Contrato sem renovação, mas o texto pede aviso para não renovar.", rationale: "Prazo fixo sem renovação: o aviso para não renovar e as remissões a ele perdem o sentido.", evidence: [ev(p, n.index ?? 0)], currentText: trecho(p.text, n.index ?? 0), key: paragraphLocation(p) });
      }
      const d = p.text.match(NOTICE_DAYS);
      if (d && /renova|aviso/i.test(p.text) && T.renewalNoticeDays != null && Number(d[1]) !== T.renewalNoticeDays) {
        add({ code: "NOTICE_DAYS_MISMATCH", severity: "BLOCKER", findingType: "VERIFIABLE_ERROR", category: "commercial", target: alvoClausula(p), description: `O texto pede ${d[1]} dias de antecedência; a ficha tem ${T.renewalNoticeDays}.`, evidence: [ev(p, d.index ?? 0)], waivable: false, key: paragraphLocation(p) });
      }
    }
    if (T.renewalPolicy === "AUTOMATIC" && !renovacaoNoTexto) {
      add({ code: "RENEWAL_POLICY_NOT_IN_TEXT", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: "terms.renewalPolicy", description: "A ficha prevê renovação automática, mas o texto não a descreve de forma reconhecível." });
    }

    // ----- 10. Remissões no texto -----------------------------------------
    const definidas = new Set<number>();
    for (const p of paras) {
      const h = p.text.match(HEADING_RE);
      if (h && p.text.length < 160) {
        const n = numeroDaClausula(h[1]);
        if (n) definidas.add(n);
      }
    }
    if (definidas.size) {
      for (const p of paras) {
        if (HEADING_RE.test(p.text) && p.text.length < 160) continue;
        for (const m of p.text.matchAll(/\bcl[áa]usula\s+(\d+(?:\.\d+)*|[a-zà-úA-ZÀ-Ú]+(?:\s+[a-zà-úA-ZÀ-Ú]+)?)/gi)) {
          const alvo = m[1].split(".")[0];
          const n = numeroDaClausula(alvo);
          if (n !== null && !definidas.has(n)) {
            add({ code: "CROSS_REFERENCE_BROKEN", severity: "WARNING", findingType: "VERIFIABLE_ERROR", category: "document", target: alvoClausula(p), description: `Remissão a "${m[0]}", mas não há cláusula ${n} no documento.`, rationale: "Cláusula removida ou renumerada ainda citada.", evidence: [ev(p, m.index ?? 0)], currentText: trecho(p.text, m.index ?? 0), key: `${paragraphLocation(p)}:${m[0]}` });
          }
        }
      }
    }

    // ----- 11. Dados residuais de outros clientes -------------------------
    for (const r of input.residual) {
      add({ code: r.code, severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "data", target: `document:${r.part}`, description: r.message, rationale: "Heurística: não garante encontrar todo dado residual.", key: `${r.part}:${r.match}` });
    }

    // ----- 12. Conteúdo com instruções (prompt injection) -----------------
    for (const p of paras) {
      const m = p.text.match(INJECTION);
      if (m) add({ code: "CONTENT_WITH_INSTRUCTIONS", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "security", target: alvoClausula(p), description: "O texto do contrato contém frase com cara de instrução para sistemas/agentes. É tratada como dado, nunca executada.", evidence: [ev(p, m.index ?? 0)], key: paragraphLocation(p) });
    }
  }
  for (const s of input.sources) {
    const m = s.text.match(INJECTION);
    if (m) {
      add({ code: "SOURCE_WITH_INSTRUCTIONS", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "security", target: `source:${s.id}`, description: `A fonte "${s.label}" contém frase com cara de instrução para sistemas/agentes. É tratada como dado, nunca executada.`, evidence: [{ sourceId: s.id, sourceLabel: s.label, location: "texto", quote: trecho(s.text, m.index ?? 0), verified: true }], key: s.id });
    }
  }

  // ----- 13. Proposta aceita × ficha ---------------------------------------
  const proposta = input.acceptedProposalSourceId ? input.sources.find((s) => s.id === input.acceptedProposalSourceId) : null;
  if (!proposta) {
    add({ code: "PROPOSAL_NOT_REGISTERED", severity: "INFO", findingType: "MISSING_INFORMATION", category: "missing_evidence", target: "case.acceptedProposal", description: "Proposta aceita não registrada no dossiê: a coerência entre proposta e ficha NÃO foi verificada.", requiresHumanDecision: false });
  } else {
    const valores = [...proposta.text.matchAll(/R\$\s*(\d{1,3}(?:\.\d{3})+|\d+)(?:,(\d{2}))?/g)].map((m) => ({ c: parseBrlNumber(m[2] ? `${m[1]},${m[2]}` : m[1]), at: m.index ?? 0 }));
    const bate = valores.some((v) => v.c === T.totalCents || (T.monthlyCents != null && v.c === T.monthlyCents));
    if (valores.length && !bate) {
      add({ code: "PROPOSAL_AMOUNT_DIVERGENCE", severity: "WARNING", findingType: "SOURCE_DIVERGENCE", category: "commercial", target: "terms.totalCents", description: `Nenhum valor da proposta aceita corresponde ao total (R$ ${formatCentsPlain(T.totalCents)}) ou à mensalidade da ficha.`, rationale: "Mudança posterior à proposta precisa estar registrada como decisão.", evidence: valores.slice(0, 3).map((v) => ({ sourceId: proposta.id, sourceLabel: proposta.label, location: "texto", quote: trecho(proposta.text, v.at), verified: true })) });
    }
  }

  // ----- 14. Renderização ---------------------------------------------------
  if (input.fontsMissing.length) {
    add({ code: "FONTS_SUBSTITUTED", severity: "WARNING", findingType: "VERIFIABLE_ERROR", category: "layout", target: "document", description: `Fontes do modelo ausentes no conversor, substituídas no PDF: ${input.fontsMissing.join(", ")}.`, rationale: "Fidelidade visual só depois de conferir o PDF. \"Mesmas métricas\" tende a manter quebras de linha e paginação, mas o desenho das letras não é o original." });
  }

  // Um achado por impressão digital (mesma regra no mesmo lugar).
  const vistos = new Set<string>();
  return out.filter((f) => (vistos.has(f.fingerprint) ? false : (vistos.add(f.fingerprint), true)));
}

/** Limitações SEMPRE registradas na execução determinística. */
export function ruleLimitations(input: ReviewInput): string[] {
  const out = [
    "CPF/CNPJ: conferida só a estrutura (dígitos); titularidade e poderes de representação não foram verificados.",
    "Regras de texto são heurísticas: \"nenhum achado\" significa nada encontrado por estas regras, não ausência de problema.",
    "Layout (marca d'água, paginação, fontes) não comparado com PDF de referência: conferência visual humana pendente.",
  ];
  if (!input.paragraphs) out.push("Texto do documento indisponível: regras de texto não executadas.");
  if (input.terms.businessDayRule !== "NONE" && input.calendar.holidays.length === 0) out.push("Calendário de feriados não configurado.");
  return out;
}
