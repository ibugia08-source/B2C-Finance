import { prisma } from "@/lib/prisma";
import { auditEvent, auditUpdate } from "@/lib/audit";
import { abrirVidaDoCliente } from "@/lib/services/client-lifecycle";
import { ClientInputSchema } from "@/lib/services/client-service";
import { type DomainContext, domainActor, inDomain } from "@/lib/engines/domain";
import type { Db } from "@/lib/contract-automation/engine";
import type { IntakeCanonicalClient } from "@/lib/contracts/intake-client-draft";

/**
 * CLIENTE A PARTIR DA ENTRADA DO FORMS — caminho de domínio DELIMITADO à jornada de contratos (25/10/2026).
 *
 * Diferente de `salvarCliente` (cadastro normal, que com MRR/TCV cria Contract financeiro e cobranças): aqui
 * modalidade, valor, prazo e dia de pagamento são METADADOS revisados por uma pessoa no cadastro. Nada de
 * contrato financeiro, cobrança, termo comercial, conciliação ou finance_link_schedule — a integração
 * contratos ↔ financeiro continua adiada. O cliente nasce como PROSPECT (não entra em MRR/ativos) com a
 * relação e o onboarding de sempre, sem preço.
 *
 * Regras:
 *  · só por confirmação explícita (`confirmed: true`) de quem revisou; abrir/cancelar não grava nada;
 *  · só para dossiê de origem FORM, com fonte FORM, do MESMO dono e ainda sem cliente;
 *  · nunca em dossiê aprovado, cancelado/substituído, enviado/assinado ou com versão aprovada/assinada ou
 *    aprovação ativa (mesma proteção da revisão de resposta do Forms): o histórico não muda por aqui;
 *  · documento normalizado já cadastrado (deste dono) → recusa e aponta o existente (a pessoa escolhe usar);
 *    nome igual → pede confirmação (mesma regra do cadastro normal);
 *  · criação, vínculo ao dossiê e às respostas do Forms dele e auditoria numa transação só, com o dossiê
 *    travado e trava por documento: duplo clique/concorrência não duplicam nem ligam ao caso errado; falha
 *    desfaz tudo (sem cliente órfão);
 *  · erro NUNCA escapa como exceção nem com texto do banco: falha antes do fim da transação = desfeita
 *    (`FALHA_SEM_GRAVAR`, pode tentar de novo); falha depois que a transação chegou ao fim (commit sem
 *    confirmação) = `RESULTADO_INCERTO` — não se afirma que nada foi criado; repetir é seguro (o vínculo
 *    existente volta como `alreadyLinked`);
 *  · o sucesso devolve o cadastro LIDO do banco (`client`), inclusive na repetição.
 */

export type IntakeClientInput = {
  caseId: string;
  confirmed: boolean;
  permitirNomeRepetido?: boolean;
  name: string;
  legalName: string | null;
  document: string | null;
  email: string | null;
  phone: string | null;
  address: string | null;
  city: string | null;
  state: string | null;
  legalRepresentative: string | null;
  modality: "MRR" | "TCV" | null;
  monthlyValue: number | null;
  totalContractValue: number | null;
  contractMonths: number | null;
  paymentDay: number | null;
  /** "YYYY-MM-DD" ou null. */
  startedAt: string | null;
};

export type IntakeClientResult =
  | { ok: true; clientId: string; name: string; alreadyLinked: boolean; client: IntakeCanonicalClient }
  | {
      ok: false;
      error: string;
      code?: "DUPLICADO_DOCUMENTO" | "DUPLICADO_NOME" | "NAO_CONFIRMADO" | "CASO_INVALIDO" | "CASO_PROTEGIDO" | "JA_VINCULADO" | "FALHA_SEM_GRAVAR" | "RESULTADO_INCERTO";
      existing?: { id: string; name: string };
    };

export const INTAKE_ERROR_TEXT = {
  FALHA_SEM_GRAVAR: "Não foi possível criar o cliente agora. Nada foi gravado — os dados continuam na tela; tente de novo.",
  RESULTADO_INCERTO: "Não foi possível confirmar se o cliente foi criado. Nada é repetido automaticamente: confira a lista de clientes (ou tente de novo — se já foi criado, ele é reaproveitado, sem duplicar).",
} as const;

const CANONICO = { id: true, name: true, legalName: true, document: true, email: true, phone: true, address: true, city: true, state: true, legalRepresentative: true, segment: true, modality: true, monthlyValue: true, totalContractValue: true, contractMonths: true, paymentDay: true, startedAt: true } as const;

