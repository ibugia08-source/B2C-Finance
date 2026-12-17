/**
 * MAPEAMENTO DO FORMS NA TELA (25/10/2026): uma pergunta pode alimentar MAIS DE UM campo cadastral
 * (ex.: um único "E-mail para contato" que é também o e-mail de quem assina). O servidor já gravava e
 * aplicava várias entradas por pergunta; a tela reduzia a uma (pergunta → campo) e perdia destinos ao
 * ler/salvar. Aqui a conversão é sem perda, nos dois sentidos, e só por escolha explícita: nada é
 * inferido pelo título nem copiado de um campo para outro sem a pessoa marcar.
 * Regras do servidor continuam (saveFormMapping): cada campo vem de UMA pergunta; nada comercial.
 */

export type MappingEntryLike = { questionId: string; fieldPath: string };
/** questionId → campos cadastrais escolhidos, na ordem gravada. */
export type MappingDraft = Record<string, string[]>;

/** Do mapeamento GRAVADO para a tela: todos os destinos de cada pergunta, sem descartar nenhum. */
export function draftFromEntries(entries: MappingEntryLike[]): MappingDraft {
  const out: MappingDraft = {};
  for (const e of entries) {
    if (!e.fieldPath) continue;
    const lista = (out[e.questionId] ??= []);
    if (!lista.includes(e.fieldPath)) lista.push(e.fieldPath);
  }
  return out;
}

/** Da tela para o servidor: uma linha por (pergunta, campo); vazios e repetições da MESMA pergunta saem. */
export function rowsFromDraft(draft: MappingDraft): { questionId: string; fieldPath: string }[] {
  const out: { questionId: string; fieldPath: string }[] = [];
  for (const [questionId, campos] of Object.entries(draft)) {
    const vistos = new Set<string>();
    for (const fieldPath of campos) {
      if (!fieldPath || vistos.has(fieldPath)) continue;
      vistos.add(fieldPath);
      out.push({ questionId, fieldPath });
    }
  }
  return out;
}

/** Campos escolhidos em mais de uma pergunta (o servidor recusa; a tela avisa antes de salvar). */
export function fieldConflicts(draft: MappingDraft): string[] {
  const dono = new Map<string, string>();
  const conflitos = new Set<string>();
  for (const { questionId, fieldPath } of rowsFromDraft(draft)) {
    const q = dono.get(fieldPath);
    if (q && q !== questionId) conflitos.add(fieldPath);
    else dono.set(fieldPath, questionId);
  }
  return [...conflitos];
}

/** Atalho EXPLÍCITO para o caso confirmado: o mesmo e-mail para a empresa e para a assinatura. */
export const SHARED_EMAIL_FIELDS = ["client.email", "representative.email"] as const;

/** A pergunta tem um dos e-mails e o outro está livre (não vem de outra pergunta)? Então a tela oferece o atalho. */
export function sharedEmailOffer(draft: MappingDraft, questionId: string): (typeof SHARED_EMAIL_FIELDS)[number] | null {
  const campos = draft[questionId] ?? [];
  const tem = SHARED_EMAIL_FIELDS.filter((f) => campos.includes(f));
  if (tem.length !== 1) return null;
  const outro = SHARED_EMAIL_FIELDS.find((f) => f !== tem[0])!;
  const usadoPorOutra = Object.entries(draft).some(([q, cs]) => q !== questionId && cs.includes(outro));
  return usadoPorOutra ? null : outro;
}

/** Troca, inclui ou retira (valor vazio) o destino na posição `index` da pergunta. */
export function setDestination(draft: MappingDraft, questionId: string, index: number, fieldPath: string): MappingDraft {
  const campos = [...(draft[questionId] ?? [])];
  if (index >= campos.length) campos.push(fieldPath);
  else campos[index] = fieldPath;
  const limpos = campos.filter((c, i) => c && campos.indexOf(c) === i);
  const out = { ...draft };
  if (limpos.length) out[questionId] = limpos;
  else delete out[questionId];
  return out;
}

/** Desmarcar o atalho: mantém o e-mail escolhido PRIMEIRO na pergunta e retira o outro; o resto fica igual. */
export function unshareEmail(draft: MappingDraft, questionId: string): MappingDraft {
  const campos = draft[questionId] ?? [];
  const emails = campos.filter((c) => (SHARED_EMAIL_FIELDS as readonly string[]).includes(c));
  if (emails.length < 2) return draft;
  return setDestination(draft, questionId, campos.indexOf(emails[1]), "");
}
