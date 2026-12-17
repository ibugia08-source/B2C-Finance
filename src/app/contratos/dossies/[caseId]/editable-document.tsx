"use client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import type { EditPage, EditTarget } from "@/lib/contract-edit/mapping";
import { PdfPreview } from "./pdf-preview";
import { useDocumentEditing } from "./document-edit-context";
type View = { versionId: string; caseId: string; docxHash: string; pdfHash: string; approved: boolean; pages: EditPage[]; targets: EditTarget[] };
export function EditableDocument(p: { versionId: string; caseId: string; src: string; downloadUrl: string | null; title: string }) {
  const router = useRouter(), { setEditing } = useDocumentEditing();
  const [view, setView] = useState<View | null>(null), [loading, setLoading] = useState(true), [failure, setFailure] = useState<string | null>(null), [readOnly, setReadOnly] = useState(false);
  const [selection, setSelection] = useState<{ target: EditTarget; page: number; top: number } | null>(null);
  const [draft, setDraft] = useState(""), [saving, setSaving] = useState(false), [error, setError] = useState<string | null>(null);
  const navigated = useRef(false), inFlight = useRef(false);
  const request = useRef<string | null>(null), textarea = useRef<HTMLTextAreaElement>(null), alive = useRef(true), changed = useRef(false);
  changed.current = !!selection && draft !== selection.target.text;
  useEffect(() => {
    alive.current = true; const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 30_000);
    void (async () => {
      try {
        const r = await fetch(`/api/contratos/documentos/${p.versionId}/edicao`, { cache: "no-store", signal: ctrl.signal });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j?.pages?.length || !j?.targets?.length) throw Error(j?.error ?? "A edição direta não está disponível agora. O PDF continua acessível.");
        if (alive.current) setView(j);
      } catch (e) { if (alive.current && !ctrl.signal.aborted) setFailure(e instanceof Error ? e.message : "Falha ao preparar a edição."); else if (alive.current) setFailure("A preparação da edição demorou. Consulte o PDF e tente abrir a prévia novamente."); }
      finally { clearTimeout(timer); if (alive.current) setLoading(false); }
    })();
    return () => { alive.current = false; clearTimeout(timer); ctrl.abort(); setEditing(false); };
  }, [p.versionId, setEditing]);
  useEffect(() => {
    if (selection) textarea.current?.focus();
  }, [selection]);
  useEffect(() => {
    const guard = (e: BeforeUnloadEvent) => { if (changed.current) { e.preventDefault(); e.returnValue = ""; } };
    const back = (e: Event) => { if (changed.current || inFlight.current) { e.preventDefault(); setError("Salve ou cancele o ajuste do documento antes de voltar."); } };
    window.addEventListener("beforeunload", guard); window.addEventListener("b2c:before-back", back);
    return () => { window.removeEventListener("beforeunload", guard); window.removeEventListener("b2c:before-back", back); };
  }, []);
  const choose = (location: string, page: number, top: number) => {
    if (selection || saving || !view) return;
    const target = view.targets.find((t) => t.location === location); if (!target) return;
    setSelection({ target, page, top }); setDraft(target.text); setError(null); request.current = null; setEditing(true);
  };
  const cancel = () => { if (saving) return; setSelection(null); setDraft(""); setError(null); setEditing(false); request.current = null; };
  const save = async () => {
    if (!selection || !view || inFlight.current || draft === selection.target.text) return;
    inFlight.current = true;
    request.current ??= crypto.randomUUID(); setSaving(true); setError(null);
    const ctrl = new AbortController(), deadline = setTimeout(() => ctrl.abort(), 120_000);
    try {
      const r = await fetch(`/api/contratos/documentos/${p.versionId}/edicao`, { signal: ctrl.signal, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ requestId: request.current, expectedPdfHash: view.pdfHash, expectedDocxHash: view.docxHash, location: selection.target.location, before: selection.target.text, after: draft }) });
      const j = await r.json().catch(() => null);
      if (!r.ok || !j?.versionId || j.caseId !== p.caseId) { if (r.status === 422 || r.status === 400) request.current = null; throw Error(j?.error ?? "Não foi possível confirmar o ajuste. Seu texto foi mantido; confira a versão atual antes de repetir."); }
      if (!alive.current) return;
      navigated.current = true; changed.current = false;
      router.replace(`/contratos/dossies/${p.caseId}?v=${encodeURIComponent(j.versionId)}&etapa=revisao`, { scroll: false });
    } catch (e) { if (alive.current) setError(e instanceof Error ? e.message : "Falha ao salvar; o texto foi mantido."); }
    finally { clearTimeout(deadline); if (!navigated.current) { inFlight.current = false; if (alive.current) setSaving(false); } }
  };
  if (readOnly || failure) return <div className="space-y-2">{failure && <p role="status" className="text-sm text-muted-foreground">{failure}</p>}<PdfPreview title={p.title} src={p.src} downloadUrl={p.downloadUrl} />{!failure && <Button variant="outline" size="sm" onClick={() => setReadOnly(false)}>Editar no documento</Button>}</div>;
  if (loading || !view) return <p role="status" className="rounded-md border p-6 text-center text-sm text-muted-foreground">Preparando o documento para edição…</p>;
  return <div className="space-y-2" data-testid="documento-editavel">
    <div className="flex flex-wrap items-center justify-between gap-2 text-sm"><span>Clique no texto para ajustar. Salve para atualizar o documento.</span><Button size="sm" variant="outline" disabled={!!selection} onClick={() => setReadOnly(true)}>Ver PDF</Button></div>
    <div className="max-h-[80vh] overflow-auto rounded-md border bg-muted p-2" aria-label="Documento com edição direta">
      {view.pages.map((page) => <div key={page.page} className="relative mx-auto mb-3 w-full max-w-4xl bg-white shadow-sm" style={{ aspectRatio: `${page.width} / ${page.height}` }} data-testid={`pagina-editavel-${page.page}`}>
        {/* A imagem é a renderização privada já conferida; nenhum HTML do DOCX é executado. */}
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={`/api/contratos/documentos/${p.versionId}/arquivo?tipo=pagina&n=${page.page}`} alt={`Página ${page.page} do contrato`} onError={() => { if (selection) setError("Não foi possível carregar a imagem da página. Seu texto foi mantido; cancele para consultar o PDF."); else setFailure("Não foi possível carregar uma página para edição. Consulte o PDF abaixo."); }} loading={page.page === 1 ? "eager" : "lazy"} className="absolute inset-0 h-full w-full" />
        {page.boxes.map((b, i) => <button key={i} type="button" aria-label={`Editar trecho: ${b.text}`} title="Clique para ajustar este trecho" disabled={!!selection || saving} className="absolute cursor-text rounded-sm border border-transparent bg-transparent hover:border-primary/60 hover:bg-primary/10 focus-visible:border-primary focus-visible:outline-none disabled:pointer-events-none" style={{ left: `${b.x / page.width * 100}%`, top: `${b.y / page.height * 100}%`, width: `${b.width / page.width * 100}%`, height: `${b.height / page.height * 100}%` }} onClick={() => choose(b.location, page.page, b.y / page.height * 100)} />)}
        {selection?.page === page.page && <div role="dialog" aria-label="Ajustar trecho do contrato" className="absolute left-[4%] z-10 w-[92%] space-y-2 rounded-lg border border-primary/40 bg-background p-3 text-foreground shadow-xl" style={{ top: `${Math.min(selection.top, 65)}%` }}>
          <label className="text-sm font-medium" htmlFor="trecho-manual">Ajustar este trecho</label>
          <Textarea ref={textarea} id="trecho-manual" aria-label="Texto do trecho" value={draft} maxLength={6000} rows={6} disabled={saving} onChange={(e) => { setDraft(e.target.value); request.current = null; }} />
          <p className="text-xs text-muted-foreground">O ajuste vale só para este contrato. Salvar cria uma nova versão{view.approved ? " e exige nova aprovação" : ""}. Elementos gráficos, tabelas e campos especiais permanecem protegidos.</p>
          {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
          <div className="flex gap-2"><Button size="sm" onClick={() => void save()} disabled={saving || !draft.trim() || draft === selection.target.text}>{saving ? "Salvando e preparando prévia…" : "Salvar ajuste"}</Button><Button size="sm" variant="outline" disabled={saving} onClick={cancel}>Cancelar</Button></div>
        </div>}
      </div>)}
    </div>
    <p className="text-xs text-muted-foreground">Trechos sem correspondência segura no DOCX ficam disponíveis apenas para leitura.</p>
  </div>;
}
