import { addDays, formatDateKey, isDateKey, type DateKey } from "@/lib/competence";
import { formatCents, isCents, splitCents, type Cents } from "./money";

/**
 * TERMOS COMERCIAIS E CRONOGRAMA EXPLÍCITO (Etapa 1 do módulo de contratos).
 *
 * Quatro coisas INDEPENDENTES que o cálculo antigo misturava:
 *  · data de ASSINATURA (quando as partes assinam);
 *  · PRESTAÇÃO: início, prazo (meses ou dias) e término;
 *  · PREÇO: total, mensalidade (MRR) e parcelas;
 *  · VENCIMENTOS: cada parcela com data original e data ajustada.
 *
 * O defeito de origem: contar meses civis TOCADOS pela vigência. 15/10/2026 →
 * 14/01/2027 toca out, nov, dez e jan — o cálculo antigo gerava 4 cobranças
 * (R$ 5.200) para 3 ciclos de R$ 1.300 (R$ 3.900). Aqui o cronograma é uma
 * LISTA explícita, aprovada junto com o contrato; nada é inferido do
 * calendário.
 *
 * Todas as datas são dia civil `YYYY-MM-DD` (sem hora nem fuso). Puro: roda no
 * servidor e no navegador (wizard).
 */

export type Modality = "MRR" | "TCV" | "ONE_TIME" | "CUSTOM";
export type DurationUnit = "MONTH" | "DAY";
export type RenewalPolicy = "NONE" | "EXPRESS" | "AUTOMATIC";
export type BusinessDayRule = "NONE" | "NEXT_BUSINESS_DAY" | "PREVIOUS_BUSINESS_DAY";

export type ScheduleItem = {
  /** 1, 2, 3… */
  sequence: number;
  amountCents: Cents;
  /** Vencimento combinado (antes de qualquer regra de dia útil). */
  originalDueDate: DateKey;
  /** Vencimento efetivo depois da regra de dia útil. */
  adjustedDueDate: DateKey;
  /** Período de serviço a que a parcela se refere (quando aplicável). */
  servicePeriodStart: DateKey | null;
  servicePeriodEnd: DateKey | null;
};

export type CommercialTerms = {
  modality: Modality;
  totalCents: Cents;
  /** Mensalidade (MRR). Null em TCV/avulso. */
  monthlyCents: Cents | null;
  installmentCount: number;
  /** TCV: período inteiro pago no ato. */
  upfrontPayment: boolean;
  signatureDate: DateKey | null;
  startDate: DateKey;
  durationValue: number;
  durationUnit: DurationUnit;
  /** Informado (não derivado em silêncio): diverge do prazo → pendência. */
  endDate: DateKey;
  /** Dia recorrente de vencimento (1–31). Null = o dia do 1º vencimento. */
  dueDay: number | null;
  businessDayRule: BusinessDayRule;
  renewalPolicy: RenewalPolicy;
  renewalNoticeDays: number | null;
  paymentMethods: string[];
  schedule: ScheduleItem[];
};

export type TermsIssue = {
  code: string;
  severity: "BLOCKER" | "WARNING";
  field: string;
  message: string;
};

// ---------------------------------------------------------------------------
// Calendário civil
// ---------------------------------------------------------------------------

function parts(day: DateKey): { y: number; m: number; d: number } {
  if (!isDateKey(day)) throw new RangeError(`Data inválida: ${day}`);
  return { y: +day.slice(0, 4), m: +day.slice(5, 7), d: +day.slice(8, 10) };
}

