import type { TemplateVariable } from "@/lib/docx/template";
import type { ClauseBlock } from "@/lib/docx/blocks";
import type { TemplateAnalysis } from "./template-versions";
import { effectiveField, FIELD_CATALOG, fieldFamily, isFixedVariable, pendingFixedConfig, type FieldFamily } from "./fields";

/**
 * NOVO MODELO — RESUMO DA ANÁLISE PARA A TELA (26/10/2026). Lê o mesmo resultado do motor versionado
 * (`analyzeTemplateFile`) e diz, variável a variável, de onde o valor virá e o que ainda precisa ser
 * configurado na versão antes de publicar. Nada aqui chama IA nem grava.
 *
 *  · MAPEADA: vem do cadastro/partes ou da ficha comercial (sugestão pelo nome; ajustável no rascunho);
 *  · LIVRE: preenchida por contrato, no assistente de geração;
 *  · TEXTO_FIXO_PENDENTE: é fixa por modelo (hoje, o foro) — a VERSÃO precisa definir o texto; nenhum valor
 *    é sugerido (sem cidade do cliente, sem padrão); sem isso, publicar e gerar ficam bloqueados;
 *  · OPCOES_PENDENTES: tipo "escolha" sem opções.
 * CPF/CNPJ escrito no texto do DOCX (fora de {{ }}) é texto fixo: listado como informação, não pendência.
 */

export type IntakeVariableStatus = "MAPEADA" | "LIVRE" | "TEXTO_FIXO" | "TEXTO_FIXO_PENDENTE" | "OPCOES_PENDENTES";

export type IntakeVariableRow = {
  token: string;
  rawName: string;
  label: string;
  type: TemplateVariable["type"];
  field: string | null;
  fieldLabel: string | null;
  family: FieldFamily | null;
  status: IntakeVariableStatus;
  note: string;
};

export type TemplateIntakeSummary = {
  fileHash: string;
  fileName: string;
  variables: IntakeVariableRow[];
  blocks: { id: string; label: string }[];
  warnings: string[];
  blockers: string[];
  staticDocuments: string[];
  /** Itens a resolver no rascunho antes de publicar (o rascunho pode ser salvo mesmo assim). */
  needsConfig: number;
};

const FIELD_LABEL = new Map(FIELD_CATALOG.map((f) => [f.value, f.label]));
const ORIGEM: Record<FieldFamily, string> = {
  company: "do cadastro da empresa (partes do contrato)",
  representative: "do representante (partes do contrato)",
  commercial: "da ficha comercial do contrato",
};

export function summarizeTemplateIntake(p: {
  fileHash: string;
  fileName: string;
  variables: TemplateVariable[];
  blocks: ClauseBlock[];
  analysis: TemplateAnalysis;
}): TemplateIntakeSummary {
  const variables: IntakeVariableRow[] = p.variables.map((v) => {
    const field = effectiveField(v);
    const family = fieldFamily(field);
    const base = { token: v.originalToken, rawName: v.rawName, label: v.label, type: v.type, field: family ? field : null, fieldLabel: family && field ? FIELD_LABEL.get(field) ?? field : null, family };
    if (family) return { ...base, status: "MAPEADA" as const, note: `Sugestão: vem ${ORIGEM[family]}. Ajustável no rascunho.` };
    if (isFixedVariable(v)) return { ...base, status: "TEXTO_FIXO" as const, note: "Texto fixo desta versão do modelo." };
    if (pendingFixedConfig(v)) {
      return { ...base, status: "TEXTO_FIXO_PENDENTE" as const, note: "Texto fixo do modelo: defina o texto exato na versão (rascunho) antes de publicar. Nenhum valor é sugerido." };
    }
    if (v.type === "choice" && !v.options?.length) return { ...base, status: "OPCOES_PENDENTES" as const, note: "Escolha sem opções: defina as opções no rascunho." };
    return { ...base, status: "LIVRE" as const, note: "Preenchida em cada contrato, no assistente de geração." };
  });
  const a = p.analysis;
  const blockers = (a.blockers ?? []).map((b) => b.detail);
  const needsConfig =
    variables.filter((v) => v.status === "TEXTO_FIXO_PENDENTE" || v.status === "OPCOES_PENDENTES").length +
    blockers.length +
    p.blocks.filter((b) => !b.confirmed).length;
  return {
    fileHash: p.fileHash,
    fileName: p.fileName,
    variables,
    blocks: p.blocks.map((b) => ({ id: b.id, label: b.label })),
    warnings: [...(a.warnings ?? []), ...(a.blockScan?.problems ?? [])],
    blockers,
    staticDocuments: a.staticDocuments ?? [],
    needsConfig,
  };
}
