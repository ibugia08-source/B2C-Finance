import { AsyncLocalStorage } from "async_hooks";
import { showTestRecords } from "@/lib/env/environment";
import { PrismaClient } from "@prisma/client";
import { getOwnerContext, resolveOwnerId } from "@/lib/auth/owner-scope";

/**
 * Entidades PRIVADAS por usuário (multiusuário). Toda leitura/criação é
 * automaticamente escopada por `ownerId` pela extensão abaixo.
 * Modelos globais (compartilhados): User, Category, AISetting, AIMessage.
 * Obs.: AIConversation/AIMemory são privados (histórico e memória do Assistente
 * por usuário); AIMessage segue as conversas do dono via conversationId.
 */
const OWNED_MODELS = new Set<string>([
  "Account",
  "CreditCard",
  "AccountCard",
  "Transaction",
  "CreditCardInvoice",
  "Installment",
  "Receivable",
  "Income",
  "CashBox",
  "CashBoxMovement",
  "Person",
  "PersonPayment",
  "ImportBatch",
  "ImportedRecord",
  // F3.3 — provisão tributária, REMOVIDA em 10/09/2026 (tabela preservada).
  "TaxProvision",
  "BillingAdjustment",
  "FiscalDocument",
  "RenegotiationAgreement",
  "CategorizationRule",
  "AIConversation",
  "AIMemory",
  // ===== ERP de agência =====
  "Client",
  "ClientContact",
  "Service",
  "Contract",
  "ContractService",
  "Billing",
  "Payment",
  "CollectionHistory",
  "Employee",
  // Reestruturação 2026-12 (M2) — histórico de reajuste do colaborador.
  "EmployeeSalaryHistory",
  "Niche",
  "Payroll",
  "PayrollItem",
  "Commission",
  "Asset",
  "Liability",
  "Loan",
  "ImportTemplate",
  "ExportReport",
  "FinancialAlert",
  "SavedView",
  "AnnualTarget",
  // Contratos documentais + dossiê do cliente
  "ContractTemplate",
  "GeneratedContract",
  "ClientDocument",
  "ClientNote",
  // Perdas de clientes, Ofertas (Planos), Upsell e Receita Extra
  "ClientLoss",
  "ClientStatusHistory",
  "Offer",
  "OfferService",
  "Upsell",
  "UpsellService",
  "ExtraRevenue",
  // Rotina diária (estado do dia: remoções + checklist)
  "RoutineItemState",
  // Inadimplência manual por competência (histórico mês a mês)
  "ClientMonthDelinquency",
  // Histórico de renovações de contrato
  "ClientRenewal",
  // ===== F1.1: relação cliente ↔ agência e o que pertence a ela =====
  // Sem entrar aqui, a leitura NÃO seria escopada por dono e um usuário
  // veria a carteira do outro. LegalEntity/Agency ficam DE FORA de
  // propósito: são do workspace, não de um dono.
  "ClientAgencyRelationship",
  "AvaliacaoMensal",
  "OnboardingTask",
  // F1.2 — a linha do tempo do valor combinado.
  "CommercialTerm",
  // F1.3 — vigência de gestores.
  "ClientManagerAssignment",
  // F1.4 — aplicação de pagamento e crédito do cliente.
  "PaymentApplication",
  "CustomerCredit",
  "CustomerCreditMovement",
  // F1.9 — trilha de auditoria.
  "AuditLog",
  // F3.4 — rateio e suas regras, REMOVIDOS em 10/09/2026 (tabelas preservadas).
  "Allocation",
  "AllocationRule",
  // F3.5 — conciliação bancária, REMOVIDA em 10/09/2026. As tabelas seguem
  // no banco com os dados antigos (nada é dropado); continuam escopadas por
  // dono para que qualquer leitura futura (exportação, perícia) não atravesse
  // a fronteira de ninguém.
  "BankStatement",
  "BankStatementEntry",
  "ReconciliationMatch",
  // F4.1 — comercial.
  "Lead",
  "Interaction",
  "Opportunity",
  "PipelineEvent",
  "AtividadeDiaria",
  "GastoAdsDiario",
  "CommercialGoal",
  // F5.2 — links de pagamento do gateway.
  "GatewayCharge",
  // F5.7 — agendamento de relatórios.
  "ScheduledReport",
  // F1.19 — central de notificações.
  "Notification",
  // API oficial (28/09/2026) — contas de serviço. A busca pelo token é a
  // ÚNICA leitura sem escopo (por prefixo, em lib/api/auth.ts).
  "ServiceAccount",
  // Atividades e Idempotency-Key da API (28/09/2026). A gravação e a busca
  // da chave rodam sem escopo (com ownerId explícito); a tela lê escopada.
  "ApiActivity",
  "ApiIdempotencyKey",
  // Número de WhatsApp → usuário (28/09/2026).
  "MessagingIdentity",
  "PendingAction",
  // Dossiê contratual (Etapa 1 do módulo de contratos, 15/10/2026). Os filhos
  // também têm FK composta (caseId, ownerId) → o banco recusa dono cruzado.
  "ContractCase",
  "ContractPartySnapshot",
  "ContractCommercialTerms",
  "ContractPaymentScheduleItem",
  "ContractSource",
  "ContractFieldEvidence",
  "ContractDocumentVersion",
  // Automação de contratos (Etapa 2): fila, claims, operações, inbox/outbox.
  // As rotas rodam sob o dono da CONTA DE SERVIÇO; consulta crua filtra ownerId.
  "ContractAutomationTask",
  "ContractAutomationClaim",
  "ContractProviderOperation",
  "ContractIntegrationInbox",
  "ContractIntegrationOutbox",
  // Google Forms e Drive (Etapa 3)
  "ContractIntegrationConnection",
  "ContractIntegrationSecret",
  "ContractOAuthState",
  "ContractFormConnection",
  "ContractFormMapping",
  "ContractFormSyncWindow",
  "ContractFormSubmission",
  "ContractDriveRoot",
  "ClientDriveFolder",
  "ContractArtifact",
  "ContractLegacyImport",
  "ContractLegacyFile",
  // Modelos versionados e renderização (Etapa 4)
  "ContractTemplateVersion",
  "ContractRenderJob",
  // Revisão determinística e agentes (Etapa 5)
  "ContractReviewRun",
  "ContractReviewFinding",
  "ContractChangeSet",
  "ContractLegalResearch",
  "ContractLegalEvidence",
  // Chat, versões e aprovação (Etapa 6)
  "ContractConversation",
  "ContractMessage",
  "ContractApproval",
  // Clicksign e correções da Etapa 6 (Etapa 7)
  "ContractCoverageReview",
  "ContractSignatureSettings",
  "ContractSendAuthorization",
  "ContractSignatureEnvelope",
  "ContractSignatureSigner",
  "ContractSignatureNotice",
  // Correção autorizada do cadastro de signatário ainda não criado (22/10/2026)
  "ContractSignerCorrection",
  "ContractFinancialReconciliation",
  "ContractLegacyLink",
  // Rascunho da preparação "Dados e modelo" (04/11/2026).
  "ContractPreparationDraft",
]);

