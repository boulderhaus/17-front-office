import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

/** Just enough DOM to run public/assets/signup-wizard.js against one form and its password fields. */
class FakeNode {
  childNodes: Array<FakeNode | string> = [];
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  className = "";
  type = "";
  id = "";
  textContent = "";
  listeners = new Map<string, Array<(event: unknown) => void>>();
  after: (node: FakeNode) => void = () => undefined;
  querySelector: (selector: string) => FakeNode | null = () => null;
  querySelectorAll: (selector: string) => FakeNode[] = () => [];
  constructor(readonly tagName: string) {}
  setAttribute(name: string, value: string): void { this.attributes.set(name, value); }
  getAttribute(name: string): string | null { return this.attributes.get(name) ?? null; }
  removeAttribute(name: string): void { this.attributes.delete(name); }
  addEventListener(type: string, listener: (event: unknown) => void): void { this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]); }
  append(...nodes: Array<FakeNode | string>): void { this.childNodes.push(...nodes); }
  replaceChildren(...nodes: Array<FakeNode | string>): void { this.childNodes = nodes; }
  text(): string { return this.childNodes.map((node) => typeof node === "string" ? node : node.textContent || node.text()).join(""); }
}

function load(options: { buttons: FakeNode[]; passwordLabels?: string[]; invalid?: FakeNode[]; byId?: Record<string, FakeNode>; enterNext?: FakeNode[]; window?: Record<string, unknown>; activeElement?: unknown }) {
  const form = new FakeNode("form");
  form.querySelector = (selector: string) => selector === 'button:not([type="button"])' ? options.buttons[0] ?? null : null;
  form.querySelectorAll = (selector: string) => selector === '[aria-busy="true"]' ? options.buttons.filter((button) => button.getAttribute("aria-busy") === "true") : [];
  const toggles: FakeNode[] = [];
  const inputs = (options.passwordLabels ?? []).map((label, index) => {
    const input = new FakeNode("input");
    input.id = `pw-${index}`;
    input.type = "password";
    Object.assign(input, { labels: [{ textContent: label }], form, after: (node: FakeNode) => toggles.push(node) });
    return input;
  });
  const windowListeners = new Map<string, () => void>();
  const documentListeners = new Map<string, Array<() => void>>();
  const document = {
    body: {},
    activeElement: options.activeElement ?? null,
    addEventListener: (type: string, listener: () => void) => documentListeners.set(type, [...(documentListeners.get(type) ?? []), listener]),
    createElement: (tag: string) => new FakeNode(tag),
    createTextNode: (text: string) => Object.assign(new FakeNode("#text"), { textContent: text }),
    querySelector: () => null,
    getElementById: (id: string) => options.byId?.[id] ?? null,
    querySelectorAll: (selector: string) => {
      if (selector === '.publicform input[aria-invalid="true"]') return options.invalid ?? [];
      if (selector === ".publicform .pwfield input") return inputs;
      if (selector === "form.publicform, .publicform form") return [form];
      if (selector === "form[data-busy]") return form.dataset.busy ? [form] : [];
      if (selector === "input[data-enter-next]") return options.enterNext ?? [];
      return [];
    },
  };
  // Timers run only when a test says so.
  const timers = new Map<number, () => void>();
  let lastTimer = 0;
  const setTimeout = vi.fn((run: () => void) => { timers.set(++lastTimer, run); return lastTimer; });
  const clearTimeout = (id: number) => { timers.delete(id); };
  const runTimers = () => { const due = [...timers.values()]; timers.clear(); due.forEach((run) => run()); };
  const window = Object.assign(options.window ?? {}, { addEventListener: (type: string, listener: () => void) => windowListeners.set(type, listener) });
  const code = readFileSync(fileURLToPath(new URL("../public/assets/signup-wizard.js", import.meta.url)), "utf8");
  runInNewContext(code, { document, window, Intl, setTimeout, clearTimeout, WeakMap });
  const submit = (submitter: FakeNode | null) => {
    const event = { submitter, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
    for (const listener of form.listeners.get("submit") ?? []) listener(event);
    return event.defaultPrevented;
  };
  return { form, toggles, submit, setTimeout, runTimers, window, focusin: () => (documentListeners.get("focusin") ?? []).forEach((listener) => listener()), pageshow: () => windowListeners.get("pageshow")!() };
}

function button(label: string, name?: string): FakeNode {
  const element = new FakeNode("button");
  element.append(label);
  if (name) element.setAttribute("name", name);
  return element;
}

describe("public form script", () => {
  it("drops a field's red error once the field is edited, and keeps its hint", () => {
    const email = new FakeNode("input");
    email.id = "signup-email";
    email.setAttribute("aria-invalid", "true");
    email.setAttribute("aria-describedby", "signup-email-error signup-email-hint");
    const error = Object.assign(new FakeNode("span"), { className: "fielderror", id: "signup-email-error", removed: false, remove() { this.removed = true; } });
    const hint = Object.assign(new FakeNode("span"), { className: "hint", id: "signup-email-hint", removed: false, remove() { this.removed = true; } });
    load({ buttons: [], invalid: [email], byId: { "signup-email-error": error, "signup-email-hint": hint } });
    expect(error.removed).toBe(false);
    for (const listener of email.listeners.get("input") ?? []) listener({});
    expect(email.getAttribute("aria-invalid")).toBeNull();
    expect(error.removed).toBe(true);
    expect(hint.removed).toBe(false);
    expect(email.getAttribute("aria-describedby")).toBe("signup-email-hint");
  });


  it("sends a form once and stays busy until Back, never on a timer, so a slow post can't book or charge twice", () => {
    const slot = button("9:00 AM", "start");
    const page = load({ buttons: [slot] });
    expect(page.submit(slot)).toBe(false);
    expect(slot.text()).toBe("Sending…");
    expect(slot.getAttribute("aria-busy")).toBe("true");
    // The tapped time stays enabled, so its name and value still go with the post.
    expect(slot.getAttribute("disabled")).toBeNull();
    expect(page.setTimeout).not.toHaveBeenCalled();
    expect(page.submit(slot)).toBe(true);
    // Back from the next page: ready again, with its own label.
    page.pageshow();
    expect(slot.text()).toBe("9:00 AM");
    expect(slot.getAttribute("aria-busy")).toBeNull();
    expect(page.submit(slot)).toBe(false);
  });

  it("a submit with no button to mark doesn't lock the form", () => {
    const page = load({ buttons: [] });
    expect(page.submit(null)).toBe(false);
    expect(page.form.dataset.busy).toBeUndefined();
    expect(page.submit(null)).toBe(false);
  });

  it("Return in Shop name goes on to the mobile box instead of sending the form (walk 12-03)", () => {
    const shop = new FakeNode("input");
    shop.setAttribute("data-enter-next", "signup-phone");
    const phone = Object.assign(new FakeNode("input"), { focused: false, focus() { this.focused = true; } });
    load({ buttons: [], enterNext: [shop], byId: { "signup-phone": phone } });
    const press = (key: string, isComposing = false) => {
      const event = { key, isComposing, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; } };
      for (const listener of shop.listeners.get("keydown") ?? []) listener(event);
      return event.defaultPrevented;
    };
    expect(press("a")).toBe(false);
    expect(phone.focused).toBe(false);
    // Still picking a word on the keyboard: that Return is the keyboard's own.
    expect(press("Enter", true)).toBe(false);
    expect(press("Enter")).toBe(true);
    expect(phone.focused).toBe(true);
  });

  it("in the iPhone app, the keyboard's asks wait until it settles and scroll once, never piling up (walk 12-03)", () => {
    // The Email box sits under the keyboard: 874 tall, a 307 keyboard leaves 567.
    let top = 535;
    const email = { getBoundingClientRect: () => ({ top, bottom: top + 52, height: 52 }) };
    const scrolls: number[] = [];
    const page = load({ buttons: [], activeElement: email, window: { innerHeight: 874, scrollBy: ({ top: by }: { top: number }) => { scrolls.push(by); top -= by; } } });
    const win = page.window as unknown as { __ottoKb: number; __ottoReveal: () => void };
    // The app's own script reads the height and stands down (it sees no keyboard).
    win.__ottoKb = 307;
    expect(win.__ottoKb).toBe(0);
    win.__ottoReveal();
    // The keyboard changes twice more as the bar above it comes and goes, and focus lands: still nothing has moved.
    win.__ottoKb = 330;
    win.__ottoKb = 307;
    page.focusin();
    expect(scrolls).toEqual([]);
    // Settled: one scroll, the box centred above the keyboard.
    page.runTimers();
    expect(scrolls).toEqual([535 - (567 - 52) / 2]);
    // Already in view: no more scrolling, however often the app asks.
    win.__ottoKb = 307;
    win.__ottoReveal();
    page.runTimers();
    expect(scrolls).toHaveLength(1);
    // An assignment from the app's script can't put its own scrolling back.
    win.__ottoReveal = () => scrolls.push(-1);
    win.__ottoReveal();
    page.runTimers();
    expect(scrolls).toHaveLength(1);
    // Keyboard down: nothing is waiting to scroll.
    win.__ottoKb = 330;
    win.__ottoKb = 0;
    page.runTimers();
    expect(scrolls).toHaveLength(1);
  });

  it("each Show button names its own field", () => {
    const page = load({ buttons: [], passwordLabels: ["Password", "New password", "Type it again"] });
    expect(page.toggles.map((toggle) => toggle.text())).toEqual(["Show password", "Show new password", "Show password (type it again)"]);
  });
});
