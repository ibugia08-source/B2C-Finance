import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * FICHA DO CLIENTE ↔ CONTRATOS (02/11/2026).
 *
 * A ficha levava para `/contratos?para=<cliente>` (a central não lê `para`), a aba Contratos mostrava só o
 * acordo financeiro com o texto "chega na próxima etapa" e o contador ignorava os dossiês; a aba Documentos
 * oferecia "Enviado"/"Assinado" para versão de dossiê. Agora: atalhos para `/contratos/novo?cliente=` só com
 * `contratos.gerar_contrato`; dossiês do cliente listados e contados só com `contratos.visualizar`; ações do
 * documento integrado sem envio/assinatura manual (o servidor continua recusando).
 * Banco de testes local (tests/support/db), dados SINTÉTICOS.
 */

vi.mock("next/cache", async (orig) => ({ ...(await orig<any>()), revalidatePath: () => {}, revalidateTag: () => {} }));
const sessao = vi.hoisted(() => ({ viewer: null as any }));
// Sessão simulada (o módulo real usa `cache` do React de servidor, ausente na suíte).
vi.mock("@/lib/auth/viewer", async () => {
  const { hasPermission } = await import("@/lib/permissions");
  return {
    can: (v: any, perm: string) => hasPermission(v, perm),
    requirePagePermission: async () => sessao.viewer,
    requirePermission: async () => sessao.viewer,
    tryPermission: async () => sessao.viewer,
    getViewer: async () => sessao.viewer,
    NO_PERMISSION: { ok: false, error: "Sem permissão." },
  };
});
// Conta as LEITURAS de dossiês da ficha (passa para a implementação real).
const leituras = vi.hoisted(() => ({ dossies: 0 }));
vi.mock("@/lib/contracts/central", async (orig) => {
  const real = await orig<typeof import("@/lib/contracts/central")>();
  return { ...real, listClientCaseRows: (...a: Parameters<typeof real.listClientCaseRows>) => (leituras.dossies++, real.listClientCaseRows(...a)) };
});

// Registra os ARGUMENTOS REAIS de generatedContract.findMany (passa para o cliente Prisma real).
const consultas = vi.hoisted(() => ({ gerados: [] as any[] }));
vi.mock("@/lib/prisma", async (orig) => {
  const real = await orig<typeof import("@/lib/prisma")>();
  const liga = (alvo: any) => (k: PropertyKey) => { const v = Reflect.get(alvo, k); return typeof v === "function" ? v.bind(alvo) : v; };
  const gc = new Proxy(real.prisma.generatedContract, {
    get: (alvo, k) => (k === "findMany" ? (a: any) => (consultas.gerados.push(a), alvo.findMany(a)) : liga(alvo)(k)),
  });
  const prisma = new Proxy(real.prisma, { get: (alvo, k) => (k === "generatedContract" ? gc : liga(alvo)(k)) });
  return { ...real, prisma };
});

import { createElement, isValidElement, type ReactNode } from "react";
import { prisma, createOwner, destroyOwner, asOwner, runWithoutScope, createMrrClient, type TestOwner } from "./support/db";
import { criarModelo, gerarVersao, limparArquivos } from "./support/contracts";
import { listClientCaseRows } from "@/lib/contracts/central";
import { novoContratoHref } from "@/lib/contracts/links";
import { setGeneratedContractStatus } from "@/lib/actions/contract-templates";
import { GeneratedContractActions } from "@/app/contratos/generated-actions";
import { ClientHeader } from "@/app/clientes/[id]/client-header";
import ClientDetailLayout from "@/app/clientes/[id]/layout";
import ClientDetailPage from "@/app/clientes/[id]/page";
import NovoContratoPage from "@/app/contratos/novo/page";
import GerarPage from "@/app/contratos/[id]/gerar/page";
import TemplateDetailPage from "@/app/contratos/[id]/page";

