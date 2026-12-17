import type { TemplateVariable } from "@/lib/docx/template";
import { applyPartyField, effectiveField, isDerivedVariable, isFixedVariable } from "@/lib/contracts/fields";
import type { ContractParties } from "@/lib/contracts/parties";
import { adjustDueDate, buildSchedule, computeEndDate, reviseTotal, validateCommercialTerms, type CommercialTerms } from "@/lib/contracts/terms";
import { isDateKey } from "@/lib/competence";
import type { TextOverride } from "@/lib/docx/paragraph-edit";

type State = { parties: ContractParties; terms: CommercialTerms; freeValues: Record<string, string>; overrides: TextOverride[]; holidays: string[] };
type Field = { field: string; value: string; label: string };
const contains = (s: string, v: string) => v.length > 0 && s.includes(v);
const occurrences = (s: string, v: string) => v ? s.split(v).length - 1 : 0;
export function linkedFields(variables: TemplateVariable[], filled: Record<string, string>): Field[] {
  return variables.filter((v) => !isFixedVariable(v)).map((v) => ({ field: effectiveField(v) ?? `variables.${v.rawName}`, value: filled[v.rawName] ?? "", label: v.label }));
}
function date(s: string): string {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(s.trim());
  const d = m ? `${m[3]}-${m[2]}-${m[1]}` : s.trim();
  if (!isDateKey(d) || new Date(`${d}T12:00:00Z`).toISOString().slice(0, 10) !== d) throw Error("Informe uma data válida, no formato DD/MM/AAAA.");
  return d;
}
function money(s: string): number {
  const v = s.trim().replace(/^R\$\s*/, "");
  if (!/^(\d{1,3}(\.\d{3})*|\d+),\d{2}$/.test(v)) throw Error("Informe o valor no formato 1.500,00.");
  const n = Number(v.replace(/\./g, "").replace(",", "."));
  if (!Number.isSafeInteger(Math.round(n * 100)) || n <= 0) throw Error("Valor inválido.");
  return Math.round(n * 100);
}
function fieldChange(s: State, field: string, value: string) {
  if (applyPartyField(s.parties, field, value)) return;
  if (field.startsWith("variables.")) { s.freeValues[field.slice(10)] = value; return; }
  let t = s.terms;
  if (field === "contract.dueDay") {
    if (!/^\d{1,2}$/.test(value) || +value < 1 || +value > 31) throw Error("O vencimento deve ser um dia entre 1 e 31.");
    t.dueDay = +value;
    t.schedule = t.schedule.map((a) => { const [y, m] = a.originalDueDate.split("-").map(Number); const day = Math.min(+value, new Date(Date.UTC(y, m, 0)).getUTCDate()); const d = `${y}-${String(m).padStart(2,"0")}-${String(day).padStart(2,"0")}`; return { ...a, originalDueDate: d, adjustedDueDate: adjustDueDate(d, t.businessDayRule, { holidays: s.holidays }) }; });
  } else if (field === "contract.startDate") {
    t.startDate = date(value); t.endDate = computeEndDate(t.startDate, t.durationValue, t.durationUnit);
    // Só os períodos de serviço mudam: meses/valores/vencimentos das parcelas permanecem.
    const periods = buildSchedule({ totalCents: t.totalCents, installmentCount: t.installmentCount, firstDueDate: t.schedule[0].originalDueDate, service: { startDate: t.startDate, endDate: t.endDate, perInstallment: t.modality === "MRR" ? "MONTH" : "WHOLE_TERM" } });
    t.schedule = t.schedule.map((a, i) => ({ ...a, servicePeriodStart: periods[i].servicePeriodStart, servicePeriodEnd: periods[i].servicePeriodEnd }));
  } else if (field === "contract.signatureDate") t.signatureDate = date(value);
  else if (field === "contract.totalAmount") t = reviseTotal(t, money(value));
  else if (field === "contract.monthlyAmount" || field === "contract.installmentAmount") t = reviseTotal(t, money(value) * t.installmentCount);
  else throw Error("Esse dado altera outras condições. Ajuste-o em Dados e modelo para conferir todas elas.");
  s.terms = t;
}
/** Uma alteração de valor vinculado é aplicada à ficha, para documento e cronograma concordarem. */
export function planEdit(base: State, location: string, before: string, after: string, fields: Field[]): State {
  const s = structuredClone(base);
  if (!after.trim() || after.length > 6000 || /[\r\n\t]/.test(after) || /\{\{|\}\}/.test(after)) throw Error("Edite apenas o texto deste parágrafo, sem apagar tudo, inserir variáveis ou criar quebras.");
  if (before === after) throw Error("Nenhuma alteração para salvar.");
  const present = fields.filter((f) => contains(before, f.value));
  const matched = present.flatMap((f) => {
    const at = before.indexOf(f.value);
    if (occurrences(before, f.value) !== 1) return [];
    const left = before.slice(0, at), right = before.slice(at + f.value.length);
    if (!after.startsWith(left) || !after.endsWith(right) || after.length < left.length + right.length) return [];
    const value = after.slice(left.length, after.length - right.length).trim();
    return value !== f.value && value ? [{ ...f, value }] : [];
  });
  if (matched.length === 1) fieldChange(s, matched[0].field, matched[0].value);
  else {
    if (present.some((f) => occurrences(before, f.value) !== occurrences(after, f.value))) throw Error("Altere um dado vinculado por vez, mantendo o restante do parágrafo. Assim a ficha e todas as ocorrências são atualizadas juntas.");
    const prior = s.overrides.find((o) => o.location === location);
    if (prior) prior.after = after;
    else s.overrides.push({ location, before, after, clause: null });
  }
  const blocking = validateCommercialTerms(s.terms, { holidays: s.holidays }).filter((i) => i.severity === "BLOCKER");
  if (blocking.length) throw Error(blocking.map((b) => b.message).join(" "));
  return s;
}
export function freeValues(variables: TemplateVariable[], filled: Record<string,string>) {
  return Object.fromEntries(variables.filter((v) => !isFixedVariable(v) && !isDerivedVariable(v)).map((v) => [v.rawName, filled[v.rawName] ?? ""]));
}
