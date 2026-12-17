/**
 * NOME DE QUEM ASSINA (22/10/2026) — validação compartilhada (servidor e tela).
 *
 * Incidente do sandbox: "Representante fictício da B2C" foi autorizado e a
 * Clicksign recusou o cadastro do signatário ("name não está em um formato
 * válido"). A documentação do POST /envelopes/{id}/signers exige "ao menos
 * duas palavras" e "não permite o envio de números". O Finance só conferia
 * vazio/tamanho.
 *
 * O campo é o nome da PESSOA que assina (como no documento de identidade),
 * NÃO a razão social nem a marca — o nome da empresa no contrato não muda.
 * Aceita letras (com acento), espaço simples, hífen, apóstrofo e ponto de
 * abreviação. Nada é removido nem convertido: nome fora do formato é recusado
 * com o motivo, para a pessoa corrigir.
 * Limite: a documentação não lista outros caracteres; os aceitos aqui são os
 * de nomes de pessoa — o provedor pode recusar casos que ela não descreve.
 */

export const SIGNER_NAME_HELP = "Nome da PESSOA que assina (como no documento), com nome e sobrenome — não a razão social nem a marca. Sem números.";

const PALAVRA = /^[\p{L}\p{M}]+(?:[-'’.][\p{L}\p{M}]*)*$/u;

/** Problemas do nome (vazio = válido). Não altera o valor. */
export function signerNameProblems(nome: string | null | undefined): string[] {
  const n = String(nome ?? "");
  const t = n.trim();
  if (!t) return ["Informe o nome de quem assina."];
  const out: string[] = [];
  if (t.length > 120) out.push("Nome longo demais (até 120 caracteres).");
  if (/\p{N}/u.test(t)) out.push("O nome não pode ter números (a Clicksign recusa) — ex.: “B2C”. Use o nome da pessoa, não a marca.");
  if (n !== t) out.push("Retire os espaços do início ou do fim do nome.");
  if (/\s{2,}|[^\S ]/u.test(t)) out.push("Use um espaço simples entre as palavras.");
  const palavras = t.split(" ").filter(Boolean);
  if (palavras.length < 2) out.push("Informe nome e sobrenome (ao menos duas palavras).");
  const estranhas = palavras.filter((p) => !/\p{N}/u.test(p) && !PALAVRA.test(p));
  if (estranhas.length) out.push(`Caracteres não aceitos no nome: ${[...new Set(estranhas.join("").replace(/[\p{L}\p{M}\-'’. ]/gu, ""))].join(" ") || estranhas.join(", ")}. Use só letras, espaço, hífen ou apóstrofo.`);
  return out;
}

export const signerNameValid = (nome: string | null | undefined) => signerNameProblems(nome).length === 0;
