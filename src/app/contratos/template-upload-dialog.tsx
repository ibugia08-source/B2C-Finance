"use client";
import { useEffect, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogFooter,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  inspectContractTemplateFile,
  createContractTemplate,
  extractTemplateMeta,
} from "@/lib/actions/contract-templates";
import type { IntakeVariableStatus, TemplateIntakeSummary } from "@/lib/contracts/template-intake";
import {
  COMMERCIAL_TYPE_LABEL,
  BILLING_MODEL_LABEL,
  DURATION_TYPE_LABEL,
} from "./_meta";
import { FilePlus2, Loader2, Sparkles, CheckCircle2, AlertTriangle } from "lucide-react";

/**
 * NOVO MODELO DE CONTRATO (26/10/2026). Ao escolher o .docx, o arquivo é analisado na hora pelo motor
 * versionado (sem IA): variáveis distintas, de onde cada uma vem, o que precisa de configuração, cláusulas e
 * alertas. Trocar o arquivo descarta a análise anterior (e qualquer resposta atrasada dela); salvar envia o
 * sha256 do arquivo analisado — se não conferir, nada é gravado. O modelo nasce em RASCUNHO (v1): revisar e
 * PUBLICAR acontece no detalhe do modelo; só publicado ele aparece para gerar contrato.
 * Sugestão opcional da IA preenche só campos vazios/não mexidos (nada é apagado); enquanto salva, arquivo,
 * cancelar e fechar ficam travados.
 */
export function TemplateUploadDialog({ defaultOpen = false, label = "Novo modelo de contrato" }: { defaultOpen?: boolean; label?: string }) {
  const router = useRouter();
  const [open, setOpen] = useState(defaultOpen);
  const [rodada, setRodada] = useState(0);
  // Salvando: o diálogo não fecha (o resultado tem de chegar à tela que o pediu).
  const ocupado = useRef(false);
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o && ocupado.current) return; setOpen(o); if (!o) setRodada((n) => n + 1); }}>
      <DialogTrigger asChild>
        <Button>
          <FilePlus2 className="h-4 w-4 mr-1" /> {label}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Novo modelo de contrato (.docx)</DialogTitle>
        </DialogHeader>
        <NewTemplateForm
          key={rodada}
          onBusyChange={(b) => { ocupado.current = b; }}
          onCancel={() => setOpen(false)}
          onSaved={(id) => {
            setOpen(false);
            router.push(`/contratos/${id}`);
          }}
        />
      </DialogContent>
    </Dialog>
  );
}

const SITUACAO: Record<IntakeVariableStatus, { text: string; pendente: boolean }> = {
  MAPEADA: { text: "Pronta", pendente: false },
  LIVRE: { text: "Pronta", pendente: false },
  TEXTO_FIXO: { text: "Pronta", pendente: false },
  TEXTO_FIXO_PENDENTE: { text: "Precisa de configuração", pendente: true },
  OPCOES_PENDENTES: { text: "Precisa de configuração", pendente: true },
};

const ORIGEM: Record<IntakeVariableStatus, string> = {
  MAPEADA: "",
  LIVRE: "Preenchida em cada contrato",
  TEXTO_FIXO: "Texto fixo do modelo",
  TEXTO_FIXO_PENDENTE: "Texto fixo do modelo (a definir na versão)",
  OPCOES_PENDENTES: "Escolha (faltam opções)",
};

type CampoKey = "name" | "description" | "commercialType" | "durationType" | "monthlyAmount" | "totalAmount" | "durationMonths" | "defaultDueDay" | "billingModel" | "includedServices" | "internalNotes";
const VAZIO: Record<CampoKey, string> = { name: "", description: "", commercialType: "", durationType: "", monthlyAmount: "", totalAmount: "", durationMonths: "", defaultDueDay: "", billingModel: "", includedServices: "", internalNotes: "" };
const ROTULO_VALOR: Partial<Record<CampoKey, Record<string, string>>> = { commercialType: COMMERCIAL_TYPE_LABEL, durationType: DURATION_TYPE_LABEL, billingModel: BILLING_MODEL_LABEL };
type Ficha = { campos: Record<CampoKey, string>; editados: CampoKey[]; sugeridos: Partial<Record<CampoKey, string>>; conflitos: Partial<Record<CampoKey, string>> };

