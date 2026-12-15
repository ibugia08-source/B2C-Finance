import { describe, it, expect, beforeAll, afterAll } from "vitest";
import {
  prisma, runWithoutScope, createOwner, destroyOwner, createMrrClient, createBilling,
  createRelationship, asOwner, type TestOwner,
} from "./support/db";
import { addMonths, todayKey } from "@/lib/competence";
import {
  simularGeracaoDeCobrancas, executarGeracaoDeCobrancas,
} from "@/lib/services/billing-generation";
import { encerrarRelacoes } from "@/lib/services/lifecycle";
import { mudarParaTcv, previaMudancaParaTcv } from "@/lib/services/client-lifecycle";
import { openTerm } from "@/lib/services/commercial-term";
import { carregarAlertasDoCliente } from "@/lib/services/coherence-alerts";

/**
 * STATUS DO CLIENTE × COBRANÇA (plano de reestruturação, Fase 1, itens 4-6
 * do plano de testes). Datas RELATIVAS ao dia real: a linha do tempo de
 * status usa o relógio do Postgres.
 */

const HOJE = todayKey();
const CUR = HOJE.slice(0, 7);
const ANT = addMonths(CUR, -1);
const ANT2 = addMonths(CUR, -2);
const PROX = addMonths(CUR, 1);
const PROX2 = addMonths(CUR, 2);
const ym = (c: string) => ({ year: +c.slice(0, 4), month: +c.slice(5, 7) });
const inicioDe = (c: string, dia = 1) => new Date(+c.slice(0, 4), +c.slice(5, 7) - 1, dia, 12);
const inicioDeKey = (c: string) => `${c}-01`;

let owner: TestOwner;
beforeAll(async () => {
  owner = await createOwner();
});
afterAll(async () => {
  await destroyOwner(owner);
});

/** Cliente MRR que entrou há 8 meses (ativo nas competências recentes). */
async function cliente(nome: string) {
  return createMrrClient(owner, { name: nome, monthlyValue: 1000, paymentDay: 10, startedAt: inicioDe(addMonths(CUR, -8), 5) });
}

async function contrato(
  clientId: string,
  opts: { type?: "MRR" | "TCV"; inicio: string; mensal?: number; total?: number }
) {
  const type = opts.type ?? "MRR";
  return asOwner(owner, async () =>
    prisma.contract.create({
      data: {
        clientId,
        title: `Contrato teste ${type}`,
        type,
        recurrence: type === "MRR" ? "MONTHLY" : "NONE",
        monthlyValue: opts.mensal ?? (type === "MRR" ? 1000 : 0),
        totalValue: opts.total ?? 12000,
        startDate: inicioDe(opts.inicio, 10),
        billingDay: 10,
        status: "ACTIVE",
      },
      select: { id: true },
    })
  );
}

/** Aplica um status na linha do tempo a partir de uma data (mesma função do banco). */
async function statusDesde(clientId: string, status: string, dia: string) {
  await runWithoutScope(async () =>
    prisma.$executeRawUnsafe(
      `SELECT b2c_status_apply($1, $2::"ClientStatus", $3::date, NULL, NULL, 'USUARIO', false)`,
      clientId,
      status,
      dia
    )
  );
}

const cobrancasDoContrato = (contractId: string) =>
  runWithoutScope(async () =>
    prisma.billing.findMany({
      where: { contractId },
      select: { competenceYear: true, competenceMonth: true, amount: true, status: true },
    })
  );

