/**
 * PRAZO DO CONVITE de assinatura (validade do envelope no Clicksign — NÃO é
 * a vigência do contrato). O plano guarda um INSTANTE (`deadlineAt`, ISO em
 * UTC); o campo `datetime-local` mostra e recebe a HORA DE PAREDE de um fuso.
 * As duas conversões usam o MESMO fuso, então mostrar e salvar sem editar não
 * desloca o instante (precisão de minuto, a do campo).
 * Sem `timeZone`: o fuso do ambiente (no navegador, o da pessoa).
 */

type Partes = { year: number; month: number; day: number; hour: number; minute: number; second: number };

function partes(t: number, timeZone?: string): Partes {
  const f = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { year: +p.year, month: +p.month, day: +p.day, hour: +p.hour, minute: +p.minute, second: +p.second };
}

/** Diferença (ms) entre a hora de parede no fuso e o UTC, no instante `t`. */
function deslocamento(t: number, timeZone?: string): number {
  const p = partes(t, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

const dois = (n: number) => String(n).padStart(2, "0");

/** Instante ISO → valor de `datetime-local` ("AAAA-MM-DDTHH:mm") no fuso. Inválido → "". */
export function isoParaDatetimeLocal(iso: string, timeZone?: string): string {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "";
  const p = partes(t, timeZone);
  return `${p.year}-${dois(p.month)}-${dois(p.day)}T${dois(p.hour)}:${dois(p.minute)}`;
}

/** Valor de `datetime-local` (hora de parede no fuso) → instante ISO em UTC. Inválido → null. */
export function datetimeLocalParaIso(valor: string, timeZone?: string): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/.exec(String(valor ?? ""));
  if (!m) return null;
  const parede = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
  // Duas passadas: o deslocamento é o do instante resultante (mudança de horário de verão).
  let t = parede - deslocamento(parede, timeZone);
  t = parede - deslocamento(t, timeZone);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}
