const { Plugin, MarkdownView, Notice } = require("obsidian");

const defaults = {
  readonlyDirectories: ["maps", "sources", "wiki"],
  readonlyFiles: ["index.md"],
};
const marker = "wiki-readonly-protected";

function pathOf(value) {
  const path = typeof value === "string" ? value : value?.path;
  const parts = [];
  for (const part of (path || "").replace(/\\/g, "/").split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts.join("/").normalize("NFC");
}

function compile(settings) {
  function paths(key) {
    const list = settings?.[key] ?? defaults[key];
    if (!Array.isArray(list) || list.some(p => typeof p !== "string" || !pathOf(p))) {
      throw new Error("Invalid " + key);
    }
    return new Set(list.map(pathOf));
  }
  const folders = paths("readonlyDirectories");
  const files = paths("readonlyFiles");
  return value => {
    const path = pathOf(value);
    if (files.has(path)) return true;
    for (const dir of folders) {
      if (path === dir || path.startsWith(dir + "/")) return true;
    }
    return false;
  };
}

// Restore inherited methods as inherited. Don't overwrite a later plugin's wrapper.
function wrap(plugin, target, key, factory) {
  const original = target?.[key];
  if (typeof original !== "function") return;
  const own = Object.hasOwn(target, key);
  let handler = factory(original);
  function wrapped(...args) {
    return (handler || original).apply(this, args);
  }
  target[key] = wrapped;
  plugin.register(() => {
    handler = null;
    if (target[key] !== wrapped) return;
    if (own) target[key] = original;
    else delete target[key];
  });
}

module.exports = class WikiReadonly extends Plugin {
  async onload() {
    const { app } = this;
    const { vault, fileManager, workspace } = app;
    let locked;
    try {
      locked = compile(await this.loadData());
    } catch (error) {
      console.error("wiki-readonly", error);
      new Notice("Wiki 只读保护配置无效，已使用默认保护范围。");
      locked = compile(defaults);
    }

    // Guard before writes, never roll back changes reported by the file watcher.
    let nextNotice = 0;
    const protect = (target, methods, positions = [0]) => {
      for (const key of methods.split(" ")) {
        wrap(this, target, key, original => async function (...args) {
          for (const i of positions) {
            if (!locked(args[i])) continue;
            const message = "Wiki 只读保护 · 已阻止修改 " + pathOf(args[i]);
            if (Date.now() >= nextNotice) {
              new Notice(message);
              nextNotice = Date.now() + 1200;
            }
            throw new Error(message);
          }
          return original.apply(this, args);
        });
      }
    };
    protect(vault, "create createBinary createFolder modify modifyBinary append process delete trash");
    protect(fileManager, "processFrontMatter trashFile");
    protect(vault.adapter, "write writeBinary append appendBinary process mkdir remove rmdir trashSystem trashLocal");
    for (const api of [vault, vault.adapter]) {
      protect(api, "rename", [0, 1]);
      protect(api, "copy", [1]); // Allow copying out of the read-only area.
    }
    protect(fileManager, "renameFile", [0, 1]);

    // Keep navigation and history intact. Only change the mode for this vault.
    const restoreEditor = new WeakSet();
    wrap(this, MarkdownView.prototype, "setState", original => function (state, ...rest) {
      if (this.app === app && state) {
        const protectedNote = locked(state.file ?? this.file);
        if (protectedNote) {
          if (state.mode === "source" || (this.file && this.getMode() === "source")) restoreEditor.add(this);
          state = { ...state, mode: "preview" };
        } else if (restoreEditor.delete(this) && state.file) {
          state = { ...state, mode: "source" };
        }
        this.containerEl.classList.toggle(marker, protectedNote);
      }
      return original.call(this, state, ...rest);
    });

    // Also cover restored tabs, enabling the plugin mid-session and external renames.
    const pending = new WeakSet();
    let active = true;
    const refresh = () => {
      if (!active) return;
      for (const leaf of workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (!(view instanceof MarkdownView)) continue;
        const readOnly = locked(view.file);
        view.containerEl.classList.toggle(marker, readOnly);
        if (!readOnly || view.getMode() === "preview" || pending.has(view)) continue;
        const current = leaf.getViewState();
        if (current.state?.file !== view.file.path) continue;
        pending.add(view);
        restoreEditor.add(view);
        leaf.setViewState({ ...current, state: { ...current.state, mode: "preview" } })
          .catch(error => console.error("wiki-readonly", error))
          .finally(() => pending.delete(view));
      }
    };
    this.register(() => {
      active = false;
      for (const leaf of workspace.getLeavesOfType("markdown")) {
        leaf.view.containerEl.classList.remove(marker);
      }
    });
    workspace.onLayoutReady(refresh);
    for (const event of ["file-open", "active-leaf-change", "layout-change"]) {
      this.registerEvent(workspace.on(event, refresh));
    }
    this.registerEvent(vault.on("rename", refresh));
  }
};
