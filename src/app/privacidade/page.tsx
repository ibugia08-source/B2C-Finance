import Link from "next/link";
import { PUBLIC_PRIVACY_POLICY as policy } from "@/lib/privacy/public-policy";

export const metadata = { title: "Política de Privacidade — B2C Finance" };

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-3xl space-y-8 px-5 py-10 text-body text-foreground">
      <Link href="/login" className="text-sm underline">← Voltar ao Finance</Link>
      <header className="space-y-3">
        <h1 className="text-page font-semibold">Política de Privacidade — B2C Finance</h1>
        <p className="text-sm text-muted-foreground">Atualização: {policy.revision}</p>
        <p>{policy.controller} · CNPJ {policy.document}<br />{policy.address}</p>
        <p>Contato: <a className="underline" href={`mailto:${policy.email}`}>{policy.email}</a></p>
      </header>
      {policy.sections.map((section) => (
        <section key={section.title} className="space-y-3">
          <h2 className="text-base font-semibold">{section.title}</h2>
          {section.paragraphs.map((paragraph) => <p key={paragraph}>{paragraph}</p>)}
        </section>
      ))}
      <p className="text-sm text-muted-foreground">
        Referências: <a className="underline" href="https://developers.google.com/terms/api-services-user-data-policy">Política de dados das APIs Google</a> e <a className="underline" href="https://www.gov.br/anpd/pt-br/assuntos/titular-de-dados/direito-dos-titulares">direitos dos titulares — ANPD</a>.
      </p>
    </main>
  );
}