function key(y: number, m: number, d: number): DateKey {
  return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/**
 * Intervalo aceito para as datas de um contrato (26/10/2026). `isDateKey` aceita qualquer dia civil de 4
 * dígitos, inclusive o ano PARCIAL que o input de data entrega enquanto a pessoa digita ("0202-11-01").
 * Fora daqui a data é tratada como não informada: na tela, término e cronograma ficam pendentes; no
 * servidor, é recusada.
 */
export const CONTRACT_YEAR_MIN = 2000;
export const CONTRACT_YEAR_MAX = 2100;

export function isContractDate(value: unknown): value is DateKey {
  if (!isDateKey(value)) return false;
  const y = +value.slice(0, 4);
  return y >= CONTRACT_YEAR_MIN && y <= CONTRACT_YEAR_MAX;
}

const FORA_DO_INTERVALO = `use um ano entre ${CONTRACT_YEAR_MIN} e ${CONTRACT_YEAR_MAX}`;

export function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** Mesmo dia `day` (clamp no fim do mês) `n` meses depois do mês de `base`. */
export function monthlyDate(base: DateKey, n: number, day: number): DateKey {
  const p = parts(base);
  const idx = p.y * 12 + (p.m - 1) + n;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  return key(y, m, Math.min(day, daysInMonth(y, m)));
}

/**
 * Último dia da prestação (inclusivo).
 *
 *  · DIAS: início + N − 1 (30 dias a partir de 15/10 → 13/11).
 *  · MESES: véspera do "aniversário". 15/10 + 3 meses → 14/01. Quando o dia
 *    do início não existe no mês final (31/01 + 1 mês), o período termina no
 *    último dia desse mês (28/02, ou 29/02 em ano bissexto) — nunca invade
 *    março, nunca encolhe para 27/02.
 */
export function computeEndDate(start: DateKey, durationValue: number, unit: DurationUnit): DateKey {
  if (!Number.isInteger(durationValue) || durationValue < 1) {
    throw new RangeError("Prazo deve ser um número inteiro positivo.");
  }
  if (unit === "DAY") return addDays(start, durationValue - 1);
  const p = parts(start);
  const idx = p.y * 12 + (p.m - 1) + durationValue;
  const y = Math.floor(idx / 12);
  const m = (idx % 12) + 1;
  if (p.d > daysInMonth(y, m)) return key(y, m, daysInMonth(y, m));
  return addDays(key(y, m, p.d), -1);
}

/**
 * TÉRMINO DERIVADO (25/10/2026): na ficha, o término é sempre o resultado de início + prazo + unidade
 * (data civil, término INCLUSIVO — 26/10/2026 + 3 meses = 25/01/2027), recalculado quando um dos três muda.
 * Dado incompleto ou inválido → "" (a ficha acusa a falta; nunca fica um término velho com cara de calculado).
 * Início com ano parcial (digitação em curso) ou fora do intervalo do contrato também é incompleto.
 */
export function deriveEndDate(start: string, durationText: string, unit: DurationUnit): DateKey | "" {
  const n = /^\d{1,5}$/.test(durationText.trim()) ? parseInt(durationText.trim(), 10) : null;
  if (n == null || n < 1 || !isContractDate(start) || (unit !== "MONTH" && unit !== "DAY")) return "";
  return computeEndDate(start, n, unit);
}

/**
 * Aplica uma mudança no formulário da ficha. Só quando início, prazo ou unidade mudam o término é
 * recalculado; abrir uma ficha gravada (nenhuma mudança) preserva o término histórico como está.
 */
export function withDerivedEnd<T extends { startDate: string; durationValue: string; durationUnit: DurationUnit; endDate: string }>(prev: T, changes: Partial<T>): T {
  const next = { ...prev, ...changes };
  if (!("startDate" in changes || "durationValue" in changes || "durationUnit" in changes)) return next;
  return { ...next, endDate: deriveEndDate(next.startDate, next.durationValue, next.durationUnit) };
}

/** Ciclos mensais COMPLETOS ou iniciados entre início e término. */
export function monthlyCycles(start: DateKey, end: DateKey): number {
  if (end < start) return 0;
  let n = 0;
  // limite defensivo: 50 anos
  while (n < 600) {
    const next = computeEndDate(start, n + 1, "MONTH");
    n += 1;
    if (next >= end) return n;
  }
  return n;
}

/** 0 = domingo … 6 = sábado. */
export function weekday(day: DateKey): number {
  const p = parts(day);
  return new Date(Date.UTC(p.y, p.m - 1, p.d)).getUTCDay();
}

export type BusinessCalendar = {
  /** Feriados que valem para os vencimentos (configuração explícita). */
  holidays: readonly DateKey[];
};

/**
 * Sem feriados embutidos DE PROPÓSITO: calendário (nacional, municipal, do
 * banco) é decisão de configuração. Sábado e domingo nunca são dia útil.
 */
export const DEFAULT_BUSINESS_CALENDAR: BusinessCalendar = { holidays: [] };

export function isBusinessDay(day: DateKey, cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR): boolean {
  const w = weekday(day);
  return w !== 0 && w !== 6 && !cal.holidays.includes(day);
}

/** Aplica a regra de dia útil — separada do vencimento original. */
export function adjustDueDate(
  day: DateKey,
  rule: BusinessDayRule,
  cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR
): DateKey {
  if (rule === "NONE") return day;
  const step = rule === "NEXT_BUSINESS_DAY" ? 1 : -1;
  let d = day;
  for (let i = 0; i < 31 && !isBusinessDay(d, cal); i++) d = addDays(d, step);
  return d;
}

// ---------------------------------------------------------------------------
// Cronograma
// ---------------------------------------------------------------------------

export type BuildScheduleInput = {
  totalCents: Cents;
  installmentCount: number;
  firstDueDate: DateKey;
  /** Dia recorrente; null = dia do primeiro vencimento. */
  dueDay?: number | null;
  businessDayRule?: BusinessDayRule;
  calendar?: BusinessCalendar;
  /** Para atribuir o período de serviço de cada parcela (MRR). */
  service?: { startDate: DateKey; endDate: DateKey; perInstallment: "MONTH" | "WHOLE_TERM" } | null;
};

/**
 * Cronograma SUGERIDO a partir do total, da quantidade e do 1º vencimento.
 * É só um ponto de partida: o que vale é a lista gravada e aprovada.
 */
export function buildSchedule(input: BuildScheduleInput): ScheduleItem[] {
  const amounts = splitCents(input.totalCents, input.installmentCount);
  const day = input.dueDay ?? parts(input.firstDueDate).d;
  const rule = input.businessDayRule ?? "NONE";
  return amounts.map((amountCents, i) => {
    // O 1º vencimento é o informado; o dia recorrente vale para os seguintes.
    const originalDueDate = i === 0 ? input.firstDueDate : monthlyDate(input.firstDueDate, i, day);
    let servicePeriodStart: DateKey | null = null;
    let servicePeriodEnd: DateKey | null = null;
    if (input.service) {
      if (input.service.perInstallment === "WHOLE_TERM") {
        servicePeriodStart = input.service.startDate;
        servicePeriodEnd = input.service.endDate;
      } else {
        servicePeriodStart = i === 0 ? input.service.startDate : addDays(computeEndDate(input.service.startDate, i, "MONTH"), 1);
        const end = computeEndDate(input.service.startDate, i + 1, "MONTH");
        servicePeriodEnd = end > input.service.endDate ? input.service.endDate : end;
        if (servicePeriodStart > input.service.endDate) {
          servicePeriodStart = null;
          servicePeriodEnd = null;
        }
      }
    }
    return {
      sequence: i + 1,
      amountCents,
      originalDueDate,
      adjustedDueDate: adjustDueDate(originalDueDate, rule, input.calendar),
      servicePeriodStart,
      servicePeriodEnd,
    };
  });
}

/**
 * Mudança de PREÇO TOTAL: o total muda e o cronograma acompanha (mesmas
 * datas, valores redivididos). R$ 3.000 de total continua sendo total — a
 * mensalidade é recalculada a partir dele, nunca o contrário.
 */
export function reviseTotal(terms: CommercialTerms, newTotalCents: Cents): CommercialTerms {
  const amounts = splitCents(newTotalCents, terms.schedule.length || terms.installmentCount);
  const schedule = terms.schedule.map((s, i) => ({ ...s, amountCents: amounts[i] }));
  const equal = amounts.every((a) => a === amounts[0]);
  return {
    ...terms,
    totalCents: newTotalCents,
    monthlyCents: terms.modality === "MRR" ? (equal ? amounts[0] : null) : terms.monthlyCents,
    schedule,
  };
}

// ---------------------------------------------------------------------------
// Validação de coerência
// ---------------------------------------------------------------------------

export function hasBlockers(issues: TermsIssue[]): boolean {
  return issues.some((i) => i.severity === "BLOCKER");
}

/**
 * Coerência entre prazo, datas, preço e cronograma. Não corrige nada: cada
 * divergência vira pendência objetiva para a pessoa decidir.
 */
export function validateCommercialTerms(
  t: CommercialTerms,
  cal: BusinessCalendar = DEFAULT_BUSINESS_CALENDAR
): TermsIssue[] {
  const issues: TermsIssue[] = [];
  const blocker = (code: string, field: string, message: string) =>
    issues.push({ code, severity: "BLOCKER", field, message });
  const warning = (code: string, field: string, message: string) =>
    issues.push({ code, severity: "WARNING", field, message });

  if (!isDateKey(t.startDate)) blocker("START_INVALID", "startDate", "Informe a data de início da prestação.");
  else if (!isContractDate(t.startDate)) blocker("START_INVALID", "startDate", `Data de início fora do intervalo aceito (${FORA_DO_INTERVALO}).`);
  if (!isDateKey(t.endDate)) blocker("END_INVALID", "endDate", "Informe a data de término da prestação.");
  else if (!isContractDate(t.endDate)) blocker("END_INVALID", "endDate", `Data de término fora do intervalo aceito (${FORA_DO_INTERVALO}).`);
  if (t.signatureDate != null && !isContractDate(t.signatureDate)) {
    blocker("SIGNATURE_INVALID", "signatureDate", isDateKey(t.signatureDate) ? `Data de assinatura fora do intervalo aceito (${FORA_DO_INTERVALO}).` : "Data de assinatura inválida.");
  }
  if (!Number.isInteger(t.durationValue) || t.durationValue < 1) {
    blocker("DURATION_INVALID", "durationValue", "Informe o prazo (número inteiro de meses ou dias).");
  }
  if (!isCents(t.totalCents) || t.totalCents <= 0) {
    blocker("TOTAL_INVALID", "totalCents", "Informe o preço total do contrato.");
  }
  if (!Number.isInteger(t.installmentCount) || t.installmentCount < 1) {
    blocker("INSTALLMENTS_INVALID", "installmentCount", "Informe a quantidade de parcelas.");
  }
  if (t.dueDay != null && (!Number.isInteger(t.dueDay) || t.dueDay < 1 || t.dueDay > 31)) {
    blocker("DUE_DAY_INVALID", "dueDay", "Dia de vencimento deve ficar entre 1 e 31.");
  }
  if (issues.length > 0) return issues; // o resto depende destes campos

  if (t.endDate < t.startDate) {
    blocker("END_BEFORE_START", "endDate", "O término é anterior ao início.");
  } else {
    const expected = computeEndDate(t.startDate, t.durationValue, t.durationUnit);
    if (expected !== t.endDate) {
      const prazo = `${t.durationValue} ${t.durationUnit === "MONTH" ? (t.durationValue === 1 ? "mês" : "meses") : t.durationValue === 1 ? "dia" : "dias"}`;
      blocker(
        "END_MISMATCH",
        "endDate",
        `Prazo de ${prazo} a partir de ${formatDateKey(t.startDate)} termina em ${formatDateKey(expected)}, ` +
          `mas o término informado é ${formatDateKey(t.endDate)}. Ajuste o prazo ou o término — nenhum dos dois é corrigido automaticamente.`
      );
    }
  }

  if (t.signatureDate && t.signatureDate > t.startDate) {
    warning(
      "SIGNATURE_AFTER_START",
      "signatureDate",
      `A assinatura (${formatDateKey(t.signatureDate)}) é posterior ao início da prestação (${formatDateKey(t.startDate)}). Confirme se é intencional.`
    );
  }

  // ----- cronograma -----
  const s = t.schedule;
  if (s.length !== t.installmentCount) {
    blocker(
      "SCHEDULE_COUNT_MISMATCH",
      "schedule",
      `O cronograma tem ${s.length} parcela(s), mas a ficha diz ${t.installmentCount}.`
    );
  }
  const sum = s.reduce((acc, x) => acc + x.amountCents, 0);
  if (sum !== t.totalCents) {
    blocker(
      "SCHEDULE_TOTAL_MISMATCH",
      "schedule",
      `As parcelas somam ${formatCents(sum)}, mas o preço total é ${formatCents(t.totalCents)}.`
    );
  }
  s.forEach((x, i) => {
    if (x.sequence !== i + 1) blocker("SCHEDULE_SEQUENCE", "schedule", "Numeração das parcelas fora de ordem.");
    if (!isCents(x.amountCents) || x.amountCents <= 0) {
      blocker("SCHEDULE_AMOUNT_INVALID", "schedule", `Parcela ${i + 1}: valor inválido.`);
    }
    if (!isContractDate(x.originalDueDate) || !isContractDate(x.adjustedDueDate)) {
      blocker("SCHEDULE_DATE_INVALID", "schedule", `Parcela ${i + 1}: vencimento inválido (${FORA_DO_INTERVALO}).`);
      return;
    }
    if (i > 0 && isDateKey(s[i - 1].originalDueDate) && x.originalDueDate <= s[i - 1].originalDueDate) {
      blocker("SCHEDULE_NOT_INCREASING", "schedule", `Parcela ${i + 1} vence antes ou junto da anterior.`);
    }
    const expectedAdj = adjustDueDate(x.originalDueDate, t.businessDayRule, cal);
    if (x.adjustedDueDate !== expectedAdj) {
      warning(
        "SCHEDULE_ADJUSTMENT_MANUAL",
        "schedule",
        `Parcela ${i + 1}: vencimento ajustado (${formatDateKey(x.adjustedDueDate)}) difere da regra de dia útil (${formatDateKey(expectedAdj)}).`
      );
    }
    if (x.originalDueDate > t.endDate) {
      // Permitido quando negociado (pagamento após o serviço) — só alerta.
      warning(
        "DUE_AFTER_END",
        "schedule",
        `Parcela ${i + 1} vence (${formatDateKey(x.originalDueDate)}) depois do término da prestação. Confirme que foi negociado.`
      );
    }
  });

  // ----- modalidade -----
  if (t.modality === "MRR") {
    const cycles = t.durationUnit === "MONTH" ? t.durationValue : monthlyCycles(t.startDate, t.endDate);
    if (t.installmentCount > cycles) {
      blocker(
        "INSTALLMENTS_EXCEED_CYCLES",
        "installmentCount",
        `${t.installmentCount} mensalidades para ${cycles} ciclo(s) de prestação — confira a quantidade de parcelas.`
      );
    }
    if (t.monthlyCents == null) {
      blocker("MONTHLY_MISSING", "monthlyCents", "Contrato MRR precisa da mensalidade.");
    } else if (t.monthlyCents * t.installmentCount !== t.totalCents) {
      blocker(
        "MONTHLY_TOTAL_MISMATCH",
        "monthlyCents",
        `${t.installmentCount} × ${formatCents(t.monthlyCents)} = ${formatCents(t.monthlyCents * t.installmentCount)}, ` +
          `diferente do total de ${formatCents(t.totalCents)}.`
      );
    }
  }
  if (t.modality === "TCV" && t.upfrontPayment) {
    if (t.installmentCount !== 1) {
      blocker("TCV_UPFRONT_INSTALLMENTS", "installmentCount", "TCV com pagamento antecipado é uma parcela única do valor total.");
    }
    if (s[0] && isDateKey(s[0].originalDueDate) && s[0].originalDueDate > t.startDate) {
      warning(
        "TCV_UPFRONT_LATE",
        "schedule",
        `Pagamento antecipado vence (${formatDateKey(s[0].originalDueDate)}) depois do início (${formatDateKey(t.startDate)}).`
      );
    }
  }

  if (t.renewalPolicy === "AUTOMATIC" && t.renewalNoticeDays == null) {
    warning("RENEWAL_NOTICE_MISSING", "renewalNoticeDays", "Renovação automática sem prazo de aviso para não renovar.");
  }
  return issues;
}
