import { randomUUID } from "crypto";

/**
 * CLICKSIGN SIMULADO (Etapa 7) — servidor em memória com o formato da API do
 * Envelope v3 (JSON:API) usado pelo Finance. NÃO é a Clicksign: valida o
 * encanamento, as travas e a conciliação. Falhas injetáveis por rota:
 *  · `timeoutAfter`: faz o efeito e "perde" a resposta (ambíguo);
 *  · `status`: responde o código sem efeito.
 *  · `corpo` (só GET): responde 200 com esse corpo CRU (texto) no lugar do real — JSON ilegível,
 *    `{}`, `data:null`, entrada sem id… (revisão de 22/10/2026: listagem inconclusiva).
 *  · `corpoDepois`: faz o efeito e responde 200 com esse corpo CRU (resposta ilegível/incompleta de um POST);
 *  · `statusDepois`: faz o efeito e SÓ DEPOIS responde esse erro (ex.: 503 com o pedido já processado).
 * Notificação (23/10/2026, /reference/api-notificar-envelope e api-notificar-signatario): 200 com
 * `summary: [{ signer_id, notified }]`; `recusarNotificacao(ids)` devolve `notified: false` para esses
 * signatários (sem efeito para eles). `notificados(envelopeId)` conta pedidos aceitos por signatário.
 * `paginarSignatarios(n)`: a listagem de signatários sai em páginas de n, com `links.next` e
 * `meta.record_count` (como no JSON:API); `{ semNext: true }` "esquece" o `links.next`.
 * Cadastro de signatário: aplica SÓ as duas regras documentadas do `name`
 * (ao menos duas palavras; sem números) e responde 422 como no incidente de
 * 22/10/2026 — não reproduz outras validações da Clicksign real.
 */

type Rota = "create_envelope" | "list_envelopes" | "get_envelope" | "patch_envelope" | "list_documents" | "add_document" | "get_document" | "patch_document" | "list_signers" | "add_signer" | "list_requirements" | "add_requirement" | "notify" | "notify_signer" | "document_events" | "download";
export type Chamada = { method: string; url: string; path: string; headers: Record<string, string>; body: any };

