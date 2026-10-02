// Local module used via Vitest alias to replace "obsidian" imports during tests.

import { dump as yamlDump, load as yamlLoad } from "js-yaml";
import { vi } from "vitest";

// Provides better type safety than using `any` or `Partial`.
interface MockDropdownComponent {
  addOption(value: string, display: string): this;
  setValue(value: string): this;
  onChange(callback: (value: string) => void): this;
}

// --- DOM Element Enhancements & Creators ---
/**
 * Enhances a standard HTMLElement with Obsidian-specific methods like .createDiv(),
 * .setText(), .addClass(), etc., for fluent DOM building in tests.
 */
function enhanceElement<T extends HTMLElement>(el: T): T {
  (el as any).addClass = function (...classes: string[]) {
    this.classList.add(...classes);
    return this;
  };
  (el as any).setText = function (text: string) {
    this.textContent = text;
    return this;
  };
  (el as any).setAttr = function (attr: string, value: string) {
    this.setAttribute(attr, value);
    return this;
  };
  (el as any).createEl = function (
    tag: keyof HTMLElementTagNameMap,
    options?:
      | string
      | {
          cls?: string;
          text?: string;
          attr?: Record<string, any>;
          value?: string;
        },
  ) {
    const newEl = document.createElement(tag);
    if (typeof options === "string") {
      newEl.className = options;
    } else if (options) {
      if (options.cls) newEl.className = options.cls;
      if (options.text) newEl.textContent = options.text;
      if (options.attr) {
        for (const [key, value] of Object.entries(options.attr)) {
          newEl.setAttribute(key, String(value));
        }
      }
      if (options.value && tag === "option") {
        (newEl as HTMLOptionElement).value = options.value;
      }
    }
    this.appendChild(newEl);
    return enhanceElement(newEl);
  };
  (el as any).createDiv = function (
    options?: string | { cls?: string; text?: string; attr?: Record<string, any> },
  ) {
    return (this as any).createEl("div", options);
  };
  (el as any).createSpan = function (
    options?: string | { cls?: string; text?: string; attr?: Record<string, any> },
  ) {
    return (this as any).createEl("span", options);
  };
  return el;
}

/**
 * Creates a new, enhanced div element. This function is exported for modules
 * that might import it, but more importantly, it's attached to the global scope.
 */
export function createDiv(options?: string | { cls?: string; text?: string }): HTMLElement {
  const div = document.createElement("div");
  if (typeof options === "string") {
    div.className = options;
  } else if (options) {
    if (options.cls) div.className = options.cls;
    if (options.text) div.textContent = options.text;
  }
  return enhanceElement(div);
}

(globalThis as any).createDiv = createDiv;

// --- YAML & Path Helpers ---
export function parseYaml(src: string): any {
  try {
    const v = yamlLoad(src);
    // For empty content, mirror Obsidian-style behavior: treat as empty object.
    if (v === undefined || v === null) return {};
    // For valid YAML, return as-is.
    return v;
  } catch (e) {
    // js-yaml v5 throws on empty/blank input ("expected a document, but the input is empty"),
    // but Obsidian's parseYaml returns null for empty/blank input (never throws).
    // Handle v5 incompatibility here so tests match real Obsidian behavior.
    if (!src || src.trim() === "") return {};
    // On invalid YAML, throw to mirror Obsidian behavior so production try/catch paths execute.
    throw e;
  }
}
export function stringifyYaml(obj: any): string {
  try {
    return yamlDump(obj, { lineWidth: 120 });
  } catch {
    return "";
  }
}

/**
 * Mirror of Obsidian's normalizePath for tests: convert backslashes to slashes,
 * collapse duplicate slashes, trim, and remove trailing slash except for root.
 */
export function normalizePath(p: string): string {
  if (p == null) return "";
  let s = String(p).trim().replace(/\\/g, "/");
  s = s.replace(/\/{2,}/g, "/");
  if (s.length > 1) s = s.replace(/\/+$/, "");
  return s;
}

