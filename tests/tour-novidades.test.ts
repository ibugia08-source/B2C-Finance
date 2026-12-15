import { describe, expect, it } from "vitest";
import {
  PASSOS_TOUR,
  TOUR_VERSAO,
  chaveTour,
  deveAbrirSozinho,
  ehUltimoPasso,
  reduzirTour,
  rotuloPasso,
} from "@/lib/tour-novidades";

describe("tour de novidades — passos", () => {
  it("tem entre 6 e 9 passos, ids únicos, título e texto", () => {
    expect(PASSOS_TOUR.length).toBeGreaterThanOrEqual(6);
    expect(PASSOS_TOUR.length).toBeLessThanOrEqual(9);
    expect(new Set(PASSOS_TOUR.map((p) => p.id)).size).toBe(PASSOS_TOUR.length);
    for (const p of PASSOS_TOUR) {
      expect(p.titulo.length).toBeGreaterThan(0);
      expect(p.texto.length).toBeGreaterThan(0);
    }
  });

  it("cobre os temas da reestruturação na ordem combinada", () => {
    expect(PASSOS_TOUR.map((p) => p.id)).toEqual([
      "menu",
      "inicio",
      "baixa",
      "listas",
      "pagar",
      "folha",
      "modulos",
      "protecoes",
    ]);
  });

  it("todo passo com âncora tem alternativa de celular ou vira cartão central", () => {
    for (const p of PASSOS_TOUR) {
      if (p.alvos.length === 0) continue;
      expect(p.alvos.some((a) => a.startsWith("mobile-") || a === "menu-mobile")).toBe(true);
    }
  });

  it("explica como religar módulos e como rever o tour", () => {
    const tudo = PASSOS_TOUR.flatMap((p) => p.texto).join(" ");
    expect(tudo).toContain("Configurações → Módulos");
    expect(tudo).toContain("Ver novidades");
    expect(tudo).toMatch(/sem Pix presumido|nada de Pix presumido/);
  });
});

describe("tour de novidades — armazenamento", () => {
  it("chave versionada por usuário", () => {
    expect(TOUR_VERSAO).toBe("reestruturacao-2026-12");
    expect(chaveTour("u1")).toBe("b2c-tour-reestruturacao-2026-12:u1");
    expect(chaveTour("u1")).not.toBe(chaveTour("u2"));
  });

  it("abre sozinho só com usuário e sem marca de já visto", () => {
    expect(deveAbrirSozinho("u1", null)).toBe(true);
    expect(deveAbrirSozinho("u1", "2026-12-15T10:00:00.000Z")).toBe(false);
    expect(deveAbrirSozinho(null, null)).toBe(false);
    expect(deveAbrirSozinho(undefined, null)).toBe(false);
  });
});

describe("tour de novidades — navegação", () => {
  const total = PASSOS_TOUR.length;
  const fechado = { aberto: false, passo: 0 };

  it("abrir começa do passo 1, mesmo reaberto no meio", () => {
    expect(reduzirTour(fechado, { tipo: "abrir" })).toEqual({ aberto: true, passo: 0 });
    expect(reduzirTour({ aberto: true, passo: 4 }, { tipo: "abrir" })).toEqual({ aberto: true, passo: 0 });
  });

  it("próximo avança e conclui no último", () => {
    let e = reduzirTour(fechado, { tipo: "abrir" });
    for (let i = 1; i < total; i++) {
      e = reduzirTour(e, { tipo: "proximo" });
      expect(e).toEqual({ aberto: true, passo: i });
    }
    expect(ehUltimoPasso(e.passo)).toBe(true);
    expect(reduzirTour(e, { tipo: "proximo" })).toEqual(fechado);
  });

  it("anterior volta e não passa do primeiro", () => {
    expect(reduzirTour({ aberto: true, passo: 3 }, { tipo: "anterior" })).toEqual({ aberto: true, passo: 2 });
    expect(reduzirTour({ aberto: true, passo: 0 }, { tipo: "anterior" })).toEqual({ aberto: true, passo: 0 });
  });

  it("pular e concluir fecham de qualquer passo", () => {
    expect(reduzirTour({ aberto: true, passo: 2 }, { tipo: "pular" })).toEqual(fechado);
    expect(reduzirTour({ aberto: true, passo: total - 1 }, { tipo: "concluir" })).toEqual(fechado);
  });

  it("próximo/anterior com o tour fechado não abrem", () => {
    expect(reduzirTour(fechado, { tipo: "proximo" })).toEqual(fechado);
    expect(reduzirTour(fechado, { tipo: "anterior" })).toEqual(fechado);
  });

  it("indicador de passo 1-based", () => {
    expect(rotuloPasso(0)).toBe(`1/${total}`);
    expect(rotuloPasso(2, 8)).toBe("3/8");
    expect(ehUltimoPasso(6, 8)).toBe(false);
    expect(ehUltimoPasso(7, 8)).toBe(true);
  });
});