/** Sugestão da IA → valores dos campos (strings, como a pessoa digitaria). */
function sugestaoParaCampos(d: { commercialType: string | null; billingModel: string | null; durationType: string | null; durationMonths: number | null; monthlyAmount: number | null; totalAmount: number | null; defaultDueDay: number | null; includedServices: string[] }): Partial<Record<CampoKey, string>> {
  const reais = (n: number | null) => (n != null ? Number(n).toFixed(2).replace(".", ",") : "");
  const out: Partial<Record<CampoKey, string>> = {
    commercialType: d.commercialType ?? "", billingModel: d.billingModel ?? "", durationType: d.durationType ?? "",
    durationMonths: d.durationMonths != null ? String(d.durationMonths) : "", monthlyAmount: reais(d.monthlyAmount), totalAmount: reais(d.totalAmount),
    defaultDueDay: d.defaultDueDay != null ? String(d.defaultDueDay) : "", includedServices: (d.includedServices ?? []).join(", "),
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v)) as Partial<Record<CampoKey, string>>;
}

/**
 * Aplica a sugestão SEM apagar nada: campo vazio ou ainda não mexido pela pessoa recebe a sugestão (e fica
 * marcado como sugerido); campo que a pessoa já digitou com outro valor é PRESERVADO e a sugestão aparece
 * ao lado, para ela decidir.
 */
export function aplicarSugestao(f: Ficha, sug: Partial<Record<CampoKey, string>>): Ficha {
  const campos = { ...f.campos };
  const sugeridos = { ...f.sugeridos };
  const conflitos = { ...f.conflitos };
  for (const [k, v] of Object.entries(sug) as [CampoKey, string][]) {
    const atual = campos[k].trim();
    if (atual === v) continue;
    if (atual && f.editados.includes(k)) conflitos[k] = v;
    else {
      campos[k] = v;
      sugeridos[k] = v;
      delete conflitos[k];
    }
  }
  return { ...f, campos, sugeridos, conflitos };
}