// --- Controllable Mock Functions ---
export const prepareFuzzySearch = vi.fn().mockImplementation((query: string) => {
  const lowerQuery = query.toLowerCase();
  return (text: string) => {
    const lowerText = text.toLowerCase();
    const index = lowerText.indexOf(lowerQuery);
    if (index > -1) {
      return {
        score: 1,
        matches: [[index, index + lowerQuery.length]],
      };
    }
    return null;
  };
});
export class Modal {
  app: unknown;
  // Make these actual DOM elements for robust testing
  containerEl: HTMLElement;
  modalEl: any;
  contentEl: any;
  titleEl: any;
  scope: any = { register: () => {} };

  constructor(app?: unknown) {
    this.app = app;
    // Use document (from JSDOM) to create real elements
    this.containerEl = document.createElement("div");
    this.modalEl = enhanceElement(document.createElement("div"));
    this.contentEl = enhanceElement(document.createElement("div"));
    this.contentEl.empty = function () {
      while (this.firstChild) {
        this.removeChild(this.firstChild);
      }
    };
    this.titleEl = document.createElement("h2");
    this.titleEl.setText = function (text: string) {
      this.textContent = text;
    };
    this.modalEl.appendChild(this.titleEl);
    this.modalEl.appendChild(this.contentEl);
    this.containerEl.appendChild(this.modalEl);
  }
  onOpen() {}
  onClose() {}

  open() {
    this.onOpen();
  }
  close() {
    this.onClose();
  }
}

export class ButtonComponent {
  buttonEl: HTMLButtonElement;
  constructor(containerEl: HTMLElement) {
    this.buttonEl = document.createElement("button");
    containerEl.appendChild(this.buttonEl);
  }

  // All configuration methods must return `this` to support chaining.
  setDisabled(disabled: boolean): this {
    this.buttonEl.disabled = disabled;
    return this;
  }

  setButtonText(text: string): this {
    this.buttonEl.textContent = text;
    return this;
  }

  onClick(cb: (evt: MouseEvent) => void): this {
    this.buttonEl.addEventListener("click", cb);
    return this;
  }

  // Add other common methods for robustness
  setIcon(_icon: string): this {
    return this;
  }

  setTooltip(_tooltip: string): this {
    return this;
  }

  setCta(): this {
    this.buttonEl.classList.add("mod-cta");
    return this;
  }

  // Add missing ButtonComponent methods used by BaseModal
  setWarning(): this {
    this.buttonEl.classList.add("mod-warning");
    return this;
  }
}

export class Scope {
  private handlers: Array<() => void> = [];
  register(_mods: string[], _key: string, _cb: (e: unknown) => unknown) {
    this.handlers.push(() => {});
  }
}

// NOTE: Component must be defined only once
export class Component {
  private children: { unload?: () => void }[] = [];
  private domUnsub: Array<() => void> = [];
  private callbacks: Array<() => void> = [];
  private loaded = false;

  addChild<T extends { unload?: () => void }>(child: T): T {
    this.children.push(child);
    return child;
  }

  load(): void {
    this.loaded = true;
    this.onload();
  }

  unload(): void {
    if (!this.loaded) return;
    this.loaded = false;
    this.onunload();
    for (const cb of this.callbacks) cb();
    this.callbacks = [];
  }

  /** Register a callback to run on unload (mirrors Obsidian's Component.register). */
  register(cb: () => void): void {
    this.callbacks.push(cb);
  }

  registerDomEvent(el: HTMLElement, evt: string, handler: EventListener) {
    el.addEventListener(evt, handler);
    this.domUnsub.push(() => el.removeEventListener(evt, handler));
  }

  registerEvent(_evt: any) {
    // Mock implementation - return a no-op function for unregistration
    return () => {};
  }

  onload(): void {
    // Override in subclasses
  }

  onunload(): void {
    // Use block body to avoid implicit return.
    this.children.forEach((child) => {
      child.unload?.();
    });
    this.children = [];

    this.domUnsub.forEach((fn) => {
      fn();
    });
    this.domUnsub = [];
  }
}

