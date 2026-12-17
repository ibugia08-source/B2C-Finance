/**
 * DOM MÍNIMO, SÓ DE TESTE, para montar componentes com `react-dom/client` + `act` no ambiente node (o
 * projeto não tem jsdom/happy-dom e esta entrega não adiciona dependências). Cobre o que o React DOM 18/19 usa
 * ao montar/atualizar/desmontar: elementos, textos, atributos, estilo, propriedades de formulário e
 * eventos delegados na raiz (captura + bolha). Não é um navegador: layout, foco real e CSS não existem.
 *
 * Instale ANTES de importar react-dom (a detecção de recursos do React roda no carregamento do módulo).
 */

const HTML_NS = "http://www.w3.org/1999/xhtml";
type Listener = { fn: (e: any) => void; capture: boolean };

export class MiniNode {
  nodeType: number;
  nodeName: string;
  parentNode: MiniElement | null = null;
  childNodes: MiniNode[] = [];
  ownerDocument: any;
  private listeners = new Map<string, Listener[]>();
  constructor(type: number, name: string, doc: any) {
    this.nodeType = type;
    this.nodeName = name;
    this.ownerDocument = doc;
  }
  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling(): MiniNode | null {
    const s = this.parentNode?.childNodes;
    return s ? s[s.indexOf(this) + 1] ?? null : null;
  }
  appendChild<T extends MiniNode>(n: T): T {
    n.parentNode?.removeChild(n);
    this.childNodes.push(n);
    n.parentNode = this as any;
    return n;
  }
  insertBefore<T extends MiniNode>(n: T, ref: MiniNode | null): T {
    if (!ref) return this.appendChild(n);
    n.parentNode?.removeChild(n);
    const i = this.childNodes.indexOf(ref);
    this.childNodes.splice(i < 0 ? this.childNodes.length : i, 0, n);
    n.parentNode = this as any;
    return n;
  }
  removeChild<T extends MiniNode>(n: T): T {
    const i = this.childNodes.indexOf(n);
    if (i >= 0) this.childNodes.splice(i, 1);
    n.parentNode = null;
    return n;
  }
  contains(n: MiniNode | null): boolean {
    for (let x: MiniNode | null = n; x; x = x.parentNode) if (x === this) return true;
    return false;
  }
  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join("");
  }
  set textContent(v: string) {
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    if (v) this.appendChild(new MiniText(v, this.ownerDocument));
  }
  addEventListener(type: string, fn: (e: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const l = this.listeners.get(type) ?? [];
    l.push({ fn, capture });
    this.listeners.set(type, l);
  }
  removeEventListener(type: string, fn: (e: any) => void, opts?: boolean | { capture?: boolean }) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l.fn !== fn || l.capture !== capture));
  }
  /** Captura (raiz → alvo) e bolha (alvo → raiz), como no navegador. */
  dispatchEvent(e: any): boolean {
    const path: MiniNode[] = [];
    for (let x: MiniNode | null = this; x; x = x.parentNode) path.push(x);
    Object.assign(e, { target: this });
    const call = (n: MiniNode, capture: boolean) => {
      for (const l of n.listeners.get(e.type) ?? []) {
        if (l.capture !== capture || e._stop) continue;
        e.currentTarget = n;
        l.fn(e);
      }
    };
    for (const n of [...path].reverse()) call(n, true);
    if (e.bubbles !== false) for (const n of path) call(n, false);
    else call(this, false);
    return !e.defaultPrevented;
  }
}

export class MiniText extends MiniNode {
  nodeValue: string;
  constructor(v: string, doc: any) {
    super(3, "#text", doc);
    this.nodeValue = v;
  }
  get data() { return this.nodeValue; }
  override get textContent() { return this.nodeValue; }
  override set textContent(v: string) { this.nodeValue = v; }
}

