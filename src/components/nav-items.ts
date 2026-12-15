import {
  Home,
  Building2,
  Wallet,
  CalendarCheck,
  AlertTriangle,
  Receipt,
  Users,
  Handshake,
  FileBarChart,
  Settings2,
  FlaskConical,
  type LucideIcon,
} from "lucide-react";
import { estadoPadrao, type EstadoModulos } from "@/lib/modulos";

/**
 * NAVEGAÇÃO POR ESPAÇOS DE TRABALHO — fonte única (barra superior, subnav,
 * barra inferior e gaveta do mobile).
 *
 * Fase 3 (dez/2026): a antiga divisão em pilares (Hoje · Clientes ·
 * Financeiro · Comercial) virou a ordem do uso real do Israel — Início,
 * Recebimentos, Clientes, Inadimplência, Contas a Pagar, Folha, Caixa,
 * Relatórios, Comercial (Contratos, Renovações), Avançado (recolhido) e
 * Sistema. Nenhuma rota mudou; só a ordem e o agrupamento.
 *
 * pages[0] é a página principal do espaço (o clique no nome leva a ela).
 * Rotas fora do menu (/transacoes, /pessoas, /pagamentos, /receitas,
 * /acordos, /cartoes) continuam acessíveis por links contextuais.
 * Visibilidade: cada página exige a permissão de visualizar (RBAC); o
 * espaço some quando nenhuma página dele é visível.
 *
 * Fase 2 da reestruturação (dez/2026): páginas com `modulo` somem do menu
 * quando o módulo está oculto (lib/modulos.ts), INCLUSIVE para o ADMIN.
 * O grupo "Avançado" (recolhido) reúne os candidatos fracos que aguardam
 * decisão do Israel (plano, seção 12, item 4); nada nele foi ocultado.
 */

export type NavPage = {
  href: string;
  label: string;
  /** Permissão necessária para a página aparecer (catálogo em lib/permissions). */
  permission: string;
  /** Chave em lib/modulos.ts: módulo oculto → a página sai do menu. */
  modulo?: string;
};

export type NavArea = {
  key: string;
  label: string;
  /** Rótulo curto da barra inferior do mobile (fallback: label). */
  short?: string;
  icon: LucideIcon;
  /** Aparece como atalho na barra inferior do mobile. */
  primary?: boolean;
  /** Grupo recolhido por padrão (gaveta do mobile). */
  collapsed?: boolean;
  /** Chave em lib/modulos.ts: grupo oculto → a área inteira sai do menu. */
  modulo?: string;
  /** pages[0] = página principal do espaço. */
  pages: NavPage[];
};

