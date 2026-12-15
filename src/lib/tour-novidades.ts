/**
 * TOUR "O QUE MUDOU" (reestruturação 2026-12) — lógica pura, sem React.
 *
 * Os passos apontam para a UI real por âncoras `data-tour="..."`. Cada passo
 * lista âncoras candidatas em ordem de preferência (desktop, depois celular);
 * o componente usa a primeira que estiver visível e, se nenhuma estiver,
 * mostra o passo como cartão centralizado. Nada aqui navega: o tour só
 * destaca o item de menu — trocar de página no meio do tour derrubaria o
 * estado e confundiria mais do que ajuda.
 *
 * "Já vi" fica no localStorage, por usuário, com chave VERSIONADA: um tour
 * futuro troca a versão e volta a aparecer uma vez para todo mundo. Sem
 * migration e sem coluna nova (regra da reestruturação).
 */

export const TOUR_VERSAO = "reestruturacao-2026-12";
export const TOUR_EVENTO_ABRIR = "b2c:abrir-tour-novidades";

export type PassoTour = {
  id: string;
  titulo: string;
  /** Parágrafos curtos do corpo. */
  texto: string[];
  /** Âncoras `data-tour` candidatas, em ordem de preferência. Vazio = cartão central. */
  alvos: string[];
};

export const PASSOS_TOUR: PassoTour[] = [
  {
    id: "menu",
    titulo: "Menu novo, na ordem do uso",
    texto: [
      "Os espaços agora seguem a ordem do dia a dia: Início, Mês, Clientes, Pagar, Folha, Caixa…",
      "No celular, a barra de baixo traz Início · Mês · Clientes · Pagar e o “Mais” abre todo o resto.",
    ],
    alvos: ["menu", "menu-mobile"],
  },
  {
    id: "inicio",
    titulo: "Início com números clicáveis",
    texto: [
      "Recebido no mês × referente ao mês, a receber, atrasados, vencimentos de hoje, contas a pagar, próxima folha e alertas de cadastro incompleto.",
      "Cada número abre a lista que o compõe.",
    ],
    alvos: ["area-inicio", "mobile-inicio"],
  },
  {
    id: "baixa",
    titulo: "Baixa de pagamento em um passo",
    texto: [
      "Data, valor (pode ser parcial) e forma de pagamento obrigatória — nada de Pix presumido.",
      "Cobrança que não vale para o mês sai com “Remover do mês” e fica em “Removidos do mês”, com histórico.",
    ],
    alvos: ["area-recebimentos", "mobile-recebimentos"],
  },
  {
    id: "listas",
    titulo: "Listas no formato de sempre",
    texto: [
      "Recebimentos do mês, clientes ativos (TCV - / MRR -) e quem pagou / quem falta.",
      "Botões Copiar, CSV e PDF — em Mês (Recebimentos) e em Relatórios.",
    ],
    alvos: ["area-relatorios", "mobile-recebimentos"],
  },
  {
    id: "pagar",
    titulo: "Contas a Pagar completas",
    texto: [
      "Data de pagamento, forma e fornecedor em cada conta.",
      "O filtro “Todas as vencidas” junta o que passou do prazo, de qualquer mês.",
    ],
    alvos: ["area-pagar", "mobile-pagar"],
  },
  {
    id: "folha",
    titulo: "Folha editável",
    texto: [
      "Data de pagamento e mês de referência em cada folha.",
      "Reajuste de salário guarda histórico — dá para ver quanto era e desde quando.",
    ],
    alvos: ["area-folha", "mobile-mais"],
  },
  {
    id: "modulos",
    titulo: "Módulos ocultos e grupo Avançado",
    texto: [
      "Upsell, Serviços, Planos, DRE, Regras, E-mails e Relatórios agendados saíram do menu — os dados continuam lá.",
      "Telas menos usadas ficam em “Avançado”. Para religar um módulo: Configurações → Módulos.",
    ],
    alvos: ["area-avancado", "sistema", "mobile-mais"],
  },
  {
    id: "protecoes",
    titulo: "Nada é apagado",
    texto: [
      "Cliente, cobrança e conta são cancelados ou arquivados, sempre com histórico de quem fez e quando.",
      "“Limpar o sistema” está bloqueado.",
      "Para rever este tour: menu do usuário → “Ver novidades”.",
    ],
    alvos: [],
  },
];

/** Chave do "já vi" no localStorage, por usuário. */
export function chaveTour(userId: string): string {
  return `b2c-tour-${TOUR_VERSAO}:${userId}`;
}

export type EstadoTour = { aberto: boolean; passo: number };

export type AcaoTour =
  | { tipo: "abrir" }
  | { tipo: "proximo" }
  | { tipo: "anterior" }
  | { tipo: "pular" }
  | { tipo: "concluir" };

/**
 * Transição do tour. `total` = número de passos. "Próximo" no último passo
 * conclui (fecha). "Anterior" no primeiro não faz nada. "Abrir" sempre
 * recomeça do primeiro passo.
 */
export function reduzirTour(estado: EstadoTour, acao: AcaoTour, total = PASSOS_TOUR.length): EstadoTour {
  switch (acao.tipo) {
    case "abrir":
      return { aberto: total > 0, passo: 0 };
    case "proximo":
      if (!estado.aberto) return estado;
      if (estado.passo >= total - 1) return { aberto: false, passo: 0 };
      return { aberto: true, passo: estado.passo + 1 };
    case "anterior":
      if (!estado.aberto) return estado;
      return { aberto: true, passo: Math.max(0, estado.passo - 1) };
    case "pular":
    case "concluir":
      return { aberto: false, passo: 0 };
  }
}

/** "3/8" — indicador do passo (1-based). */
export function rotuloPasso(passo: number, total = PASSOS_TOUR.length): string {
  return `${passo + 1}/${total}`;
}

export function ehUltimoPasso(passo: number, total = PASSOS_TOUR.length): boolean {
  return passo >= total - 1;
}

/** Deve abrir sozinho? Só com usuário conhecido e sem marca de "já vi". */
export function deveAbrirSozinho(userId: string | null | undefined, marca: string | null): boolean {
  return Boolean(userId) && !marca;
}
