"use client";
import { useState, useTransition } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  reanalyzeTemplateVersionAction,
  archiveTemplateVersionAction,
  draftFromPublishedVersionAction,
  publishTemplateVersionAction,
  updateTemplateVersionDraftAction,
  uploadTemplateVersionAction,
} from "@/lib/actions/contract-integrations";
import type { ClauseBlock, ClauseCondition } from "@/lib/docx/blocks";
import type { TemplateVariable } from "@/lib/docx/template";
import { isDerivedVariable, isFixedVariable, pendingFixedConfig } from "@/lib/contracts/fields";
import { aceitaGravacaoNova } from "./variaveis-do-editor";

export type VersionView = {
  id: string;
  version: number;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  originalFileName: string;
  fileHash: string;
  origin: string;
  createdAt: string;
  /** Conferido no servidor ao salvar/publicar: rascunho alterado depois do carregamento → recusa. */
  updatedAt: string;
  publishedAt: string | null;
  variables: TemplateVariable[];
  blocks: ClauseBlock[];
  acknowledgedStatics: string[];
  analysis: any;
};

const ESTADO = { DRAFT: "Rascunho", PUBLISHED: "Publicada", ARCHIVED: "Arquivada" } as const;
const TIPOS: [TemplateVariable["type"], string][] = [
  ["text", "Texto"], ["long_text", "Texto longo"], ["date", "Data"], ["money", "Moeda (R$)"], ["number", "Número"], ["percent", "Percentual"],
  ["document", "Documento (CPF/CNPJ)"], ["email", "E-mail"], ["phone", "Telefone"], ["postal_code", "CEP"], ["choice", "Escolha (lista)"],
];
const REGRAS: Record<string, string> = {
  RENEWAL_AUTOMATIC: "Ficha: renovação automática",
  RENEWAL_EXPRESS: "Ficha: renovação expressa",
  NO_RENEWAL: "Ficha: sem renovação",
  RENEWAL_NOTICE: "Ficha: com aviso prévio informado",
  UPFRONT_PAYMENT: "Ficha: pagamento antecipado",
  INSTALLMENTS: "Ficha: mais de uma parcela",
  MODALITY_MRR: "Ficha: modalidade MRR",
  MODALITY_TCV: "Ficha: modalidade TCV",
};
const fmtDoc = (d: string) => (d.length === 14 ? d.replace(/^(\d{2})(\d{3})(\d{3})(\d{4})(\d{2})$/, "$1.$2.$3/$4-$5") : d.replace(/^(\d{3})(\d{3})(\d{3})(\d{2})$/, "$1.$2.$3-$4"));

function condValue(c: ClauseCondition): string {
  return c.type === "ALWAYS" ? "ALWAYS" : c.type === "TERMS" ? `TERMS:${c.rule}` : `MANUAL:${c.defaultIncluded ? "1" : "0"}`;
}
function parseCond(v: string): ClauseCondition {
  if (v === "ALWAYS") return { type: "ALWAYS" };
  if (v.startsWith("TERMS:")) return { type: "TERMS", rule: v.slice(6) as any };
  return { type: "MANUAL", defaultIncluded: v.endsWith(":1") };
}

