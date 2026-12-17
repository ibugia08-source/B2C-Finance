import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * MAPEAMENTO DO FORMS: UMA PERGUNTA, VÁRIOS CAMPOS (25/10/2026).
 * Caso confirmado: um único "E-mail para contato" é também o e-mail de quem assina — a mesma pergunta
 * preenche client.email e representative.email, por escolha EXPLÍCITA na tela. Dados fictícios; banco de
 * testes local; nenhuma chamada ao Google (o formulário é gravado como a leitura gravaria).
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
// A tela importa as ações de servidor (sessão do Next); a renderização não as chama — o banco é testado direto na lib.
vi.mock("@/lib/actions/contract-integrations", () => new Proxy({}, { get: (_t, k) => (k === "then" ? undefined : async () => ({ ok: false, error: "não usado no teste" })) }));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { randomBytes } from "crypto";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import { answersHash, FORM_FIELD_OPTIONS, missingIntakeFields, openCaseFromEntry, partiesFromAnswers, saveFormMapping, type MappingEntry } from "@/lib/contract-integrations/forms";
import { formResponseDetail } from "@/lib/contract-integrations/form-responses";
import { draftFromEntries, fieldConflicts, rowsFromDraft, setDestination, sharedEmailOffer, unshareEmail } from "@/lib/contract-integrations/form-mapping-view";
import { Formulario, type FormView } from "@/app/configuracoes/integracoes/google/google-panel";

const Q = { razao: "q-razao", email: "q-email", nome: "q-nome", cpf: "q-cpf", outroEmail: "q-email-2" };
const PERGUNTAS = [
  { questionId: Q.razao, title: "Razão social", kind: "TEXT", required: true },
  { questionId: Q.email, title: "E-mail para contato", kind: "TEXT", required: true },
  { questionId: Q.nome, title: "Nome do responsável", kind: "TEXT", required: true },
  { questionId: Q.cpf, title: "CPF do responsável", kind: "TEXT", required: true },
  { questionId: Q.outroEmail, title: "Outro e-mail", kind: "TEXT", required: false },
];

let A: TestOwner;
let conexao = "";
const actor = () => ({ userId: A.id, email: A.email });

async function formulario() {
  return runWithoutScope(async () => {
    // Uma conexão Google por dono: os formulários fictícios compartilham a mesma.
    conexao ||= (await prisma.contractIntegrationConnection.create({ data: { ownerId: A.id, provider: "GOOGLE", state: "ACTIVE" } })).id;
    return (await prisma.contractFormConnection.create({ data: { ownerId: A.id, connectionId: conexao, formId: `form-${randomBytes(4).toString("hex")}`, title: "Formulário fictício", state: "NEEDS_MAPPING", questions: PERGUNTAS } })).id;
  });
}
const versao = (fc: string, version: number) => runWithoutScope(async () => prisma.contractFormMapping.findFirstOrThrow({ where: { formConnectionId: fc, version } }));
const entradas = async (fc: string, version: number) => (await versao(fc, version)).entries as unknown as MappingEntry[];
function view(fc: string, entries: MappingEntry[]): FormView {
  return {
    id: fc, formId: "form-ficticio", title: "Formulário fictício", responderUri: null, state: "VALIDATED", cutoffAt: null, cursorAt: null, lastSyncCompletedAt: null,
    historyImportedAt: null, lastErrorCode: null, mappingVersion: 1, versions: [{ version: 1, createdAt: new Date().toISOString(), count: entries.length }],
    questions: PERGUNTAS, mapping: draftFromEntries(entries), problems: [], unmapped: [], submissions: 0, windows: [],
  };
}
/** Seletores renderizados da pergunta: valor escolhido de cada um (a tela efetivamente usada). */
function seletores(html: string, titulo: string): string[] {
  const re = new RegExp(`<select[^>]*aria-label="Campo \\d+ da pergunta ${titulo}"[^>]*>([\\s\\S]*?)</select>`, "g");
  return [...html.matchAll(re)].map((m) => /<option value="([^"]*)" selected=""/.exec(m[1])?.[1] ?? "");
}
const caixa = (html: string) => /<input type="checkbox"( checked="")?\/>\s*<span>Usar este e-mail para a empresa e para a assinatura/.exec(html);

beforeAll(async () => {
  A = await createOwner();
});
afterAll(async () => {
  await destroyOwner(A);
});

