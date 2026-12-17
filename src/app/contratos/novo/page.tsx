import Link from "next/link";
import { PageHeader } from "@/components/page-header";
import { Card, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { requirePagePermission } from "@/lib/auth/viewer";
import { prisma } from "@/lib/prisma";
import { publishedTemplates } from "@/lib/contracts/central";
import { COMMERCIAL_TYPE_LABEL } from "../_meta";

/**
 * NOVO CONTRATO MANUAL (alternativa secundária, 25/10/2026): escolher um
 * modelo PUBLICADO; no preenchimento, selecionar um cadastro existente ou
 * confirmar um novo. A entrada principal continua sendo a resposta do Forms.
 */
export const dynamic = "force-dynamic";

export default async function NovoContratoPage(props: { searchParams: Promise<{ cliente?: string }> }) {
  const searchParams = await props.searchParams;
  await requirePagePermission("contratos.gerar_contrato", "/contratos/novo");
  const [modelos, cliente] = await Promise.all([
    publishedTemplates(),
    searchParams.cliente ? prisma.client.findFirst({ where: { id: searchParams.cliente }, select: { id: true, name: true } }) : Promise.resolve(null),
  ]);
  const sufixo = cliente ? `?cliente=${cliente.id}` : "";
  return (
    <div className="space-y-4">
      <PageHeader
        title="Novo contrato manual"
        description={cliente ? `Contrato novo e separado para ${cliente.name} (não altera contratos existentes nem respostas do formulário).` : "Sem resposta do formulário: escolha o modelo; no preenchimento, selecione o cliente ou confirme um cadastro novo."}
        actions={<Link className="text-sm underline" href="/contratos">Voltar à central</Link>}
      />
      {modelos.length === 0 ? (
        <Card><CardContent className="py-10 text-center text-sm text-muted-foreground">Nenhum modelo publicado. Publique um em <Link className="underline" href="/contratos/modelos">Modelos e configuração</Link>.</CardContent></Card>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {modelos.map((m) => (
            <li key={m.id}>
              <Card className="h-full">
                <CardContent className="flex h-full flex-col gap-2 p-4">
                  <p className="font-medium">{m.name} <span className="text-xs text-muted-foreground">· versão publicada {m.version}{m.legacy ? " (modelo anterior à biblioteca versionada)" : ""}</span></p>
                  {m.description && <p className="text-sm text-muted-foreground">{m.description}</p>}
                  {m.commercialType && <p className="text-xs text-muted-foreground">{COMMERCIAL_TYPE_LABEL[m.commercialType]}</p>}
                  <Button size="sm" className="mt-auto self-start" asChild>
                    <Link href={`/contratos/${m.id}/gerar${sufixo}`}>Preencher este modelo</Link>
                  </Button>
                </CardContent>
              </Card>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
