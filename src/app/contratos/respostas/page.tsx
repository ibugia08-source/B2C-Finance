import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { formatInstantBR } from "@/lib/format";
import { can, requirePagePermission } from "@/lib/auth/viewer";
import { ContractsNav } from "../contracts-nav";
import { listFormResponses, RESPONSE_FILTERS, RESPONSE_STATE_LABEL, type ResponseQuery } from "@/lib/contract-integrations/form-responses";

/**
 * RESPOSTAS DO FORMULÁRIO (25/10/2026): consulta completa — todas as
 * situações (inclusive já processadas e revisões anteriores), busca por
 * empresa/e-mail/CNPJ, formulário de origem, período e paginação. Abrir uma
 * resposta mostra todas as perguntas e respostas recebidas.
 */
export const dynamic = "force-dynamic";

export default async function RespostasPage(
  props: { searchParams: Promise<ResponseQuery & Record<string, string | undefined>> }
) {
  const searchParams = await props.searchParams;
  const viewer = await requirePagePermission("contratos.visualizar", "/contratos/respostas");
  const r = await listFormResponses(searchParams);
  const link = (q: Record<string, string | undefined>) => `/contratos/respostas?${new URLSearchParams(Object.entries({ q: searchParams.q, form: searchParams.form, situacao: searchParams.situacao, de: searchParams.de, ate: searchParams.ate, ...q }).filter(([, v]) => v) as [string, string][]).toString()}`;
  const campo = "h-9 rounded-md border border-input bg-background px-2 text-sm";
  return (
    <div className="space-y-4">
      <PageHeader
        title="Respostas do formulário"
        description="Dados recebidos pelo Google Forms. Uma resposta só vira contrato quando alguém escolhe “Gerar contrato com estes dados”."
      />
      <ContractsNav current="respostas" canEditTemplates={can(viewer, "contratos.editar")} />
      {r.forms.length > 0 && (
        <p className="text-xs text-muted-foreground">
          {r.forms.map((f) => `${f.title}: ${f.state === "ACTIVE" ? "ativo" : f.state === "PAUSED" ? "pausado (a lista pode estar desatualizada)" : f.state.toLowerCase()}${f.lastSyncCompletedAt ? ` · última sincronização ${formatInstantBR(new Date(f.lastSyncCompletedAt))}` : " · sem sincronização concluída"}${f.lastErrorCode ? ` · falha: ${f.lastErrorCode}` : ""}`).join(" — ")}
        </p>
      )}
      <Card>
        <CardContent className="p-4">
          <form className="flex flex-wrap items-end gap-3" action="/contratos/respostas">
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Cliente, e-mail ou CNPJ</span>
              <input name="q" defaultValue={searchParams.q ?? ""} className={`${campo} w-56`} />
            </label>
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Formulário</span>
              <select name="form" defaultValue={searchParams.form ?? ""} className={campo}>
                <option value="">Todos</option>
                {r.forms.map((f) => <option key={f.id} value={f.id}>{f.title}</option>)}
              </select>
            </label>
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Situação</span>
              <select name="situacao" defaultValue={r.filter} className={campo}>
                {Object.entries(RESPONSE_FILTERS).map(([k, f]) => <option key={k} value={k}>{f.label}</option>)}
              </select>
            </label>
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">De</span>
              <input type="date" name="de" defaultValue={searchParams.de ?? ""} className={campo} />
            </label>
            <label className="text-xs text-muted-foreground">
              <span className="mb-1 block">Até</span>
              <input type="date" name="ate" defaultValue={searchParams.ate ?? ""} className={campo} />
            </label>
            <Button type="submit" size="sm" variant="outline">Filtrar</Button>
          </form>
        </CardContent>
      </Card>
      <p className="text-sm text-muted-foreground">{r.total} resposta(s) · página {r.page} de {r.pages}</p>
      <Card>
        <CardContent className="p-0">
          {r.rows.length === 0 ? (
            <p className="py-10 text-center text-sm text-muted-foreground">Nenhuma resposta com este filtro.</p>
          ) : (
            <ul className="divide-y">
              {r.rows.map((x) => (
                <li key={x.id} className="flex flex-wrap items-center justify-between gap-2 p-3">
                  <div className="min-w-0 flex-1">
                    <Link href={`/contratos/respostas/${x.id}`} className="block truncate font-medium hover:underline">{x.companyName ?? "Empresa não informada"}</Link>
                    <p className="text-xs text-muted-foreground">
                      {x.formTitle} · enviada {formatInstantBR(new Date(x.lastSubmittedTime))} · revisão {x.revision}{x.respondentEmail ? ` · ${x.respondentEmail}` : ""}{x.mode === "HISTORY" ? " · histórico" : ""}
                      {x.linkedClient ? ` · cliente: ${x.linkedClient.name}` : ""}
                    </p>
                    {x.case && <p className="text-xs"><Link className="underline" href={`/contratos/dossies/${x.case.id}`}>Contrato: {x.case.title}</Link></p>}
                  </div>
                  <div className="flex items-center gap-2">
                    {x.missingCount > 0 && x.state === "PENDING_REVIEW" && <Badge variant="warning">{x.missingCount} dado(s) a completar</Badge>}
                    <Badge variant={x.state === "PENDING_REVIEW" || x.state === "UPDATE_PENDING" ? "outline" : "secondary"}>{RESPONSE_STATE_LABEL[x.state] ?? x.state}</Badge>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </CardContent>
      </Card>
      {r.pages > 1 && (
        <nav aria-label="Páginas" className="flex items-center gap-3 text-sm">
          {r.page > 1 && <Link className="underline" href={link({ pagina: String(r.page - 1) })}>Anterior</Link>}
          {r.page < r.pages && <Link className="underline" href={link({ pagina: String(r.page + 1) })}>Próxima</Link>}
        </nav>
      )}
    </div>
  );
}