describe("Gerar cobranças do mês — seleção", () => {
  it("contrato ACTIVE de cliente Perdido não gera (vai para ignorados)", async () => {
    const c = await cliente("Livi Perdida");
    const k = await contrato(c.id, { inicio: CUR });
    await statusDesde(c.id, "CHURNED", `${ANT}-01`);

    const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: [c.id] }));
    expect(previa.atuais).toHaveLength(0);
    expect(previa.ignorados.map((i) => i.motivo).join(" ")).toMatch(/Perdido/);

    const r = await asOwner(owner, async () => executarGeracaoDeCobrancas({ escopo: [c.id] }));
    expect(r.criadas).toBe(0);
    expect(await cobrancasDoContrato(k.id)).toHaveLength(0);
  });

  it("Prospecção, Inativo e Pausado não geram", async () => {
    for (const [status, rotulo] of [
      ["PROSPECT", /Prospecção/],
      ["INACTIVE", /Inativo/],
      ["PAUSED", /Pausado/],
    ] as const) {
      const c = await cliente(`Sem receita ${status}`);
      const k = await contrato(c.id, { inicio: CUR });
      await statusDesde(c.id, status, `${ANT}-01`);
      const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: [c.id] }));
      expect(previa.atuais, status).toHaveLength(0);
      expect(previa.ignorados.some((i) => i.codigo === "STATUS" && rotulo.test(i.motivo)), status).toBe(true);
      await asOwner(owner, async () => executarGeracaoDeCobrancas({ escopo: [c.id] }));
      expect(await cobrancasDoContrato(k.id), status).toHaveLength(0);
    }
  });

  it("contrato MRR de cliente TCV é ignorado e vira alerta", async () => {
    const c = await cliente("Ótica TCV");
    await runWithoutScope(async () =>
      prisma.client.update({ where: { id: c.id }, data: { modality: "TCV", monthlyValue: null, totalContractValue: 6000 } })
    );
    const k = await contrato(c.id, { inicio: CUR });
    const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: [c.id] }));
    expect(previa.atuais).toHaveLength(0);
    expect(previa.ignorados.find((i) => i.contractId === k.id)?.codigo).toBe("MODALIDADE");

    const alertas = await asOwner(owner, async () => carregarAlertasDoCliente(c.id));
    expect(alertas.map((a) => a.codigo)).toContain("CONTRATO_MRR_EM_CLIENTE_TCV");
  });

  it("meses passados aparecem separados e só são criados se marcados", async () => {
    const c = await cliente("Passados");
    const k = await contrato(c.id, { inicio: ANT2 });
    const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: [c.id] }));
    expect(previa.atuais.map((i) => i.competence)).toEqual([CUR]);
    expect(previa.passados.map((i) => i.competence)).toEqual([ANT2, ANT]);

    // Sem marcar: só o mês atual.
    const r1 = await asOwner(owner, async () => executarGeracaoDeCobrancas({ escopo: [c.id] }));
    expect(r1.criadas).toBe(1);
    expect((await cobrancasDoContrato(k.id)).map((b) => b.competenceMonth)).toEqual([ym(CUR).month]);

    // Marcando só ANT: ANT2 continua ausente.
    const chaveAnt = previa.passados.find((i) => i.competence === ANT)!.chave;
    const r2 = await asOwner(owner, async () =>
      executarGeracaoDeCobrancas({ escopo: [c.id], mesesPassados: [chaveAnt] })
    );
    expect(r2.criadas).toBe(1);
    const comps = (await cobrancasDoContrato(k.id))
      .map((b) => `${b.competenceYear}-${String(b.competenceMonth).padStart(2, "0")}`)
      .sort();
    expect(comps).toEqual([ANT, CUR].sort());
    const passada = (await cobrancasDoContrato(k.id)).find((b) => b.competenceMonth === ym(ANT).month);
    expect(passada?.status).toBe("OVERDUE");
  });

  it("a prévia é igual à execução, que é idempotente e auditada", async () => {
    const a = await cliente("Paridade A");
    const b = await cliente("Paridade B");
    const ka = await contrato(a.id, { inicio: ANT, mensal: 1500 });
    const kb = await contrato(b.id, { inicio: CUR, mensal: 2500 });
    const escopo = [a.id, b.id];

    const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: escopo }));
    const esperado = [...previa.atuais, ...previa.passados]
      .map((i) => `${i.contractId}|${i.competence}|${i.amount}`)
      .sort();
    expect(esperado).toHaveLength(3);
    expect(previa.totalAtuais).toBe(4000);

    const r = await asOwner(owner, async () =>
      executarGeracaoDeCobrancas({ escopo, mesesPassados: previa.passados.map((i) => i.chave) })
    );
    expect(r.itens.map((i) => `${i.contractId}|${i.competence}|${i.amount}`).sort()).toEqual(esperado);

    const criadas = (
      await Promise.all(
        [ka.id, kb.id].map(async (id) =>
          (await cobrancasDoContrato(id)).map(
            (x) => `${id}|${x.competenceYear}-${String(x.competenceMonth).padStart(2, "0")}|${Number(x.amount)}`
          )
        )
      )
    )
      .flat()
      .sort();
    expect(criadas).toEqual(esperado);

    // AuditLog: uma linha por cobrança criada, com o correlationId da execução.
    const trilha = await runWithoutScope(async () =>
      prisma.auditLog.count({ where: { correlationId: r.correlationId, entity: "Billing", action: "CREATE" } })
    );
    expect(trilha).toBe(3);

    // Idempotente: rodar de novo não cria nada.
    const de_novo = await asOwner(owner, async () =>
      executarGeracaoDeCobrancas({ escopo, mesesPassados: previa.passados.map((i) => i.chave) })
    );
    expect(de_novo.criadas).toBe(0);
    expect((await cobrancasDoContrato(ka.id)).length + (await cobrancasDoContrato(kb.id)).length).toBe(3);
  });

  it("escopo por cliente: só os clientes marcados recebem", async () => {
    const a = await cliente("Escopo A");
    const b = await cliente("Escopo B");
    const ka = await contrato(a.id, { inicio: CUR });
    const kb = await contrato(b.id, { inicio: CUR });
    const r = await asOwner(owner, async () =>
      executarGeracaoDeCobrancas({ escopo: [a.id, b.id], clientIds: [a.id] })
    );
    expect(r.criadas).toBe(1);
    expect(await cobrancasDoContrato(ka.id)).toHaveLength(1);
    expect(await cobrancasDoContrato(kb.id)).toHaveLength(0);
  });
});