// ---------------------------------------------------------------------------
// Etapa 9A — REGISTROS DE TESTE (isTest) fora das consultas de produção.
//
// Leituras escopadas (findMany/findFirst/count/aggregate/groupBy) de Billing e
// Contract ganham `isTest: false`; Payment/PaymentApplication filtram pela
// cobrança; Income filtra pela cobrança E pelo acordo (quando houver). Assim
// dashboard, caixa, contas a receber, relatórios/exportações, renovações e API
// nunca contam dado sintético. Exceções:
//  · homologação/local com B2C_SHOW_TEST_RECORDS=1 (dados de teste visíveis,
//    identificados na tela);
//  · `withTestRecords(fn)` — telas/serviços do dossiê que PRECISAM ver os
//    registros de teste do próprio dossiê (conciliação, obrigações);
//  · consulta que já menciona `isTest` (mesmo `isTest: undefined`) — usado nas
//    checagens de duplicidade, porque o índice único não distingue teste.
// findUnique por id, include/select aninhado e SQL cru não são filtrados.
// ---------------------------------------------------------------------------
const incluirTeste = new AsyncLocalStorage<true>();
export function withTestRecords<T>(fn: () => Promise<T>): Promise<T> {
  return incluirTeste.run(true, fn);
}
const COM_TESTE = new Set(["Billing", "Contract"]);
function semRegistrosDeTeste(model: string, where: Record<string, any>): Record<string, any> {
  if (incluirTeste.getStore() || showTestRecords()) return where;
  if (COM_TESTE.has(model)) return "isTest" in where ? where : { ...where, isTest: false };
  const extra =
    model === "Payment" || model === "PaymentApplication"
      ? [{ billing: { isTest: false } }]
      : model === "Income"
        ? [{ OR: [{ billingId: null }, { billing: { isTest: false } }] }, { OR: [{ contractId: null }, { contract: { isTest: false } }] }]
        : null;
  if (!extra) return where;
  const and = where.AND == null ? [] : Array.isArray(where.AND) ? where.AND : [where.AND];
  return { ...where, AND: [...and, ...extra] };
}

