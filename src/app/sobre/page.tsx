import Link from "next/link";
import { PUBLIC_PRIVACY_POLICY as policy } from "@/lib/privacy/public-policy";

/**
 * Página inicial PÚBLICA do aplicativo (exigência do consentimento OAuth do Google): o que o B2C Finance é e o
 * que faz com o Google Forms. Só fatos já implementados — sem dado de cliente, formulário, exemplo real ou
 * promessa. Leitura anônima apenas deste caminho exato (middleware, mesmo padrão de /privacidade).
 */
export const metadata = { title: "B2C Finance — B2C Gestão" };

export default function AboutPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-8 px-5 py-10 text-body text-foreground">
      <header className="space-y-3">
        <h1 className="text-page font-semibold">B2C Finance</h1>
        <p>
          Sistema interno da {policy.controller} (CNPJ {policy.document}) para administrar clientes, atividades financeiras
          e contratos. O acesso é restrito a pessoas autorizadas da B2C, com login e permissões por função.
        </p>
      </header>
      <section className="space-y-3">
        <h2 className="text-base font-semibold">Uso do Google Forms</h2>
        <p>
          Uma pessoa autorizada da B2C pode conectar uma conta Google para que o Finance leia a estrutura e as respostas
          dos formulários selecionados por ela. As respostas entram numa lista para revisão humana e servem para
          preencher os dados de contratos; nenhum contrato é gerado sem que alguém peça.
        </p>
        <p>
          O acesso ao Google Forms é somente de leitura: o Finance não cria, altera nem apaga formulários ou respostas no
          Google. A conexão pode ser desfeita no Finance ou revogada na conta Google a qualquer momento.
        </p>
      </section>
      <nav aria-label="Links" className="flex flex-wrap gap-4 text-sm">
        <Link href="/privacidade" className="underline">Política de Privacidade</Link>
        <Link href="/login" className="underline">Entrar no Finance</Link>
      </nav>
      <p className="text-sm text-muted-foreground">
        Contato: <a className="underline" href={`mailto:${policy.email}`}>{policy.email}</a>
      </p>
    </main>
  );
}