describe("transformação da tela (sem perda, sem cópia implícita)", () => {
  it("uma pergunta → client.email + representative.email: ida e volta idênticas; mapeamento antigo de destino único intacto", () => {
    const comp: MappingEntry[] = [
      { questionId: Q.razao, title: "Razão social", kind: "TEXT", fieldPath: "client.legalName" },
      { questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "client.email" },
      { questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "representative.email" },
    ];
    const d = draftFromEntries(comp);
    expect(d[Q.email]).toEqual(["client.email", "representative.email"]);
    expect(rowsFromDraft(d)).toEqual(comp.map(({ questionId, fieldPath }) => ({ questionId, fieldPath })));
    const antigo = [{ questionId: Q.razao, fieldPath: "client.legalName" }, { questionId: Q.email, fieldPath: "client.email" }];
    expect(rowsFromDraft(draftFromEntries(antigo))).toEqual(antigo);
  });
  it("atalho só por escolha: oferecido, não aplicado; marcar inclui; desmarcar retira só o segundo", () => {
    const so = draftFromEntries([{ questionId: Q.email, fieldPath: "client.email" }]);
    expect(sharedEmailOffer(so, Q.email)).toBe("representative.email");
    expect(rowsFromDraft(so)).toEqual([{ questionId: Q.email, fieldPath: "client.email" }]);
    const marcado = setDestination(so, Q.email, 1, "representative.email");
    expect(marcado[Q.email]).toEqual(["client.email", "representative.email"]);
    expect(unshareEmail(marcado, Q.email)[Q.email]).toEqual(["client.email"]);
    // Sem oferta quando o outro e-mail já vem de outra pergunta (seria conflito) ou não há e-mail mapeado.
    expect(sharedEmailOffer({ ...so, [Q.outroEmail]: ["representative.email"] }, Q.email)).toBeNull();
    expect(sharedEmailOffer({ [Q.razao]: ["client.legalName"] }, Q.razao)).toBeNull();
    // Título com "e-mail" não basta: sem mapeamento não há oferta nem cópia.
    expect(sharedEmailOffer({}, Q.email)).toBeNull();
  });
  it("conflito entre perguntas é apontado; repetição na mesma pergunta não duplica; vazio retira o destino", () => {
    expect(fieldConflicts({ [Q.email]: ["client.email"], [Q.outroEmail]: ["client.email"] })).toEqual(["client.email"]);
    expect(rowsFromDraft({ [Q.email]: ["client.email", "client.email", ""] })).toEqual([{ questionId: Q.email, fieldPath: "client.email" }]);
    expect(setDestination({ [Q.email]: ["client.email"] }, Q.email, 0, "")).toEqual({});
  });
});

describe("renderização da tela administrativa", () => {
  const opcoes = FORM_FIELD_OPTIONS;
  it("mostra os DOIS destinos gravados da pergunta de e-mail e a opção marcada", () => {
    const html = renderToStaticMarkup(createElement(Formulario, { f: view("fc", [
      { questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "client.email" },
      { questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "representative.email" },
    ]), gerencia: true, fieldOptions: opcoes }));
    expect(seletores(html, "E-mail para contato")).toEqual(["client.email", "representative.email"]);
    expect(caixa(html)?.[1]).toBe(' checked=""');
    expect(seletores(html, "Razão social")).toEqual([""]);
    expect(opcoes.some((o) => o.value.startsWith("contract."))).toBe(false);
  });
  it("destino único antigo: um seletor e a opção DESMARCADA (nada copiado sem escolha)", () => {
    const html = renderToStaticMarkup(createElement(Formulario, { f: view("fc", [{ questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "client.email" }]), gerencia: true, fieldOptions: opcoes }));
    expect(seletores(html, "E-mail para contato")).toEqual(["client.email"]);
    expect(caixa(html)).not.toBeNull();
    expect(caixa(html)?.[1]).toBeUndefined();
  });
  it("só leitura: seletores desabilitados e sem atalho", () => {
    const html = renderToStaticMarkup(createElement(Formulario, { f: view("fc", [{ questionId: Q.email, title: "E-mail para contato", kind: "TEXT", fieldPath: "client.email" }]), gerencia: false, fieldOptions: opcoes }));
    expect(html).toMatch(/<select[^>]*disabled=""[^>]*aria-label="Campo 1 da pergunta E-mail para contato"|aria-label="Campo 1 da pergunta E-mail para contato"[^>]*disabled=""/);
    expect(caixa(html)).toBeNull();
  });
});

