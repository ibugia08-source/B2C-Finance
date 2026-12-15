import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { Card, CardContent } from "@/components/ui/card";
import { formatBRL, formatDateBR } from "@/lib/format";
import { exportacaoDoMes, rotuloDaCompetencia } from "@/lib/listas-israel";
import { filtroVencimentoDeHoje, type Inicio } from "@/lib/services/inicio";
import { cn } from "@/lib/utils";

/**
 * PAINEL "INÍCIO" (plano §6.2; relato §9). Cada número é um link para a
 * lista que o forma, com o mesmo filtro; as listas curtas abrem aqui mesmo
 * (<details>), sem JavaScript. Os alertas só SINALIZAM — nada é corrigido
 * automaticamente.
 */

const FOLHA_STATUS: Record<string, string> = {
  DRAFT: "Rascunho",
  APPROVED: "Aprovada, a pagar",
  PAID: "Paga",
  NAO_GERADA: "Ainda não gerada",
};

function Bloco({ titulo, base, children, className }: {
  titulo: string; base?: string; children: React.ReactNode; className?: string;
}) {
  return (
    <Card className={cn("h-full", className)}>
      <CardContent className="flex h-full flex-col gap-2 p-4">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-caption font-semibold uppercase tracking-[0.12em] text-muted-foreground">{titulo}</h3>
          {base ? <span className="text-caption text-muted-foreground">{base}</span> : null}
        </div>
        {children}
      </CardContent>
    </Card>
  );
}

/** Número grande clicável (alvo de toque ≥ 44px). */
function Numero({ href, valor, rotulo, tom }: {
  href: string; valor: string; rotulo?: string; tom?: "pos" | "neg" | "warn";
}) {
  return (
    <Link
      href={href}
      className="group -mx-1 flex min-h-touch items-center justify-between gap-2 rounded-md px-1 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0">
        <span
          className={cn(
            "stat-number block text-2xl font-semibold",
            tom === "pos" && "text-success",
            tom === "neg" && "text-destructive",
            tom === "warn" && "text-warning-ink"
          )}
        >
          {valor}
        </span>
        {rotulo ? <span className="block text-caption text-muted-foreground">{rotulo}</span> : null}
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground group-hover:text-foreground" aria-hidden />
    </Link>
  );
}

/** Linha "rótulo … valor" clicável. */
function Linha({ href, rotulo, valor, tom }: { href: string; rotulo: string; valor: string; tom?: "neg" | "warn" | "pos" }) {
  return (
    <Link
      href={href}
      className="-mx-1 flex min-h-touch items-center justify-between gap-3 rounded-md px-1 text-body hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <span className="min-w-0 text-muted-foreground">{rotulo}</span>
      <span
        className={cn(
          "stat-number shrink-0",
          tom === "neg" && "text-destructive",
          tom === "warn" && "text-warning-ink",
          tom === "pos" && "text-success"
        )}
      >
        {valor}
      </span>
    </Link>
  );
}

function ListaExpandivel({ resumo, children }: { resumo: string; children: React.ReactNode }) {
  return (
    <details className="group rounded-md border border-border-soft">
      <summary className="flex min-h-touch cursor-pointer list-none items-center justify-between gap-2 px-2 text-body [&::-webkit-details-marker]:hidden">
        <span>{resumo}</span>
        <ChevronRight className="h-4 w-4 text-muted-foreground transition-transform group-open:rotate-90" aria-hidden />
      </summary>
      <div className="border-t border-border-soft px-2 py-1.5">{children}</div>
    </details>
  );
}

