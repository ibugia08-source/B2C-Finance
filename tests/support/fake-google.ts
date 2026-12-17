import { createHash, randomBytes } from "crypto";
import type { GoogleHttp } from "@/lib/google/http";

/**
 * GOOGLE SIMULADO para a suíte (Etapa 3) — OAuth, Forms e Drive em memória.
 * Nenhuma chamada sai da máquina. Imita o que importa para as regras:
 *  · tokens com prazo; refresh recusável (invalid_grant); escopos concedidos;
 *  · Forms: paginação com pageToken preso ao filtro, filtro timestamp >=;
 *  · Drive com drive.file: o app só enxerga itens criados por ele ou
 *    "concedidos" (visibleToApp); IDs pré-alocados; appProperties;
 *    permissões; md5;
 *  · falhas injetáveis: timeout DEPOIS de aplicar o efeito, 5xx, 401, 403.
 */

export const CLIENT_ID = "test-client.apps.googleusercontent.com";
/** Segundo cliente OAuth (ex.: cliente separado de produção). Refresh tokens são de UM cliente. */
export const CLIENT_ID_2 = "test-client-producao.apps.googleusercontent.com";
const CLIENTES = new Set([CLIENT_ID, CLIENT_ID_2]);

type DriveItem = {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  trashed: boolean;
  visibleToApp: boolean;
  canAddChildren: boolean;
  appProperties: Record<string, string>;
  content?: Buffer;
  /** Google Docs: o que a exportação DOCX devolve (simula edição no Docs). */
  exportDocx?: Buffer;
  permissions: { role: string; type: string; emailAddress?: string; domain?: string; inherited?: boolean }[];
  version: number;
};

type FormDef = { formId: string; title: string; items: any[]; revisionId: string };
type Resp = { responseId: string; createTime: string; lastSubmittedTime: string; answers: Record<string, string[]> };

type Falha = { match: (method: string, url: string) => boolean; kind: "timeout_after" | "timeout_before" | "500" | "401" | "403_scope" | "400"; times: number };

export class FakeGoogle {
  calls: { method: string; url: string }[] = [];
  account = { sub: "google-sub-1", email: "contratos@b2c.test" };
  grantScopes: string[] | null = null; // null = concede tudo o que foi pedido
  refreshTokens = new Map<string, { valid: boolean; scopes: string[]; clientId: string }>();
  /** Próximas trocas de code SEM refresh_token (o Google pode omitir numa reconexão). */
  omitRefreshOnExchange = 0;
  /** Falha injetada na PRÓXIMA renovação (grant_type=refresh_token). */
  refreshFailure: null | "network" | "500" | "malformed_200" | "200_sem_access" | "invalid_client" | "invalid_request" = null;
  accessTokens = new Map<string, { exp: number; scopes: string[] }>();
  codes = new Map<string, { scopes: string[]; verifier?: string; challenge?: string }>();
  revoked: string[] = [];
  forms = new Map<string, FormDef>();
  responses = new Map<string, Resp[]>();
  formAccess = new Set<string>();
  drive = new Map<string, DriveItem>();
  idsGenerated = 0;
  falhas: Falha[] = [];
  pageTokens = new Map<string, { formId: string; filter: string; offset: number }>();

  // ----- preparação ---------------------------------------------------------

  /** Simula o usuário aprovando no Google: devolve o `code` para o callback. */
  approve(authUrl: string): string {
    const u = new URL(authUrl);
    const pedidos = (u.searchParams.get("scope") ?? "").split(" ");
    const scopes = this.grantScopes ? pedidos.filter((s) => this.grantScopes!.includes(s) || s === "openid" || s === "email") : pedidos;
    const code = `code_${randomBytes(6).toString("hex")}`;
    this.codes.set(code, { scopes, challenge: u.searchParams.get("code_challenge") ?? undefined });
    return code;
  }

