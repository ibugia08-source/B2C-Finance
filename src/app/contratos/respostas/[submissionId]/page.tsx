import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { formatInstantBR } from "@/lib/format";
import { can, requirePagePermission } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { formResponseDetail, RESPONSE_STATE_LABEL } from "@/lib/contract-integrations/form-responses";
import { ResponseActions } from "./response-actions";

/**
 * UMA RESPOSTA DO FORMULÁRIO, NA ÍNTEGRA (25/10/2026): todas as perguntas e
 * respostas recebidas (mapeadas ou não), origem, revisão, histórico e a ação
 * principal "Gerar contrato com estes dados" — ou "Continuar contrato
 * vinculado". Resposta ≠ cadastro do cliente: vínculo só por escolha humana.
 */
export const dynamic = "force-dynamic";

const ROTULO = { mapping: "título gravado no mapeamento usado", current_form: "título ATUAL do formulário (o texto da época não foi preservado)", none: "sem título conhecido" } as const;

export default async function RespostaPage(props: { params: Promise<{ submissionId: string }> }) {
  const params = await props.params;
  const viewer = await requirePagePermission("contratos.visualizar", `/contratos/respostas/${params.submissionId}`);
  const d = await formResponseDetail(params.submissionId);
  if (!d) notFound();
  const clients = can(viewer, "contratos.editar") && !d.linkedClient ? await prisma.client.findMany({ select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  const vigente = d.latestRevisionId === d.id;
  return (
    <div className="space-y-4">
      <PageHeader
        title={d.companyName ?? "Resposta do formulário"}
        description={`${d.form.title} · resposta ${d.responseId} · revisão ${d.revision}`}
        actions={<Link className="text-sm underline" href="/contratos/respostas">Todas as respostas</Link>}
      />

      <Card>
        <CardContent className="space-y-3 p-4">
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant="outline">{RESPONSE_STATE_LABEL[d.state] ?? d.state}</Badge>
            {d.mode === "HISTORY" && <Badge variant="secondary">histórico</Badge>}
            <span className="text-xs text-muted-foreground">Enviada {formatInstantBR(new Date(d.lastSubmittedTime))}{d.respondentEmail ? ` por ${d.respondentEmail}` : ""} · criada {formatInstantBR(new Date(d.createTime))} · mapeamento v{d.mappingVersion}</span>
          </div>
          {!vigente && (
            <p className="rounded-md border border-warning p-2 text-sm text-warning-ink">
              Esta é uma revisão ANTERIOR da resposta. <Link className="underline" href={`/contratos/respostas/${d.latestRevisionId}`}>Abrir a revisão mais recente</Link>.
            </p>
          )}
          {d.state === "UPDATE_PENDING" && (
            <p className="text-sm text-warning-ink">A resposta foi editada no Forms depois de virar contrato. As diferenças ficaram como evidências pendentes no contrato; nada do documento mudou sozinho.</p>
          )}
          {d.missing.length > 0 ? (
            <p className="text-sm text-warning-ink">Dados cadastrais a completar: {d.missing.join("; ")}.</p>
          ) : (
            <p className="text-sm text-success-ink">Dados cadastrais mínimos completos.</p>
          )}
          <p className="text-xs text-muted-foreground">Serviços, valores, MRR/TCV, vigência, vencimentos e parcelas não vêm do formulário: são confirmados pela equipe ao preencher o modelo.</p>
          <ResponseActions
            submissionId={d.id}
            state={d.state}
            isLatest={vigente}
            linkedCase={d.case ? { id: d.case.id, title: d.case.title } : null}
            linkedClient={d.linkedClient}
            candidates={d.candidates}
            clients={clients}
            canEdit={can(viewer, "contratos.editar")}
          />
        </CardContent>
      </Card>

      <section aria-labelledby="respostas-t">
        <Card>
          <CardContent className="space-y-2 p-4">
            <h2 id="respostas-t" className="text-base font-semibold">Perguntas e respostas recebidas ({d.answers.length}; {d.unmappedCount} sem mapeamento)</h2>
            <p className="text-xs text-muted-foreground">Respostas preservadas como vieram, por ID da pergunta. Perguntas sem mapeamento não alimentam o contrato, mas ficam visíveis aqui.</p>
            <dl className="divide-y rounded-md border">
              {d.answers.map((a) => (
                <div key={a.questionId} className="grid gap-1 p-2 sm:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                  <dt className="text-sm">
                    <span className="font-medium">{a.label ?? `Pergunta ${a.questionId}`}</span>
                    <span className="block text-xs text-muted-foreground">ID {a.questionId} · {ROTULO[a.labelSource]}</span>
                    <span className="block text-xs text-muted-foreground">{a.mappedLabel ? `Vai para: ${a.mappedLabel}` : "Sem mapeamento"}</span>
                  </dt>
                  <dd className="whitespace-pre-wrap break-words text-sm">{a.values.filter(Boolean).join("\n") || <span className="text-muted-foreground">(em branco)</span>}</dd>
                </div>
              ))}
              {d.answers.length === 0 && <p className="p-2 text-sm text-muted-foreground">Nenhuma resposta gravada.</p>}
            </dl>
          </CardContent>
        </Card>
      </section>

      <section aria-labelledby="revisoes-t">
        <Card>
          <CardContent className="space-y-2 p-4">
            <h2 id="revisoes-t" className="text-base font-semibold">Histórico desta resposta</h2>
            <ul className="text-sm">
              {d.revisions.map((r) => (
                <li key={r.id}>
                  {r.id === d.id ? <strong>Revisão {r.revision}</strong> : <Link className="underline" href={`/contratos/respostas/${r.id}`}>Revisão {r.revision}</Link>}
                  {" "}· {formatInstantBR(new Date(r.lastSubmittedTime))} · {RESPONSE_STATE_LABEL[r.state] ?? r.state} · mapeamento v{r.mappingVersion}{r.caseId ? " · ligada a contrato" : ""}
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </section>
    </div>
  );
}