export class MiniElement extends MiniNode {
  namespaceURI: string;
  attributes = new Map<string, string>();
  style: Record<string, any> = { setProperty(k: string, v: string) { (this as any)[k] = v; }, removeProperty(k: string) { delete (this as any)[k]; } };
  // Propriedades de formulário (o React as escreve como propriedade, não atributo).
  private formValue = "";
  private formDefaultValue = "";
  private valueDirty = false;
  get value(): any { return this.formValue; }
  set value(v: any) { this.formValue = String(v); this.valueDirty = true; }
  get defaultValue(): any { return this.formDefaultValue; }
  set defaultValue(v: any) { this.formDefaultValue = String(v); if (!this.valueDirty) this.formValue = String(v); }
  checked = false;
  defaultChecked = false;
  get name() { return this.getAttribute("name") ?? ""; }
  set name(v: string) { this.setAttribute("name", v); }
  selected = false;
  multiple = false;
  constructor(tag: string, doc: any, ns = HTML_NS) {
    super(1, ns === HTML_NS ? tag.toUpperCase() : tag, doc);
    this.namespaceURI = ns;
    // <select>/<option>: o React marca `option.selected` e grava `value` da opção como atributo.
    if (this.localName === "select") {
      Object.defineProperty(this, "value", {
        get: () => { const o = this.options; return (o.find((x) => x.selected) ?? o[0])?.value ?? ""; },
        set: (v: string) => { for (const x of this.options) x.selected = x.value === String(v); },
      });
    } else if (this.localName === "option") {
      Object.defineProperty(this, "value", { get: () => this.getAttribute("value") ?? this.textContent, set: (v: string) => this.setAttribute("value", v) });
      // Como no navegador: marcar uma opção de um <select> simples desmarca as outras.
      let marcada = false;
      Object.defineProperty(this, "selected", {
        get: () => marcada,
        set: (v: boolean) => {
          marcada = !!v;
          let sel: MiniNode | null = this.parentNode;
          while (sel && !(sel instanceof MiniElement && sel.localName === "select")) sel = sel.parentNode;
          if (marcada && sel instanceof MiniElement && !sel.multiple) for (const o of sel.options) if (o !== this) o.selected = false;
        },
      });
    }
  }
  get tagName() { return this.nodeName; }
  get localName() { return this.nodeName.toLowerCase(); }
  get type() { return this.attributes.get("type") ?? (this.localName === "input" ? "text" : this.localName === "button" ? "submit" : ""); }
  set type(v: string) { this.attributes.set("type", v); }
  get options() { return this.descendants().filter((n) => n.localName === "option"); }
  setAttribute(k: string, v: unknown) { this.attributes.set(k, String(v)); }
  getAttribute(k: string) { return this.attributes.has(k) ? this.attributes.get(k)! : null; }
  hasAttribute(k: string) { return this.attributes.has(k); }
  removeAttribute(k: string) { this.attributes.delete(k); }
  setAttributeNS(_ns: string | null, k: string, v: unknown) { this.setAttribute(k, v); }
  removeAttributeNS(_ns: string | null, k: string) { this.removeAttribute(k); }
  focus() { this.ownerDocument.activeElement = this; }
  blur() { if (this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = this.ownerDocument.body; }
  set innerHTML(v: string) { this.textContent = v; }
  descendants(): MiniElement[] {
    const out: MiniElement[] = [];
    const walk = (n: MiniNode) => {
      for (const c of n.childNodes) if (c instanceof MiniElement) { out.push(c); walk(c); }
    };
    walk(this);
    return out;
  }
}

class MiniEvent {
  type: string;
  bubbles: boolean;
  cancelable = true;
  defaultPrevented = false;
  timeStamp = Date.now();
  isTrusted = true;
  eventPhase = 0;
  target: any = null;
  currentTarget: any = null;
  _stop = false;
  constructor(type: string, init: { bubbles?: boolean } & Record<string, unknown> = {}) {
    this.type = type;
    this.bubbles = init.bubbles ?? true;
    Object.assign(this, init);
  }
  preventDefault() { this.defaultPrevented = true; }
  stopPropagation() { this._stop = true; }
  stopImmediatePropagation() { this._stop = true; }
}

export function installMiniDom() {
  const g = globalThis as any;
  if (g.__miniDom) return g.__miniDom as { document: any; window: any };
  const document: any = {
    nodeType: 9,
    nodeName: "#document",
    // Detecção de recursos do React (ex.: `'oninput' in document`).
    oninput: null,
    onchange: null,
    createElement: (t: string) => new MiniElement(t, document),
    createElementNS: (ns: string, t: string) => new MiniElement(t, document, ns),
    createTextNode: (v: string) => new MiniText(v, document),
    addEventListener() {},
    removeEventListener() {},
    // Foco por id (ex.: lista de pendências que leva ao campo).
    getElementById: (id: string) => document.body.descendants().find((e: MiniElement) => e.getAttribute("id") === id) ?? null,
  };
  const html = new MiniElement("html", document);
  const body = new MiniElement("body", document);
  html.appendChild(body);
  document.documentElement = html;
  document.body = body;
  document.activeElement = body;
  class HTMLIFrameElement {}
  const window: any = {
    document,
    HTMLIFrameElement,
    Event: MiniEvent,
    addEventListener() {},
    removeEventListener() {},
    getSelection: () => null,
    location: { href: "http://localhost/", origin: "http://localhost", pathname: "/", search: "", hash: "" },
  };
  window.top = window;
  window.self = window;
  window.window = window;
  g.window = window;
  g.document = document;
  g.HTMLIFrameElement = HTMLIFrameElement;
  g.IS_REACT_ACT_ENVIRONMENT = true;
  g.__miniDom = { document, window };
  return g.__miniDom as { document: any; window: any };
}

// ---------------------------------------------------------------------------
// Consultas e interações usadas pelos testes
// ---------------------------------------------------------------------------

export const all = (root: MiniElement, pred: (e: MiniElement) => boolean) => root.descendants().filter(pred);
export const byTestId = (root: MiniElement, id: string) => all(root, (e) => e.getAttribute("data-testid") === id)[0] ?? null;
export const byText = (root: MiniElement, tag: string, re: RegExp) => all(root, (e) => e.localName === tag && re.test(e.textContent))[0] ?? null;
export const byId = (root: MiniElement, id: string) => all(root, (e) => e.getAttribute("id") === id)[0] ?? null;
/** Campo do assistente: <div><label>Rótulo</label><input/></div>. */
export const fieldByLabel = (root: MiniElement, re: RegExp) => {
  const label = all(root, (e) => e.localName === "label" && re.test(e.textContent))[0];
  const box = label?.parentNode as MiniElement | null;
  return (box ? all(box, (e) => e.localName === "input" || e.localName === "select")[0] : null) ?? null;
};

export function click(el: MiniElement | null) {
  if (!el) throw new Error("elemento não encontrado para clicar");
  el.dispatchEvent(new MiniEvent("click", { button: 0 }));
}
/** Digitação: muda o valor e dispara `input` (o React trata como onChange). */
export function type(el: MiniElement | null, value: string) {
  if (!el) throw new Error("campo não encontrado para digitar");
  // Native input changes bypass React's own value tracker, just like typing in a browser.
  Object.getOwnPropertyDescriptor(MiniElement.prototype, "value")!.set!.call(el, value);
  el.dispatchEvent(new MiniEvent("input"));
}
export function choose(el: MiniElement | null, value: string) {
  if (!el) throw new Error("select não encontrado");
  el.value = value;
  el.dispatchEvent(new MiniEvent("change"));
}
export function toggle(el: MiniElement | null) {
  if (!el) throw new Error("caixa não encontrada");
  el.checked = !el.checked;
  el.dispatchEvent(new MiniEvent("click", { button: 0 }));
}