describe("Prospecção com pagamento", () => {
  it("aparece o alerta e o status não muda sozinho", async () => {
    const c = await cliente("Ótica Prospect");
    await statusDesde(c.id, "PROSPECT", inicioDeKey(addMonths(CUR, -8)));
    await runWithoutScope(async () => prisma.client.update({ where: { id: c.id }, data: { status: "PROSPECT" } }));
    const b = await createBilling(owner, c.id, { ...ym(CUR), amount: 700 });
    await asOwner(owner, async () =>
      prisma.payment.create({ data: { billingId: b.id, amount: 700, method: "OTHER", paidAt: new Date() } })
    );
    const alertas = await asOwner(owner, async () => carregarAlertasDoCliente(c.id));
    expect(alertas.map((a) => a.codigo)).toContain("SEM_RECEITA_COM_PAGAMENTO");
    const st = await runWithoutScope(async () =>
      prisma.client.findUniqueOrThrow({ where: { id: c.id }, select: { status: true } })
    );
    expect(st.status).toBe("PROSPECT");
  });
});

describe("Perda do cliente", () => {
  it("encerra o contrato (ENDED, sem apagar) e grava canceledBy nas futuras", async () => {
    const c = await cliente("Perda Contrato");
    await createRelationship(owner, c.id);
    const k = await contrato(c.id, { inicio: ANT });
    const futura = await createBilling(owner, c.id, { ...ym(PROX), amount: 1000 });
    await runWithoutScope(async () =>
      prisma.billing.update({ where: { id: futura.id }, data: { contractId: k.id } })
    );

    await asOwner(owner, async () => encerrarRelacoes(c.id, inicioDe(CUR, 1), "teste de perda"));

    const depois = await runWithoutScope(async () =>
      prisma.contract.findUnique({ where: { id: k.id }, select: { status: true, endDate: true } })
    );
    expect(depois?.status).toBe("ENDED");
    expect(depois?.endDate).not.toBeNull();
    const b = await runWithoutScope(async () =>
      prisma.billing.findUniqueOrThrow({
        where: { id: futura.id },
        select: { status: true, canceledBy: true, cancelReason: true },
      })
    );
    expect(b.status).toBe("CANCELED");
    expect(b.canceledBy).toBeTruthy();
    expect(b.cancelReason).toBe("Cliente saiu da carteira");
    const trilha = await runWithoutScope(async () =>
      prisma.auditLog.count({ where: { entity: "Contract", entityId: k.id, field: "status", newValue: "ENDED" } })
    );
    expect(trilha).toBe(1);

    // E o botão não gera mais nada para ele.
    const previa = await asOwner(owner, async () => simularGeracaoDeCobrancas({ clientIds: [c.id] }));
    expect(previa.atuais).toHaveLength(0);
  });
});

