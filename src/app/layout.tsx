import type { Metadata, Viewport } from "next";
import "./globals.css";
import "./fonts.css";
import { THEME_BOOTSTRAP } from "@/lib/privacy/browser-preferences";
import { PrivacySession } from "@/components/privacy-session";
import { AppShell } from "@/components/app-shell";
import { getCurrentUser } from "@/lib/auth/current-user";
import { effectivePermissions } from "@/lib/permissions";
import { getScopeOptions } from "@/lib/services/org-scope";

// Fontes AUTO-HOSPEDADAS em public/static/fonts (regras em ./fonts.css): sem rede no build e sem @import
// bloqueante. São os mesmos arquivos que o next/font/google baixava a cada build (Inter v20 e JetBrains
// Mono v24, SIL OFL 1.1) — o Google Fonts às vezes devolvia URLs sem extensão e o build falhava (29/10/2026).
// 02 §7.2 fixa duas famílias e só duas: Inter na interface e JetBrains Mono
// tabular em TODO número financeiro — dígitos de largura fixa é o que torna
// uma coluna de valores comparável a olho nu. `--font-display` continua
// existindo como alias da Inter para não quebrar os usos legados.
// Mesmo preload que o next/font fazia: só o subset latin de cada família.
const PRELOAD_FONTES = ["/static/fonts/inter-latin.c940764593d0.woff2", "/static/fonts/jetbrains-mono-latin.2c32b9b3ee35.woff2"] as const;

/**
 * Base absoluta da metadata. Favicon e prévia de link precisam de URL
 * ABSOLUTA para o WhatsApp, o Slack e o cliente de e-mail resolverem a
 * imagem — caminho relativo funciona no navegador e quebra fora dele.
 * Em produção a Vercel injeta o domínio; no dev cai no servidor local.
 */
const SITE_URL =
  process.env.NEXT_PUBLIC_APP_URL ??
  (process.env.VERCEL_PROJECT_PRODUCTION_URL
    ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
    : "http://localhost:3100");

const DESCRICAO =
  "B2C Finance: a plataforma financeira da B2C Gestão — clientes, contratos, cobranças, caixa, folha, relatórios e copiloto de IA.";

export const metadata: Metadata = {
  metadataBase: new URL(SITE_URL),
  // Sem `template`: as páginas já assinam o próprio título com
  // "— B2C Finance", e um sufixo automático duplicaria a marca na aba.
  title: "B2C Finance — Gestão financeira da B2C Gestão",
  description: DESCRICAO,
  applicationName: "B2C Finance",
  // Ícones da identidade "Clareza em movimento". O SVG serve o navegador
  // moderno (e troca sozinho no tema escuro); PNG e ICO ficam para quem
  // não lê SVG em favicon.
  icons: {
    icon: [
      { url: "/brand/b2c-finance/app/b2c-finance-favicon.svg", type: "image/svg+xml" },
      { url: "/brand/b2c-finance/app/b2c-finance-icon-32.png", sizes: "32x32", type: "image/png" },
      { url: "/brand/b2c-finance/app/b2c-finance-icon-16.png", sizes: "16x16", type: "image/png" },
      { url: "/brand/b2c-finance/app/b2c-finance-favicon.ico", sizes: "any" },
    ],
    apple: [{ url: "/brand/b2c-finance/app/b2c-finance-icon-180.png", sizes: "180x180" }],
  },
  openGraph: {
    type: "website",
    siteName: "B2C Finance",
    title: "B2C Finance — Gestão financeira da B2C Gestão",
    description: DESCRICAO,
    locale: "pt_BR",
    images: [
      {
        url: "/brand/b2c-finance/social/b2c-finance-compartilhamento.png",
        width: 1200,
        height: 630,
        alt: "B2C Finance",
      },
    ],
  },
  twitter: {
    card: "summary_large_image",
    title: "B2C Finance — Gestão financeira da B2C Gestão",
    description: DESCRICAO,
    images: ["/brand/b2c-finance/social/b2c-finance-compartilhamento.png"],
  },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  userScalable: true,
  viewportFit: "cover",
  // Barra do navegador no mesmo papel da tela: #F5F8FC / #0B192B.
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#F5F8FC" },
    { media: "(prefers-color-scheme: dark)", color: "#0B192B" },
  ],
};

// Aplica o tema ANTES da pintura (sem flash). O seletor de acento saiu no
// F1.13 — acento único (02 §7.2) — e este script LIMPA o data-accent que
// tenha ficado gravado em navegadores da versão anterior.
const themeScript = THEME_BOOTSTRAP;

export default async function RootLayout({ children }: { children: React.ReactNode }) {
  const cu = await getCurrentUser();
  // Escopo organizacional da barra global — some sozinho quando há só
  // uma entidade e uma agência (ver services/org-scope.ts).
  //
  // FALHA SUAVE, como o contador do sino logo abaixo: é dado de CASCA, e
  // /login nem chega a renderizar a casca. Sem o catch, um banco fora do
  // ar derrubava justamente a tela de entrada — a única que alguém abre
  // quando nada mais funciona.
  //
  // Sem usuário (telas anônimas: login, /f, /privacidade, /sobre) não há casca nem escopo a mostrar:
  // nenhuma consulta e nada de entidade/agência serializado na página pública.
  const semEscopo = { entities: [], agencies: [], multiple: false };
  const scopeOptions = cu ? await getScopeOptions().catch(() => semEscopo) : semEscopo;
  // Conjunto efetivo de permissões calculado no servidor → sidebar e menus
  // só exibem o que o usuário pode ver.
  const user = cu
    ? {
        name: cu.name,
        email: cu.email,
        role: cu.role,
        permissions: Array.from(effectivePermissions(cu)),
      }
    : null;
  // F1.19 — o sino do topo mostra quantas notificações esperam leitura.
  let naoLidas = 0;
  if (cu) {
    const { contarNaoLidas } = await import("@/lib/services/notifications");
    naoLidas = await contarNaoLidas(cu.id).catch(() => 0);
  }

  return (
    <html lang="pt-BR" suppressHydrationWarning>
      <head>
        {PRELOAD_FONTES.map((href) => (
          <link key={href} rel="preload" href={href} as="font" type="font/woff2" crossOrigin="anonymous" />
        ))}
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body className="min-h-screen font-sans antialiased">
        <PrivacySession userId={cu?.id ?? null} />
        <AppShell user={user} scopeOptions={scopeOptions} naoLidas={naoLidas}>
          {children}
        </AppShell>
      </body>
    </html>
  );
}
