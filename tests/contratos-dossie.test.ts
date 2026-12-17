import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import PizZip from "pizzip";
import { prisma, createOwner, destroyOwner, createMrrClient, asOwner, runWithoutScope, type TestOwner } from "./support/db";
import type { Principal } from "@/lib/auth/owner-scope";
import type { DomainContext } from "@/lib/engines/domain";
import { extractTemplateVariables } from "@/lib/docx/template";
import { putFile, removeFile, getFile } from "@/lib/storage";
import { buildSchedule, type CommercialTerms } from "@/lib/contracts/terms";
import { partiesFromClient, type ContractParties } from "@/lib/contracts/parties";
import { generateCaseDocument, createCaseFromFormSubmission } from "@/lib/services/contract-generation";

/**
 * ETAPA 1 DO MÓDULO DE CONTRATOS — dossiê no banco de TESTES local.
 * Partes, ficha comercial, cronograma explícito, versões, isolamento por
 * dono, imutabilidade e formulário público. Nenhum dado real; documentos
 * fiscais são números de teste.
 */

vi.mock("@/lib/revalidate", () => ({
  revalidateAgency: () => {}, revalidateFinance: () => {}, revalidateClients: () => {},
  revalidateCatalog: () => {}, revalidateClientStatus: () => {},
}));
vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));

const CNPJ_TESTE = "11222333000181";
const CPF_TESTE = "52998224725";

let owner: TestOwner;
let outro: TestOwner;
const arquivos: string[] = [];