describe("Mudança MRR → TCV", () => {
  it("encerra o MRR, cancela só as futuras sem pagamento, cria a TCV e troca o termo", async () => {
    const c = await cliente("Costa");
    const rel = await createRelationship(owner, c.id);
    await asOwner(owner, async () =>
      openTerm({ relationshipId: rel.id, modality: "MRR", monthlyValue: 1000, validFrom: inicioDe(ANT2, 1), reason: "Entrada" })
    );
    const k = await contrato(c.id, { inicio: ANT2 });
    const anterior = await createBilling(owner, c.id, { ...ym(ANT), amount: 1000 });
    const atual = await createBilling(owner, c.id, { ...ym(CUR), amount: 1000 });
    const prox = await createBilling(owner, c.id, { ...ym(PROX), amount: 1000 });
    const paga = await createBilling(owner, c.id, { ...ym(PROX2), amount: 1000 });
    await runWithoutScope(async () =>
      prisma.billing.update({ where: { id: paga.id }, data: { status: "PAID", paidTotal: 1000, paidAt: new Date() } })
    );

    const entrada = { clientId: c.id, valorTotal: 6000, prazoMeses: 6, competencia: CUR, ator: { id: null, email: "gestor@b2c.local" } };
    const previa = await asOwner(owner, async () => previaMudancaParaTcv(entrada));
    expect(previa.ok).toBe(true);
    if (!previa.ok) return;
    expect(previa.previa.cobrancasACancelar.map((b) => b.id).sort()).toEqual([atual.id, prox.id].sort());
    expect(previa.previa.cobrancasMantidas.map((b) => b.id)).toEqual([paga.id]);
    expect(previa.previa.contratosAEncerrar.map((x) => x.id)).toEqual([k.id]);

    const r = await asOwner(owner, async () => mudarParaTcv(entrada));
    expect(r.ok, (r as any).error).toBe(true);
    if (!r.ok) return;
    expect(r.cobrancasCanceladas).toBe(2);

    const leitura = await runWithoutScope(async () => ({
      antigo: await prisma.contract.findUnique({ where: { id: k.id }, select: { status: true } }),
      novo: await prisma.contract.findUnique({ where: { id: r.contratoTcvId }, select: { type: true, status: true, totalValue: true } }),
      tcv: await prisma.billing.findUnique({
        where: { id: r.cobrancaTcvId },
        select: { revenueType: true, amount: true, competenceYear: true, competenceMonth: true, status: true },
      }),
      cobrancas: await prisma.billing.findMany({
        where: { id: { in: [anterior.id, atual.id, prox.id, paga.id] } },
        select: { id: true, status: true, cancelReason: true, canceledBy: true },
      }),
      cliente: await prisma.client.findUnique({ where: { id: c.id }, select: { modality: true, monthlyValue: true, totalContractValue: true } }),
      termos: await prisma.commercialTerm.findMany({ where: { relationshipId: rel.id }, orderBy: { validFrom: "asc" } }),
      relacao: await prisma.clientAgencyRelationship.findUnique({ where: { id: rel.id }, select: { currentCommercialTermId: true } }),
      trilha: await prisma.auditLog.findMany({ where: { correlationId: r.correlationId }, select: { entity: true, action: true } }),
    }));

    // Contrato antigo encerrado (existe), novo TCV ativo.
    expect(leitura.antigo?.status).toBe("ENDED");
    expect(leitura.novo?.type).toBe("TCV");
    expect(leitura.novo?.status).toBe("ACTIVE");
    expect(Number(leitura.novo?.totalValue)).toBe(6000);
    // Cobrança TCV cheia na competência escolhida.
    expect(leitura.tcv?.revenueType).toBe("TCV");
    expect(Number(leitura.tcv?.amount)).toBe(6000);
    expect(`${leitura.tcv?.competenceYear}-${String(leitura.tcv?.competenceMonth).padStart(2, "0")}`).toBe(CUR);
    // Mensalidades: anterior intacta, atual e próxima canceladas (soft), paga intacta.
    const st = new Map(leitura.cobrancas.map((b) => [b.id, b]));
    expect(st.get(anterior.id)?.status).toBe("PENDING");
    expect(st.get(atual.id)?.status).toBe("CANCELED");
    expect(st.get(prox.id)?.status).toBe("CANCELED");
    expect(st.get(prox.id)?.cancelReason).toBe("Mudança para TCV");
    expect(st.get(prox.id)?.canceledBy).toBe("gestor@b2c.local");
    expect(st.get(paga.id)?.status).toBe("PAID");
    // Cadastro e termo.
    expect(leitura.cliente?.modality).toBe("TCV");
    expect(leitura.cliente?.monthlyValue).toBeNull();
    expect(leitura.termos).toHaveLength(2);
    expect(leitura.termos[0].validTo).not.toBeNull();
    expect(leitura.termos[1].modality).toBe("TCV");
    expect(leitura.termos[1].validTo).toBeNull();
    expect(leitura.relacao?.currentCommercialTermId).toBe(leitura.termos[1].id);
    // Auditoria amarrada por um correlationId só.
    const entidades = new Set(leitura.trilha.map((t) => t.entity));
    for (const e of ["Contract", "Billing", "CommercialTerm", "Client"]) expect(entidades.has(e), e).toBe(true);

    // Cliente já TCV: o fluxo recusa repetir.
    const repetir = await asOwner(owner, async () => mudarParaTcv(entrada));
    expect(repetir.ok).toBe(false);
  });
});
