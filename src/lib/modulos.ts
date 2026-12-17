/**
 * MÓDULOS OCULTÁVEIS — fonte única (plano de reestruturação, seções 3.2/3.3,
 * Fase 2).
 *
 * Ocultar um módulo = tirar do menu, da paleta de comandos e bloquear a
 * PÁGINA da UI com a tela "Módulo oculto". Nada mais muda: tabelas, dados,
 * código, /api/v1, /api/docs, bots, n8n, agente e crons continuam
 * funcionando. Nenhuma migration: a tabela FeatureFlag já existe.
 *
 * Precedência para decidir se um módulo está VISÍVEL:
 *   1. linha em FeatureFlag (workspace + `flag`) → `enabled` manda;
 *   2. variável de ambiente B2C_MODULOS_VISIVEIS (chaves separadas por
 *      vírgula, ou "*" para todos) → visível;
 *   3. padrão do código (`ocultoPorPadrao`).
 *
 * Este arquivo é PURO (sem banco) para poder ser usado no cliente (menu).
 * A leitura do banco mora em lib/modulos-server.ts.
 */

export type Modulo = {
  chave: string;
  nome: string;
  /** Chave na tabela FeatureFlag (ligada = visível). */
  flag: string;
  /** Rotas de PÁGINA do módulo (nunca rotas de API). */
  rotas: string[];
  ocultoPorPadrao: boolean;
  /** "grupo" só mexe no menu; as páginas continuam abertas. */
  tipo: "modulo" | "grupo";
  descricao: string;
};

export const MODULOS: Modulo[] = [
  {
    chave: "upsell", nome: "Upsell", flag: "modulo.upsell", rotas: ["/upsell"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Oportunidades de upsell. /api/v1/upsells continua ativo.",
  },
  {
    chave: "servicos", nome: "Serviços", flag: "modulo.servicos", rotas: ["/servicos"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Catálogo de serviços. Os contratos continuam usando os serviços cadastrados.",
  },
  {
    chave: "planos", nome: "Planos", flag: "modulo.planos", rotas: ["/ofertas"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Planos/ofertas comerciais.",
  },
  {
    chave: "dre", nome: "Resultado (DRE)", flag: "modulo.dre", rotas: ["/dre"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Demonstrativo de resultado. A API /api/dre continua.",
  },
  {
    chave: "regras", nome: "Regras de Categoria", flag: "modulo.regras", rotas: ["/regras"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Regras de categorização. A importação continua aplicando as regras existentes.",
  },
  {
    chave: "emails", nome: "E-mails do sistema", flag: "modulo.emails",
    rotas: ["/configuracoes/emails"], ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Prévia dos e-mails enviados pelo sistema.",
  },
  {
    chave: "relatorios_agendados", nome: "Relatórios agendados",
    flag: "modulo.relatorios_agendados", rotas: ["/configuracoes/relatorios"],
    ocultoPorPadrao: true, tipo: "modulo",
    descricao: "Agendamento de relatórios. Os scripts manuais continuam.",
  },
  {
    chave: "avancado", nome: "Grupo \"Avançado\" no menu", flag: "grupo.avancado", rotas: [],
    ocultoPorPadrao: false, tipo: "grupo",
    descricao:
      "Fechamento, Fotografia, Avaliação mensal, Retenção, Assistente IA, Notificações, " +
      "Comparar meses, Histórico Anual e Rotina. Desligar só tira o grupo do menu; as páginas continuam abertas.",
  },
];

/** Estado por chave: true = visível. */
export type EstadoModulos = Record<string, boolean>;

export function moduloPorChave(chave: string): Modulo | undefined {
  return MODULOS.find((m) => m.chave === chave);
}

/** Lê B2C_MODULOS_VISIVEIS ("upsell,dre" ou "*"). */
export function chavesDoAmbiente(valor: string | undefined): Set<string> {
  return new Set(
    (valor ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
  );
}

/**
 * Resolve o estado de cada módulo a partir das linhas de FeatureFlag
 * (flag → enabled; flag ausente = não gravada) e da variável de ambiente.
 */
export function resolverModulos(
  flags: Record<string, boolean>,
  ambiente?: string
): EstadoModulos {
  const env = chavesDoAmbiente(ambiente);
  const out: EstadoModulos = {};
  for (const m of MODULOS) {
    if (m.flag in flags) out[m.chave] = flags[m.flag] === true;
    else if (env.has("*") || env.has(m.chave)) out[m.chave] = true;
    else out[m.chave] = !m.ocultoPorPadrao;
  }
  return out;
}

/** Estado só com os padrões do código (sem banco, sem ambiente). */
export function estadoPadrao(): EstadoModulos {
  return resolverModulos({});
}

/** Chaves dos módulos/grupos ocultos no estado dado. */
export function chavesOcultas(estado: EstadoModulos): string[] {
  return MODULOS.filter((m) => estado[m.chave] === false).map((m) => m.chave);
}
