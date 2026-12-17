import { z } from "zod";
import { isDateKey } from "@/lib/competence";
import { MAX_CENTS } from "./money";
import { onlyDigits } from "./documents";
import type { ContractParties } from "./parties";
import { isContractDate, CONTRACT_YEAR_MAX, CONTRACT_YEAR_MIN, type CommercialTerms } from "./terms";

/**
 * Entrada (navegador → servidor) das partes e da ficha comercial. Tudo é
 * revalidado no servidor: o navegador só propõe.
 */

// Dia civil válido E dentro do intervalo do contrato: o ano parcial do input de data ("0202-11-01") não passa.
const dateKey = z
  .string()
  .refine(isContractDate, {
    error: (issue) => isDateKey(String(issue.input)) ? `Data fora do intervalo aceito (ano entre ${CONTRACT_YEAR_MIN} e ${CONTRACT_YEAR_MAX}).` : "Data inválida (use AAAA-MM-DD).",
  });
const cents = z.number().int().min(0).max(MAX_CENTS);
const text = (max = 300) => z.string().trim().max(max).default("");

export const PartiesSchema = z.object({
  company: z.object({
    tradeName: text(),
    legalName: text(),
    documentNumber: z.string().transform(onlyDigits).pipe(z.string().max(14)).default(""),
    email: text(),
    phone: text(60),
    address: text(500),
    postalCode: z.string().transform(onlyDigits).pipe(z.string().max(8)).default(""),
    city: text(120),
    state: text(2),
    segment: text(120),
  }),
  representative: z.object({
    name: text(),
    cpf: z.string().transform(onlyDigits).pipe(z.string().max(11)).default(""),
    email: text(),
    phone: text(60),
    role: text(120),
  }),
}) satisfies z.ZodType<ContractParties, unknown>;

export const ScheduleItemSchema = z.object({
  sequence: z.number().int().min(1),
  amountCents: cents,
  originalDueDate: dateKey,
  adjustedDueDate: dateKey,
  servicePeriodStart: dateKey.nullable(),
  servicePeriodEnd: dateKey.nullable(),
});

export const TermsSchema = z.object({
  modality: z.enum(["MRR", "TCV", "ONE_TIME", "CUSTOM"]),
  totalCents: cents,
  monthlyCents: cents.nullable(),
  installmentCount: z.number().int().min(1).max(120),
  upfrontPayment: z.boolean(),
  signatureDate: dateKey.nullable(),
  startDate: dateKey,
  durationValue: z.number().int().min(1).max(3650),
  durationUnit: z.enum(["MONTH", "DAY"]),
  endDate: dateKey,
  dueDay: z.number().int().min(1).max(31).nullable(),
  businessDayRule: z.enum(["NONE", "NEXT_BUSINESS_DAY", "PREVIOUS_BUSINESS_DAY"]),
  renewalPolicy: z.enum(["NONE", "EXPRESS", "AUTOMATIC"]),
  renewalNoticeDays: z.number().int().min(0).max(365).nullable(),
  paymentMethods: z.array(z.string().trim().min(1).max(40)).max(10),
  schedule: z.array(ScheduleItemSchema).min(1).max(120),
}) satisfies z.ZodType<CommercialTerms, unknown>;

export function parsePartiesJson(raw: string): ContractParties {
  return PartiesSchema.parse(JSON.parse(raw || "{}"));
}

export function parseTermsJson(raw: string): CommercialTerms {
  return TermsSchema.parse(JSON.parse(raw || "{}"));
}