export function TemplateVersions({ templateId, versions, canEdit }: { templateId: string; versions: VersionView[]; canEdit: boolean }) {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  return (
    <Card className="mb-6">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">Versões do modelo</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-xs text-muted-foreground">
          O DOCX de cada versão fica guardado como foi enviado e nunca é alterado. Novos contratos usam a versão PUBLICADA; cada documento registra a versão que usou.
          Cláusulas condicionais são marcadas no próprio Word com {"{{#bloco:id}} … {{/bloco:id}}"}; numeração com {"{{n:id}}"} ou {"{{n:id:extenso}}"}; remissões com {"{{ref:id}}"}.
        </p>
        {canEdit && (
          <form
            className="flex flex-wrap items-center gap-2"
            action={(fd) =>
              start(async () => {
                setMsg(null);
                fd.set("templateId", templateId);
                const r = await uploadTemplateVersionAction(fd);
                setMsg(r.ok ? { ok: true, text: `Rascunho v${(r as any).version} criado.` } : { ok: false, text: String((r as any).error) });
              })
            }
          >
            <Input type="file" name="file" accept=".docx" required className="max-w-xs" />
            <Input name="notes" placeholder="O que mudou (opcional)" className="max-w-xs" />
            <Button size="sm" type="submit" disabled={pending}>Enviar nova versão (rascunho)</Button>
          </form>
        )}
        {canEdit && versions.some((v) => v.status === "PUBLISHED") && !versions.some((v) => v.status === "DRAFT") && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() =>
                start(async () => {
                  setMsg(null);
                  const r = await draftFromPublishedVersionAction(templateId, "");
                  setMsg(r.ok ? { ok: true, text: `Rascunho v${(r as any).version} criado com o mesmo arquivo da publicada — ajuste e publique.` } : { ok: false, text: String((r as any).error) });
                })
              }
            >
              Novo rascunho a partir da publicada (mesmo arquivo)
            </Button>
            <span className="text-xs text-muted-foreground">Para ajustar tipos, cláusulas ou textos fixos (ex.: foro) sem enviar o DOCX de novo.</span>
          </div>
        )}
        {msg && <p role="status" className={`text-sm ${msg.ok ? "text-success-ink" : "text-destructive"}`}>{msg.text}</p>}
        {versions.map((v) => <Versao key={v.id} v={v} canEdit={canEdit} />)}
      </CardContent>
    </Card>
  );
}

