/**
 * DOCUMENTOS FISCAIS DAS PARTES (Etapa 1 do módulo de contratos).
 *
 * Empresa e representante são pessoas DIFERENTES: a empresa tem CNPJ (ou CPF,
 * quando o contratante é pessoa física) e o representante tem CPF próprio. O
 * defeito que motivou este arquivo: `{{CPF}}` era pré-preenchido com o
 * `Client.document` — o CNPJ da empresa ia parar no campo do CPF da pessoa
 * que assina.
 *
 * A verificação aqui é de DÍGITOS. Ela não prova titularidade nem poder de
 * representação; só evita número impossível e troca CPF ↔ CNPJ.
 */

export type FiscalDocumentType = "CPF" | "CNPJ";

/** Só os dígitos. */
export function onlyDigits(value: string | null | undefined): string {
  return String(value ?? "").replace(/\D/g, "");
}

function allSameDigit(d: string): boolean {
  return /^(\d)\1+$/.test(d);
}

export function isValidCpf(value: string | null | undefined): boolean {
  const d = onlyDigits(value);
  if (d.length !== 11 || allSameDigit(d)) return false;
  const calc = (len: number) => {
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * (len + 1 - i);
    const r = (sum * 10) % 11;
    return r === 10 ? 0 : r;
  };
  return calc(9) === Number(d[9]) && calc(10) === Number(d[10]);
}

export function isValidCnpj(value: string | null | undefined): boolean {
  const d = onlyDigits(value);
  if (d.length !== 14 || allSameDigit(d)) return false;
  const calc = (len: number) => {
    const pesos = len === 12 ? [5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2] : [6, 5, 4, 3, 2, 9, 8, 7, 6, 5, 4, 3, 2];
    let sum = 0;
    for (let i = 0; i < len; i++) sum += Number(d[i]) * pesos[i];
    const r = sum % 11;
    return r < 2 ? 0 : 11 - r;
  };
  return calc(12) === Number(d[12]) && calc(13) === Number(d[13]);
}

/** Tipo pelo número de dígitos (11 → CPF, 14 → CNPJ); null se nenhum. */
export function documentTypeOf(value: string | null | undefined): FiscalDocumentType | null {
  const d = onlyDigits(value);
  if (d.length === 11) return "CPF";
  if (d.length === 14) return "CNPJ";
  return null;
}

export function isValidDocument(value: string | null | undefined): boolean {
  const t = documentTypeOf(value);
  return t === "CPF" ? isValidCpf(value) : t === "CNPJ" ? isValidCnpj(value) : false;
}

/** 12345678000195 → 12.345.678/0001-95 · 52998224725 → 529.982.247-25. */
export function formatDocument(value: string | null | undefined): string {
  const d = onlyDigits(value);
  if (d.length === 14) return d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5");
  if (d.length === 11) return d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4");
  return String(value ?? "");
}