function elementos(n: ReactNode, out: any[] = []): any[] {
  if (Array.isArray(n)) n.forEach((x) => elementos(x, out));
  else if (isValidElement(n)) {
    out.push(n);
    elementos((n.props as { children?: ReactNode }).children, out);
  }
  return out;
}
const hrefs = (els: any[]) => els.map((e) => e.props.href).filter((h: unknown) => typeof h === "string") as string[];
const texto = (els: any[]) => els.flatMap((e) => [e.props.children].flat().filter((x: unknown) => typeof x === "string" || typeof x === "number")).join(" ");
const deTipo = (els: any[], t: unknown) => els.filter((e) => e.type === t);

let A: TestOwner;
let B: TestOwner;
let modelo: any;
let cliente: { id: string; name: string };
let integrado: { caseId: string; versionId: string; generatedId: string };
let avulso = "";

const admin = () => ({ id: A.id, email: A.email, name: "Admin", role: "ADMIN", permissions: [], workspaceOwnerId: null });
/** GESTOR com ajustes finos: sem ver contratos (só clientes) ou vendo sem poder gerar. */
const gestor = (over: Record<string, boolean>) => ({
  id: A.id, email: A.email, name: "Gestor", role: "GESTOR", workspaceOwnerId: null,
  permissions: Object.entries(over).map(([permission, enabled]) => ({ permission, enabled })),
});
const soClientes = () => gestor({ "contratos.visualizar": false, "contratos.gerar_contrato": false });
const veSemGerar = () => gestor({ "contratos.visualizar": true, "contratos.gerar_contrato": false });

/** Props de todos os elementos, sem funções nem campos internos do React (o que iria ao cliente/HTML). */
const propsSerializadas = (els: any[]) =>
  JSON.stringify(els.map((e) => e.props), (k, v) => (typeof v === "function" || k.startsWith("_") || k === "children" ? undefined : v));

async function ficha(viewer: any) {
  sessao.viewer = viewer;
  leituras.dossies = 0;
  consultas.gerados = [];
  const params = Promise.resolve({ id: cliente.id });
  const layout = elementos(await asOwner(A, () => ClientDetailLayout({ params, children: null })));
  const page = elementos(await asOwner(A, () => ClientDetailPage({ params, searchParams: Promise.resolve({ tab: "contratos" }) })));
  const header = layout.find((e) => e.type === ClientHeader)!;
  const contadores = layout.find((e) => e.props?.counts)!.props.counts;
  const headerEls = elementos(ClientHeader(header.props));
  // A consulta da aba Documentos: findMany de documentos gerados DESTE cliente, com o modelo.
  const consultaDocumentos = consultas.gerados.filter((a) => a?.where?.clientId === cliente.id && a?.include?.template);
  return { page, header, headerEls, contadores, leituras: leituras.dossies, consultaDocumentos };
}

beforeAll(async () => {
  A = await createOwner();
  B = await createOwner();
  sessao.viewer = admin();
  modelo = await criarModelo(A);
  cliente = await createMrrClient(A, { name: "Cliente Sintético Integração" });
  // Dossiê com versão gerada, ligado ao cliente; nenhum acordo financeiro (Contract) para ele.
  const v = await gerarVersao(A, modelo);
  const g = await runWithoutScope(async () => {
    await prisma.contractCase.update({ where: { id: v.caseId }, data: { clientId: cliente.id } });
    const gc = await prisma.generatedContract.findFirstOrThrow({ where: { documentVersion: { id: v.versionId } }, select: { id: true } });
    await prisma.generatedContract.update({ where: { id: gc.id }, data: { clientId: cliente.id } });
    // Documento avulso antigo (sem dossiê) do mesmo cliente: regra anterior preservada.
    const legado = await prisma.generatedContract.create({
      data: { ownerId: A.id, templateId: modelo.id, clientId: cliente.id, name: "Avulso antigo sintético", generatedFileName: "avulso.docx", generatedFilePath: `test-generated/${A.id}/avulso.docx`, status: "GENERATED", filledVariables: {} },
      select: { id: true },
    });
    return { gc: gc.id, legado: legado.id };
  });
  integrado = { caseId: v.caseId, versionId: v.versionId, generatedId: g.gc };
  avulso = g.legado;
});