  addForm(formId: string, title: string, questions: { id: string; title: string; kind?: "text" | "paragraph" | "date" }[]) {
    this.forms.set(formId, {
      formId, title, revisionId: `rev-${randomBytes(3).toString("hex")}`,
      items: questions.map((q) => ({
        itemId: `item-${q.id}`, title: q.title,
        questionItem: { question: { questionId: q.id, required: false, ...(q.kind === "date" ? { dateQuestion: {} } : { textQuestion: { paragraph: q.kind === "paragraph" } }) } },
      })),
    });
    this.formAccess.add(formId);
    this.responses.set(formId, []);
  }

  addResponse(formId: string, r: { id: string; at: string; created?: string; answers: Record<string, string> }) {
    const list = this.responses.get(formId)!;
    const i = list.findIndex((x) => x.responseId === r.id);
    const row: Resp = {
      responseId: r.id,
      createTime: r.created ?? (i >= 0 ? list[i].createTime : r.at),
      lastSubmittedTime: r.at,
      answers: Object.fromEntries(Object.entries(r.answers).map(([k, v]) => [k, [v]])),
    };
    if (i >= 0) list[i] = row; // edição: mesmo responseId
    else list.push(row);
  }

  addFolder(p: { id?: string; name: string; parent?: string; visible?: boolean; canAddChildren?: boolean; permissions?: DriveItem["permissions"] }) {
    const id = p.id ?? `fld_${randomBytes(8).toString("hex")}`;
    this.drive.set(id, {
      id, name: p.name, mimeType: "application/vnd.google-apps.folder", parents: p.parent ? [p.parent] : [], trashed: false,
      visibleToApp: p.visible ?? true, canAddChildren: p.canAddChildren ?? true, appProperties: {},
      permissions: p.permissions ?? [{ role: "owner", type: "user", emailAddress: "dono@b2c.test" }], version: 1,
    });
    return id;
  }

  addFile(p: { name: string; parent: string; mimeType: string; content?: Buffer; visible?: boolean }) {
    const id = `fil_${randomBytes(8).toString("hex")}`;
    this.drive.set(id, {
      id, name: p.name, mimeType: p.mimeType, parents: [p.parent], trashed: false, visibleToApp: p.visible ?? true, canAddChildren: false,
      appProperties: {}, content: p.content, permissions: [{ role: "owner", type: "user", emailAddress: "dono@b2c.test", inherited: true }], version: 3,
    });
    return id;
  }

  fail(match: (method: string, url: string) => boolean, kind: Falha["kind"], times = 1) {
    this.falhas.push({ match, kind, times });
  }

  expireAccessTokens() {
    for (const v of this.accessTokens.values()) v.exp = 0;
  }

  revokeAllAtGoogle() {
    for (const v of this.refreshTokens.values()) v.valid = false;
    this.accessTokens.clear();
  }

  count(re: RegExp, method?: string) {
    return this.calls.filter((c) => re.test(c.url) && (!method || c.method === method)).length;
  }

  // ----- transporte ----------------------------------------------------------

  http: GoogleHttp = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    this.calls.push({ method, url });
    const f = this.falhas.find((x) => x.times > 0 && x.match(method, url));
    if (f) f.times--;
    if (f?.kind === "timeout_before") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    if (f?.kind === "500") return json(500, { error: { code: 500, status: "INTERNAL" } });
    if (f?.kind === "401") return json(401, { error: { code: 401, status: "UNAUTHENTICATED" } });
    if (f?.kind === "403_scope") return json(403, { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, { "www-authenticate": 'Bearer error="insufficient_scope"' });
    if (f?.kind === "400") return json(400, { error: { code: 400, status: "INVALID_ARGUMENT" } });
    const res = await this.route(method, url, init);
    if (f?.kind === "timeout_after") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
    return res;
  };