export function InicioPainel({ d }: { d: Inicio }) {
  const r = d.recebimentos;
  const [y, m] = d.competencia.split("-").map(Number);
  const rotuloMes = rotuloDaCompetencia(d.competencia);
  const mesQS = `mes=${d.competencia}`;
  const relRecebimentos = exportacaoDoMes("recebimentos", y, m).tela;
  const totalAlertas = d.alertas.coerencia.length + d.alertas.cadastro.length;

  return (
    <section aria-label="Resumo do dia" className="mb-6 space-y-3">
      <h2 className="text-caption font-semibold uppercase tracking-[0.14em] text-muted-foreground">
        Hoje · {formatDateBR(d.hoje)} · mês de {rotuloMes}
      </h2>

      {/* 1. Recebimentos: caixa × competência, a receber, atrasados */}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Bloco titulo="Recebido no mês" base="por data de pagamento">
          <Numero href={relRecebimentos} valor={formatBRL(r.recebidoNoMes)} tom="pos"
            rotulo="cobranças pagas dentro do mês, de qualquer competência" />
          <div className="space-y-0.5 text-caption text-muted-foreground">
            <p className="flex justify-between gap-2"><span>do próprio mês</span><span className="stat-number">{formatBRL(r.ponte.referentePagoNoMes)}</span></p>
            <p className="flex justify-between gap-2"><span>recuperação de atrasados</span><span className="stat-number">{formatBRL(r.recuperacaoInadimplentes)}</span></p>
            {r.adiantamentos > 0 ? (
              <p className="flex justify-between gap-2"><span>adiantamentos</span><span className="stat-number">{formatBRL(r.adiantamentos)}</span></p>
            ) : null}
            <p className="flex justify-between gap-2"><span>+ outros recebimentos</span><span className="stat-number">{formatBRL(r.outrosRecebimentos.total)}</span></p>
          </div>
        </Bloco>
        <Bloco titulo="Recebido referente ao mês" base="competência">
          <Numero href={`/cobrancas?${mesQS}&st=PAID`} valor={formatBRL(r.recebidoReferenteAoMes)}
            rotulo={`de ${formatBRL(r.esperado)} esperados · inclui parciais`} />
          {r.referenteDetalhe.pagoDepois > 0 ? (
            <p className="text-caption text-muted-foreground">
              {formatBRL(r.referenteDetalhe.pagoDepois)} pagos depois do mês
            </p>
          ) : null}
        </Bloco>
        <Bloco titulo="A receber no mês" base="ainda no prazo">
          <Numero href={`/cobrancas?${mesQS}&st=UPCOMING`} valor={formatBRL(r.aindaAberto)}
            rotulo="saldo das cobranças do mês que ainda não venceram" />
        </Bloco>
        <Bloco titulo="Atrasados" base="saldo vencido">
          <Numero href="/inadimplencia" valor={formatBRL(d.atrasados.total)} tom={d.atrasados.total > 0 ? "neg" : undefined}
            rotulo={`${d.atrasados.clientes.length} cliente(s) · ${formatBRL(d.atrasados.doMes)} do mês · ${formatBRL(d.atrasados.anteriores)} de meses anteriores`} />
          {d.atrasados.clientes.length > 0 ? (
            <ListaExpandivel resumo="Quem e quanto">
              <ul className="divide-y divide-border-soft">
                {d.atrasados.clientes.slice(0, 15).map((c) => (
                  <li key={c.clientId}>
                    <Link href={`/clientes/${c.clientId}`} className="flex min-h-touch items-center justify-between gap-2 text-body hover:underline">
                      <span className="min-w-0 truncate">
                        {c.nome}
                        {c.mesesAnteriores ? <span className="text-caption text-muted-foreground"> · meses anteriores</span> : null}
                      </span>
                      <span className="stat-number shrink-0 text-destructive">{formatBRL(c.saldo)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
              {d.atrasados.clientes.length > 15 ? (
                <Link href="/inadimplencia" className="block py-1 text-caption underline">
                  Ver os {d.atrasados.clientes.length} em Inadimplência
                </Link>
              ) : null}
            </ListaExpandivel>
          ) : null}
        </Bloco>
      </div>

      {/* 2. Hoje, despesas e folha */}
      <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
        <Bloco titulo="Vencimentos de hoje">
          <Linha href={`/cobrancas?${mesQS}&${filtroVencimentoDeHoje(d.hoje)}`}
            rotulo={`A receber (${d.hojeReceber.length})`}
            valor={formatBRL(d.hojeReceber.reduce((s, x) => s + x.saldo, 0))} />
          <Linha href={`/despesas?${mesQS}&status=pendente`}
            rotulo={`A pagar (${d.hojePagar.length})`}
            valor={formatBRL(d.hojePagar.reduce((s, x) => s + x.saldo, 0))}
            tom={d.hojePagar.length > 0 ? "warn" : undefined} />
          {d.hojeReceber.length + d.hojePagar.length > 0 ? (
            <ListaExpandivel resumo="Ver a lista de hoje">
              <ul className="divide-y divide-border-soft text-body">
                {d.hojeReceber.map((v) => (
                  <li key={`r-${v.id}`}>
                    <Link href={v.href} className="flex min-h-touch items-center justify-between gap-2 hover:underline">
                      <span className="min-w-0 truncate">↓ {v.nome}</span>
                      <span className="stat-number shrink-0 text-success">{formatBRL(v.saldo)}</span>
                    </Link>
                  </li>
                ))}
                {d.hojePagar.map((v) => (
                  <li key={`p-${v.id}`}>
                    <Link href={v.href} className="flex min-h-touch items-center justify-between gap-2 hover:underline">
                      <span className="min-w-0 truncate">↑ {v.nome}{v.descricao ? ` · ${v.descricao}` : ""}</span>
                      <span className="stat-number shrink-0 text-destructive">{formatBRL(v.saldo)}</span>
                    </Link>
                  </li>
                ))}
              </ul>
            </ListaExpandivel>
          ) : (
            <p className="text-caption text-muted-foreground">Nada vence hoje.</p>
          )}
        </Bloco>

        <Bloco titulo="Contas a pagar" base="por status">
          <Linha href={`/despesas?${mesQS}&status=pago`}
            rotulo={`Pagas no mês (${d.despesas.pagas.quantidade})`}
            valor={formatBRL(d.despesas.pagas.total)} tom="pos" />
          <Linha href={`/despesas?${mesQS}&status=pendente`}
            rotulo={`A vencer em 7 dias (${d.despesas.aVencerSemana.quantidade})`}
            valor={formatBRL(d.despesas.aVencerSemana.total)} tom="warn" />
          <Linha href="/despesas?status=todas_vencidas"
            rotulo={`Vencidas, todos os meses (${d.despesas.vencidas.quantidade})`}
            valor={formatBRL(d.despesas.vencidas.total)}
            tom={d.despesas.vencidas.total > 0 ? "neg" : undefined} />
          {d.despesas.vencidas.mesesAnteriores.quantidade > 0 ? (
            <p className="text-caption text-muted-foreground">
              {d.despesas.vencidas.mesesAnteriores.quantidade} de meses anteriores ·{" "}
              {formatBRL(d.despesas.vencidas.mesesAnteriores.total)}
            </p>
          ) : null}
        </Bloco>

        <Bloco titulo="Próxima folha" base={`referente a ${rotuloDaCompetencia(d.folha.competencia)}`}>
          <Numero href={d.folha.href} valor={formatBRL(d.folha.valor)}
            rotulo={`${FOLHA_STATUS[d.folha.status] ?? d.folha.status}${d.folha.itens ? ` · ${d.folha.itens} item(ns)` : ""}${d.folha.paidAt ? ` · paga em ${formatDateBR(d.folha.paidAt)}` : ""}`}
            tom={d.folha.status === "PAID" ? "pos" : d.folha.status === "NAO_GERADA" ? undefined : "warn"} />
        </Bloco>
      </div>

      {/* 3. Alertas — só sinalizam */}
      <Bloco
        titulo={`Alertas (${totalAlertas})`}
        base="só sinalizam — nada é corrigido automaticamente"
        className={totalAlertas > 0 ? "border-warning/40" : undefined}
      >
        {totalAlertas === 0 ? (
          <p className="text-body text-muted-foreground">Nenhum status incoerente nem cadastro incompleto.</p>
        ) : (
          <div className="grid grid-cols-1 gap-2 lg:grid-cols-2">
            <ListaExpandivel resumo={`Status incoerente (${d.alertas.coerencia.length})`}>
              {d.alertas.coerencia.length === 0 ? (
                <p className="py-1 text-caption text-muted-foreground">Nenhum.</p>
              ) : (
                <ul className="divide-y divide-border-soft">
                  {d.alertas.coerencia.slice(0, 30).map((c) => (
                    <li key={c.clientId} className="py-1.5">
                      <Link href={`/clientes/${c.clientId}`} className="text-body font-medium hover:underline">{c.nome}</Link>
                      {c.alertas.map((a, i) => (
                        <p key={i} className={cn("text-caption", a.nivel === "alto" ? "text-destructive" : "text-muted-foreground")}>
                          {a.mensagem}
                        </p>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </ListaExpandivel>
            <ListaExpandivel resumo={`Cadastro incompleto (${d.alertas.cadastro.length})`}>
              {d.alertas.cadastro.length === 0 ? (
                <p className="py-1 text-caption text-muted-foreground">Nenhum.</p>
              ) : (
                <ul className="divide-y divide-border-soft">
                  {d.alertas.cadastro.slice(0, 50).map((c) => (
                    <li key={c.id} className="py-1.5">
                      <Link href={`/clientes/${c.id}`} className="text-body font-medium hover:underline">{c.nome}</Link>
                      <p className="text-caption text-muted-foreground">{c.pendencias.map((p) => p.mensagem).join(" · ")}</p>
                    </li>
                  ))}
                  {d.alertas.cadastro.length > 50 ? (
                    <li className="py-1 text-caption text-muted-foreground">e mais {d.alertas.cadastro.length - 50}</li>
                  ) : null}
                </ul>
              )}
            </ListaExpandivel>
          </div>
        )}
      </Bloco>
    </section>
  );
}