afterAll(async () => {
  await limparArquivos();
  await destroyOwner(A);
  await destroyOwner(B);
});

describe("percurso cliente → novo contrato → modelo, com o cliente preservado", () => {
  it("o atalho leva a /contratos/novo?cliente= (nada de ?para=)", async () => {
    const { headerEls, page } = await ficha(admin());
    expect(novoContratoHref("a b&c")).toBe("/contratos/novo?cliente=a%20b%26c");
    const todos = [...hrefs(headerEls), ...hrefs(page)];
    expect(todos.some((h) => h.includes("para="))).toBe(false);
    expect(hrefs(headerEls)).toContain(`/contratos/novo?cliente=${cliente.id}`);
    expect(hrefs(page).filter((h) => h === `/contratos/novo?cliente=${cliente.id}`)).toHaveLength(2); // aba Contratos + Documentos
  });

  it("o contrato manual repassa o cliente ao modelo e o gerador o pré-seleciona", async () => {
    sessao.viewer = admin();
    const novo = elementos(await asOwner(A, () => NovoContratoPage({ searchParams: Promise.resolve({ cliente: cliente.id }) })));
    expect(hrefs(novo)).toContain(`/contratos/${modelo.id}/gerar?cliente=${cliente.id}`);
    const gerar = elementos(await asOwner(A, () => GerarPage({ params: Promise.resolve({ id: modelo.id }), searchParams: Promise.resolve({ cliente: cliente.id }) })));
    expect(gerar.find((e) => "preselectedClientId" in (e.props ?? {}))!.props.preselectedClientId).toBe(cliente.id);
  });
});

describe("dossiês do cliente na aba Contratos e no contador", () => {
  it("lista e conta o dossiê mesmo com 0 acordos financeiros; situação real e caminho para continuar", async () => {
    const financeiros = await asOwner(A, async () => prisma.contract.count({ where: { clientId: cliente.id } }));
    expect(financeiros).toBe(0);
    const { page, contadores, leituras } = await ficha(admin());
    expect(leituras).toBe(1);
    expect(contadores.contratos).toBe(1);
    const t = texto(page);
    expect(t).toContain("Contratos (dossiês)");
    expect(t).toContain("Acordos comerciais (financeiro)");
    expect(t).not.toContain("próxima etapa");
    const linha = (await asOwner(A, () => listClientCaseRows(cliente.id))).rows[0];
    expect(hrefs(page)).toContain(`/contratos/dossies/${integrado.caseId}?etapa=${linha.situation.stage}`);
    expect(t).toContain(linha.situation.label);
    expect(t).toContain(linha.situation.next);
  });

  it("escopo do dono: outro dono não vê o dossiê do cliente", async () => {
    expect((await asOwner(B, () => listClientCaseRows(cliente.id))).total).toBe(0);
    expect((await asOwner(A, () => listClientCaseRows(cliente.id))).total).toBe(1);
  });

  it("só clientes.visualizar: não consulta nem conta dossiês, não mostra gerar; acordos e documentos como antes", async () => {
    const { page, contadores, leituras, headerEls, header } = await ficha(soClientes());
    expect(leituras).toBe(0);
    expect(contadores.contratos).toBe(0);
    expect(contadores.documentos).toBe(2); // regra anterior da aba Documentos, inalterada
    expect(texto(page)).not.toContain("Contratos (dossiês)");
    expect(texto(page)).toContain("Acordos comerciais (financeiro)");
    expect(header.props.canGenerateContract).toBe(false);
    expect([...hrefs(headerEls), ...hrefs(page)].some((h) => h.startsWith("/contratos/novo"))).toBe(false);
    // Sem ver contratos, o documento não ganha link para o dossiê.
    expect(hrefs(page).some((h) => h.startsWith("/contratos/dossies/"))).toBe(false);
  });

  it("só clientes.visualizar: a consulta real NÃO inclui documentVersion e nenhum prop leva dado de dossiê", async () => {
    const { page, consultaDocumentos } = await ficha(soClientes());
    expect(consultaDocumentos).toHaveLength(1);
    expect(consultaDocumentos[0].include.documentVersion).toBeFalsy();
    const acoes = deTipo(page, GeneratedContractActions);
    expect(acoes).toHaveLength(2); // os dois documentos legados continuam com ações, como antes
    for (const e of acoes) {
      expect(Object.keys(e.props.contract).sort()).toEqual(["id", "name", "status"]);
      expect(e.props.integrated).toBe(false);
    }
    const tudo = propsSerializadas(page) + hrefs(page).join(" ");
    expect(tudo).not.toContain(integrado.caseId);
    expect(tudo).not.toContain(integrado.versionId);
    expect(tudo).not.toContain("documentVersion");
    // Metadados legados do documento continuam visíveis.
    expect(texto(page)).toContain("Avulso antigo sintético");
  });

  it("com contratos.visualizar a consulta inclui a versão, mas o componente recebe só id/nome/status", async () => {
    const { page, consultaDocumentos } = await ficha(veSemGerar());
    expect(consultaDocumentos).toHaveLength(1);
    expect(consultaDocumentos[0].include.documentVersion).toEqual({ select: { id: true, caseId: true, versionNumber: true } });
    for (const e of deTipo(page, GeneratedContractActions)) expect(Object.keys(e.props.contract).sort()).toEqual(["id", "name", "status"]);
  });

  it("vê contratos sem gerar: lista os dossiês, sem botão de geração", async () => {
    const { page, contadores, headerEls } = await ficha(veSemGerar());
    expect(contadores.contratos).toBe(1);
    expect(texto(page)).toContain("Contratos (dossiês)");
    expect([...hrefs(headerEls), ...hrefs(page)].some((h) => h.startsWith("/contratos/novo"))).toBe(false);
  });
});

