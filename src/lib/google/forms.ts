import { GOOGLE_ENDPOINTS } from "./config";
import { googleFetch } from "./connection";
import { GoogleError } from "./http";

/**
 * GOOGLE FORMS API (Etapa 3) — somente leitura.
 * https://developers.google.com/workspace/forms/api/reference/rest/v1/forms
 *
 * O `formId` é o da URL de EDIÇÃO (/forms/d/<formId>/edit). O link curto
 * (forms.gle/…) e o link de resposta (/forms/d/e/…/viewform) não são o
 * formId da API e não dão acesso às respostas.
 */

export type FormQuestion = { questionId: string; title: string; kind: string; required: boolean };
export type FormInfo = { formId: string; title: string | null; documentTitle: string | null; responderUri: string | null; revisionId: string | null; questions: FormQuestion[] };

export type ParsedFormRef = { ok: true; formId: string } | { ok: false; error: string };

/** Aceita o formId puro ou a URL de edição. Recusa, com orientação, os links de resposta. */
export function parseFormReference(input: string): ParsedFormRef {
  const v = input.trim();
  if (/forms\.gle\//i.test(v) || /\/forms\/d\/e\//i.test(v) || /\/viewform\b/i.test(v)) {
    return {
      ok: false,
      error: "Este é o link de RESPOSTA do formulário — ele não identifica o formulário na API. Abra o formulário em modo de edição e copie a URL docs.google.com/forms/d/<ID>/edit.",
    };
  }
  const m = /docs\.google\.com\/forms\/d\/([A-Za-z0-9_-]{20,})/.exec(v);
  const id = m ? m[1] : v;
  if (!/^[A-Za-z0-9_-]{20,120}$/.test(id)) return { ok: false, error: "ID do formulário inválido." };
  return { ok: true, formId: id };
}

function tipo(q: any): string {
  for (const k of ["textQuestion", "choiceQuestion", "dateQuestion", "timeQuestion", "scaleQuestion", "fileUploadQuestion", "rowQuestion", "ratingQuestion"]) {
    if (q?.[k]) return k === "textQuestion" ? (q.textQuestion.paragraph ? "paragraph" : "text") : k.replace("Question", "");
  }
  return "unknown";
}

export async function getForm(formId: string): Promise<FormInfo> {
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.forms}/forms/${encodeURIComponent(formId)}`, { method: "GET", feature: "forms" });
  const f: any = await res.json();
  const questions: FormQuestion[] = [];
  for (const item of f.items ?? []) {
    const title = String(item.title ?? "").slice(0, 300);
    if (item.questionItem?.question?.questionId) {
      const q = item.questionItem.question;
      questions.push({ questionId: q.questionId, title, kind: tipo(q), required: !!q.required });
    } else if (item.questionGroupItem?.questions) {
      for (const q of item.questionGroupItem.questions) {
        if (q.questionId) questions.push({ questionId: q.questionId, title: `${title} — ${q.rowQuestion?.title ?? ""}`.slice(0, 300), kind: tipo(q), required: !!q.required });
      }
    }
  }
  return {
    formId: String(f.formId ?? formId),
    title: f.info?.title ?? null,
    documentTitle: f.info?.documentTitle ?? null,
    responderUri: f.responderUri ?? null,
    revisionId: f.revisionId ?? null,
    questions,
  };
}

export type FormResponseRow = {
  responseId: string;
  createTime: string;
  lastSubmittedTime: string;
  respondentEmail: string | null;
  /** questionId → valores em texto (arquivos: nomes; o arquivo em si não é baixado). */
  answers: Record<string, string[]>;
};

/** Uma página de respostas. `filterFrom` → "timestamp >= <RFC3339>". */
export async function listResponsesPage(p: { formId: string; filterFrom: Date | null; pageToken: string | null; pageSize: number }): Promise<{ responses: FormResponseRow[]; nextPageToken: string | null }> {
  const q = new URLSearchParams({ pageSize: String(p.pageSize) });
  if (p.filterFrom) q.set("filter", `timestamp >= ${p.filterFrom.toISOString().replace(/\.\d{3}Z$/, "Z")}`);
  if (p.pageToken) q.set("pageToken", p.pageToken);
  const res = await googleFetch(`${GOOGLE_ENDPOINTS.forms}/forms/${encodeURIComponent(p.formId)}/responses?${q}`, { method: "GET", feature: "forms" });
  const j: any = await res.json();
  const responses: FormResponseRow[] = [];
  for (const r of j.responses ?? []) {
    if (!r?.responseId || !r?.lastSubmittedTime) throw new GoogleError("BAD_REQUEST", "RESPONSE_WITHOUT_ID");
    const answers: Record<string, string[]> = {};
    for (const [qid, a] of Object.entries<any>(r.answers ?? {})) {
      if (a?.textAnswers?.answers) answers[qid] = a.textAnswers.answers.map((x: any) => String(x?.value ?? ""));
      else if (a?.fileUploadAnswers?.answers) answers[qid] = a.fileUploadAnswers.answers.map((x: any) => `[arquivo] ${String(x?.fileName ?? "")}`);
    }
    responses.push({
      responseId: String(r.responseId),
      createTime: String(r.createTime ?? r.lastSubmittedTime),
      lastSubmittedTime: String(r.lastSubmittedTime),
      respondentEmail: r.respondentEmail ? String(r.respondentEmail) : null,
      answers,
    });
  }
  return { responses, nextPageToken: j.nextPageToken ? String(j.nextPageToken) : null };
}
