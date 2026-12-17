import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatInstantBR } from "@/lib/format";
import { requirePagePermission, can } from "@/lib/auth/viewer";
import { listAttentionTasks } from "@/lib/contract-automation/attention";
import { listCaseRows } from "@/lib/contracts/central";
import { JOURNEY_STAGES } from "@/lib/contracts/journey";
import { listFormResponses } from "@/lib/contract-integrations/form-responses";
import { AutomationAttention } from "./automation-attention";
import { ContractsNav } from "./contracts-nav";

/**
 * CENTRAL DE CONTRATOS (25/10/2026). A jornada começa aqui:
 *  1. Respostas do formulário — dados recebidos, prontas para virar contrato;
 *  2. Contratos — uma linha por contrato, versão atual, situação real e
 *     próxima ação (o espaço do contrato tem três etapas).
 * Navegação explícita (26/10/2026): Respostas · Contratos · Modelos de contrato,
 * com "Novo modelo" para quem edita contratos. "Novo contrato manual" é
 * alternativa, não o ponto de partida.
 */
export const dynamic = "force-dynamic";

type Search = { q?: string; etapa?: string; pagina?: string };

const TOM = { neutral: "secondary", attention: "warning", progress: "outline", done: "success" } as const;

export default async function ContratosPage(props: { searchParams: Promise<Search> }) {
  const searchParams = await props.searchParams;
  const viewer = await requirePagePermission("contratos.visualizar", "/contratos");
  const [casos, respostas, attention, editadas] = await Promise.all([
    listCaseRows(searchParams),
    listFormResponses({ situacao: "pendentes" }),
    listAttentionTasks(),
    listFormResponses({ situacao: "editadas" }),
  ]);
  const link = (q: Partial<Search>) => `/contratos?${new URLSearchParams(Object.entries({ ...searchParams, ...q }).filter(([, v]) => v) as [string, string][]).toString()}`;
  const formsComFalha = respostas.forms.filter((f) => f.lastErrorCode);
  const gerar = can(viewer, "contratos.gerar_contrato");
  const editarModelos = can(viewer, "contratos.editar");

  return (
    <div className="space-y-4">
      <PageHeader
        title="Contratos"
        description="Respostas do formulário viram contratos: dados e modelo, prévia do PDF com ajustes pelo chat logo abaixo, aprovação e assinatura, com os arquivos guardados no Finance."
        actions={
          <div className="flex flex-wrap gap-2">
            {gerar && (
              <Button size="sm" variant="outline" asChild>
                <Link href="/contratos/novo">Novo contrato manual</Link>
              </Button>
            )}
          </div>
        }
      />
      <ContractsNav current="contratos" canEditTemplates={editarModelos} />

      <AutomationAttention
        items={attention.map((t) => ({
          id: t.id, kind: t.kind, state: t.state, attempt: t.attempt, maxAttempts: t.maxAttempts,
          failureCode: t.failureCode, caseTitle: t.case?.title ?? null, caseId: t.caseId, updatedAt: t.updatedAt.toISOString(),
        }))}
      />

      <section aria-labelledby="respostas-t">
        <Card>
          <CardContent className="space-y-3 p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 id="respostas-t" className="text-base font-semibold">Respostas do formulário</h2>
              <Link className="text-sm underline" href="/contratos/respostas">Consultar todas (busca, situação, período)</Link>
            </div>
            {respostas.forms.length === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhum Google Forms configurado. Configure em Modelos de contrato → Integrações (Google Forms).</p>
            ) : (
              <p className="text-xs text-muted-foreground">
                {respostas.forms.map((f) => `${f.title}: ${f.state === "ACTIVE" ? "ativo" : f.state === "PAUSED" ? "pausado — a lista pode estar desatualizada" : f.state.toLowerCase()}${f.lastSyncCompletedAt ? `, última sincronização ${formatInstantBR(new Date(f.lastSyncCompletedAt))}` : ", ainda sem sincronização concluída"}`).join(" · ")}
              </p>
            )}
            {formsComFalha.length > 0 && (
              <p role="status" className="text-sm text-warning-ink">
                Falha na última sincronização: {formsComFalha.map((f) => `${f.title} (${f.lastErrorCode})`).join("; ")}. As respostas abaixo podem não estar completas.
              </p>
            )}
            {editadas.total > 0 && (
              <p className="text-sm text-warning-ink">
                <Link className="underline" href="/contratos/respostas?situacao=editadas">{editadas.total} resposta(s) editada(s) no Forms</Link> depois de virar contrato: decidir (o documento não muda sozinho).
              </p>
            )}
            {respostas.total === 0 ? (
              <p className="text-sm text-muted-foreground">Nenhuma resposta aguardando contrato.</p>
            ) : (
              <ul className="divide-y rounded-md border text-sm">
                {respostas.rows.slice(0, 6).map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 p-2">
                    <span className="min-w-0">
                      <Link className="block truncate font-medium hover:underline" href={`/contratos/respostas/${r.id}`}>{r.companyName ?? "Empresa não informada"}</Link>
                      <span className="text-xs text-muted-foreground">{r.formTitle} · {formatInstantBR(new Date(r.lastSubmittedTime))}{r.respondentEmail ? ` · ${r.respondentEmail}` : ""} · revisão {r.revision}{r.missingCount ? ` · ${r.missingCount} dado(s) a completar` : ""}</span>
                    </span>
                    <Button size="sm" variant="outline" asChild>
                      <Link href={`/contratos/respostas/${r.id}`}>Abrir e gerar contrato</Link>
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            {respostas.total > 6 && <p className="text-xs text-muted-foreground">Mais {respostas.total - 6} aguardando — <Link className="underline" href="/contratos/respostas?situacao=pendentes">ver todas</Link>.</p>}
          </CardContent>
        </Card>
      </section>

      <section aria-labelledby="contratos-t" className="space-y-2">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <h2 id="contratos-t" className="text-base font-semibold">Contratos ({casos.total})</h2>
          <form className="flex flex-wrap items-end gap-2" action="/contratos">
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Buscar</span>
              <input name="q" defaultValue={searchParams.q ?? ""} placeholder="Contrato ou cliente" className="h-9 w-48 rounded-md border border-input bg-background px-2 text-sm" />
            </label>
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Etapa</span>
              <select name="etapa" defaultValue={searchParams.etapa ?? ""} className="h-9 rounded-md border border-input bg-background px-2 text-sm">
                <option value="">Todas</option>
                {JOURNEY_STAGES.map((s) => <option key={s.key} value={s.key}>{s.label}</option>)}
              </select>
            </label>
            <Button size="sm" type="submit" variant="outline">Filtrar</Button>
          </form>
        </div>
        <Card>
          <CardContent className="p-0">
            {casos.rows.length === 0 ? (
              <p className="py-10 text-center text-sm text-muted-foreground">Nenhum contrato{searchParams.q || searchParams.etapa ? " com este filtro" : " ainda — comece por uma resposta do formulário"}.</p>
            ) : (
              <ul className="divide-y">
                {casos.rows.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 p-3">
                    <div className="min-w-0 flex-1">
                      <Link href={`/contratos/dossies/${c.id}?etapa=${c.situation.stage}`} className="block truncate font-medium hover:underline">{c.title}</Link>
                      <p className="text-xs text-muted-foreground">
                        {c.client?.name ?? "sem cliente vinculado"} · {c.versionNumber ? `v${c.versionNumber}` : "sem documento"}{c.templateName ? ` · ${c.templateName}` : ""} · {c.origin === "FORM" ? "formulário" : c.origin === "LEGACY" ? "acervo" : "manual"} · atualizado {formatInstantBR(new Date(c.updatedAt))}
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant={TOM[c.situation.tone]}>{c.situation.label}</Badge>
                      <Button size="sm" variant={c.situation.tone === "attention" ? "default" : "outline"} asChild>
                        <Link href={`/contratos/dossies/${c.id}?etapa=${c.situation.stage}`}>{c.situation.next}</Link>
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
        {casos.pages > 1 && (
          <nav aria-label="Páginas de contratos" className="flex items-center gap-3 text-sm">
            {casos.page > 1 && <Link className="underline" href={link({ pagina: String(casos.page - 1) })}>Anterior</Link>}
            <span className="text-muted-foreground">Página {casos.page} de {casos.pages}</span>
            {casos.page < casos.pages && <Link className="underline" href={link({ pagina: String(casos.page + 1) })}>Próxima</Link>}
          </nav>
        )}
      </section>
    </div>
  );
}