export function NewTemplateForm({ onSaved, onCancel, onBusyChange }: { onSaved: (templateId: string) => void; onCancel: () => void; onBusyChange?: (busy: boolean) => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [summary, setSummary] = useState<TemplateIntakeSummary | null>(null);
  const [analyzing, setAnalyzing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Estado explícito (não o pending da transição): trava arquivo/cancelar/fechar até a resposta chegar.
  const [saving, setSaving] = useState(false);
  const [aiPending, startAI] = useTransition();
  // Cada arquivo escolhido abre uma rodada; resposta de rodada antiga é descartada.
  const seq = useRef(0);
  // Geração do ARQUIVO escolhido (só muda ao trocar o arquivo): descarta sugestão de IA de um DOCX anterior.
  const arquivo = useRef(0);
  const [aiNote, setAiNote] = useState<string | null>(null);
  const [ficha, setFicha] = useState<Ficha>({ campos: VAZIO, editados: [], sugeridos: {}, conflitos: {} });
  const campos = ficha.campos;
  useEffect(() => { onBusyChange?.(saving); }, [saving, onBusyChange]);

  function editar(k: CampoKey, v: string) {
    setFicha((f) => {
      const sugeridos = { ...f.sugeridos };
      const conflitos = { ...f.conflitos };
      delete sugeridos[k];
      delete conflitos[k];
      return { campos: { ...f.campos, [k]: v }, editados: f.editados.includes(k) ? f.editados : [...f.editados, k], sugeridos, conflitos };
    });
  }

  async function analisar(f: File) {
    const minha = ++seq.current;
    setAnalyzing(true);
    setError(null);
    const fd = new FormData();
    fd.set("file", f);
    let res: Awaited<ReturnType<typeof inspectContractTemplateFile>>;
    try {
      res = await inspectContractTemplateFile(fd);
    } catch {
      res = { ok: false, error: "Não foi possível analisar o arquivo agora (conexão). Tente de novo." };
    }
    if (minha !== seq.current) return; // outro arquivo foi escolhido nesse meio-tempo
    setAnalyzing(false);
    if (res.ok) setSummary(res.summary);
    else setError(res.error);
  }

  function escolher(f: File | null) {
    if (saving) return; // salvando: o arquivo não troca (o input também fica desabilitado)
    seq.current++;
    arquivo.current++;
    setFile(f);
    setSummary(null);
    setError(null);
    setAnalyzing(false);
    setAiNote(null);
    // Sugestões do arquivo anterior que a pessoa não mexeu saem junto; o que ela digitou fica.
    setFicha((x) => {
      const c = { ...x.campos };
      for (const k of Object.keys(x.sugeridos) as CampoKey[]) c[k] = "";
      return { campos: c, editados: x.editados, sugeridos: {}, conflitos: {} };
    });
    if (!f) return;
    if (!f.name.toLowerCase().endsWith(".docx")) {
      setError("Envie o modelo em formato .docx (Word).");
      return;
    }
    void analisar(f);
  }

  function analyzeMeta() {
    if (!file) return;
    // Mesma rodada do arquivo: resposta da IA que chegar depois de trocar o DOCX é descartada.
    const minha = arquivo.current;
    const fd = new FormData();
    fd.set("file", file);
    startAI(async () => {
      setAiNote(null);
      let res: Awaited<ReturnType<typeof extractTemplateMeta>>;
      try {
        res = await extractTemplateMeta(fd);
      } catch {
        res = { ok: false, error: "Não foi possível consultar a IA agora — preencha manualmente." };
      }
      if (minha !== arquivo.current) return;
      if (res.ok) {
        const sug = sugestaoParaCampos(res.data);
        setFicha((f) => aplicarSugestao(f, sug));
        setAiNote(Object.keys(sug).length ? "Sugestões da IA aplicadas só aos campos vazios ou não mexidos (marcados “sugerido”) — confira antes de salvar." : "A IA não encontrou dados comerciais no texto.");
      } else {
        setAiNote(res.error);
      }
    });
  }

  function save(fd: FormData) {
    if (!file || !summary) {
      setError("Escolha o arquivo e aguarde a análise antes de salvar.");
      return;
    }
    fd.set("file", file);
    fd.set("expectedFileHash", summary.fileHash);
    if (saving) return;
    setSaving(true);
    setError(null);
    void (async () => {
      try {
        const res = await createContractTemplate(fd);
        if (res.ok) onSaved(res.id);
        else setError(res.error);
      } catch {
        setError("Não foi possível confirmar se o modelo foi salvo (conexão). Confira a lista de modelos antes de tentar de novo.");
      } finally {
        setSaving(false);
      }
    })();
  }

  const pendentes = summary?.variables.filter((v) => SITUACAO[v.status].pendente) ?? [];

  return (
    <div className="space-y-4" data-testid="novo-modelo">
      <div>
        <Label htmlFor="novo-modelo-arquivo">Arquivo do modelo *</Label>
        <input
          id="novo-modelo-arquivo"
          type="file"
          accept=".docx"
          disabled={saving}
          onChange={(e) => escolher(e.target.files?.[0] ?? null)}
          className="block w-full text-sm mt-1 file:mr-3 file:h-9 file:rounded-md file:border-0 file:bg-primary file:px-3 file:text-primary-foreground file:text-sm hover:file:brightness-110 border border-input rounded-md"
        />
        <p className="text-xs text-muted-foreground mt-1">
          Use variáveis entre chaves duplas no texto, ex.: {"{{Razão social}}"} ou {"{{nome_da_empresa}}"}. A análise começa ao escolher o arquivo (sem IA).
          O foro fica como está escrito no modelo; se o modelo usar {"{{Foro}}"}, o texto exato é definido na versão antes de publicar.
        </p>
      </div>

      {analyzing && (
        <p role="status" className="text-sm text-muted-foreground flex items-center gap-1.5">
          <Loader2 className="h-4 w-4 animate-spin" /> Analisando {file?.name}…
        </p>
      )}

      {error && !summary && (
        <div role="alert" className="space-y-2">
          <p className="text-sm text-destructive">{error}</p>
          {file && file.name.toLowerCase().endsWith(".docx") && !analyzing && (
            <Button type="button" size="sm" variant="outline" onClick={() => void analisar(file)}>Tentar analisar de novo</Button>
          )}
        </div>
      )}

      {summary && (
        <section aria-labelledby="analise-t" className="rounded-lg border p-3 space-y-2" data-testid="analise-modelo">
          <p id="analise-t" className="text-sm font-medium flex items-center gap-1.5">
            <CheckCircle2 className="h-4 w-4 text-success-ink" />
            {summary.fileName}: {summary.variables.length} variável(is) distinta(s)
            {summary.blocks.length ? ` · ${summary.blocks.length} cláusula(s) condicional(is)` : ""}
          </p>
          <p className={`text-xs ${summary.needsConfig ? "text-warning-ink" : "text-muted-foreground"}`} data-testid="analise-pendencias">
            {summary.needsConfig
              ? `${summary.needsConfig} item(ns) precisa(m) de configuração no rascunho antes de publicar.`
              : "Nada pendente detectado — ainda assim, revise o rascunho antes de publicar."}
          </p>
          {summary.variables.length > 0 && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs text-muted-foreground">
                    <th className="py-1 pr-2">Variável</th>
                    <th className="py-1 pr-2">Origem sugerida</th>
                    <th className="py-1">Situação</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.variables.map((v) => (
                    <tr key={v.rawName} className="border-t align-top" data-testid={`var-${v.rawName}`}>
                      <td className="py-1 pr-2"><code className="text-xs">{v.token}</code></td>
                      <td className="py-1 pr-2 text-xs">{v.fieldLabel ?? ORIGEM[v.status]}<span className="block text-[11px] text-muted-foreground">{v.note}</span></td>
                      <td className={`py-1 text-xs ${SITUACAO[v.status].pendente ? "text-warning-ink font-medium" : "text-muted-foreground"}`}>{SITUACAO[v.status].text}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {pendentes.length > 0 && (
            <p className="text-xs text-warning-ink">Precisam de configuração: {pendentes.map((v) => v.token).join(", ")}.</p>
          )}
          {summary.blockers.map((b, i) => (
            <p key={`b-${i}`} className="text-xs text-destructive flex gap-1.5"><AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" /> Bloqueio para publicar: {b}</p>
          ))}
          {summary.staticDocuments.length > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="documentos-fixos">{summary.staticDocuments.length} CPF/CNPJ escrito(s) no texto do modelo: ficam exatamente como estão (só o que está entre {"{{ }}"} é substituído). Não precisa confirmar para publicar; no rascunho você pode marcá-los, opcionalmente, como dado da B2C.</p>
          )}
          {summary.warnings.map((w, i) => (
            <p key={`w-${i}`} className="text-xs text-warning-ink flex gap-1.5"><AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" /> {w}</p>
          ))}
        </section>
      )}

      {summary && (
        <div className="space-y-1">
          <Button type="button" variant="secondary" className="w-full" onClick={analyzeMeta} disabled={aiPending || saving}>
            {aiPending ? <Loader2 className="h-4 w-4 mr-1 animate-spin" /> : <Sparkles className="h-4 w-4 mr-1" />}
            {aiPending ? "Lendo o contrato com IA…" : "Opcional: sugerir dados comerciais com IA (tipo, prazo, valores, serviços)"}
          </Button>
          {aiNote && <p className="text-xs text-muted-foreground">{aiNote}</p>}
        </div>
      )}

      {summary && (
        <form action={save} className="grid grid-cols-2 gap-3">
          <div className="col-span-2">
            <Label htmlFor="novo-modelo-nome">Nome do modelo *</Label>
            <Input id="novo-modelo-nome" name="name" required placeholder="ex.: MRR R$ 1.200 semestral" value={campos.name} onChange={(e) => editar("name", e.target.value)} />
          </div>
          <div className="col-span-2">
            <Label>Descrição</Label>
            <Input name="description" placeholder="quando usar este modelo" value={campos.description} onChange={(e) => editar("description", e.target.value)} />
          </div>
          <div>
            <Label>Tipo comercial</Label>
            <Select name="commercialType" value={campos.commercialType} onChange={(e) => editar("commercialType", e.target.value)}>
              <option value="">—</option>
              {Object.entries(COMMERCIAL_TYPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <Sugestao k="commercialType" ficha={ficha} usar={editar} />
          </div>
          <div>
            <Label>Prazo</Label>
            <Select name="durationType" value={campos.durationType} onChange={(e) => editar("durationType", e.target.value)}>
              <option value="">—</option>
              {Object.entries(DURATION_TYPE_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <Sugestao k="durationType" ficha={ficha} usar={editar} />
          </div>
          {/* TCV: valor fechado — sem mensalidade nem vencimento padrão. */}
          {campos.commercialType !== "TCV" && (
            <div>
              <Label>Valor mensal (R$)</Label>
              <Input name="monthlyAmount" inputMode="decimal" placeholder="1.200,00" value={campos.monthlyAmount} onChange={(e) => editar("monthlyAmount", e.target.value)} />
              <Sugestao k="monthlyAmount" ficha={ficha} usar={editar} />
            </div>
          )}
          {campos.commercialType !== "MRR" && (
            <div>
              <Label>Valor total (R$)</Label>
              <Input name="totalAmount" inputMode="decimal" placeholder="5.700,00" value={campos.totalAmount} onChange={(e) => editar("totalAmount", e.target.value)} />
              <Sugestao k="totalAmount" ficha={ficha} usar={editar} />
            </div>
          )}
          <div>
            <Label>Duração (meses)</Label>
            <Input name="durationMonths" type="number" min={1} max={120} value={campos.durationMonths} onChange={(e) => editar("durationMonths", e.target.value)} />
            <Sugestao k="durationMonths" ficha={ficha} usar={editar} />
          </div>
          {campos.commercialType !== "TCV" && (
            <div>
              <Label>Dia padrão de vencimento</Label>
              <Input name="defaultDueDay" type="number" min={1} max={28} placeholder="15" value={campos.defaultDueDay} onChange={(e) => editar("defaultDueDay", e.target.value)} />
              <Sugestao k="defaultDueDay" ficha={ficha} usar={editar} />
            </div>
          )}
          <div>
            <Label>Forma de pagamento</Label>
            <Select name="billingModel" value={campos.billingModel} onChange={(e) => editar("billingModel", e.target.value)}>
              <option value="">—</option>
              {Object.entries(BILLING_MODEL_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </Select>
            <Sugestao k="billingModel" ficha={ficha} usar={editar} />
          </div>
          <div className="col-span-2">
            <Label>Serviços incluídos (separe por vírgula)</Label>
            <Input name="includedServices" placeholder="Tráfego pago, Social media, CRM" value={campos.includedServices} onChange={(e) => editar("includedServices", e.target.value)} />
            <Sugestao k="includedServices" ficha={ficha} usar={editar} />
          </div>
          <div className="col-span-2">
            <Label>Observações internas</Label>
            <Textarea name="internalNotes" placeholder="notas para o time (não entram no contrato)" value={campos.internalNotes} onChange={(e) => editar("internalNotes", e.target.value)} />
          </div>
          <p className="col-span-2 text-xs text-muted-foreground">
            O modelo é salvo como RASCUNHO (versão 1). No modelo, revise variáveis, textos fixos e cláusulas e publique: só depois disso ele aparece para gerar contratos.
          </p>
          {error && <p role="alert" className="col-span-2 text-sm text-destructive">{error}</p>}
          <DialogFooter className="col-span-2">
            <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancelar</Button>
            <Button type="submit" disabled={saving || analyzing}>{saving ? "Salvando…" : "Salvar como rascunho"}</Button>
          </DialogFooter>
        </form>
      )}
    </div>
  );
}

/** Marca ao lado do campo: "sugerido pela IA" ou, se a pessoa já digitou outro valor, a sugestão para decidir. */
function Sugestao({ k, ficha, usar }: { k: CampoKey; ficha: Ficha; usar: (k: CampoKey, v: string) => void }) {
  const mostra = (v: string) => ROTULO_VALOR[k]?.[v] ?? v;
  if (ficha.conflitos[k] != null) {
    const v = ficha.conflitos[k]!;
    return (
      <p className="mt-0.5 text-[11px] text-warning-ink" data-testid={`conflito-${k}`}>
        IA sugeriu “{mostra(v)}” — mantido o que você digitou.{" "}
        <button type="button" className="underline" onClick={() => usar(k, v)}>Usar sugestão</button>
      </p>
    );
  }
  if (ficha.sugeridos[k] != null && ficha.campos[k] === ficha.sugeridos[k]) {
    return <p className="mt-0.5 text-[11px] text-muted-foreground" data-testid={`sugerido-${k}`}>Sugerido pela IA — confira.</p>;
  }
  return null;
}