export const NAV_AREAS: NavArea[] = [
  // Fase 3 da reestruturação (dez/2026, plano 6.1): menu na ORDEM DO USO REAL
  // do Israel — Início, Recebimentos, Clientes, Inadimplência, Contas a
  // Pagar, Folha, Caixa, Relatórios; depois Comercial, Avançado e Sistema.
  // Barra inferior do celular (`primary`): Início, Mês, Clientes, Pagar + Mais.
  {
    key: "inicio",
    label: "Início",
    icon: Home,
    primary: true,
    pages: [
      { href: "/dashboard", label: "Início", permission: "dashboard.visualizar" },
    ],
  },
  {
    key: "recebimentos",
    label: "Recebimentos",
    short: "Mês",
    icon: CalendarCheck,
    primary: true,
    pages: [
      { href: "/cobrancas", label: "Mês (Recebimentos)", permission: "recebimentos.visualizar" },
    ],
  },
  {
    key: "clientes",
    label: "Clientes",
    icon: Building2,
    primary: true,
    pages: [
      { href: "/clientes", label: "Carteira", permission: "clientes.visualizar" },
    ],
  },
  {
    key: "inadimplencia",
    label: "Inadimplência",
    short: "Atraso",
    icon: AlertTriangle,
    pages: [
      { href: "/inadimplencia", label: "Inadimplência", permission: "recebimentos.ver_inadimplencia" },
    ],
  },
  {
    key: "pagar",
    label: "Contas a Pagar",
    short: "Pagar",
    icon: Receipt,
    primary: true,
    pages: [
      { href: "/despesas", label: "Contas a Pagar", permission: "despesas.visualizar" },
    ],
  },
  {
    key: "folha",
    label: "Folha",
    icon: Users,
    pages: [
      { href: "/folha", label: "Folha", permission: "folha.visualizar" },
    ],
  },
  {
    key: "caixa",
    label: "Caixa",
    icon: Wallet,
    pages: [
      { href: "/caixa", label: "Caixa e contas", permission: "caixa.visualizar" },
      { href: "/fluxo", label: "Fluxo de caixa", permission: "caixa.visualizar" },
      { href: "/dre", label: "Resultado (DRE)", permission: "contabil.visualizar", modulo: "dre" },
    ],
  },
  {
    key: "relatorios",
    label: "Relatórios",
    short: "Relat",
    icon: FileBarChart,
    pages: [
      { href: "/relatorios", label: "Relatórios", permission: "relatorios.visualizar" },
    ],
  },
  {
    key: "comercial",
    label: "Comercial",
    short: "Com",
    icon: Handshake,
    pages: [
      { href: "/contratos", label: "Contratos", permission: "contratos.visualizar" },
      { href: "/renovacoes", label: "Renovações", permission: "clientes.visualizar" },
      { href: "/upsell", label: "Upsell", permission: "upsell.visualizar", modulo: "upsell" },
      { href: "/servicos", label: "Serviços", permission: "servicos.visualizar", modulo: "servicos" },
      { href: "/ofertas", label: "Planos", permission: "ofertas.visualizar", modulo: "planos" },
    ],
  },
  {
    // Candidatos fracos (plano 3.2): continuam visíveis, num grupo recolhido.
    // DECISÃO DO ISRAEL pendente: manter, fundir ou ocultar cada um.
    key: "avancado",
    label: "Avançado",
    short: "Avanç",
    icon: FlaskConical,
    collapsed: true,
    modulo: "avancado",
    pages: [
      { href: "/fechamento", label: "Fechamento do mês", permission: "fechamento.fechar" },
      { href: "/fechamento/fotografia", label: "Fotografia do mês", permission: "fechamento.fechar" },
      { href: "/projecoes", label: "Histórico Anual", permission: "projecoes.visualizar" },
      { href: "/comparativo", label: "Comparar meses", permission: "relatorios.visualizar" },
      { href: "/avaliacoes", label: "Avaliação mensal", permission: "clientes.visualizar" },
      { href: "/retencao", label: "Retenção", permission: "clientes.visualizar" },
      { href: "/rotina", label: "Rotina do dia", permission: "rotina.visualizar" },
      { href: "/rotina/semana", label: "Rotina da semana", permission: "rotina.visualizar" },
      { href: "/assistente", label: "Assistente IA", permission: "assistente.visualizar" },
      { href: "/notificacoes", label: "Notificações", permission: "dashboard.visualizar" },
    ],
  },
  {
    key: "sistema",
    label: "Sistema",
    icon: Settings2,
    pages: [
      { href: "/configuracoes", label: "Configurações", permission: "configuracoes.visualizar" },
      { href: "/configuracoes/emails", label: "E-mails do sistema", permission: "configuracoes.visualizar", modulo: "emails" },
      { href: "/configuracoes/relatorios", label: "Relatórios agendados", permission: "configuracoes.visualizar", modulo: "relatorios_agendados" },
      { href: "/configuracoes/observabilidade", label: "Tempos do sistema", permission: "configuracoes.editar" },
      { href: "/configuracoes/integracoes", label: "Integrações (API)", permission: "integracoes.visualizar" },
      { href: "/usuarios", label: "Usuários", permission: "usuarios.visualizar" },
      { href: "/regras", label: "Regras de Categoria", permission: "regras.visualizar", modulo: "regras" },
      { href: "/importacoes", label: "Importar Dados", permission: "importacoes.visualizar" },
    ],
  },
];

/**
 * Usuário "achatado" para a navegação: o layout do servidor calcula o conjunto
 * EFETIVO de permissões (papel + ajustes finos) e passa pronto para os client
 * components — nenhuma lógica de papel espalhada na UI.
 */
export type UserLike = {
  /** Id do usuário (chave do "já vi" do tour de novidades). */
  id?: string;
  name: string;
  email: string;
  role: string;
  permissions: string[];
  /** Estado dos módulos (lib/modulos.ts). Ausente = padrões do código. */
  modulos?: EstadoModulos;
} | null;

/** Área com as páginas já filtradas pelas permissões do usuário. */
export type VisibleArea = NavArea & {
  /** Destino do clique na área = primeira página visível. */
  href: string;
  pages: NavPage[];
};

/**
 * Filtra áreas/páginas conforme as permissões efetivas (admin vê tudo) e os
 * módulos ocultos (vale para todos, admin inclusive).
 */
export function visibleAreas(user: UserLike): VisibleArea[] {
  if (!user) return [];
  const isAdmin = user.role === "ADMIN";
  const set = new Set(user.permissions);
  const modulos = user.modulos ?? estadoPadrao();
  const visivel = (chave?: string) => !chave || modulos[chave] !== false;
  const out: VisibleArea[] = [];
  for (const area of NAV_AREAS) {
    if (!visivel(area.modulo)) continue;
    const pages = area.pages.filter(
      (p) => visivel(p.modulo) && (isAdmin || set.has(p.permission))
    );
    if (pages.length === 0) continue;
    out.push({ ...area, pages, href: pages[0].href });
  }
  return out;
}

/** A rota atual pertence a esta área? (prefixo de qualquer página dela) */
export function areaOfPath(areas: VisibleArea[], path: string): VisibleArea | undefined {
  return areas.find((a) =>
    a.pages.some((p) => path === p.href || path.startsWith(p.href + "/"))
  );
}