export function fakeClicksign() {
  const envelopes = new Map<string, { id: string; attributes: any; documents: any[]; signers: any[]; requirements: any[]; notifications: number; notified: Map<string, number> }>();
  const chamadas: Chamada[] = [];
  const falhas = new Map<Rota, { timeoutAfter?: boolean; status?: number; corpo?: string; corpoDepois?: string; statusDepois?: number; times: number }>();
  let recusados = new Set<string>();
  let paginacao: { tamanho: number; semNext?: boolean } | null = null;
  const arquivos = new Map<string, { status: number; body: Buffer; headers?: Record<string, string> }>();
  let signEvents: { email: string; created: string }[] = [];
  const downloadHost = "https://clicksign-sandbox-content.s3.amazonaws.com";

  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/vnd.api+json", ...headers } });
  const erro = (status: number, detail = "erro simulado") => json(status, { errors: [{ status: String(status), title: "erro", detail }] });

  function falha(r: Rota): { timeoutAfter?: boolean; status?: number; corpo?: string; corpoDepois?: string; statusDepois?: number } | null {
    const f = falhas.get(r);
    if (!f || f.times <= 0) return null;
    f.times--;
    return f;
  }

  async function http(url: string, init: RequestInit): Promise<Response> {
    const u = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]));
    const body = typeof init.body === "string" ? JSON.parse(init.body) : null;
    chamadas.push({ method, url, path: u.pathname + u.search, headers, body });

    if (u.origin === downloadHost || u.hostname.endsWith(".amazonaws.com") || u.hostname === "evil.example") {
      const f = falha("download");
      if (f?.status) return new Response("x", { status: f.status });
      const a = arquivos.get(u.pathname);
      if (!a) return new Response("nao", { status: 404 });
      return new Response(new Uint8Array(a.body), { status: a.status, headers: a.headers });
    }
    if (u.origin !== "https://sandbox.clicksign.com") throw new Error(`host inesperado ${u.origin}`);
    if (headers.authorization !== "tok_sandbox_valido_1234567890") return erro(401, "token inválido");

    const p = u.pathname.replace(/^\/api\/v3/, "");
    const exec = async (r: Rota, efeito: () => Response): Promise<Response> => {
      const f = falha(r);
      if (f?.status) return erro(f.status);
      if (f?.corpo !== undefined) return new Response(f.corpo, { status: 200, headers: { "content-type": "application/vnd.api+json" } });
      const res = efeito();
      if (f?.statusDepois) return erro(f.statusDepois, "Serviço indisponível");
      if (f?.corpoDepois !== undefined) return new Response(f.corpoDepois, { status: 200, headers: { "content-type": "application/vnd.api+json" } });
      if (f?.timeoutAfter) throw new Error("timeout simulado (efeito aplicado)");
      return res;
    };
    let m: RegExpExecArray | null;
    if (method === "GET" && p === "/envelopes") {
      return exec("list_envelopes", () => {
        const nome = u.searchParams.get("filter[name]");
        const data = [...envelopes.values()].filter((e) => !nome || e.attributes.name === nome).map((e) => ({ id: e.id, type: "envelopes", attributes: e.attributes }));
        return json(200, { data, meta: { record_count: data.length } });
      });
    }
    if (method === "POST" && p === "/envelopes") {
      return exec("create_envelope", () => {
        const id = randomUUID();
        envelopes.set(id, { id, attributes: { ...body.data.attributes, status: "draft" }, documents: [], signers: [], requirements: [], notifications: 0, notified: new Map() });
        return json(201, { data: { id, type: "envelopes", attributes: envelopes.get(id)!.attributes } });
      });
    }
    if ((m = /^\/envelopes\/([^/]+)$/.exec(p))) {
      const e = envelopes.get(m[1]);
      if (!e) return erro(404);
      if (method === "GET") return exec("get_envelope", () => json(200, { data: { id: e.id, type: "envelopes", attributes: e.attributes } }));
      if (method === "PATCH")
        return exec("patch_envelope", () => {
          const st = body.data.attributes.status;
          if (!["draft", "running"].includes(st)) return erro(422, "status deve estar em: draft, running");
          if (st === "running" && (!e.documents.length || e.signers.some((s) => e.requirements.filter((r) => r.relationships.signer.data.id === s.id).length < 2))) return erro(422, "requisitos incompletos");
          e.attributes.status = st;
          return json(200, { data: { id: e.id, type: "envelopes", attributes: e.attributes } });
        });
    }
    if ((m = /^\/envelopes\/([^/]+)\/documents$/.exec(p))) {
      const e = envelopes.get(m[1]);
      if (!e) return erro(404);
      if (method === "GET") return exec("list_documents", () => json(200, { data: e.documents.map((d) => ({ id: d.id, type: "documents", attributes: { filename: d.filename, status: d.status ?? e.attributes.status } })) }));
      return exec("add_document", () => {
        const id = randomUUID();
        const b64 = String(body.data.attributes.content_base64).replace(/^data:application\/pdf;base64,/, "");
        e.documents.push({ id, filename: body.data.attributes.filename, metadata: body.data.attributes.metadata, bytes: Buffer.from(b64, "base64") });
        return json(201, { data: { id, type: "documents", attributes: { filename: body.data.attributes.filename } } });
      });
    }
    if ((m = /^\/envelopes\/([^/]+)\/documents\/([^/]+)$/.exec(p))) {
      const e = envelopes.get(m[1]);
      const d = e?.documents.find((x) => x.id === m![2]);
      if (!e || !d) return erro(404);
      if (method === "PATCH") return exec("patch_document", () => {
        if (body?.data?.type !== "documents" || body?.data?.id !== d.id || body?.data?.attributes?.status !== "canceled") return erro(422);
        if (e.attributes.status === "closed" || d.status === "closed") return erro(422);
        d.status = "canceled";
        if (e.documents.every((doc) => doc.status === "canceled")) e.attributes.status = "canceled";
        return json(200, { data: { id: d.id, type: "documents", attributes: { status: d.status } } });
      });
      return exec("get_document", () => json(200, { data: { id: d.id, type: "documents", attributes: { filename: d.filename, status: d.status ?? e.attributes.status }, links: { files: { original: `${downloadHost}/orig/${d.id}.pdf?X-Amz-Expires=299`, signed: d.signedUrl ?? `${downloadHost}/signed/${d.id}.pdf?X-Amz-Expires=299`, ...(d.semZip ? {} : { ziped: d.zipUrl ?? `${downloadHost}/zip/${d.id}.zip?X-Amz-Expires=299` }) } } } }));
    }
    if ((m = /^\/envelopes\/([^/]+)\/documents\/([^/]+)\/events$/.exec(p))) {
      return exec("document_events", () => json(200, { data: signEvents.map((s) => ({ id: randomUUID(), type: "events", attributes: { name: "sign", data: { signer: { email: s.email } }, created: s.created } })) }));
    }
    if ((m = /^\/envelopes\/([^/]+)\/signers$/.exec(p))) {
      const e = envelopes.get(m[1]);
      if (!e) return erro(404);
      if (method === "GET")
        return exec("list_signers", () => {
          const todos = e.signers.map((s) => ({ id: s.id, type: "signers", attributes: s.attributes }));
          if (!paginacao) return json(200, { data: todos });
          const n = Math.max(1, Number(u.searchParams.get("page[number]") ?? 1));
          const data = todos.slice((n - 1) * paginacao.tamanho, n * paginacao.tamanho);
          const ultima = n * paginacao.tamanho >= todos.length;
          const next = ultima || paginacao.semNext ? null : `${u.origin}${u.pathname}?page[number]=${n + 1}&page[size]=${paginacao.tamanho}`;
          return json(200, { data, links: { next }, meta: { record_count: todos.length } });
        });
      return exec("add_signer", () => {
        const nome = String(body?.data?.attributes?.name ?? "");
        if (/[0-9]/.test(nome) || nome.trim().split(/\s+/).filter(Boolean).length < 2) return erro(422, "name não está em um formato válido");
        const id = randomUUID();
        e.signers.push({ id, attributes: body.data.attributes });
        return json(201, { data: { id, type: "signers", attributes: body.data.attributes } });
      });
    }
    if ((m = /^\/envelopes\/([^/]+)\/requirements$/.exec(p))) {
      const e = envelopes.get(m[1]);
      if (!e) return erro(404);
      if (method === "GET") return exec("list_requirements", () => json(200, { data: e.requirements.map((r) => ({ id: r.id, type: "requirements", attributes: r.attributes, relationships: r.relationships })) }));
      return exec("add_requirement", () => {
        const id = randomUUID();
        e.requirements.push({ id, attributes: body.data.attributes, relationships: body.data.relationships });
        return json(201, { data: { id, type: "requirements", attributes: body.data.attributes } });
      });
    }
    if ((m = /^\/envelopes\/([^/]+)\/notifications$/.exec(p))) {
      const e = envelopes.get(m[1]);
      if (!e) return erro(404);
      return exec("notify", () => {
        e.notifications++;
        const summary = e.signers.map((s) => ({ signer_id: s.id, notified: !recusados.has(s.id) }));
        for (const x of summary) if (x.notified) e.notified.set(x.signer_id, (e.notified.get(x.signer_id) ?? 0) + 1);
        return json(200, { data: { id: randomUUID(), type: "notifications", attributes: { message: body.data.attributes.message, summary, created: new Date().toISOString() } } });
      });
    }
    if ((m = /^\/envelopes\/([^/]+)\/signers\/([^/]+)\/notifications$/.exec(p))) {
      const e = envelopes.get(m[1]);
      const s = e?.signers.find((x) => x.id === m![2]);
      if (!e || !s) return erro(404);
      return exec("notify_signer", () => {
        const ok = !recusados.has(s.id);
        if (ok) e.notified.set(s.id, (e.notified.get(s.id) ?? 0) + 1);
        return json(200, { data: { id: randomUUID(), type: "notifications", attributes: { message: body.data.attributes.message, summary: [{ signer_id: s.id, notified: ok }], created: new Date().toISOString() } } });
      });
    }
    return erro(404, `rota simulada ausente: ${method} ${p}`);
  }

  return {
    http,
    envelopes,
    chamadas,
    falhar(r: Rota, f: { timeoutAfter?: boolean; status?: number; corpo?: string; corpoDepois?: string; statusDepois?: number }, times = 1) {
      falhas.set(r, { ...f, times });
    },
    limparFalhas: () => {
      falhas.clear();
      paginacao = null;
      recusados = new Set();
    },
    recusarNotificacao(ids: string[]) {
      recusados = new Set(ids);
    },
    notificados: (envelopeId: string) => Object.fromEntries(envelopes.get(envelopeId)?.notified ?? []),
    paginarSignatarios(tamanho: number, o: { semNext?: boolean } = {}) {
      paginacao = { tamanho, ...o };
    },
    posts: (re: RegExp) => chamadas.filter((c) => c.method !== "GET" && re.test(c.path)).length,
    setSignEvents(x: { email: string; created: string }[]) {
      signEvents = x;
    },
    /** Disponibiliza o PDF assinado (com página de log → bytes diferentes) e o zip. */
    /** `semZip`: o documento não oferece o pacote (`links.files.ziped` ausente), como a API permite. */
    publicarAssinados(envelopeId: string, opts: { pdfStatus?: number; signedUrl?: string; semZip?: boolean } = {}) {
      const e = envelopes.get(envelopeId)!;
      const d = e.documents[0];
      const assinado = Buffer.concat([d.bytes, Buffer.from("\n% pagina de log Clicksign (simulada)\n")]);
      arquivos.set(`/signed/${d.id}.pdf`, { status: opts.pdfStatus ?? 200, body: assinado });
      arquivos.set(`/zip/${d.id}.zip`, { status: 200, body: Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from("zip simulado")]) });
      if (opts.signedUrl) d.signedUrl = opts.signedUrl;
      else delete d.signedUrl;
      d.semZip = !!opts.semZip;
      return assinado;
    },
  };
}
export type FakeClicksign = ReturnType<typeof fakeClicksign>;
