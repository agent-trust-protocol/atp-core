// A small stand-in for a browser page, enough to run Agent Watch's own script
// against its own HTML without a browser or a new dependency: elements, text,
// attributes, classes, events that bubble, and the few selectors the page uses.
const VOID = new Set(['meta', 'link', 'img', 'input', 'br', 'hr', '!doctype']);
const decode = (text) => text.replace(/&(lt|gt|quot|amp);/g, (_, n) => ({ lt: '<', gt: '>', quot: '"', amp: '&' })[n]);

function parts(selector) {
  return selector.trim().split(/\s+/).map((step) => {
    const attrs = [...step.matchAll(/\[([\w-]+)(?:=([^\]]+))?\]/g)].map((m) => [m[1], m[2]]);
    const plain = step.replace(/\[[^\]]*\]/g, '');
    return { tag: /^[a-z][\w-]*/i.exec(plain)?.[0], id: /#([\w-]+)/.exec(plain)?.[1], classes: [...plain.matchAll(/\.([\w-]+)/g)].map((m) => m[1]), attrs };
  });
}
const fits = (el, p) => (!p.tag || el.tagName === p.tag) && (!p.id || el.id === p.id) && p.classes.every((c) => el.classList.contains(c))
  && p.attrs.every(([name, value]) => el.hasAttribute(name) && (value === undefined || el.getAttribute(name) === value));

class Node {
  constructor(page) { this.page = page; this.parent = null; }
  remove() { if (this.parent) { this.parent.nodes = this.parent.nodes.filter((n) => n !== this); this.parent = null; } }
}
class Text extends Node {
  constructor(page, data) { super(page); this.data = data; }
  get textContent() { return this.data; }
}
class Element extends Node {
  constructor(page, tagName) {
    super(page);
    this.tagName = tagName.toLowerCase(); this.nodes = []; this.attributes = new Map(); this.handlers = {}; this.checked = false; this.open = false; this.value = '';
    this.style = { setProperty: (name, value) => { this.style[name] = value; } };
    const names = () => (this.getAttribute('class') ?? '').split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (name) => names().includes(name),
      add: (name) => { if (!names().includes(name)) this.setAttribute('class', [...names(), name].join(' ')); },
      remove: (name) => this.setAttribute('class', names().filter((n) => n !== name).join(' ')),
      toggle: (name, force) => { const on = force ?? !names().includes(name); this.classList[on ? 'add' : 'remove'](name); return on; },
    };
    const key = (name) => `data-${name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`;
    this.dataset = new Proxy({}, { get: (_, name) => this.getAttribute(key(name)) ?? undefined, set: (_, name, value) => { this.setAttribute(key(name), value); return true; } });
  }
  setAttribute(name, value) { this.attributes.set(name, String(value)); }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  hasAttribute(name) { return this.attributes.has(name); }
  get id() { return this.getAttribute('id') ?? ''; }
  set className(value) { this.setAttribute('class', value); }
  get children() { return this.nodes.filter((n) => n instanceof Element); }
  get options() { return this.querySelectorAll('option'); }
  get previousElementSibling() { const all = this.parent.children; return all[all.indexOf(this) - 1] ?? null; }
  get textContent() { return this.nodes.map((n) => n.textContent).join(''); }
  set textContent(value) { this.replaceChildren(String(value)); }
  append(...items) { for (const item of items) { const node = item instanceof Node ? item : new Text(this.page, String(item)); node.remove(); node.parent = this; this.nodes.push(node); } }
  replaceChildren(...items) { for (const node of [...this.nodes]) node.remove(); this.append(...items); }
  contains(other) { for (let n = other; n; n = n.parent) if (n === this) return true; return false; }
  * walk() { for (const child of this.children) { yield child; yield* child.walk(); } }
  matches(selector) {
    const steps = parts(selector);
    if (!fits(this, steps.pop())) return false;
    let node = this.parent;
    while (steps.length) { const step = steps.pop(); while (node && !fits(node, step)) node = node.parent; if (!node) return false; node = node.parent; }
    return true;
  }
  querySelectorAll(selector) { return [...this.walk()].filter((el) => el.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { for (let n = this; n; n = n.parent) if (n.matches(selector)) return n; return null; }
  addEventListener(type, fn) { (this.handlers[type] ??= []).push(fn); }
  dispatch(type, init = {}) {
    const event = { type, target: this, preventDefault() { this.defaultPrevented = true; }, ...init };
    return Promise.all((function* path(node) { for (let n = node; n; n = n.parent) for (const fn of n.handlers?.[type] ?? []) yield fn(event); })(this));
  }
  click() { return this.disabled ? Promise.resolve() : this.dispatch('click'); }
  focus() { this.page.activeElement = this; }
  scrollIntoView() { this.page.scrolledTo = this; }
  getTotalLength() { return 230; }
  getComputedTextLength() { return this.textContent.length * 7; }
  getAnimations() { return []; }
  animate(frames, options) { const animation = { frames, options, el: this, cancel() {}, finished: Promise.resolve() }; this.page.animations.push(animation); return animation; }
}

/** Build a page from HTML text. Returns the document stand-in, with `animations` and `scrolledTo` for tests. */
export function pageFrom(html) {
  const page = { animations: [], activeElement: null, scrolledTo: null };
  const root = new Element(page, 'html');
  let at = root;
  for (const [token, tag] of html.matchAll(/<!--[\s\S]*?-->|<\/?([!\w-]+)[^>]*>|[^<]+/g)) {
    if (token.startsWith('<!--')) continue;
    if (!tag) { if (token.trim()) at.append(decode(token)); continue; }
    if (token.startsWith('</')) { for (let n = at; n; n = n.parent) if (n.tagName === tag.toLowerCase()) { at = n.parent ?? root; break; } continue; }
    if (tag.toLowerCase() === 'html' || tag.toLowerCase() === '!doctype') continue;
    const el = new Element(page, tag);
    for (const [, name, value] of token.slice(tag.length + 1).matchAll(/([\w:-]+)(?:="([^"]*)")?/g)) el.setAttribute(name, decode(value ?? ''));
    for (const flag of ['hidden', 'disabled']) el[flag] = el.hasAttribute(flag);
    if (el.hasAttribute('value')) el.value = el.getAttribute('value');
    at.append(el);
    if (!VOID.has(tag.toLowerCase()) && !token.endsWith('/>')) at = el;
  }
  return Object.assign(page, {
    documentElement: root,
    getElementById: (id) => root.querySelector(`#${id}`),
    querySelectorAll: (selector) => root.querySelectorAll(selector),
    createElement: (tag) => new Element(page, tag),
    createElementNS: (_, tag) => new Element(page, tag),
  });
}