function Versao({ v, canEdit }: { v: VersionView; canEdit: boolean }) {
  const [blocks, setBlocks] = useState<ClauseBlock[]>(v.blocks);
  const [vars, setVars] = useState<TemplateVariable[]>(v.variables);
  const [ack, setAck] = useState<string[]>(v.acknowledgedStatics);
  // Gravação de onde vem o estado local; salvar/publicar enviam sempre o token DELA. Gravação mais nova
  // (ex.: "Salvar mapeamento" ao lado) troca cláusulas, variáveis, marcações e token juntos.
  const [base, setBase] = useState({ updatedAt: v.updatedAt, conteudo: { blocks: v.blocks, vars: v.variables, ack: v.acknowledgedStatics } });
  if (aceitaGravacaoNova(base, { blocks, vars, ack }, v.updatedAt)) {
    setBase({ updatedAt: v.updatedAt, conteudo: { blocks: v.blocks, vars: v.variables, ack: v.acknowledgedStatics } });
    setBlocks(v.blocks);
    setVars(v.variables);
    setAck(v.acknowledgedStatics);
  }
  const salvar = async () => {
    const r = await updateTemplateVersionDraftAction(v.id, { blocks, variables: vars, acknowledgedStatics: ack }, base.updatedAt);
    if (r.ok && typeof r.updatedAt === "string") setBase({ updatedAt: r.updatedAt, conteudo: { blocks, vars, ack } });
    return r;
  };
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [pending, start] = useTransition();
  const draft = v.status === "DRAFT" && canEdit;
  const s = v.analysis?.structure;
  const run = (fn: () => Promise<any>, okText: string) =>
    start(async () => {
      setMsg(null);
      setProblems([]);
      const r = await fn();
      if (r.ok) setMsg({ ok: true, text: okText });
      else {
        setMsg({ ok: false, text: r.error });
        setProblems(r.problems ?? []);
      }
    });
  return (
    <div className="rounded-md border p-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <p className="font-medium">v{v.version} · {v.originalFileName}</p>
          <p className="text-xs text-muted-foreground break-all">
            sha256 {v.fileHash.slice(0, 16)}… · criada {new Date(v.createdAt).toLocaleString("pt-BR")}
            {v.publishedAt ? ` · publicada ${new Date(v.publishedAt).toLocaleString("pt-BR")}` : ""}
            {v.origin === "LEGACY_BACKFILL" ? " · versão do modelo anterior à biblioteca versionada" : ""}
          </p>
        </div>
        <Badge variant={v.status === "PUBLISHED" ? "secondary" : "outline"}>{ESTADO[v.status]}</Badge>
      </div>
      {s && (
        <p className="text-xs text-muted-foreground">
          Estrutura preservada: {s.headers} cabeçalho(s), {s.footers} rodapé(s), marca d&apos;água {s.watermark === "none" ? "—" : s.watermark === "text" ? "de texto" : "de imagem"},{" "}
          {s.images} imagem(ns), {s.tables} tabela(s), {s.numberedParagraphs} item(ns) de lista, {s.pageBreaks} quebra(s) de página
          {s.margins ? `, margens ${s.margins.top}/${s.margins.right}/${s.margins.bottom}/${s.margins.left} cm` : ""}; fontes: {(s.fonts ?? []).join(", ") || "—"}.
        </p>
      )}
      {!s && draft && (
        <Button
          size="sm"
          variant="outline"
          disabled={pending}
          onClick={() =>
            run(async () => {
              const r = await reanalyzeTemplateVersionAction(v.id, base.updatedAt);
              // A análise não muda cláusulas, variáveis nem marcações: só o token avança.
              if (r.ok && typeof r.updatedAt === "string") setBase((b) => ({ ...b, updatedAt: r.updatedAt as string }));
              return r;
            }, "Análise atualizada.")
          }
        >
          Analisar estrutura do arquivo
        </Button>
      )}
      {(v.analysis?.blockers ?? []).map((b: any, i: number) => <p key={i} className="text-sm text-destructive">Bloqueio: {b.detail}</p>)}
      {v.variables.filter((x) => isFixedVariable(x)).map((x) => (
        <p key={x.rawName} className="text-sm">Texto fixo do modelo — {x.label}: <strong>{x.fixedValue}</strong></p>
      ))}
      {v.status !== "ARCHIVED" && v.variables.filter((x) => pendingFixedConfig(x)).map((x) => (
        <p key={x.rawName} className="text-sm text-warning-ink">
          Configuração pendente: {x.originalToken} é definido pelo MODELO (fixo para todos os contratos), mas esta versão não tem o texto fixo. {v.status === "DRAFT" ? "Preencha em “Tipos e textos fixos das variáveis” e publique." : "Crie um rascunho a partir da publicada, preencha o texto fixo e publique."}
        </p>
      ))}
      {(v.analysis?.warnings ?? []).map((w: string, i: number) => <p key={i} className="text-xs text-warning-ink">{w}</p>)}

      {blocks.length > 0 && (
        <div className="overflow-x-auto">
          <p className="text-sm font-medium mb-1">Cláusulas condicionais</p>
          <table className="w-full text-sm">
            <thead><tr className="text-left text-xs text-muted-foreground"><th className="py-1 pr-2">ID</th><th className="py-1 pr-2">Nome</th><th className="py-1 pr-2">Quando entra</th><th className="py-1">Confirmada</th></tr></thead>
            <tbody>
              {blocks.map((b, i) => (
                <tr key={b.id} className="border-t">
                  <td className="py-1 pr-2"><code className="text-xs">{b.id}</code>{b.parent ? <span className="block text-[11px] text-muted-foreground">dentro de {b.parent}</span> : null}</td>
                  <td className="py-1 pr-2"><Input disabled={!draft} value={b.label} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)))} /></td>
                  <td className="py-1 pr-2">
                    <select disabled={!draft} className="h-9 w-full min-w-52 rounded-md border border-input bg-background px-2 text-sm" value={condValue(b.condition)} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? { ...x, condition: parseCond(e.target.value), confirmed: false } : x)))}>
                      <option value="ALWAYS">Sempre</option>
                      {Object.entries(REGRAS).map(([k, l]) => <option key={k} value={`TERMS:${k}`}>{l}</option>)}
                      <option value="MANUAL:0">Manual (por contrato) — começa fora</option>
                      <option value="MANUAL:1">Manual (por contrato) — começa dentro</option>
                    </select>
                  </td>
                  <td className="py-1"><input type="checkbox" disabled={!draft} checked={b.confirmed} onChange={(e) => setBlocks(blocks.map((x, j) => (j === i ? { ...x, confirmed: e.target.checked } : x)))} aria-label={`Confirmar ${b.id}`} /></td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="text-[11px] text-muted-foreground mt-1">Renovação e aviso prévio só podem depender da ficha comercial. Escolhas manuais valem só para o contrato em que foram feitas.</p>
        </div>
      )}

      {(v.analysis?.staticDocuments ?? []).length > 0 && (
        <div className="space-y-1" data-testid="documentos-fixos-versao">
          <p className="text-sm font-medium">CPF/CNPJ escritos no texto do modelo</p>
          <p className="text-xs text-muted-foreground">
            Ficam exatamente como estão no DOCX — só o que está entre {"{{ }}"} é substituído. Não precisa confirmar para publicar.
            Sem marcar, a revisão de cada contrato mostra o número como “documento desconhecido” (aviso que pede justificativa). Se ele for de um cliente cadastrado, a revisão avisa sempre — marcado ou não.
          </p>
          {(v.analysis.staticDocuments as string[]).map((d) => (
            <label key={d} className="flex items-center gap-2 text-sm">
              <input type="checkbox" disabled={!draft} checked={ack.includes(d)} onChange={(e) => setAck(e.target.checked ? [...ack, d] : ack.filter((x) => x !== d))} />
              {fmtDoc(d)} — opcional: é dado da B2C (deixa de aparecer como “documento desconhecido” e a revisão avisa se ele sumir; não silencia aviso de outro cliente)
            </label>
          ))}
        </div>
      )}

      {draft && vars.length > 0 && (
        <details>
          <summary className="cursor-pointer text-sm font-medium">Tipos e textos fixos das variáveis ({vars.length})</summary>
          <div className="mt-2 space-y-1">
            {vars.map((x, i) => (
              <div key={x.rawName} className="flex flex-wrap items-center gap-2 text-sm">
                <code className="text-xs min-w-40">{x.originalToken}</code>
                <select className="h-8 rounded-md border border-input bg-background px-2 text-sm" value={x.type} onChange={(e) => setVars(vars.map((y, j) => (j === i ? { ...y, type: e.target.value as any } : y)))}>
                  {TIPOS.map(([t, l]) => <option key={t} value={t}>{l}</option>)}
                </select>
                {x.type === "document" && (
                  <select className="h-8 rounded-md border border-input bg-background px-2 text-sm" value={x.documentKind ?? "any"} onChange={(e) => setVars(vars.map((y, j) => (j === i ? { ...y, documentKind: e.target.value as any } : y)))}>
                    <option value="any">CPF ou CNPJ</option><option value="cpf">CPF</option><option value="cnpj">CNPJ</option>
                  </select>
                )}
                {x.type === "choice" && (
                  <Input className="h-8 max-w-sm" placeholder="Opções separadas por ;" defaultValue={(x.options ?? []).join("; ")} onBlur={(e) => setVars(vars.map((y, j) => (j === i ? { ...y, options: e.target.value.split(";").map((o) => o.trim()).filter(Boolean) } : y)))} />
                )}
                {!isDerivedVariable(x) && (
                  <Input
                    className="h-8 max-w-sm"
                    aria-label={`Texto fixo do modelo para ${x.label}`}
                    placeholder={pendingFixedConfig(x) ? "Texto fixo do modelo (obrigatório para o foro)" : "Texto fixo do modelo (opcional)"}
                    value={x.fixedValue ?? ""}
                    onChange={(e) => setVars(vars.map((y, j) => (j === i ? { ...y, fixedValue: e.target.value } : y)))}
                  />
                )}
              </div>
            ))}
          </div>
        </details>
      )}

      {canEdit && (
        <div className="flex flex-wrap gap-2">
          {draft && (
            <>
              <Button size="sm" variant="outline" disabled={pending} onClick={() => run(salvar, "Rascunho salvo.")}>Salvar rascunho</Button>
              <Button
                size="sm"
                disabled={pending}
                onClick={() =>
                  run(async () => {
                    // Publica o que está NA TELA: salva antes as edições do rascunho (caixas, textos fixos, cláusulas).
                    const salvo = await salvar();
                    if (!salvo.ok) return salvo;
                    return publishTemplateVersionAction(v.id, typeof salvo.updatedAt === "string" ? salvo.updatedAt : undefined);
                  }, "Publicada — novos contratos usam esta versão.")
                }
              >
                Salvar e publicar
              </Button>
            </>
          )}
          {v.status !== "ARCHIVED" && (
            <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => archiveTemplateVersionAction(v.id), "Arquivada.")}>Arquivar</Button>
          )}
        </div>
      )}
      {msg && <p role="status" className={`text-sm ${msg.ok ? "text-success-ink" : "text-destructive"}`}>{msg.text}</p>}
      {problems.length > 0 && <ul className="list-disc pl-5 text-sm text-destructive">{problems.map((p, i) => <li key={i}>{p}</li>)}</ul>}
    </div>
  );
}