export class Vault {
  adapter = {
    _files: new Map<string, string>(),
    _data: new Map<string, ArrayBuffer>(),

    exists: async (path: string): Promise<boolean> => {
      return this.adapter._files.has(path);
    },
    mkdir: async (_path: string): Promise<void> => {
      // no-op for tests
    },
    write: async (path: string, data: string = ""): Promise<void> => {
      this.adapter._files.set(path, data);
    },
    read: async (path: string): Promise<string> => {
      return this.adapter._files.get(path) ?? "";
    },
    remove: async (path: string): Promise<void> => {
      this.adapter._files.delete(path);
    },
    list: async (_path: string): Promise<{ files: string[]; folders: string[] }> => {
      // very simple implementation for tests
      return { files: Array.from(this.adapter._files.keys()), folders: [] };
    },
    writeBinary: async (path: string, data: ArrayBuffer): Promise<void> => {
      this.adapter._data.set(path, data);
    },
    readBinary: async (path: string): Promise<ArrayBuffer> => {
      return this.adapter._data.get(path) ?? new ArrayBuffer(0);
    },
    rename: async (from: string, to: string): Promise<void> => {
      const v = this.adapter._files.get(from);
      if (v !== undefined) {
        this.adapter._files.delete(from);
        this.adapter._files.set(to, v);
      }
    },
    stat: async (path: string): Promise<Stat | null> => {
      if (this.adapter._files.has(path)) {
        return { type: "file", mtime: Date.now() };
      }
      return null;
    },
    append: async (path: string, data: string): Promise<void> => {
      const prev = this.adapter._files.get(path) ?? "";
      this.adapter._files.set(path, prev + data);
    },
  };
  getAllLoadedFiles = () => [] as unknown[];
  on = (_evt: string, _cb: (...args: any[]) => any) => () => {};
  getAbstractFileByPath = (path: string) => {
    if (this.adapter._files.has(path)) {
      const f = new TFile();
      f.path = path;
      return f;
    }
    return null;
  };
  createFolder = (_path: string) => Promise.resolve();

  create = async (path: string, content: string): Promise<TFile> => {
    await this.adapter.write(path, content);
    const f = new TFile();
    f.path = path;
    return f;
  };

  read = async (file: TFile): Promise<string> => {
    return this.adapter.read(file.path);
  };

  modify = async (file: TFile, content: string): Promise<void> => {
    await this.adapter.write(file.path, content);
  };

  getRoot = (): TFolder => {
    const root = new TFolder();
    root.path = "";
    return root;
  };

  getAllFolders = (): TFolder[] => {
    const folderPaths = new Set<string>();
    for (const path of this.adapter._files.keys()) {
      let current = "";
      const segments = path.split("/").slice(0, -1);
      for (const segment of segments) {
        current = current ? `${current}/${segment}` : segment;
        folderPaths.add(current);
      }
    }
    return Array.from(folderPaths).map((p) => {
      const folder = new TFolder();
      folder.path = p;
      folder.name = p.split("/").pop() || "";
      return folder;
    });
  };
}

export class App {
  keymap = {
    stack: [] as Scope[],
    pushScope: (s: Scope) => this.keymap.stack.push(s),
    popScope: (_s: Scope) => {
      this.keymap.stack.pop();
    },
  };

  workspace = {
    containerEl: (globalThis as any).document?.body ?? {},
    on: (_name: string, _cb: (...args: any[]) => any) => {
      // return offref-like function
      return () => {};
    },
    offref: (_ref: any) => {
      // no-op
    },
    getActiveFile: vi.fn(),
    openLinkText: vi.fn(),
    activeLeaf: {
      view: {
        containerEl: {
          doc: document,
        },
      },
    },
  };

  vault = new Vault();

  fileManager = {
    processFrontMatter: vi.fn(),
  };

  metadataCache = {
    getFileCache: (_file: any): CachedMetadata | null => {
      // minimal stub; specific tests override via createAppMock
      return null;
    },
    on: (_name: string, _cb: (...args: any[]) => any) => {
      // no-op subscription
      return () => {};
    },
  };
}

export class Notice {
  message: string;
  timeout: number;
  constructor(message?: string, timeout?: number) {
    this.message = ""; // Initialize property first
    this.timeout = timeout ?? 0;
    // Delegate to the method so spies will be triggered.
    if (message) {
      this.setMessage(message);
    }
  }
  setMessage(msg: string) {
    this.message = msg;
  }
  hide(): void {
    // no-op for tests
  }
}

export class Setting {
  settingEl: HTMLElement;
  nameEl: HTMLElement;
  controlEl: HTMLElement;
  infoEl: HTMLElement;

  private _disabled = false;
  private _onClick: (() => void)[] = [];