// Valor impossível → quando não há dono resolvido, nada casa (fail-closed):
// preferimos "não mostrar nada" a "vazar tudo".
const NO_OWNER = "__no_owner__";

const READ_WHERE = new Set([
  "findFirst",
  "findFirstOrThrow",
  "findMany",
  "count",
  "aggregate",
  "groupBy",
]);
const WHERE_WRITE = new Set(["updateMany", "deleteMany"]);
const CREATE_MANY = new Set(["createMany", "createManyAndReturn"]);

function injectOwnerData<T extends Record<string, any>>(data: T, uid: string): T {
  return data.ownerId == null ? { ...data, ownerId: uid } : data;
}

function makeClient() {
  // PRISMA_LOG=1 → loga cada query com duração (profiling manual/FASE 3).
  // Desligado por padrão; sem efeito em produção.
  const logQueries = process.env.PRISMA_LOG === "1";
  const base = new PrismaClient({
    log: logQueries
      ? ([{ emit: "event", level: "query" }, "error"] as any)
      : process.env.NODE_ENV === "development"
        ? ["error", "warn"]
        : ["error"],
  });
  if (logQueries) {
    let count = 0;
    (base as any).$on("query", (e: { duration: number; query: string }) => {
      count += 1;
      console.log(
        `[prisma #${String(count).padStart(3)}] ${String(e.duration).padStart(5)}ms  ${e.query.slice(0, 110)}`
      );
    });
  }

  return base.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        // Modelos globais: passam direto (nunca resolve dono → sem recursão).
        if (!model || !OWNED_MODELS.has(model)) {
          return query(args as any);
        }

        // Bypass explícito (scripts de manutenção / seed).
        const ctx = getOwnerContext();
        if (ctx?.bypass) return query(args as any);

        const ownerId = (await resolveOwnerId()) ?? NO_OWNER;
        const a: any = args ?? {};

        if (READ_WHERE.has(operation)) {
          a.where = semRegistrosDeTeste(model, { ...(a.where ?? {}), ownerId });
          return query(a);
        }
        if (WHERE_WRITE.has(operation)) {
          a.where = { ...(a.where ?? {}), ownerId };
          return query(a);
        }

        if (operation === "create") {
          a.data = injectOwnerData(a.data ?? {}, ownerId);
          return query(a);
        }

        if (CREATE_MANY.has(operation)) {
          const rows = Array.isArray(a.data) ? a.data : [a.data];
          a.data = rows.map((d: any) => injectOwnerData(d ?? {}, ownerId));
          return query(a);
        }

        // UPSERT cria pelo ramo `create`, e ele também precisa do dono.
        //
        // Achado pelo teste da F3.3, e não era um detalhe de teste: sem isto,
        // o registro nasce SEM DONO — invisível para quem o criou (a leitura
        // filtra por ownerId) e invisível para todo mundo. O sintoma é o pior
        // possível: gravar dá certo, e o dado some.
        if (operation === "upsert") {
          a.create = injectOwnerData(a.create ?? {}, ownerId);
          return query(a);
        }

        // findUnique/update/delete/upsert usam `where` único (não aceita
        // ownerId). Como os IDs só chegam de listas já escopadas, o risco de
        // acessar registro de outro dono é residual; ainda assim, filtramos
        // as LEITURAS por dono para defesa em profundidade.
        if (operation === "findUnique" || operation === "findUniqueOrThrow") {
          const res: any = await query(a);
          if (res && res.ownerId != null && res.ownerId !== ownerId) {
            if (operation === "findUniqueOrThrow") {
              throw new Error("Registro não encontrado.");
            }
            return null;
          }
          return res;
        }

        return query(a);
      },
    },
  });
}

type ExtendedPrisma = ReturnType<typeof makeClient>;

const globalForPrisma = globalThis as unknown as { prisma?: ExtendedPrisma };

export const prisma: ExtendedPrisma = globalForPrisma.prisma ?? makeClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;
