import { ALLOWED_MODELS, simulatedAi, SIMULATED_MODEL } from "@/lib/contract-automation/catalog";

/**
 * PROVEDOR DAS RESPOSTAS PROGRESSIVAS DO CHAT (Etapa 6).
 *
 * Responses API com `stream: true`, chamada SÓ pelo servidor do Finance (a
 * chave nunca vai ao navegador). Eventos tratados conforme a documentação de
 * streaming (consulta de 15/10/2026): `response.output_text.delta`,
 * `response.refusal.delta`, `response.completed`, `response.failed`,
 * `response.incomplete` e `error`. Texto recebido durante o streaming é
 * PROVISÓRIO: só a conclusão (`response.completed`) vale como resposta, e
 * resposta do chat nunca altera o contrato.
 * Sem chave configurada: indisponível (sem resposta inventada). Na prévia local,
 * CONTRACT_CHAT_SIMULATED=1 devolve um texto rotulado como simulação.
 */

export type StreamEvent =
  | { type: "delta"; text: string }
  | { type: "refusal" }
  | { type: "done"; status: "completed" | "incomplete" | "failed"; usage: unknown; responseId: string | null; reason?: string | null }
  | { type: "error"; code: string };

export type ChatRequest = { model: string; store: false; stream: true; reasoning: { effort: "low" | "medium" | "high" }; max_output_tokens: number; instructions: string; input: { role: "user"; content: string }[] };

export type ChatProvider = { name: "openai" | "simulado" | "teste"; stream(req: ChatRequest, signal?: AbortSignal): AsyncIterable<StreamEvent> };

export type ChatConfig = { ok: true; provider: ChatProvider; model: string } | { ok: false; missing: string[] };

let teste: ChatProvider | null = null;
export function setChatProviderForTests(p: ChatProvider | null) {
  if (process.env.NODE_ENV === "production" || !process.env.VITEST) throw new Error("Só na suíte de testes.");
  teste = p;
}

export function chatConfig(env: Record<string, string | undefined> = process.env): ChatConfig {
  if (teste) return { ok: true, provider: teste, model: env.CONTRACT_CHAT_MODEL || "gpt-6.1-sol" };
  if (simulatedAi(env) || (env.CONTRACT_CHAT_SIMULATED === "1" && env.NODE_ENV !== "production")) return { ok: true, provider: simulado, model: SIMULATED_MODEL };
  const key = env.CONTRACT_CHAT_OPENAI_API_KEY?.trim();
  const model = env.CONTRACT_CHAT_MODEL?.trim() || "gpt-6.1-sol";
  const missing: string[] = [];
  if (!key) missing.push("CONTRACT_CHAT_OPENAI_API_KEY");
  if (!(ALLOWED_MODELS as readonly string[]).includes(model)) missing.push("CONTRACT_CHAT_MODEL (gpt-6.1-sol | gpt-6-astra)");
  return missing.length ? { ok: false, missing } : { ok: true, provider: openai(key!), model };
}

function openai(key: string): ChatProvider {
  return {
    name: "openai",
    async *stream(req, signal) {
      let res: Response;
      try {
        res = await fetch("https://api.openai.com/v1/responses", {
          method: "POST",
          headers: { authorization: `Bearer ${key}`, "content-type": "application/json", accept: "text/event-stream" },
          body: JSON.stringify(req),
          signal: signal ?? AbortSignal.timeout(120_000),
        });
      } catch {
        yield { type: "error", code: "PROVIDER_UNREACHABLE" };
        return;
      }
      if (!res.ok || !res.body) {
        yield { type: "error", code: `PROVIDER_HTTP_${res.status}` };
        return;
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let i: number;
          while ((i = buf.indexOf("\n\n")) >= 0) {
            const bloco = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = bloco.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim()).join("");
            if (!data || data === "[DONE]") continue;
            let ev: any;
            try {
              ev = JSON.parse(data);
            } catch {
              continue;
            }
            if (ev.type === "response.output_text.delta" && typeof ev.delta === "string") yield { type: "delta", text: ev.delta };
            else if (ev.type === "response.refusal.delta" || ev.type === "response.refusal.done") yield { type: "refusal" };
            else if (ev.type === "response.completed") yield { type: "done", status: "completed", usage: ev.response?.usage ?? null, responseId: ev.response?.id ?? null };
            else if (ev.type === "response.incomplete") yield { type: "done", status: "incomplete", usage: ev.response?.usage ?? null, responseId: ev.response?.id ?? null, reason: ev.response?.incomplete_details?.reason ?? null };
            else if (ev.type === "response.failed") yield { type: "done", status: "failed", usage: ev.response?.usage ?? null, responseId: ev.response?.id ?? null };
            else if (ev.type === "error") yield { type: "error", code: "PROVIDER_STREAM_ERROR" };
          }
        }
      } catch {
        yield { type: "error", code: "STREAM_INTERRUPTED" };
      }
    },
  };
}

const simulado: ChatProvider = {
  name: "simulado",
  async *stream(req) {
    let pergunta = "";
    try {
      pergunta = String(JSON.parse(req.input[0].content)?.pedidoDoUsuario ?? "").slice(0, 200);
    } catch {
      pergunta = "";
    }
    const texto = `[Simulação local — nenhum modelo de IA foi chamado.] Pergunta recebida: “${pergunta}”. Com o provedor configurado, a resposta analisaria o documento e as fontes deste dossiê, citando os trechos por local (ex.: corpo §12), sem alterar o contrato.`;
    for (const parte of texto.match(/.{1,40}(\s|$)/g) ?? [texto]) {
      await new Promise((r) => setTimeout(r, 120));
      yield { type: "delta", text: parte };
    }
    yield { type: "done", status: "completed", usage: null, responseId: null };
  },
};