  constructor(containerEl: HTMLElement) {
    this.settingEl = document.createElement("div");
    (this.settingEl as any).addClass = function (cls: string) {
      this.classList.add(cls);
    };

    this.nameEl = document.createElement("div");
    this.controlEl = document.createElement("div");
    this.infoEl = document.createElement("div");

    containerEl.appendChild(this.settingEl);
    this.settingEl.appendChild(this.nameEl);
    this.settingEl.appendChild(this.controlEl);
    this.settingEl.appendChild(this.infoEl);
  }

  setName(name: string): this {
    this.nameEl.textContent = name;
    return this;
  }

  setDesc(desc: string | DocumentFragment): this {
    if (typeof desc === "string") {
      this.infoEl.textContent = desc;
    } else {
      this.infoEl.textContent = "";
      this.infoEl.appendChild(desc);
    }
    return this;
  }

  addButton(cb: (btn: ButtonComponent) => void): this {
    cb(new ButtonComponent(this.controlEl));
    return this;
  }

  addDropdown(cb: (dropdown: MockDropdownComponent) => void): this {
    const selectEl = document.createElement("select");
    this.controlEl.appendChild(selectEl);

    const api: MockDropdownComponent = {
      addOption: (value: string, display: string) => {
        const opt = document.createElement("option");
        opt.value = value;
        opt.textContent = display;
        selectEl.appendChild(opt);
        return api;
      },
      setValue: (value: string) => {
        selectEl.value = value;
        return api;
      },
      onChange: (fn: (value: string) => void) => {
        selectEl.addEventListener("change", () => fn(selectEl.value));
        return api;
      },
    };

    cb(api);
    return this;
  }

  addToggle(
    cb: (toggle: { setValue(v: boolean): any; onChange(fn: (v: boolean) => void): any }) => void,
  ): this {
    const input = document.createElement("input");
    input.type = "checkbox";
    this.controlEl.appendChild(input);

    const api = {
      setValue: (v: boolean) => {
        input.checked = v;
        return api;
      },
      onChange: (fn: (v: boolean) => void) => {
        input.addEventListener("change", () => fn(input.checked));
        return api;
      },
    };

    cb(api);
    return this;
  }

  addText(
    cb: (text: {
      inputEl: HTMLInputElement;
      setValue(v: string): any;
      onChange(fn: (v: string) => void): any;
      setPlaceholder(p: string): any;
    }) => void,
  ): this {
    const input = document.createElement("input");
    this.controlEl.appendChild(input);

    const api = {
      inputEl: input,
      setValue: (v: string) => {
        input.value = v;
        return api;
      },
      onChange: (fn: (v: string) => void) => {
        input.addEventListener("input", () => fn(input.value));
        return api;
      },
      setPlaceholder: (p: string) => {
        input.placeholder = p;
        return api;
      },
    };

    cb(api);
    return this;
  }

  addTextArea(
    cb: (text: {
      inputEl: HTMLTextAreaElement;
      setValue(v: string): any;
      onChange(fn: (v: string) => void): any;
      setPlaceholder(p: string): any;
    }) => void,
  ): this {
    const input = document.createElement("textarea");
    this.controlEl.appendChild(input);

    const api = {
      inputEl: input,
      setValue: (v: string) => {
        input.value = v;
        return api;
      },
      onChange: (fn: (v: string) => void) => {
        input.addEventListener("input", () => fn(input.value));
        return api;
      },
      setPlaceholder: (p: string) => {
        input.placeholder = p;
        return api;
      },
    };

    cb(api);
    return this;
  }

  addExtraButton(cb: (btn: ButtonComponent) => void): this {
    cb(new ButtonComponent(this.controlEl));
    return this;
  }

  // Minimal realistic behavior for various fluent methods:

  setDisabled(disabled: boolean): this {
    this._disabled = disabled;
    if (disabled) {
      this.settingEl.classList.add("is-disabled");
    } else {
      this.settingEl.classList.remove("is-disabled");
    }
    return this;
  }

  setButtonText(_text: string): this {
    return this;
  }

  setIcon(_icon: string): this {
    return this;
  }

  setTooltip(_tooltip: string): this {
    return this;
  }

  setWarning(): this {
    this.settingEl.classList.add("mod-warning");
    return this;
  }

  setCta(): this {
    this.settingEl.classList.add("mod-cta");
    return this;
  }

  onClick(cb: () => void): this {
    this._onClick.push(cb);
    this.settingEl.addEventListener("click", () => {
      if (!this._disabled) cb();
    });
    return this;
  }