function docx(paragraphs: string[]): Buffer {
  const zip = new PizZip();
  zip.file(
    "[Content_Types].xml",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>'
  );
  zip.file(
    "_rels/.rels",
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
  );
  const body = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join("");
  zip.file(
    "word/document.xml",
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`
  );
  return zip.generate({ type: "nodebuffer" }) as Buffer;
}

/** Texto visível do DOCX gerado (para conferir o que foi parar no documento). */
function textoDe(buf: Buffer): string {
  const xml = new PizZip(buf).file("word/document.xml")!.asText();
  return (xml.match(/<w:t[^>]*>([^<]*)<\/w:t>/g) ?? []).map((t) => t.replace(/<[^>]+>/g, "")).join("\n");
}

const MODELO = [
  "CONTRATANTE: {{Razão social}}, CNPJ {{CNPJ}}, representada por {{Representante legal}}, CPF {{CPF}}.",
  "Assinado em {{Data de assinatura}}. Prestação de {{Data de início}} a {{Data de término}}.",
  "Preço total R$ {{Valor total}}, em {{Quantidade de parcelas}} parcelas de R$ {{Valor da parcela}}, 1º vencimento {{Primeiro vencimento}}.",
  "Plataformas: {{Plataformas}}.",
];

async function criarModelo(o: TestOwner, status: "ACTIVE" | "DRAFT" | "ARCHIVED" = "ACTIVE", paragrafos = MODELO) {
  const buf = docx(paragrafos);
  const { variables } = extractTemplateVariables(buf);
  const filePath = `test-contract-templates/${o.id}/${status}-${Date.now()}-${Math.random()}.docx`;
  await putFile(filePath, buf, "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
  arquivos.push(filePath);
  return asOwner(o, async () =>
    prisma.contractTemplate.create({
      data: {
        name: `Modelo ${status}`,
        status,
        // Metadados do modelo DIFERENTES da ficha: não podem vazar para o contrato.
        commercialType: "TCV",
        totalAmount: 9999,
        monthlyAmount: 1111,
        defaultDueDay: 5,
        originalFileName: "modelo.docx",
        filePath,
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        fileSize: buf.length,
        fileHash: "hash-modelo",
        variables: variables as any,
      },
    })
  );
}

function regressao(): CommercialTerms {
  return {
    modality: "MRR",
    totalCents: 390000,
    monthlyCents: 130000,
    installmentCount: 3,
    upfrontPayment: false,
    signatureDate: "2026-10-10",
    startDate: "2026-10-15",
    durationValue: 3,
    durationUnit: "MONTH",
    endDate: "2027-01-14",
    dueDay: 25,
    businessDayRule: "NONE",
    renewalPolicy: "NONE",
    renewalNoticeDays: null,
    paymentMethods: ["pix"],
    schedule: buildSchedule({
      totalCents: 390000,
      installmentCount: 3,
      firstDueDate: "2026-10-25",
      dueDay: 25,
      service: { startDate: "2026-10-15", endDate: "2027-01-14", perInstallment: "MONTH" },
    }),
  };
}

function partes(): ContractParties {
  const p = partiesFromClient({
    name: "Ótica Teste", legalName: "Ótica Teste LTDA", document: CNPJ_TESTE, email: "contato@teste.local",
    phone: null, address: "Rua Teste, 1", legalRepresentative: "Maria Teste", city: "Salvador", state: "BA",
  });
  p.representative.cpf = CPF_TESTE;
  p.representative.email = "maria@teste.local";
  return p;
}

const ator = { id: null, email: "teste@b2c.local" };

beforeAll(async () => {
  owner = await createOwner();
  outro = await createOwner();
});
afterAll(async () => {
  await destroyOwner(owner);
  await destroyOwner(outro);
  const gerados = arquivos.concat();
  for (const f of gerados) await removeFile(f).catch(() => undefined);
});

async function gerar(o: TestOwner, over: Partial<Parameters<typeof generateCaseDocument>[0]> & { template: any }) {
  const r = await asOwner(o, async () =>
    generateCaseDocument({
      name: "Contrato — Ótica Teste",
      clientId: null,
      parties: partes(),
      terms: regressao(),
      freeValues: { Plataformas: "Meta Ads" },
      actor: ator,
      ...over,
    })
  );
  if (r.ok) {
    const g = await runWithoutScope(async () => prisma.generatedContract.findUniqueOrThrow({ where: { id: r.id } }));
    arquivos.push(g.generatedFilePath);
  }
  return r;
}

describe("geração sobre o dossiê", () => {
  it("C10 persistido: 3 parcelas de 130000 em 25/10, 25/11, 25/12; metadados vêm da FICHA, não do modelo", async () => {
    const template = await criarModelo(owner);
    const r = await gerar(owner, { template });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.versionNumber).toBe(1);

    const kase = await asOwner(owner, async () =>
      prisma.contractCase.findFirstOrThrow({
        where: { id: r.caseId },
        include: {
          terms: { include: { schedule: { orderBy: { sequence: "asc" } } } },
          parties: true,
          versions: { include: { generatedContract: true } },
        },
      })
    );
    expect(kase.documentState).toBe("DRAFT");
    expect(kase.signatureState).toBe("NOT_SENT");
    expect(kase.serviceState).toBe("PLANNED");
    const t = kase.terms[0];
    expect(t.totalCents).toBe(390000);
    expect(t.startDate.toISOString().slice(0, 10)).toBe("2026-10-15");
    expect(t.endDate.toISOString().slice(0, 10)).toBe("2027-01-14");
    expect(t.signatureDate!.toISOString().slice(0, 10)).toBe("2026-10-10");
    expect(t.schedule.map((s) => [s.amountCents, s.originalDueDate.toISOString().slice(0, 10)])).toEqual([
      [130000, "2026-10-25"],
      [130000, "2026-11-25"],
      [130000, "2026-12-25"],
    ]);

    // Empresa e representante em colunas próprias.
    const p = kase.parties[0];
    expect(p.documentNumber).toBe(CNPJ_TESTE);
    expect(p.documentType).toBe("CNPJ");
    expect(p.representativeCpf).toBe(CPF_TESTE);
    expect(p.representativeName).toBe("Maria Teste");

    const g = kase.versions[0].generatedContract!;
    expect(Number(g.amount)).toBe(3900); // não 9999 (metadado do modelo)
    expect(g.commercialType).toBe("MRR"); // não TCV (metadado do modelo)
    expect(g.dueDay).toBe(25); // não 5
    expect(g.startDate!.toISOString().slice(0, 10)).toBe("2026-10-15");

    // O texto do DOCX bate com a ficha.
    const texto = textoDe(await getFile(g.generatedFilePath));
    expect(texto).toContain("CNPJ 11.222.333/0001-81");
    expect(texto).toContain("CPF 529.982.247-25");
    expect(texto).toContain("Assinado em 10/10/2026. Prestação de 15/10/2026 a 14/01/2027.");
    expect(texto).toContain("Preço total R$ 3.900,00, em 3 parcelas de R$ 1.300,00, 1º vencimento 25/10/2026.");
    expect(texto).toContain("Plataformas: Meta Ads.");
    expect(texto).not.toMatch(/\{\{/);
  });

  it("C18: modelo em rascunho ou arquivado não gera contrato (nem cria dossiê)", async () => {
    for (const status of ["DRAFT", "ARCHIVED"] as const) {
      const template = await criarModelo(owner, status);
      const r = await gerar(owner, { template });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(status === "DRAFT" ? /rascunho/ : /arquivado/);
      const n = await asOwner(owner, async () => prisma.contractCase.count({ where: { templateId: template.id } }));
      expect(n).toBe(0);
    }
  });

  it("C09: ficha incoerente é recusada no servidor, mesmo que o navegador tente", async () => {
    const template = await criarModelo(owner);
    const t = regressao();
    t.endDate = "2027-01-31"; // prazo de 3 meses termina em 14/01
    const r = await gerar(owner, { template, terms: t });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.blocking?.join(" ")).toMatch(/termina em 14\/01\/2027/);
  });

  it("C07: CNPJ no CPF do representante é recusado", async () => {
    const template = await criarModelo(owner);
    const p = partes();
    p.representative.cpf = CNPJ_TESTE.slice(0, 11); // dígitos inválidos
    const r = await gerar(owner, { template, parties: p });
    expect(r.ok).toBe(false);
  });

  it("C22 (estrutura): nova versão substitui a anterior, registra a mudança de preço e volta a rascunho", async () => {
    const template = await criarModelo(owner);
    const v1 = await gerar(owner, { template });
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    const t2 = regressao();
    t2.totalCents = 300000;
    t2.monthlyCents = 100000;
    t2.schedule = t2.schedule.map((s) => ({ ...s, amountCents: 100000 }));
    const v2 = await gerar(owner, { template, caseId: v1.caseId, terms: t2, reason: "Total ajustado para R$ 3.000" });
    expect(v2.ok).toBe(true);
    if (!v2.ok) return;
    expect(v2.caseId).toBe(v1.caseId);
    expect(v2.versionNumber).toBe(2);

    const versions = await asOwner(owner, async () =>
      prisma.contractDocumentVersion.findMany({ where: { caseId: v1.caseId }, orderBy: { versionNumber: "asc" } })
    );
    expect(versions.map((v) => v.status)).toEqual(["SUPERSEDED", "DRAFT"]);
    expect(versions[1].previousVersionId).toBe(versions[0].id);

    const ev = await asOwner(owner, async () =>
      prisma.contractFieldEvidence.findMany({ where: { caseId: v1.caseId, fieldPath: "terms.totalCents" } })
    );
    expect(ev).toHaveLength(1);
    expect(ev[0]).toMatchObject({ previousValue: "390000", value: "300000", decision: "OVERRIDDEN", note: "Total ajustado para R$ 3.000" });

    // Versão substituída não volta a valer (gatilho)…
    await expect(
      runWithoutScope(async () =>
        prisma.contractDocumentVersion.update({ where: { id: versions[0].id }, data: { status: "DRAFT" } })
      )
    ).rejects.toThrow(/não volta a valer/);
    // …e o banco recusa uma segunda versão vigente no mesmo dossiê (índice parcial).
    await expect(
      runWithoutScope(async () =>
        prisma.contractDocumentVersion.create({
          data: {
            ownerId: owner.id, caseId: v1.caseId, versionNumber: 3, status: "DRAFT",
            termsId: versions[1].termsId, clientPartyId: versions[1].clientPartyId, filledVariables: {},
          },
        })
      )
    ).rejects.toThrow(/Unique constraint/);
  });

  it("contrato marcado como assinado bloqueia nova versão pelo wizard", async () => {
    const template = await criarModelo(owner);
    const v1 = await gerar(owner, { template });
    if (!v1.ok) throw new Error(v1.error);
    await asOwner(owner, async () =>
      prisma.contractCase.update({ where: { id: v1.caseId }, data: { signatureState: "NEEDS_RECONCILIATION" } })
    );
    const v2 = await gerar(owner, { template, caseId: v1.caseId });
    expect(v2.ok).toBe(false);
    if (!v2.ok) expect(v2.error).toMatch(/assinado|enviado/);
  });
});

describe("C44 — isolamento por dono", () => {
  it("outro dono não lê nem continua o dossiê", async () => {
    const template = await criarModelo(owner);
    const r = await gerar(owner, { template });
    if (!r.ok) throw new Error(r.error);
    const visto = await asOwner(outro, async () => prisma.contractCase.findFirst({ where: { id: r.caseId } }));
    expect(visto).toBeNull();
    const termos = await asOwner(outro, async () => prisma.contractCommercialTerms.count({ where: { caseId: r.caseId } }));
    expect(termos).toBe(0);
    const templateOutro = await criarModelo(outro);
    const tentativa = await gerar(outro, { template: templateOutro, caseId: r.caseId });
    expect(tentativa.ok).toBe(false);
    if (!tentativa.ok) expect(tentativa.error).toMatch(/não encontrado/);
  });

  it("o banco recusa filho com dono diferente do dossiê (FK composta)", async () => {
    const template = await criarModelo(owner);
    const r = await gerar(owner, { template });
    if (!r.ok) throw new Error(r.error);
    await expect(
      runWithoutScope(async () =>
        prisma.contractPartySnapshot.create({
          data: { ownerId: outro.id, caseId: r.caseId, role: "CLIENT", revision: 99 },
        })
      )
    ).rejects.toThrow();
  });
});

describe("imutabilidade das revisões", () => {
  it("termos, parcelas e conteúdo da versão não são alterados; corrigir = nova revisão", async () => {
    const template = await criarModelo(owner);
    const r = await gerar(owner, { template });
    if (!r.ok) throw new Error(r.error);
    const { terms, version } = await runWithoutScope(async () => ({
      terms: await prisma.contractCommercialTerms.findFirstOrThrow({ where: { caseId: r.caseId }, include: { schedule: true } }),
      version: await prisma.contractDocumentVersion.findFirstOrThrow({ where: { caseId: r.caseId } }),
    }));
    await expect(
      runWithoutScope(async () => prisma.contractCommercialTerms.update({ where: { id: terms.id }, data: { totalCents: 1 } }))
    ).rejects.toThrow(/imutável/);
    await expect(
      runWithoutScope(async () =>
        prisma.contractPaymentScheduleItem.update({ where: { id: terms.schedule[0].id }, data: { amountCents: 1 } })
      )
    ).rejects.toThrow(/imutável/);
    await expect(
      runWithoutScope(async () =>
        prisma.contractDocumentVersion.update({ where: { id: version.id }, data: { filledVariables: { x: "y" } } })
      )
    ).rejects.toThrow(/imutável/);
    // Mudança de status permitida (ex.: aprovar numa etapa futura).
    await runWithoutScope(async () =>
      prisma.contractDocumentVersion.update({ where: { id: version.id }, data: { status: "APPROVED" } })
    );
  });
});

describe("C19 — formulário público vira entrada do dossiê, sem condições comerciais", () => {
  it("serviço recusa resposta com campo comercial", async () => {
    const template = await criarModelo(owner);
    const r = await asOwner(owner, async () =>
      createCaseFromFormSubmission({
        formLinkId: "link-teste",
        clientId: null,
        template,
        answers: { "Razão social": "X LTDA", "Valor total": "1,00" },
        client: null,
      })
    );
    expect(r.ok).toBe(false);
  });

  it("action pública: recusa preço; aceita cadastro; não duplica reenvio; guarda resposta e evidências", async () => {
    const { submitPublicContractForm } = await import("@/lib/actions/public-contract-form");
    const template = await criarModelo(owner);
    const cliente = await createMrrClient(owner, { name: "Cliente Formulário" });
    await asOwner(owner, async () =>
      prisma.client.update({ where: { id: cliente.id }, data: { legalName: "Cadastro Antigo LTDA", document: CNPJ_TESTE } })
    );
    const token = `tok-${owner.id}`;
    const link = await runWithoutScope(async () =>
      prisma.contractFormLink.create({ data: { token, templateId: template.id, clientId: cliente.id, ownerId: owner.id } })
    );
    const enviar = (values: Record<string, string>) => {
      const fd = new FormData();
      fd.set("token", token);
      fd.set("values", JSON.stringify(values));
      return submitPublicContractForm(fd);
    };

    const comPreco = await enviar({ "Razão social": "Nova Razão LTDA", "Valor total": "1,00" });
    expect(comPreco.ok).toBe(false);
    if (!comPreco.ok) expect(comPreco.error).toMatch(/preço, prazo/);

    const respostas = { "Razão social": "Nova Razão LTDA", CPF: "529.982.247-25", "Representante legal": "Maria Teste" };
    expect((await enviar(respostas)).ok).toBe(true);
    expect((await enviar(respostas)).ok).toBe(true); // reenvio idêntico

    const casos = await asOwner(owner, async () =>
      prisma.contractCase.findMany({
        where: { formLinkId: link.id },
        include: { parties: true, sources: true, evidences: true, versions: true },
      })
    );
    expect(casos).toHaveLength(1);
    const c = casos[0];
    expect(c.origin).toBe("FORM");
    expect(c.documentState).toBe("INTAKE");
    expect(c.versions).toHaveLength(0); // nenhum documento gerado sem ficha comercial
    expect(c.sources).toHaveLength(1);
    expect((c.sources[0].payload as any).answers).toEqual(respostas);
    const p = c.parties[0];
    expect(p.legalName).toBe("Nova Razão LTDA");
    expect(p.documentNumber).toBe(CNPJ_TESTE); // do cadastro do cliente
    expect(p.representativeCpf).toBe(CPF_TESTE); // do formulário, não do CNPJ
    const razao = c.evidences.find((e) => e.fieldPath === "client.legalName")!;
    expect(razao).toMatchObject({ previousValue: "Cadastro Antigo LTDA", value: "Nova Razão LTDA", conflict: true, decision: "PENDING" });

    const linkDepois = await runWithoutScope(async () => prisma.contractFormLink.findUniqueOrThrow({ where: { id: link.id } }));
    expect(linkDepois.submissions).toBe(1);

    // A entrada vira contrato pelo wizard interno (ficha comercial da equipe).
    const v1 = await gerar(owner, { template, caseId: c.id, clientId: cliente.id });
    expect(v1.ok).toBe(true);
    if (v1.ok) expect(v1.versionNumber).toBe(1);
  });
});

describe("C10 no financeiro existente: ciclos, não meses civis tocados", () => {
  const usuario: Principal = {
    kind: "user",
    origin: "API",
    user: { id: "u-admin", name: "ADMIN", email: "admin@b2c.local", role: "ADMIN", permissions: [], workspaceOwnerId: null },
  };
  const ctx = (o: TestOwner): DomainContext => ({ ownerId: o.id, principal: usuario });

  it("MRR 15/10/2026 → 14/01/2027 a R$ 1.300: total R$ 3.900 e 3 cobranças (out, nov, dez)", async () => {
    const { salvarContrato } = await import("@/lib/services/contract-service");
    const { generateBillingsForContract } = await import("@/lib/services/contract-metrics");
    const c = await createMrrClient(owner, { name: "Regressão Ciclos" });
    const r = await salvarContrato(ctx(owner), {
      clientId: c.id, title: "Regressão", type: "MRR", status: "ACTIVE", recurrence: "MONTHLY",
      monthlyValue: 1300, totalValue: 0, setupFee: null,
      startDate: new Date(2026, 9, 15), endDate: new Date(2027, 0, 14), renewalDate: null,
      billingDay: 25, autoRenew: false, notes: null, services: [],
    });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const contrato = await runWithoutScope(async () => prisma.contract.findUniqueOrThrow({ where: { id: r.id! } }));
    expect(Number(contrato.totalValue)).toBe(3900);

    const g = await asOwner(owner, async () => generateBillingsForContract(r.id!));
    expect(g.created).toBe(3);
    const cobrancas = await asOwner(owner, async () =>
      prisma.billing.findMany({ where: { contractId: r.id! }, orderBy: [{ competenceYear: "asc" }, { competenceMonth: "asc" }] })
    );
    expect(cobrancas.map((b) => `${b.competenceYear}-${b.competenceMonth}`)).toEqual(["2026-10", "2026-11", "2026-12"]);
    expect(cobrancas.reduce((s, b) => s + Number(b.amount), 0)).toBe(3900);
  });
});