function canonico(c: any): IntakeCanonicalClient {
  const reais = (v: unknown) => (v == null ? null : Number(v));
  const dia = c.startedAt ? new Intl.DateTimeFormat("en-CA", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit" }).format(c.startedAt) : null;
  return {
    id: c.id, name: c.name, legalName: c.legalName, document: c.document, email: c.email, phone: c.phone, address: c.address, city: c.city, state: c.state,
    legalRepresentative: c.legalRepresentative, segment: c.segment, modality: c.modality === "MRR" || c.modality === "TCV" ? c.modality : null,
    monthlyValue: reais(c.monthlyValue), totalContractValue: reais(c.totalContractValue), contractMonths: c.contractMonths, paymentDay: c.paymentDay, startedAt: dia,
  };
}

/** Mesma proteção de `attachRevisionToCase` (Forms) + aprovação ativa e estados finais do dossiê. */
function casoProtegido(k: { documentState: string; signatureState: string; versions: { status: string }[]; approvals: { id: string }[] }): boolean {
  return (
    ["APPROVED", "CANCELED", "SUPERSEDED"].includes(k.documentState) ||
    k.signatureState !== "NOT_SENT" ||
    k.versions.some((v) => v.status === "APPROVED" || v.status === "SIGNED") ||
    k.approvals.length > 0
  );
}

const soDigitos = (v: string) => v.replace(/\D+/g, "");
const chaveNome = (v: string) => v.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

export const INTAKE_CLIENT_TX = { timeout: 15_000, maxWait: 10_000 };

/** A MESMA validação do cadastro (modalidade × campos obrigatórios), com status fixado em PROSPECT. */
function validarEntrada(input: Omit<IntakeClientInput, "caseId">, origin: string) {
  try {
    return {
      parsed: ClientInputSchema.parse({
        name: input.name, legalName: input.legalName || null, document: input.document ? soDigitos(input.document) || null : null,
        email: input.email ?? "", phone: input.phone || null, nicheId: null, city: input.city || null, state: input.state ? input.state.toUpperCase() : null,
        address: input.address || null, legalRepresentative: input.legalRepresentative || null, origin, salesOwnerId: null, opsOwner: null,
        paymentDay: input.modality === "MRR" ? input.paymentDay : null, tags: [], status: "PROSPECT", modality: input.modality,
        monthlyValue: input.modality === "MRR" ? input.monthlyValue : null, totalContractValue: input.modality === "TCV" ? input.totalContractValue : null,
        contractMonths: input.contractMonths, contractIndefinite: false,
        startedAt: input.startedAt && /^\d{4}-\d{2}-\d{2}$/.test(input.startedAt) ? new Date(`${input.startedAt}T12:00:00-03:00`) : null,
        notes: null,
      }),
    };
  } catch (e: any) {
    return { erro: (e?.issues?.[0]?.message as string | undefined) ?? "Dados do cliente inválidos." };
  }
}

export async function createClientFromIntake(ctx: DomainContext, input: IntakeClientInput): Promise<IntakeClientResult> {
  return inDomain(ctx, async () => {
    if (input.confirmed !== true) return { ok: false, code: "NAO_CONFIRMADO", error: "Revise os dados e confirme a criação do cliente." };
    const v = validarEntrada(input, "Formulário de contratos");
    if (!v.parsed) return { ok: false, error: v.erro! };
    const parsed = v.parsed;
    const doc = parsed.document ? soDigitos(parsed.document) : "";
    if (doc && doc.length !== 11 && doc.length !== 14) return { ok: false, error: "CNPJ/CPF com quantidade de dígitos inválida." };

    type Interno = IntakeClientResult | { ok: true; clientId: string; name: string; alreadyLinked: false; created: true; client: IntakeCanonicalClient };
    // Marca o fim do corpo da transação: erro DEPOIS disso (commit sem confirmação) é resultado incerto.
    let corpoConcluido = false;
    let r: Interno;
    try {
      r = await prisma.$transaction(async (txRaw): Promise<Interno> => {
        const tx = txRaw as unknown as Db;
        // Dossiê travado (escopo do dono pela extensão do Prisma no SELECT anterior; FOR UPDATE no mesmo id).
        const kase = await tx.contractCase.findFirst({ where: { id: input.caseId }, select: { id: true, ownerId: true, origin: true, clientId: true } });
        if (!kase || kase.ownerId !== ctx.ownerId) return { ok: false, code: "CASO_INVALIDO", error: "Contrato não encontrado." };
        await tx.$queryRaw`SELECT "id" FROM "ContractCase" WHERE "id" = ${kase.id} AND "ownerId" = ${ctx.ownerId} FOR UPDATE`;
        const atual = await tx.contractCase.findFirst({
          where: { id: kase.id },
          select: { clientId: true, origin: true, documentState: true, signatureState: true, versions: { select: { status: true } }, approvals: { where: { state: "ACTIVE" }, select: { id: true } }, client: { select: CANONICO } },
        });
        if (!atual || atual.origin !== "FORM") return { ok: false, code: "CASO_INVALIDO", error: "Só um contrato vindo do formulário cria cliente por aqui." };
        if (casoProtegido(atual)) return { ok: false, code: "CASO_PROTEGIDO", error: "Este contrato já foi aprovado, enviado, assinado ou encerrado: o cliente não é criado nem vinculado por aqui. Nada foi alterado." };
        const fonte = await tx.contractSource.findFirst({ where: { caseId: kase.id, ownerId: ctx.ownerId, type: "FORM" }, select: { id: true } });
        if (!fonte) return { ok: false, code: "CASO_INVALIDO", error: "Contrato sem a resposta do formulário de origem." };
        if (atual.clientId) {
          // Duplo clique / repetição: o MESMO cadastro já vinculado volta como sucesso; outro cliente é recusado.
          const mesmo = atual.client && (doc ? soDigitos(atual.client.document ?? "") === doc : chaveNome(atual.client.name) === chaveNome(parsed.name));
          if (mesmo) return { ok: true, clientId: atual.client!.id, name: atual.client!.name, alreadyLinked: true, client: canonico(atual.client) };
          return { ok: false, code: "JA_VINCULADO", error: "Este contrato já está vinculado a outro cliente. Nada foi criado." };
        }
        // Trava por documento (dono + dígitos): dois contratos com o mesmo CNPJ ao mesmo tempo não duplicam.
        if (doc) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`intake-client:${ctx.ownerId}:${doc}`}))::text AS "ok"`;
        const clientes = await tx.client.findMany({ select: { id: true, name: true, document: true } });
        const mesmoDoc = doc ? clientes.find((c) => soDigitos(c.document ?? "") === doc) : null;
        if (mesmoDoc) return { ok: false, code: "DUPLICADO_DOCUMENTO", existing: { id: mesmoDoc.id, name: mesmoDoc.name }, error: `Esse CNPJ/CPF já está cadastrado em "${mesmoDoc.name}". Use o cliente existente na lista (o cadastro não é alterado).` };
        if (!input.permitirNomeRepetido) {
          const mesmoNome = clientes.find((c) => chaveNome(c.name) === chaveNome(parsed.name));
          if (mesmoNome) return { ok: false, code: "DUPLICADO_NOME", existing: { id: mesmoNome.id, name: mesmoNome.name }, error: `Já existe um cliente chamado "${mesmoNome.name}". Se for o mesmo, use-o na lista; se forem empresas diferentes, confirme.` };
        }
        const criado = await tx.client.create({
          data: {
            name: parsed.name, legalName: parsed.legalName, document: doc || null, email: parsed.email, phone: parsed.phone,
            city: parsed.city, state: parsed.state, address: parsed.address, legalRepresentative: parsed.legalRepresentative, origin: parsed.origin,
            status: "PROSPECT", tags: [], notes: null, startedAt: parsed.startedAt,
            // Metadados revisados: sem contrato financeiro, cobrança ou termo (integração adiada).
            modality: parsed.modality, monthlyValue: parsed.monthlyValue, totalContractValue: parsed.totalContractValue,
            paymentDay: parsed.paymentDay, contractMonths: parsed.contractMonths, contractIndefinite: false,
          },
          select: CANONICO,
        });
        const v = await tx.contractCase.updateMany({ where: { id: kase.id, clientId: null }, data: { clientId: criado.id } });
        if (v.count !== 1) throw new Error("INTAKE_CLIENT_LINK_RACE");
        await tx.contractFormSubmission.updateMany({ where: { caseId: kase.id, linkedClientId: null }, data: { linkedClientId: criado.id } });
        const actor = domainActor(ctx);
        await auditEvent(tx as any, "Client", criado.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "Cliente criado a partir do formulário do contrato (revisado e confirmado; sem efeito financeiro)", correlationId: kase.id });
        await auditUpdate(tx as any, "ContractCase", kase.id, { clientId: null }, { clientId: criado.id }, { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "INTAKE_CLIENT_CREATED_AND_LINKED", correlationId: kase.id });
        corpoConcluido = true;
        return { ok: true, clientId: criado.id, name: criado.name, alreadyLinked: false, created: true, client: canonico(criado) };
      }, INTAKE_CLIENT_TX);
    } catch (e) {
      // Sem mensagem do banco nem dados da pessoa na resposta/log: só a classe do erro.
      console.error("[contratos] criar cliente do formulário falhou", { caseId: input.caseId, depoisDoCorpo: corpoConcluido, erro: (e as any)?.code ?? (e as any)?.name ?? "Error" });
      return corpoConcluido
        ? { ok: false, code: "RESULTADO_INCERTO", error: INTAKE_ERROR_TEXT.RESULTADO_INCERTO }
        : { ok: false, code: "FALHA_SEM_GRAVAR", error: INTAKE_ERROR_TEXT.FALHA_SEM_GRAVAR };
    }

    if (r.ok && "created" in r) {
      // Relação e onboarding como todo cliente novo; SEM preço → sem termo comercial (e o cliente é PROSPECT).
      await abrirVidaDoCliente(r.clientId, { status: "PROSPECT", startedAt: parsed.startedAt ?? undefined, modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null }).catch(() => undefined);
      return { ok: true, clientId: r.clientId, name: r.name, alreadyLinked: false, client: r.client };
    }
    return r as IntakeClientResult;
  });
}

/**
 * CLIENTE PELA FICHA DO CONTRATO MANUAL (R2, 04/11/2026) — a alternativa "Criar cliente com estes dados" quando o
 * contrato ainda não existe (geração manual). Mesmas regras da criação pelo Forms, sem caso:
 *  · confirmação explícita; a MESMA validação do cadastro; PROSPECT; SEM comercial (modalidade, valores, prazo,
 *    dia e início ficam nulos: a ficha comercial é do contrato), sem contrato financeiro nem cobrança;
 *  · nada de dossiê, Forms ou vínculo: o cliente criado passa a ser o escolhido na tela e a geração o vincula;
 *  · TENTATIVA idempotente: a tela manda um `attemptId` (gerado ao abrir a confirmação e mantido nas repetições).
 *    A criação grava a auditoria com `correlationId = contract-sheet-client:<tentativa>` na MESMA transação, sob a
 *    trava da tentativa: repetir a MESMA tentativa (duplo clique, retry depois de resposta perdida) devolve o cliente
 *    já criado (`alreadyLinked: true`), nunca um segundo — inclusive sem documento e com homônimo confirmado;
 *  · deduplicação: a MESMA trava por documento (`intake-client:<dono>:<dígitos>`) e, para o nome, uma por nome
 *    normalizado (ordem fixa: tentativa → documento → nome). Documento já cadastrado → aponta o existente; nome
 *    igual → pede confirmação. Homônimos confirmados em tentativas DIFERENTES são, de propósito, clientes distintos:
 *    não há unicidade global por nome;
 *  · erro nunca escapa: falha antes do fim = nada gravado; depois = resultado incerto, e só a repetição da MESMA
 *    tentativa é garantidamente segura (é o que a tela faz e o que a mensagem diz).
 */
export const MANUAL_CLIENT_UNCERTAIN = "Não foi possível confirmar se o cliente foi criado. Use “Tentar de novo” nesta mesma confirmação: se ele já foi criado, é reaproveitado (sem duplicar). Abrir uma criação nova não tem essa garantia.";
const tentativaKey = (id: string) => `contract-sheet-client:${id}`;

export async function createClientForManualContract(ctx: DomainContext, input: Omit<IntakeClientInput, "caseId"> & { attemptId: string }): Promise<IntakeClientResult> {
  return inDomain(ctx, async () => {
    if (input.confirmed !== true) return { ok: false, code: "NAO_CONFIRMADO", error: "Revise os dados e confirme a criação do cliente." };
    if (!/^[a-zA-Z0-9-]{16,64}$/.test(String(input.attemptId ?? ""))) return { ok: false, error: "Tentativa de criação inválida. Feche e abra a criação de novo." };
    const correlationId = tentativaKey(input.attemptId);
    const semComercial = { ...input, modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null, paymentDay: null, startedAt: null };
    const v = validarEntrada(semComercial, "Contrato manual");
    if (!v.parsed) return { ok: false, error: v.erro! };
    const parsed = v.parsed;
    const doc = parsed.document ? soDigitos(parsed.document) : "";
    if (doc && doc.length !== 11 && doc.length !== 14) return { ok: false, error: "CNPJ/CPF com quantidade de dígitos inválida." };
    let corpoConcluido = false;
    let r: IntakeClientResult;
    try {
      r = await prisma.$transaction(async (txRaw): Promise<IntakeClientResult> => {
        const tx = txRaw as unknown as Db;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`${correlationId}:${ctx.ownerId}`}))::text AS "ok"`;
        // Mesma tentativa já concluída (o commit aconteceu, a resposta se perdeu): devolve o MESMO cliente.
        const feito = await tx.auditLog.findFirst({ where: { entity: "Client", action: "CREATE", correlationId }, select: { entityId: true } });
        if (feito) {
          const existente = await tx.client.findFirst({ where: { id: feito.entityId }, select: CANONICO });
          if (!existente) return { ok: false, code: "FALHA_SEM_GRAVAR", error: "O cliente criado nesta tentativa não existe mais. Abra a criação de novo." };
          return { ok: true, clientId: existente.id, name: existente.name, alreadyLinked: true, client: canonico(existente) };
        }
        if (doc) await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`intake-client:${ctx.ownerId}:${doc}`}))::text AS "ok"`;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`contract-sheet-client-name:${ctx.ownerId}:${chaveNome(parsed.name)}`}))::text AS "ok"`;
        const clientes = await tx.client.findMany({ select: { id: true, name: true, document: true } });
        const mesmoDoc = doc ? clientes.find((c) => soDigitos(c.document ?? "") === doc) : null;
        if (mesmoDoc) return { ok: false, code: "DUPLICADO_DOCUMENTO", existing: { id: mesmoDoc.id, name: mesmoDoc.name }, error: `Esse CNPJ/CPF já está cadastrado em "${mesmoDoc.name}". Use o cliente existente (o cadastro não é alterado).` };
        if (!input.permitirNomeRepetido) {
          const mesmoNome = clientes.find((c) => chaveNome(c.name) === chaveNome(parsed.name));
          if (mesmoNome) return { ok: false, code: "DUPLICADO_NOME", existing: { id: mesmoNome.id, name: mesmoNome.name }, error: `Já existe um cliente chamado "${mesmoNome.name}". Se for o mesmo, use-o na busca; se forem empresas diferentes, confirme.` };
        }
        const criado = await tx.client.create({
          data: {
            name: parsed.name, legalName: parsed.legalName, document: doc || null, email: parsed.email, phone: parsed.phone,
            city: parsed.city, state: parsed.state, address: parsed.address, legalRepresentative: parsed.legalRepresentative, origin: parsed.origin,
            status: "PROSPECT", tags: [], notes: null, startedAt: null, modality: null, monthlyValue: null, totalContractValue: null,
            paymentDay: null, contractMonths: null, contractIndefinite: false,
          },
          select: CANONICO,
        });
        const actor = domainActor(ctx);
        await auditEvent(tx as any, "Client", criado.id, "CREATE", { origin: "UI", actorId: actor.id, actorEmail: actor.email, reason: "Cliente criado pela ficha do contrato manual (revisado e confirmado; sem comercial nem efeito financeiro)", correlationId });
        corpoConcluido = true;
        return { ok: true, clientId: criado.id, name: criado.name, alreadyLinked: false, client: canonico(criado) };
      }, INTAKE_CLIENT_TX);
    } catch (e) {
      console.error("[contratos] criar cliente pela ficha do contrato manual falhou", { depoisDoCorpo: corpoConcluido, erro: (e as any)?.code ?? (e as any)?.name ?? "Error" });
      return corpoConcluido
        ? { ok: false, code: "RESULTADO_INCERTO", error: MANUAL_CLIENT_UNCERTAIN }
        : { ok: false, code: "FALHA_SEM_GRAVAR", error: INTAKE_ERROR_TEXT.FALHA_SEM_GRAVAR };
    }
    if (r.ok && !r.alreadyLinked) await abrirVidaDoCliente(r.clientId, { status: "PROSPECT", startedAt: undefined, modality: null, monthlyValue: null, totalContractValue: null, contractMonths: null }).catch(() => undefined);
    return r;
  });
}
