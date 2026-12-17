import Link from "next/link";
import { formatBRL, formatDateBR } from "@/lib/format";
import { ListaCopiavel } from "@/components/lista-copiavel";
import {
  exportacaoDoMes,
  linhasRecebimentosDoMes,
  nomeComModalidade,
  ordenarClientesAtivos,
  textoClientesAtivos,
  textoPagouFalta,
  textoRecebimentosDoMes,
  totaisClientesAtivos,
  rotuloDaCompetencia,
  type ClienteAtivoLista,
  type RecebimentosParaLista,
  type SituacaoCliente,
} from "@/lib/listas-israel";

/**
 * As três LISTAS NO FORMATO DO ISRAEL (plano §6.3), lado a lado: recebimentos
 * do mês, clientes ativos ("TCV - "/"MRR - ") e quem pagou / quem falta.
 * Componente de servidor: recebe os dados prontos (fonte única) e só exibe.
 * Usado em /cobrancas (seção "Listas do mês") e em /relatorios.
 */
export function ListasDoMes({
  year,
  month,
  recebimentos,
  ativos,
  pagouFalta,
}: {
  year: number;
  month: number;
  recebimentos?: RecebimentosParaLista | null;
  ativos?: ClienteAtivoLista[] | null;
  pagouFalta?: { pagaram: SituacaoCliente[]; faltam: SituacaoCliente[] } | null;
}) {
  const comp = `${year}-${String(month).padStart(2, "0")}`;
  const rotulo = rotuloDaCompetencia(comp);
  const LIMITE = 12;

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      {recebimentos ? (
        <ListaCopiavel
          titulo={`Recebimentos — ${rotulo}`}
          descricao="Os seis números do fechamento, da mesma fonte dos cards."
          texto={textoRecebimentosDoMes(recebimentos, comp)}
          csvHref={exportacaoDoMes("recebimentos-mensal", year, month).csv}
          pdfHref={exportacaoDoMes("recebimentos-mensal", year, month).pdf}
        >
          <dl className="space-y-1.5 text-body">
            {linhasRecebimentosDoMes(recebimentos).map((l) => (
              <div key={l.chave} className="flex items-baseline justify-between gap-3">
                <dt className="text-muted-foreground">{l.rotulo}</dt>
                <dd className="stat-number">{formatBRL(l.valor)}</dd>
              </div>
            ))}
          </dl>
        </ListaCopiavel>
      ) : null}

      {ativos ? (
        <ListaCopiavel
          titulo={`Clientes ativos — ${rotulo}`}
          descricao={(() => {
            const t = totaisClientesAtivos(ativos);
            return `${t.quantidade} cliente(s) · ${t.qMrr} MRR · ${t.qTcv} TCV`;
          })()}
          texto={textoClientesAtivos(ativos, comp)}
          csvHref={exportacaoDoMes("clientes-ativos-mes", year, month).csv}
          pdfHref={exportacaoDoMes("clientes-ativos-mes", year, month).pdf}
        >
          {ativos.length === 0 ? (
            <p className="text-body text-muted-foreground">Nenhum cliente ativo no mês.</p>
          ) : (
            <ul className="space-y-1 text-body">
              {ordenarClientesAtivos(ativos).slice(0, LIMITE).map((c) => (
                <li key={c.id ?? c.nome} className="flex items-baseline justify-between gap-3">
                  <span className="min-w-0 truncate">{nomeComModalidade(c.nome, c.modalidade)}</span>
                  <span className="stat-number shrink-0">{c.valor != null ? formatBRL(c.valor) : "—"}</span>
                </li>
              ))}
              {ativos.length > LIMITE ? (
                <li className="text-caption text-muted-foreground">
                  e mais {ativos.length - LIMITE} —{" "}
                  <Link className="underline" href={exportacaoDoMes("clientes-ativos-mes", year, month).tela}>
                    ver todos
                  </Link>{" "}
                  (o “Copiar lista” leva a lista inteira)
                </li>
              ) : null}
            </ul>
          )}
        </ListaCopiavel>
      ) : null}

      {pagouFalta ? (
        <ListaCopiavel
          titulo={`Quem pagou / quem falta — ${rotulo}`}
          descricao={`${pagouFalta.pagaram.length} pagaram · ${pagouFalta.faltam.length} faltam`}
          texto={textoPagouFalta(pagouFalta, comp)}
          csvHref={exportacaoDoMes("pagou-falta-mes", year, month).csv}
          pdfHref={exportacaoDoMes("pagou-falta-mes", year, month).pdf}
        >
          {pagouFalta.faltam.length === 0 && pagouFalta.pagaram.length === 0 ? (
            <p className="text-body text-muted-foreground">Nenhuma cobrança no mês.</p>
          ) : (
            <div className="space-y-2 text-body">
              <p className="text-caption font-semibold uppercase tracking-wide text-muted-foreground">
                Faltam ({pagouFalta.faltam.length})
              </p>
              {pagouFalta.faltam.length === 0 ? (
                <p className="text-muted-foreground">Todos pagaram.</p>
              ) : (
                <ul className="space-y-1">
                  {pagouFalta.faltam.slice(0, LIMITE).map((f) => (
                    <li key={f.clientId} className="flex items-baseline justify-between gap-3">
                      <span className="min-w-0 truncate">
                        {nomeComModalidade(f.nome, f.modalidade)}
                        {f.vencimento ? (
                          <span className="text-caption text-muted-foreground"> · vence {formatDateBR(f.vencimento)}</span>
                        ) : null}
                      </span>
                      <span className="stat-number shrink-0 text-destructive">{formatBRL(f.saldo)}</span>
                    </li>
                  ))}
                  {pagouFalta.faltam.length > LIMITE ? (
                    <li className="text-caption text-muted-foreground">e mais {pagouFalta.faltam.length - LIMITE}</li>
                  ) : null}
                </ul>
              )}
              <p className="pt-1 text-caption font-semibold uppercase tracking-wide text-muted-foreground">
                Pagaram ({pagouFalta.pagaram.length})
              </p>
              <p className="text-caption text-muted-foreground">
                {pagouFalta.pagaram.length === 0
                  ? "Ninguém pagou ainda."
                  : pagouFalta.pagaram.slice(0, LIMITE).map((p) => p.nome).join(", ") +
                    (pagouFalta.pagaram.length > LIMITE ? ` e mais ${pagouFalta.pagaram.length - LIMITE}` : "")}
              </p>
            </div>
          )}
        </ListaCopiavel>
      ) : null}
    </div>
  );
}
