"use client";

import dynamic from "next/dynamic";

// Gráfico usa medidas do navegador; mantém o carregamento sem SSR.
export const SaldoChart = dynamic(
  () => import("./saldo-chart").then((module) => module.SaldoChart),
  { ssr: false },
);
