import { parseBRL } from "@/lib/format";

/**
 * DINHEIRO DO CONTRATO EM CENTAVOS INTEIROS (Etapa 1).
 *
 * Termos comerciais e cronograma guardam centavos (`Int`), nunca ponto
 * flutuante: soma de parcelas tem de bater EXATAMENTE com o total. A
 * conversão para Decimal(14,2) só acontece na borda com os modelos antigos
 * (GeneratedContract.amount, Contract.totalValue).
 */

export type Cents = number;

/** Teto de Int4 do Postgres: R$ 21.474.836,47 por campo. */
export const MAX_CENTS = 2_147_483_647;

export function isCents(v: unknown): v is Cents {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_CENTS;
}

/** "1.300,00" | "R$ 1300" | "1300.5" → 130000 | 130000 | 130050. Vazio/ inválido → null. */
export function parseCents(value: string | null | undefined): Cents | null {
  const raw = String(value ?? "").trim();
  if (!raw || !/\d/.test(raw)) return null;
  const n = parseBRL(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  const c = Math.round(n * 100);
  return isCents(c) ? c : null;
}

/** 130000 → "1.300,00" (sem "R$", que o texto do modelo costuma ter). */
export function formatCentsPlain(cents: Cents): string {
  const reais = Math.floor(cents / 100);
  const centavos = String(cents % 100).padStart(2, "0");
  return `${reais.toLocaleString("pt-BR")},${centavos}`;
}

/** 130000 → "R$ 1.300,00". */
export function formatCents(cents: Cents): string {
  return `R$ ${formatCentsPlain(cents)}`;
}

/** Centavos → número em reais para colunas Decimal(14,2) legadas. */
export function centsToDecimal(cents: Cents): number {
  return cents / 100;
}

/**
 * Divide o total em N parcelas iguais; o resíduo vai na ÚLTIMA (mesma
 * convenção de services/tcv-installments: o cliente confere a primeira).
 */
export function splitCents(total: Cents, count: number): Cents[] {
  if (!Number.isInteger(count) || count < 1) throw new RangeError("Quantidade de parcelas inválida.");
  const base = Math.floor(total / count);
  const out = Array.from({ length: count }, () => base);
  out[count - 1] = total - base * (count - 1);
  return out;
}