describe("mecanismo no banco: gravar, recarregar, salvar de novo, versões e proveniência", () => {
  it("e-mail compartilhado: gravado como duas entradas da MESMA pergunta, sobrevive à recarga e ao novo salvamento", async () => {
    const fc = await formulario();
    const tela = setDestination(setDestination(setDestination(setDestination({}, Q.razao, 0, "client.legalName"), Q.email, 0, "client.email"), Q.email, 1, "representative.email"), Q.nome, 0, "representative.name");
    expect(await asOwner(A, () => saveFormMapping(fc, rowsFromDraft(tela), actor()))).toEqual({ ok: true, version: 1 });
    const v1 = await entradas(fc, 1);
    expect(v1.filter((e) => e.questionId === Q.email).map((e) => e.fieldPath)).toEqual(["client.email", "representative.email"]);
    // Recarga: a tela lê do gravado e mostra os dois; salvar de novo sem mexer gera v2 IDÊNTICA.
    const recarregado = draftFromEntries(v1);
    expect(recarregado).toEqual(tela);
    expect(await asOwner(A, () => saveFormMapping(fc, rowsFromDraft(recarregado), actor()))).toEqual({ ok: true, version: 2 });
    expect((await entradas(fc, 2)).map(({ questionId, fieldPath }) => ({ questionId, fieldPath }))).toEqual(v1.map(({ questionId, fieldPath }) => ({ questionId, fieldPath })));
    // Versão anterior continua gravada.
    expect((await entradas(fc, 1)).length).toBe(4);
  });

  it("servidor continua recusando campo duplicado entre perguntas e campo comercial", async () => {
    const fc = await formulario();
    expect(await asOwner(A, () => saveFormMapping(fc, [{ questionId: Q.email, fieldPath: "client.email" }, { questionId: Q.outroEmail, fieldPath: "client.email" }], actor()))).toMatchObject({ ok: false, error: expect.stringMatching(/uma pergunta/) });
    expect(await asOwner(A, () => saveFormMapping(fc, [{ questionId: Q.email, fieldPath: "client.email" }, { questionId: Q.email, fieldPath: "contract.totalAmount" }], actor()))).toMatchObject({ ok: false, error: expect.stringMatching(/não permitido/) });
    expect(await runWithoutScope(async () => prisma.contractFormMapping.count({ where: { formConnectionId: fc } }))).toBe(0);
  });

  it("resposta: os dois e-mails preenchidos com proveniência; opção desmarcada não copia; versão histórica preservada", async () => {
    const fc = await formulario();
    await asOwner(A, () => saveFormMapping(fc, rowsFromDraft({ [Q.razao]: ["client.legalName"], [Q.email]: ["client.email", "representative.email"], [Q.nome]: ["representative.name"], [Q.cpf]: ["representative.cpf"] }), actor()));
    const answers = { [Q.razao]: ["Empresa Fictícia LTDA"], [Q.email]: ["contato@teste.b2c.local"], [Q.nome]: ["Pessoa Fictícia"], [Q.cpf]: ["52998224725"] };
    const v1 = await entradas(fc, 1);
    const { parties } = partiesFromAnswers(answers, v1);
    expect(parties.company.email).toBe("contato@teste.b2c.local");
    expect(parties.representative.email).toBe("contato@teste.b2c.local");
    expect(missingIntakeFields(answers, v1)).not.toEqual(expect.arrayContaining(["client.email"]));
    expect(missingIntakeFields(answers, v1)).not.toEqual(expect.arrayContaining(["representative.email"]));

    const sub = await runWithoutScope(async () => prisma.contractFormSubmission.create({ data: { ownerId: A.id, formConnectionId: fc, responseId: "resp-ficticia", revision: 1, contentHash: answersHash(answers), createTime: new Date(), lastSubmittedTime: new Date(), answers, respondentEmail: "contato@teste.b2c.local", mappingVersion: 1, mode: "HISTORY", state: "PENDING_REVIEW" } }));
    const r = await asOwner(A, () => openCaseFromEntry(sub.id, actor()));
    expect(r.ok).toBe(true);
    const caseId = (r as { caseId: string }).caseId;
    const snap = await runWithoutScope(async () => prisma.contractPartySnapshot.findFirstOrThrow({ where: { caseId }, orderBy: { revision: "desc" } }));
    expect(snap).toMatchObject({ email: "contato@teste.b2c.local", representativeEmail: "contato@teste.b2c.local" });
    const evid = await runWithoutScope(async () => prisma.contractFieldEvidence.findMany({ where: { caseId }, orderBy: { fieldPath: "asc" } }));
    const fonte = await runWithoutScope(async () => prisma.contractSource.findFirstOrThrow({ where: { caseId, type: "FORM" } }));
    for (const f of ["client.email", "representative.email"]) {
      expect(evid.find((e) => e.fieldPath === f)).toMatchObject({ sourceId: fonte.id, value: "contato@teste.b2c.local" });
    }
    // Consulta da resposta mostra os dois destinos da mesma pergunta.
    const det = (await asOwner(A, () => formResponseDetail(sub.id)))!;
    expect(det.answers.find((x) => x.questionId === Q.email)).toMatchObject({ mappedTo: "client.email", mappedToAll: ["client.email", "representative.email"], mappedLabel: expect.stringMatching(/\+/) });

    // Nova versão SEM o compartilhamento (desmarcado): só client.email; nada é copiado; a resposta antiga mantém a v1.
    const desmarcado = unshareEmail(draftFromEntries(v1), Q.email);
    expect(await asOwner(A, () => saveFormMapping(fc, rowsFromDraft(desmarcado), actor()))).toEqual({ ok: true, version: 2 });
    const v2 = await entradas(fc, 2);
    expect(v2.filter((e) => e.questionId === Q.email).map((e) => e.fieldPath)).toEqual(["client.email"]);
    const semCopia = partiesFromAnswers(answers, v2).parties;
    expect(semCopia.representative.email).toBe("");
    expect(missingIntakeFields(answers, v2)).toContain("representative.email");
    expect((await runWithoutScope(async () => prisma.contractFormSubmission.findUniqueOrThrow({ where: { id: sub.id } }))).mappingVersion).toBe(1);
    expect((await asOwner(A, () => formResponseDetail(sub.id)))!.answers.find((x) => x.questionId === Q.email)!.mappedToAll).toEqual(["client.email", "representative.email"]);
  });
});
