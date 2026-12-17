import type { TemplateVariable } from "@/lib/docx/template";

/**
 * Variáveis que o editor de mapeamento mostra. Salvar grava no RASCUNHO (a publicada é imutável),
 * então a tela precisa ler o rascunho; senão, ao recarregar, volta o mapeamento antigo do modelo e um
 * novo salvamento apaga o que só existe no rascunho (ex.: texto fixo do foro).
 * Rascunho com outro arquivo (variáveis diferentes) não é editado por aqui: mostra o modelo.
 */
export function variaveisDoEditor(modelo: unknown, rascunho: unknown): TemplateVariable[] {
  const doModelo = (Array.isArray(modelo) ? modelo : []) as TemplateVariable[];
  if (!Array.isArray(rascunho)) return doModelo;
  const doRascunho = rascunho as TemplateVariable[];
  const nomes = new Set(doModelo.map((v) => v.rawName));
  const mesmoArquivo = doRascunho.length === nomes.size && doRascunho.every((v) => nomes.has(v.rawName));
  return mesmoArquivo ? doRascunho : doModelo;
}

/**
 * A mesma tela tem dois editores do rascunho (mapeamento e Versões do modelo). Quando um salva, a página
 * revalida e o outro recebe as variáveis novas por props; o estado local criado no 1º render precisa
 * acompanhar, senão "Salvar e publicar" reenvia o snapshot antigo e desfaz o que acabou de ser salvo.
 */
export function mudouNoServidor(base: unknown, atual: unknown): boolean {
  return JSON.stringify(base) !== JSON.stringify(atual);
}

/** `updatedAt` mais novo que o da base ("" = sem rascunho, mais antigo que qualquer gravação). */
const instante = (t: string) => (t ? Date.parse(t) : Number.NEGATIVE_INFINITY);

/**
 * Estado local de um editor ligado à gravação de onde veio (`updatedAt` + conteúdo). Props de uma gravação
 * MAIS NOVA substituem estado e token juntos, e só sem edição pendente. Com edição pendente o editor mantém
 * o token antigo e o servidor recusa salvar/publicar: nunca token novo com conteúdo antigo.
 */
export function aceitaGravacaoNova(base: { updatedAt: string; conteudo: unknown }, local: unknown, recebido: string): boolean {
  return instante(recebido) > instante(base.updatedAt) && !mudouNoServidor(base.conteudo, local);
}
