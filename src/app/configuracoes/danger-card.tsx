"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter,
} from "@/components/ui/dialog";
import { limparSistemaAction, previaLimpezaAction } from "@/lib/actions/limpar-sistema";
import { FRASE_DE_CONFIRMACAO } from "@/lib/limpar-sistema-meta";
import { AlertTriangle, Trash2 } from "lucide-react";

type Previa = {
  nomeWorkspace: string;
  apagar: { tabela: string; registros: number }[];
  manter: { tabela: string; registros: number }[];
};

/**
 * ZONA DE RISCO — limpar o sistema (só ADMIN vê este cartão, e só quando a
 * flag `acao.limpar_sistema` está ligada fora de produção — plano 4.6).
 *
 * O gesto é irreversível e a tela não finge o contrário: mostra ANTES as
 * contagens por tabela (o que sai e o que fica), exige o nome do workspace,
 * a frase e a confirmação de que existe backup (com a data). O servidor
 * confere tudo de novo.
 */
export function DangerCard() {
  const [open, setOpen] = useState(false);
  const [frase, setFrase] = useState("");
  const [nome, setNome] = useState("");
  const [backupOk, setBackupOk] = useState(false);
  const [backupData, setBackupData] = useState("");
  const [previa, setPrevia] = useState<Previa | null>(null);
  const [erro, setErro] = useState<string | null>(null);
  const [feito, setFeito] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const router = useRouter();

  const pronta =
    !!previa &&
    frase.trim() === FRASE_DE_CONFIRMACAO &&
    nome.trim() === previa.nomeWorkspace.trim() &&
    backupOk &&
    !!backupData;

  function abrir() {
    setFrase(""); setNome(""); setBackupOk(false); setBackupData("");
    setErro(null); setPrevia(null); setOpen(true);
    start(async () => {
      const r = await previaLimpezaAction();
      if (r.ok) setPrevia({ nomeWorkspace: r.nomeWorkspace, apagar: r.apagar, manter: r.manter });
      else setErro(r.error);
    });
  }

  const totalApagar = previa?.apagar.reduce((s, t) => s + t.registros, 0) ?? 0;

  return (
    <Card className="mt-6 border-destructive/40">
      <CardContent className="flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="min-w-0">
          <p className="flex items-center gap-2 text-dense font-medium text-destructive">
            <AlertTriangle className="h-4 w-4 shrink-0" aria-hidden /> Zona de risco — limpar o sistema
          </p>
          <p className="mt-1 text-caption text-muted-foreground">
            Apaga TODO o movimento: clientes, cobranças, pagamentos, despesas,
            avaliações, fotografias e histórico. Ficam os usuários, a agência,
            o plano de contas, as métricas e as configurações. Sem backup
            automático e sem desfazer: faça o backup antes.
          </p>
          {feito && <p className="mt-1 text-caption font-medium text-success">{feito}</p>}
        </div>
        <Button variant="destructive" onClick={abrir}>
          <Trash2 className="mr-1.5 h-4 w-4" aria-hidden /> Limpar o sistema
        </Button>
      </CardContent>

      <Dialog open={open} onOpenChange={(v) => !pending && setOpen(v)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Apagar todos os dados do sistema?</DialogTitle>
            <DialogDescription>
              Todo o movimento é apagado agora e não há como desfazer. A
              estrutura (usuários, agência, plano de contas, métricas,
              categorias e modelos) permanece.
            </DialogDescription>
          </DialogHeader>

          {!previa && !erro && <p className="text-caption text-muted-foreground">Contando registros…</p>}

          {previa && (
            <div className="max-h-48 overflow-auto rounded border p-2 text-caption">
              <p className="font-medium text-destructive">
                Sai: {totalApagar} registro(s) em {previa.apagar.length} tabela(s)
              </p>
              <ul className="mt-1 grid grid-cols-2 gap-x-4">
                {previa.apagar.filter((t) => t.registros > 0).map((t) => (
                  <li key={t.tabela} className="flex justify-between gap-2">
                    <span className="truncate">{t.tabela}</span>
                    <span className="tabular-nums">{t.registros}</span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 font-medium">
                Fica: {previa.manter.reduce((s, t) => s + t.registros, 0)} registro(s) em{" "}
                {previa.manter.length} tabela(s) de estrutura
              </p>
            </div>
          )}

          {previa && (
            <div className="space-y-3">
              <div>
                <Label htmlFor="nome-workspace-limpeza">
                  Digite o nome do workspace: <strong>{previa.nomeWorkspace}</strong>
                </Label>
                <Input
                  id="nome-workspace-limpeza"
                  value={nome}
                  onChange={(e) => setNome(e.target.value)}
                  autoComplete="off"
                />
              </div>
              <div>
                <Label htmlFor="frase-limpeza">
                  Digite <strong>{FRASE_DE_CONFIRMACAO}</strong>
                </Label>
                <Input
                  id="frase-limpeza"
                  value={frase}
                  onChange={(e) => setFrase(e.target.value)}
                  placeholder={FRASE_DE_CONFIRMACAO}
                  autoComplete="off"
                />
              </div>
              <div className="flex flex-wrap items-center gap-2 text-caption">
                <input
                  id="backup-limpeza"
                  type="checkbox"
                  checked={backupOk}
                  onChange={(e) => setBackupOk(e.target.checked)}
                />
                <Label htmlFor="backup-limpeza">Confirmo que existe backup feito em</Label>
                <Input
                  aria-label="Data do backup"
                  type="date"
                  className="w-auto"
                  value={backupData}
                  onChange={(e) => setBackupData(e.target.value)}
                />
              </div>
            </div>
          )}
          {erro && <p className="mt-1.5 text-caption text-destructive">{erro}</p>}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => setOpen(false)}>
              Cancelar
            </Button>
            <Button
              type="button"
              variant="destructive"
              disabled={!pronta || pending}
              onClick={() =>
                start(async () => {
                  const r = await limparSistemaAction({
                    frase: frase.trim(),
                    nomeWorkspace: nome.trim(),
                    backupConfirmado: backupOk,
                    backupData,
                  });
                  if (r.ok) {
                    setOpen(false);
                    setFeito(
                      `Sistema limpo: ${r.registrosApagados} registro(s) apagado(s) em ${r.tabelasApagadas} tabela(s); estrutura preservada (${r.estrutura.tabelas} tabelas).`
                    );
                    router.refresh();
                  } else {
                    setErro(r.error);
                  }
                })
              }
            >
              {pending ? "Aguarde…" : "Apagar tudo agora"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