describe("ações do documento integrado (versão de dossiê) protegidas; avulso antigo preservado", () => {
  it("a aba Documentos marca a versão de dossiê como integrada e o avulso não", async () => {
    const { page } = await ficha(admin());
    const acoes = deTipo(page, GeneratedContractActions);
    const por = new Map(acoes.map((e) => [e.props.contract.id, e.props.integrated]));
    expect(por.get(integrado.generatedId)).toBe(true);
    expect(por.get(avulso)).toBe(false);
    expect(hrefs(page)).toContain(`/contratos/dossies/${integrado.caseId}?v=${integrado.versionId}`);
  });

  it("o detalhe do modelo também marca a versão de dossiê como integrada e o avulso não", async () => {
    sessao.viewer = admin();
    const els = elementos(await asOwner(A, () => TemplateDetailPage({ params: Promise.resolve({ id: modelo.id }) })));
    const por = new Map(deTipo(els, GeneratedContractActions).map((e) => [e.props.contract.id, e.props.integrated]));
    expect(por.get(integrado.generatedId)).toBe(true);
    expect(por.get(avulso)).toBe(false);
  });

  it("integrado não oferece Enviado/Assinado; avulso continua oferecendo", async () => {
    const { renderToStaticMarkup } = await import("react-dom/server");
    const opcoes = (integrated: boolean) => renderToStaticMarkup(createElement(GeneratedContractActions, { contract: { id: "x", name: "Sintético", status: "GENERATED" }, integrated }));
    expect(opcoes(true)).not.toMatch(/>Enviado<|>Assinado</);
    expect(opcoes(true)).toMatch(/>Cancelado<|>Arquivado</);
    expect(opcoes(false)).toMatch(/>Enviado</);
    expect(opcoes(false)).toMatch(/>Assinado</);
  });

  it("o servidor continua recusando Enviado/Assinado no integrado, sem gravar", async () => {
    sessao.viewer = admin();
    for (const s of ["SENT", "SIGNED"] as const) {
      const r = await asOwner(A, () => setGeneratedContractStatus(integrado.generatedId, s));
      expect(r.ok).toBe(false);
    }
    const atual = await runWithoutScope(async () => prisma.generatedContract.findUniqueOrThrow({ where: { id: integrado.generatedId }, select: { status: true } }));
    expect(atual.status).toBe("GENERATED");
  });
});
