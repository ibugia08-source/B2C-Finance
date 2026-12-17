import type { InviteSituation } from "@/lib/clicksign/invite-core";
import type { TemplateVariable } from "@/lib/docx/template";
import { effectiveField, fieldFamily, isDerivedVariable, partyFieldValue, FIELD_CATALOG } from "./fields";
import { validateParties, type ContractParties } from "./parties";
import type { PrivateFilesStatus } from "@/lib/clicksign/archive-state";
import type { ReviewPolicy } from "@/lib/contract-review/policy";

/**
 * JORNADA DE CONTRATOS (25/10/2026) — regras PURAS da apresentação:
 * resposta → modelo → revisão (PDF + chat) → assinatura → arquivos no Finance.
 * Nada aqui grava, aprova ou envia: só traduz os estados já existentes
 * (documento, assinatura, envelope, arquivos privados) em etapa, situação e
 * próxima ação, e os links antigos (`aba=`) nas três etapas.
 */

export type JourneyStage = "dados" | "revisao" | "assinatura";
export const JOURNEY_STAGES: { key: JourneyStage; label: string }[] = [
  { key: "dados", label: "Dados e modelo" },
  { key: "revisao", label: "Prévia e ajustes" },
  { key: "assinatura", label: "Envio e assinatura" },
];

/**
 * Links antigos do dossiê (`?aba=`) continuam funcionando: cada aba cai na
 * etapa nova onde o conteúdo está. `secao` abre a parte secundária certa.
 */
export function stageFromLegacy(q: { etapa?: string; aba?: string }): { stage: JourneyStage; section: string | null } {
  if (q.etapa === "dados" || q.etapa === "revisao" || q.etapa === "assinatura") return { stage: q.etapa, section: null };
  switch (q.aba) {
    case "resumo":
      return { stage: "dados", section: null };
    case "fontes":
      return { stage: "dados", section: "fontes" };
    case "documento":
    case "revisao":
    case "chat":
      return { stage: "revisao", section: q.aba === "revisao" ? "verificacoes" : null };
    case "aprovacao":
      return { stage: "revisao", section: "aprovacao" };
    case "versoes":
      return { stage: "revisao", section: "versoes" };
    case "assinatura":
      return { stage: "assinatura", section: null };
    case "arquivos":
      return { stage: "assinatura", section: "arquivos" };
    case "financeiro":
      return { stage: "dados", section: "financeiro" };
    default:
      return { stage: "dados", section: null };
  }
}

export type CaseSnapshot = {
  archived?: boolean;
  documentState: string;
  signatureState: string;
  /** Versão atual (não substituída), se houver. */
  current: { versionNumber: number; status: string; hasPdf: boolean; policy?: ReviewPolicy } | null;
  /** Envelope mais recente do dossiê. */
  envelope: { state: string; invite?: InviteSituation } | null;
  files: PrivateFilesStatus["state"] | null;
  activeApproval: boolean;
};

export type CaseSituation = { stage: JourneyStage; label: string; next: string; tone: "neutral" | "attention" | "progress" | "done" };

/**
 * Situação REAL e próxima ação de um contrato. "Concluído" só com a assinatura
 * concluída E os arquivos privados completos; assinatura manual (sem evidência
 * do provedor) é pendência de conciliação, nunca concluída.
 */