  private auth(init: RequestInit, scope: RegExp): Response | null {
    const h = (init.headers ?? {}) as Record<string, string>;
    const tok = (h.authorization ?? "").replace(/^Bearer /, "");
    const t = this.accessTokens.get(tok);
    if (!t || t.exp < Date.now()) return json(401, { error: { code: 401, status: "UNAUTHENTICATED" } });
    if (!t.scopes.some((s) => scope.test(s))) return json(403, { error: { code: 403, status: "PERMISSION_DENIED", details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }, { "www-authenticate": 'Bearer error="insufficient_scope"' });
    return null;
  }

  private emitir(scopes: string[]) {
    const access = `at_${randomBytes(12).toString("hex")}`;
    this.accessTokens.set(access, { exp: Date.now() + 3600_000, scopes });
    return access;
  }

  private async route(method: string, url: string, init: RequestInit): Promise<Response> {
    const u = new URL(url);
    // ----- OAuth
    if (u.host === "oauth2.googleapis.com" && u.pathname === "/token") {
      const b = new URLSearchParams(String(init.body));
      const cliente = b.get("client_id") ?? "";
      if (!CLIENTES.has(cliente)) return json(401, { error: "invalid_client" });
      if (b.get("grant_type") === "authorization_code") {
        const c = this.codes.get(b.get("code") ?? "");
        if (!c) return json(400, { error: "invalid_grant" });
        this.codes.delete(b.get("code")!);
        if (c.challenge && createHash("sha256").update(b.get("code_verifier") ?? "").digest("base64url") !== c.challenge) return json(400, { error: "invalid_grant" });
        const idToken = [b64({ alg: "none" }), b64({ iss: "https://accounts.google.com", aud: cliente, sub: this.account.sub, email: this.account.email, email_verified: true, exp: Math.floor(Date.now() / 1000) + 3600 }), "sig"].join(".");
        if (this.omitRefreshOnExchange > 0) {
          this.omitRefreshOnExchange--;
          return json(200, { access_token: this.emitir(c.scopes), expires_in: 3599, scope: c.scopes.join(" "), token_type: "Bearer", id_token: idToken });
        }
        const refresh = `rt_${randomBytes(12).toString("hex")}`;
        this.refreshTokens.set(refresh, { valid: true, scopes: c.scopes, clientId: cliente });
        return json(200, { access_token: this.emitir(c.scopes), expires_in: 3599, refresh_token: refresh, scope: c.scopes.join(" "), token_type: "Bearer", id_token: idToken });
      }
      if (b.get("grant_type") === "refresh_token") {
        const falha = this.refreshFailure;
        this.refreshFailure = null;
        if (falha === "network") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
        if (falha === "500") return json(500, { error: "internal_failure" });
        if (falha === "malformed_200") return new Response("<html>proxy</html>", { status: 200, headers: { "content-type": "text/html" } });
        if (falha === "200_sem_access") return json(200, { expires_in: 3599, token_type: "Bearer" });
        if (falha === "invalid_client") return json(401, { error: "invalid_client", error_description: "The OAuth client was not found." });
        if (falha === "invalid_request") return json(400, { error: "invalid_request" });
        const r = this.refreshTokens.get(b.get("refresh_token") ?? "");
        if (!r || !r.valid) return json(400, { error: "invalid_grant", error_description: "Token has been expired or revoked." });
        // Como no Google: o refresh token só renova com o cliente que o emitiu.
        if (r.clientId !== cliente) return json(400, { error: "unauthorized_client", error_description: "Unauthorized" });
        return json(200, { access_token: this.emitir(r.scopes), expires_in: 3599, scope: r.scopes.join(" "), token_type: "Bearer" });
      }
      return json(400, { error: "unsupported_grant_type" });
    }
    if (u.host === "oauth2.googleapis.com" && u.pathname === "/revoke") {
      const t = new URLSearchParams(String(init.body)).get("token") ?? "";
      this.revoked.push(t);
      const r = this.refreshTokens.get(t);
      if (!r) return json(400, { error: "invalid_token" });
      r.valid = false;
      return json(200, {});
    }
    // ----- Forms
    if (u.host === "forms.googleapis.com") {
      const negado = this.auth(init, /forms|drive/);
      if (negado) return negado;
      const m = /^\/v1\/forms\/([^/]+)(\/responses)?$/.exec(u.pathname);
      if (!m) return json(404, { error: { code: 404 } });
      const formId = decodeURIComponent(m[1]);
      const form = this.forms.get(formId);
      if (!form || !this.formAccess.has(formId)) return json(404, { error: { code: 404, status: "NOT_FOUND" } });
      if (!m[2]) return json(200, { formId, info: { title: form.title, documentTitle: form.title }, revisionId: form.revisionId, responderUri: `https://docs.google.com/forms/d/e/x-${formId}/viewform`, items: form.items });
      const filter = u.searchParams.get("filter") ?? "";
      const size = Number(u.searchParams.get("pageSize") || 5000);
      let offset = 0;
      const pt = u.searchParams.get("pageToken");
      if (pt) {
        const st = this.pageTokens.get(pt);
        if (!st || st.formId !== formId || st.filter !== filter) return json(400, { error: { code: 400, status: "INVALID_ARGUMENT" } });
        offset = st.offset;
      }
      const from = /^timestamp >= (.+)$/.exec(filter)?.[1];
      const all = (this.responses.get(formId) ?? []).filter((r) => !from || r.lastSubmittedTime >= from);
      const page = all.slice(offset, offset + size);
      let nextPageToken: string | undefined;
      if (offset + size < all.length) {
        nextPageToken = `pt_${randomBytes(6).toString("hex")}`;
        this.pageTokens.set(nextPageToken, { formId, filter, offset: offset + size });
      }
      return json(200, {
        responses: page.map((r) => ({ responseId: r.responseId, createTime: r.createTime, lastSubmittedTime: r.lastSubmittedTime, answers: Object.fromEntries(Object.entries(r.answers).map(([q, v]) => [q, { questionId: q, textAnswers: { answers: v.map((value) => ({ value })) } }])) })),
        ...(nextPageToken ? { nextPageToken } : {}),
      });
    }
    // ----- Drive
    if (u.host === "www.googleapis.com") {
      const negado = this.auth(init, /drive/);
      if (negado) return negado;
      const p = u.pathname;
      if (p === "/drive/v3/files/generateIds") {
        this.idsGenerated++;
        return json(200, { ids: [`gen_${randomBytes(10).toString("hex")}`], space: "drive", kind: "drive#generatedIds" });
      }
      let m = /^\/drive\/v3\/files\/([^/]+)\/permissions$/.exec(p);
      if (m) {
        const it = this.visivel(decodeURIComponent(m[1]));
        if (!it) return json(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
        const herdadas = this.herdadas(it);
        return json(200, { permissions: [...it.permissions, ...herdadas].map((x) => ({ ...x, permissionDetails: [{ inherited: !!x.inherited, role: x.role, permissionType: "file" }] })) });
      }
      m = /^\/drive\/v3\/files\/([^/]+)\/export$/.exec(p);
      if (m) {
        const it = this.visivel(decodeURIComponent(m[1]));
        if (!it) return json(404, { error: { code: 404 } });
        return new Response(new Uint8Array(it.exportDocx ?? it.content ?? Buffer.from(`EXPORT-${it.id}-${it.version}`)), { status: 200 });
      }
      m = /^\/drive\/v3\/files\/([^/]+)$/.exec(p);
      if (m && method === "GET") {
        const it = this.visivel(decodeURIComponent(m[1]));
        if (!it) return json(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
        if (u.searchParams.get("alt") === "media") return new Response(new Uint8Array(it.content ?? Buffer.alloc(0)), { status: 200 });
        return json(200, this.meta(it));
      }
      if (p === "/drive/v3/files" && method === "GET") {
        const q = u.searchParams.get("q") ?? "";
        const parent = /'([^']+)' in parents/.exec(q)?.[1];
        const nome = /name = '((?:[^'\\]|\\.)*)'/.exec(q)?.[1]?.replace(/\\'/g, "'");
        const soPastas = /mimeType = 'application\/vnd\.google-apps\.folder'/.test(q);
        const ap = /appProperties has \{ key='([^']+)' and value='([^']+)' \}/.exec(q);
        let itens = [...this.drive.values()].filter((i) => i.visibleToApp && !i.trashed && (!parent || i.parents.includes(parent)));
        if (nome) itens = itens.filter((i) => i.name === nome);
        if (soPastas) itens = itens.filter((i) => i.mimeType === "application/vnd.google-apps.folder");
        if (ap) itens = itens.filter((i) => i.appProperties[ap[1]] === ap[2]);
        const size = Number(u.searchParams.get("pageSize") || 100);
        const off = Number(u.searchParams.get("pageToken")?.replace("dpt_", "") || 0);
        const page = itens.slice(off, off + size);
        return json(200, { files: page.map((i) => this.meta(i)), ...(off + size < itens.length ? { nextPageToken: `dpt_${off + size}` } : {}) });
      }
      if (p === "/drive/v3/files" && method === "POST") {
        const b = JSON.parse(String(init.body));
        return this.criar(b, undefined);
      }
      if (p === "/upload/drive/v3/files" && method === "POST") {
        const raw = Buffer.from(init.body as Uint8Array);
        const s = raw.toString("latin1");
        const ini = s.indexOf("\r\n\r\n") + 4;
        const fimMeta = s.indexOf("\r\n--", ini);
        const meta = JSON.parse(raw.subarray(ini, fimMeta).toString("utf8")); // offsets de latin1 = bytes
        const iniConteudo = s.indexOf("\r\n\r\n", fimMeta) + 4;
        const fimConteudo = s.lastIndexOf("\r\n--");
        return this.criar(meta, raw.subarray(iniConteudo, fimConteudo));
      }
    }
    return json(404, { error: { code: 404 } });
  }

  private criar(b: any, content: Buffer | undefined) {
    if (b.id && this.drive.has(b.id)) return json(409, { error: { code: 409, errors: [{ reason: "duplicate" }] } });
    const parent = b.parents?.[0];
    const pai = parent ? this.visivel(parent) : null;
    if (!pai) return json(404, { error: { code: 404, errors: [{ reason: "notFound" }] } });
    if (!pai.canAddChildren) return json(403, { error: { code: 403, errors: [{ reason: "insufficientFilePermissions" }] } });
    const id = b.id ?? `auto_${randomBytes(8).toString("hex")}`;
    const it: DriveItem = {
      id, name: b.name, mimeType: b.mimeType, parents: [parent], trashed: false, visibleToApp: true,
      canAddChildren: b.mimeType === "application/vnd.google-apps.folder", appProperties: b.appProperties ?? {}, content,
      permissions: [], version: 1,
    };
    this.drive.set(id, it);
    return json(200, this.meta(it));
  }

  /** drive.file: só o que o app criou ou recebeu. */
  private visivel(id: string) {
    const it = this.drive.get(id);
    return it && it.visibleToApp ? it : null;
  }

  private herdadas(it: DriveItem) {
    const out: DriveItem["permissions"] = [];
    let pai = it.parents[0] ? this.drive.get(it.parents[0]) : undefined;
    for (let i = 0; pai && i < 10; i++) {
      for (const p of pai.permissions) out.push({ ...p, inherited: true });
      pai = pai.parents[0] ? this.drive.get(pai.parents[0]) : undefined;
    }
    return out;
  }

  private meta(i: DriveItem) {
    const pasta = i.mimeType === "application/vnd.google-apps.folder";
    const binario = !!i.content && !i.mimeType.startsWith("application/vnd.google-apps.");
    return {
      id: i.id, name: i.name, mimeType: i.mimeType, parents: i.parents, trashed: i.trashed,
      ...(binario ? { size: String(i.content!.length), md5Checksum: createHash("md5").update(i.content!).digest("hex") } : {}),
      modifiedTime: new Date(Date.UTC(2026, 8, 1, 12) + i.version * 60_000).toISOString(), version: String(i.version), appProperties: i.appProperties,
      capabilities: { canAddChildren: pasta && i.canAddChildren, canEdit: true, canListChildren: pasta },
    };
  }
}

function b64(o: unknown) {
  return Buffer.from(JSON.stringify(o)).toString("base64url");
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
}

/** Simula uma pessoa editando o arquivo no Drive/Docs. */
export function editarNoDrive(g: FakeGoogle, id: string, novo: Buffer) {
  const it = (g as any).drive.get(id);
  it.version += 3;
  if (it.mimeType.startsWith("application/vnd.google-apps.")) it.exportDocx = novo;
  else it.content = novo;
}