  // Kept for compatibility with code using .inputEl/.selectEl directly.
  inputEl: any = {
    setAttr: () => {},
  };

  selectEl: any = {
    setAttr: () => {},
  };
}

/* ------------------------------------------------------------------ */
/*      Additional Obsidian surface stubs for src + adapterTypes      */
/* ------------------------------------------------------------------ */

export interface Stat {
  type: "file" | "folder";
  mtime?: number;
}

export interface DataAdapter {
  exists(path: string, _recursive?: boolean): Promise<boolean>;
  mkdir(path: string): Promise<void>;
  write(path: string, data: string): Promise<void>;
  read(path: string): Promise<string>;
  remove(path: string): Promise<void>;
  list(path: string): Promise<{ files: string[]; folders: string[] }>;
  stat(path: string): Promise<Stat | null>;
}

export interface Command {
  id: string;
  name: string;
  callback?: () => void;
  checkCallback?: (checking: boolean) => boolean | void;
}

export interface PluginManifest {
  id: string;
}

export type CachedMetadata = {
  frontmatter?: Record<string, unknown>;
  // add other fields lazily as needed
};

export type Debouncer<TArgs extends any[] = any[], TResult = void> = (...args: TArgs) => TResult;

export type EventRef = any;

export class TextComponent {
  inputEl: HTMLInputElement = document.createElement("input");
  setValue(_v: string): this {
    return this;
  }
  onChange(_cb: (value: string) => void): this {
    return this;
  }
}

export class TextAreaComponent {
  inputEl: HTMLTextAreaElement = document.createElement("textarea");
  setValue(_v: string): this {
    return this;
  }
  onChange(_cb: (value: string) => void): this {
    return this;
  }
}

export const MarkdownRenderer = {
  render: async (
    _app: any,
    _src: string,
    _containerEl: HTMLElement,
    _path: string,
  ): Promise<void> => {
    // no-op for tests
  },
};

// Minimal file item classes used by services
export class TAbstractFile {
  path = "";
  name = "";
  vault: any = {};
  parent: TFolder | null = null;
}
export class TFile extends TAbstractFile {
  extension = "";
  basename = "";
  parent: TFolder | null = null;
  stat = { mtime: 0, ctime: 0, size: 0 };
}
export class TFolder extends TAbstractFile {
  children: TAbstractFile[] = [];
  parent: TFolder | null = null;
  isRoot = () => this.parent === null;
}

// Helpers used by services
export function debounce<T extends (...args: unknown[]) => unknown>(
  fn: T,
  wait: number,
  immediate = false,
): T & { cancel: () => void } {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const wrapped = function (this: unknown, ...args: unknown[]) {
    const later = () => {
      timeout = null;
      if (!immediate) (fn as any).apply(this, args);
    };
    const callNow = immediate && !timeout;
    if (timeout) clearTimeout(timeout);
    timeout = setTimeout(later, wait);
    if (callNow) (fn as any).apply(this, args);
  } as unknown as T & { cancel: () => void };
  (wrapped as any).cancel = () => {
    if (timeout) {
      clearTimeout(timeout);
      timeout = null;
    }
  };
  return wrapped;
}

export class Plugin {
  app: App;
  manifest: any;
  constructor(app: App, manifest: any) {
    this.app = app;
    this.manifest = manifest;
  }

  // Add stubs for methods called on the plugin instance
  addSettingTab(_tab: PluginSettingTab) {
    // No-op for tests
  }

  addCommand(_command: any) {
    // No-op for tests
  }

  addChild(_child: any) {
    // No-op for tests
  }

  addStatusBarItem(): HTMLElement {
    const el = document.createElement("div");
    return el;
  }

  registerEvent(_eventRef: any) {
    // No-op for tests
  }

  async loadData() {
    return {};
  }
  async saveData(_data: any) {}
}

export class PluginSettingTab {
  app: App;
  plugin: Plugin;
  constructor(app: App, plugin: Plugin) {
    this.app = app;
    this.plugin = plugin;
  }
  display(): void {
    // Mock implementation, does nothing.
  }
  hide(): void {
    // Mock implementation, does nothing. `SettingsTab` calls `super.hide()`.
  }
}

export const setIcon = vi.fn();