export function caseSituation(s: CaseSnapshot): CaseSituation {
  if (s.archived) return { stage: "dados", label: "Arquivado", next: "Consultar o histórico", tone: "neutral" };
  if (s.documentState === "CANCELED") return { stage: "dados", label: "Cancelado", next: "Nenhuma ação", tone: "neutral" };
  const env = s.envelope?.state ?? null;
  if (env === "COMPLETED" || s.current?.status === "SIGNED") {
    if (s.files === "COMPLETE") return { stage: "assinatura", label: "Concluído — arquivos no Finance", next: "Consultar arquivos assinados", tone: "done" };
    if (s.files === "COLLECTING") return { stage: "assinatura", label: "Assinado — preparando arquivos", next: "Aguardar a coleta dos arquivos", tone: "progress" };
    return { stage: "assinatura", label: "Assinado — arquivos com pendência", next: "Resolver a pendência dos arquivos", tone: "attention" };
  }
  if (s.signatureState === "NEEDS_RECONCILIATION") return { stage: "assinatura", label: "Assinatura sem evidência do provedor", next: "Conciliar a assinatura", tone: "attention" };
  if (env === "CANCELED") return { stage: "assinatura", label: "Envio cancelado", next: "Consultar o histórico do envio", tone: "neutral" };
  if (env === "SENT" || env === "PARTIALLY_SIGNED") {
    const invite = s.envelope?.invite;
    if (invite === "PENDING" || invite === "MARKER_ONLY") return { stage: "assinatura", label: "Convite inicial pendente", next: "Conferir e solicitar o convite", tone: "attention" };
    if (invite === "UNCERTAIN") return { stage: "assinatura", label: "Envio do convite não confirmado", next: "Conferir o envio sem reenviar", tone: "attention" };
    if (invite === "PARTIAL") return { stage: "assinatura", label: "Convite aceito em parte", next: "Conferir os destinatários pendentes", tone: "attention" };
    if (invite === "FAILED") return { stage: "assinatura", label: "Convite com pendência", next: "Resolver a pendência do convite", tone: "attention" };
    if (invite === "QUEUED" || invite === "NOT_ACTIVATED") return { stage: "assinatura", label: "Preparando convite", next: "Acompanhar o envio", tone: "progress" };
  }
  if (env === "SENT" || env === "PARTIALLY_SIGNED") return { stage: "assinatura", label: env === "SENT" ? "Aguardando assinaturas" : "Assinado em parte", next: "Acompanhar as assinaturas", tone: "progress" };
  if (env === "PREPARING") return { stage: "assinatura", label: "Preparando envio", next: "Acompanhar o envio", tone: "progress" };
  if (env === "NEEDS_ATTENTION") return { stage: "assinatura", label: "Envio com pendência", next: "Resolver a pendência do envio", tone: "attention" };
  if (env === "REFUSED" || env === "EXPIRED") return { stage: "assinatura", label: env === "REFUSED" ? "Assinatura recusada" : "Prazo de assinatura vencido", next: "Decidir novo envio", tone: "attention" };
  if (!s.current) return { stage: "dados", label: "Dados recebidos", next: "Escolher o modelo e preencher", tone: "attention" };
  if (s.activeApproval || s.current.status === "APPROVED" || s.documentState === "APPROVED") return { stage: "assinatura", label: "Aprovado", next: s.current.policy === "MODELO_APROVADO" ? "Enviar para assinatura" : "Autorizar o envio para assinatura", tone: "attention" };
  if (!s.current.hasPdf) return { stage: "revisao", label: s.current.policy === "MODELO_APROVADO" ? "Preparando PDF" : "Gerando o PDF", next: "Aguardar o PDF da versão", tone: "progress" };
  // Modelo aprovado: nada de revisores — com o PDF pronto, é conferir e aprovar (estado antigo de revisor não pesa).
  if (s.current.policy === "MODELO_APROVADO") return { stage: "revisao", label: "Pronto para conferir", next: "Conferir e aprovar", tone: "attention" };
  if (s.documentState === "CHANGES_REQUIRED") return { stage: "revisao", label: "Revisão com impedimentos", next: "Ajustar o documento", tone: "attention" };
  if (s.documentState === "READY_FOR_APPROVAL") return { stage: "revisao", label: "Pronto para revisão humana", next: "Conferir e aprovar", tone: "attention" };
  return { stage: "revisao", label: "Em revisão", next: "Revisar o documento", tone: "progress" };
}

export type TemplateGap = { group: "cadastro" | "comercial" | "livre" | "validacao"; label: string };

/**
 * Lacunas REAIS do modelo publicado para os dados que o dossiê já tem: só o
 * que falta aparece (o resto está preenchido e pode ser consultado). Dados
 * cadastrais vêm da resposta/cadastro; os comerciais vêm SÓ da ficha
 * confirmada pela equipe (`hasConfirmedTerms`), nunca do formulário.
 */
export function templateGaps(variables: TemplateVariable[], parties: ContractParties | null, opts: { hasConfirmedTerms: boolean; freeValues?: Record<string, string> }): TemplateGap[] {
  const out: TemplateGap[] = [];
  const labelOf = (f: string) => FIELD_CATALOG.find((c) => c.value === f)?.label ?? f;
  let comercialPendente = false;
  for (const v of variables) {
    if (isDerivedVariable(v)) {
      const field = effectiveField(v)!;
      const fam = fieldFamily(field);
      if (fam === "commercial") {
        if (!opts.hasConfirmedTerms) comercialPendente = true;
        continue;
      }
      const valor = parties ? partyFieldValue(field, parties) : null;
      if (v.required && !String(valor ?? "").trim()) out.push({ group: "cadastro", label: labelOf(field) });
    } else if (v.required && !String(opts.freeValues?.[v.rawName] ?? "").trim()) {
      out.push({ group: "livre", label: v.label || v.rawName });
    }
  }
  if (comercialPendente) out.push({ group: "comercial", label: "Condições comerciais (serviços, valores, MRR/TCV, vigência, vencimentos e parcelas) a confirmar pela equipe" });
  if (parties) for (const i of validateParties(parties)) if (i.severity === "BLOCKER") out.push({ group: "validacao", label: i.message });
  // Sem duplicatas (o mesmo campo pode estar em várias variáveis).
  return out.filter((g, i) => out.findIndex((x) => x.group === g.group && x.label === g.label) === i);
}
