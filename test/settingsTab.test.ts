import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { JSDOM } from "jsdom";
import { Notice, PluginSettingTab, SuggestModal, TFolder } from "obsidian";
import { MdbaseSettingTab } from "../src/settingsTab";
import { MdbaseError } from "../src/sync/daemon";
import type { SyncSnapshot } from "../src/sync/controller";

function snapshot(overrides: Partial<SyncSnapshot> = {}): SyncSnapshot {
  const collection = {
    id: "0b6f1c1e-6f77-4a4b-9a57-7f2a1d1f0c11", name: "Project notes", root: "/vaults/notes", mode: "synced_e2e" as const, state: "ready" as const, log: "hosted" as const,
    sync: { confirmed_through: 1, head_known: 1, pending: 0, holds: 0, unresolved: 0, connection: "online" }, notices: [],
  };
  return {
    daemon: "running", error: null, collection, prefix: "", live: null, link: "open", holds: [], approvals: [], merged: [], signingIn: null, busy: null,
    status: { account: { signed_in: true, online: true, computer_name: "Laptop" }, collections: [collection] }, ...overrides,
  };
}

function createFixture(version: string, initial: SyncSnapshot = snapshot()) {
  (PluginSettingTab as unknown as { apiVersion: string }).apiVersion = version;
  const modern = version !== "1.11.4";
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  Object.assign(globalThis, { window: dom.window, document: dom.window.document });
  Object.assign(dom.window.HTMLElement.prototype, {
    createEl(this: HTMLElement, tag: string, options: Record<string, unknown> = {}) {
      const el = this.ownerDocument.createElement(tag);
      for (const [key, value] of Object.entries(options)) {
        if (key === "text") el.textContent = String(value);
        else if (key === "cls") el.className = String(value);
        else el.setAttribute(key, String(value));
      }
      this.appendChild(el);
      return el;
    },
    createDiv(this: HTMLElement, options = {}) { return this.createEl("div", options); },
    setAttr(this: HTMLElement, name: string, value: string) { this.setAttribute(name, value); },
    setText(this: HTMLElement, value: string) { this.textContent = value; },
    addClass(this: HTMLElement, ...names: string[]) { this.classList.add(...names); },
    empty(this: HTMLElement) { this.replaceChildren(); },
    isShown(this: HTMLElement) { return this.isConnected; },
  });
  const notices = (Notice as unknown as { messages: string[] }).messages;
  notices.length = 0;
  let current = initial;
  const calls: string[] = [];
  const navigation: string[] = [];
  const listeners = new Set<() => void>();
  const controller = {
    get snapshot() { return current; },
    subscribe(listener: () => void) { listeners.add(listener); return () => listeners.delete(listener); },
    refresh: async () => { calls.push("refresh"); },
    signIn: async () => { calls.push("signIn"); },
    signOut: async () => { calls.push("signOut"); },
    disconnect: async () => { calls.push("disconnect"); },
  };
  const opened: string[] = [];
  const cleanups: (() => void)[] = [];
  const plugin = {
    register(cleanup: () => void) { cleanups.push(cleanup); },
    settings: { validateOnSave: true, validateOnOpen: true, showNoticeOnSave: true, interopEnabled: true, linkSuggestions: true, mdbaseAppPath: "" },
    saveSettings: async () => undefined,
    syncController: controller,
    openWorkspace: async (destination: string) => { navigation.push("workspace"); opened.push(destination); },
  };
  const folder = (path: string) => Object.assign(new TFolder(), { path, name: path });
  let settingsClosed = 0;
  const app = {
    setting: { close: () => { navigation.push("close"); settingsClosed++; } },
    vault: { getAllLoadedFiles: () => [folder("Archive"), folder("Drafts"), folder("Media")] },
  };
  const tab = new MdbaseSettingTab(app as never, plugin as never);
  const lifecycle = tab as MdbaseSettingTab & { show(): void; updateCalls: number; refreshDomStateCalls: number };
  if (modern) {
    tab.display = () => { throw new Error("Obsidian must not call display on declarative tabs"); };
    tab.update();
  }
  dom.window.document.body.appendChild(tab.containerEl);
  lifecycle.show();
  return {
    dom, plugin, tab, lifecycle, root: tab.containerEl, notices, calls, opened, navigation, settingsClosed: () => settingsClosed,
    listeners: () => listeners.size,
    unload() { for (const cleanup of cleanups.splice(0)) cleanup(); },
    reopen() { dom.window.document.body.appendChild(tab.containerEl); lifecycle.show(); },
    set(next: Partial<SyncSnapshot>) { current = { ...current, ...next }; for (const l of listeners) l(); },
  };
}

function button(root: HTMLElement, label: string): HTMLButtonElement {
  const result = Array.from(root.querySelectorAll("button")).find((el) => el.textContent === label || el.getAttribute("aria-label") === label);
  assert.ok(result, `Missing button: ${label}`);
  return result;
}

const modal = (f: { dom: JSDOM }) => f.dom.window.document.body.lastElementChild as HTMLElement;

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

for (const version of ["1.14.4", "1.11.4"]) {
  const fixture = (initial?: SyncSnapshot) => createFixture(version, initial);

  test(`${version}: all four preference switches can wrap below their labels`, () => {
    const f = fixture();
    const style = f.dom.window.document.createElement("style");
    style.textContent = readFileSync("styles.css", "utf8");
    f.dom.window.document.head.appendChild(style);
    const rows = Array.from(f.root.querySelectorAll("input[type='checkbox']"), toggle => toggle.closest(".setting-item")!);
    assert.equal(rows.length, 4);
    for (const row of rows) assert.equal(f.dom.window.getComputedStyle(row).flexWrap, "wrap");
    f.dom.window.close();
  });

  test(`${version}: sync settings show status, account and collection in plain words`, () => {
    const f = fixture();
    const text = f.root.textContent!;
    assert.match(text, /Synced/);
    assert.match(text, /Signed in\. This computer is "Laptop"\./);
    assert.match(text, /Project notes.*Private/);
    assert.doesNotMatch(text, /key|device ID|server|Connect URL/i);
    f.dom.window.close();
  });

  test(`${version}: Open sync closes settings before showing the workspace`, async () => {
    const f = fixture();
    button(f.root, "Open sync").click();
    await settle();
    assert.equal(f.settingsClosed(), 1);
    assert.deepEqual(f.opened, ["sync"]);
    assert.deepEqual(f.navigation, ["close", "workspace"]);
    f.dom.window.close();
  });

  test(`${version}: sign out is hidden until re-sign-in works on the same computer`, () => {
    const f = fixture();
    assert.match(f.root.textContent!, /Signed in/);
    assert.equal([...f.root.querySelectorAll("button")].some((b) => b.textContent === "Sign out"), false);
    f.dom.window.close();
  });

  test(`${version}: disconnecting asks first and says what stays`, async () => {
    for (const [label, action, call] of [["Disconnect…", "Stop syncing", "disconnect"]] as const) {
      const f = fixture();
      button(f.root, label).click();
      assert.match(modal(f).textContent!, /Your notes stay/);
      button(modal(f), "Cancel").click();
      await settle();
      assert.deepEqual(f.calls, []);
      button(f.root, label).click();
      button(modal(f), action).click();
      await settle();
      assert.deepEqual(f.calls.filter((c) => c !== "refresh"), [call]);
      f.dom.window.close();
    }
  });

  test(`${version}: when Obsidian syncs, this device's choices, Move and Sign out are here, and Sign out and Move ask first`, async () => {
    const f = fixture();
    const native = {
      signOut: async () => { f.calls.push("signOut"); },
      handover: async () => { f.calls.push("handover"); },
      setDevice: async (next: unknown) => { f.calls.push(`setDevice ${JSON.stringify(next)}`); },
    };
    (f.plugin.syncController as unknown as { native: unknown }).native = native;
    f.set({ direct: { text: "Synced", phase: { kind: "ready", manageAccess: "https://connect.mdbase.dev/access?collection=c1" }, device: { skip: [], folders: ["Archive"] }, inclusion: null } as SyncSnapshot["direct"] });
    const text = f.root.textContent!;
    assert.match(text, /On this device/); assert.match(text, /Images/); assert.match(text, /Folders left out/); assert.match(text, /Archive/);
    assert.ok(button(f.root, "Manage apps"));
    assert.match(text, /Invite people to this collection/);
    assert.ok(button(f.root, "Share collection"));
    for (const [label, action, call, words] of [["Sign out…", "Sign out", "signOut", /Your notes stay in this vault/], ["Move to mdbase app…", "Move to mdbase app", "handover", /sends any remaining changes/]] as const) {
      f.calls.length = 0;
      button(f.root, label).click();
      assert.match(modal(f).textContent!, words);
      button(modal(f), "Cancel").click();
      await settle();
      assert.deepEqual(f.calls.filter((c) => c !== "refresh"), [], `${label} does nothing until confirmed`);
      button(f.root, label).click();
      button(modal(f), action).click();
      await settle();
      assert.deepEqual(f.calls.filter((c) => c !== "refresh"), [call]);
    }
    f.dom.window.close();
  });

  test(`${version}: signed out offers sign-in; a missing app offers its location`, async () => {
    const f = fixture(snapshot({ collection: null, status: { account: { signed_in: false, online: true }, collections: [] } }));
    button(f.root, "Sign in").click();
    await settle();
    assert.deepEqual(f.calls, ["signIn"]);
    assert.deepEqual(f.opened, ["sync"]);
    assert.equal(f.settingsClosed(), 1);
    assert.deepEqual(f.navigation, ["close", "workspace"]);
    f.set({ daemon: "not_installed", status: null });
    assert.match(f.root.textContent!, /can't find the mdbase app/);
    const path = f.root.querySelector<HTMLInputElement>("input[type='text']")!;
    path.value = " /opt/mdbase/mdbase ";
    path.dispatchEvent(new f.dom.window.Event("input"));
    await settle();
    assert.equal(f.plugin.settings.mdbaseAppPath, "/opt/mdbase/mdbase");
    f.dom.window.close();
  });

  test(`${version}: failed actions report a human notice`, async () => {
    const f = fixture();
    Object.assign(f.plugin.syncController, { disconnect: async () => { throw Object.assign(new Error("x"), { code: "unavailable", message: "x" }); } });
    button(f.root, "Disconnect…").click();
    button(modal(f), "Stop syncing").click();
    await settle();
    assert.deepEqual(f.notices, ["mdbase can't reach the server right now. Check your connection and try again."]);

    f.notices.length = 0;
    Object.assign(f.plugin.syncController, { disconnect: async () => { throw new MdbaseError("unavailable", "Obsidian isn't linked to mdbase right now.", undefined, true); } });
    button(f.root, "Disconnect…").click();
    button(modal(f), "Stop syncing").click();
    await settle();
    assert.deepEqual(f.notices, ["Obsidian isn't linked to mdbase right now."]);

    f.set({ daemon: "error", collection: null, status: null, error: new MdbaseError("internal", "native sync host failed to load") });
    assert.match(f.root.textContent!, /Native sync host failed to load\./);
    assert.doesNotMatch(f.root.textContent!, /can't reach the server/i);
    f.dom.window.close();
  });

  test(`${version}: validation visibility changes without duplicate rows`, async () => {
    const f = fixture();
    const automatic = f.root.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    const names = () => Array.from(f.root.querySelectorAll(".setting-item"))
      .filter(row => !(row as HTMLElement).hidden)
      .map(row => row.firstElementChild?.textContent);
    const updates = f.lifecycle.updateCalls;
    automatic.focus();
    for (const enabled of [false, true, false, true]) {
      const toggle = f.root.querySelector<HTMLInputElement>("input[type='checkbox']")!;
      toggle.checked = enabled;
      toggle.dispatchEvent(new f.dom.window.Event("change"));
      await settle();
      assert.equal(names().filter(name => name === "Show validation notices").length, enabled ? 1 : 0);
      assert.equal(names().filter(name => name === "Validate notes automatically").length, 1);
      assert.equal(f.root.querySelectorAll(".setting-item-heading").length, 1);
      assert.equal(f.root.querySelectorAll(".setting-item").length, enabled || version !== "1.11.4" ? 8 : 7);
    }
    if (version !== "1.11.4") {
      assert.equal(f.root.querySelector("input[type='checkbox']"), automatic);
      assert.equal(f.dom.window.document.activeElement, automatic);
      assert.equal(f.lifecycle.updateCalls, updates);
      assert.equal(f.lifecycle.refreshDomStateCalls, 4);
    }
    f.unload();
    f.dom.window.close();
  });

  test(`${version}: live sync changes respect focus and refresh structure and indexing`, () => {
    const f = fixture();
    const input = f.root.querySelector<HTMLInputElement>("input[type='text']")!;
    input.focus();
    input.value = "unfinished path";
    f.set({ collection: null });
    assert.equal(f.root.querySelector("input[type='text']"), input);
    assert.match(f.root.textContent!, /Project notes/);
    input.blur();
    f.set({ collection: null, status: { account: { signed_in: false, online: true }, collections: [] } });
    assert.doesNotMatch(f.root.textContent!, /Project notes|Signed in\./);
    assert.match(f.root.textContent!, /Not signed in/);
    assert.equal(f.root.querySelectorAll(".setting-item-heading").length, 1);
    assert.equal(button(f.root, "Sign in").textContent, "Sign in");
    f.tab.hide();
    f.root.remove();
    f.set({ daemon: "not_installed", status: null });
    if (version !== "1.11.4") {
      assert.doesNotMatch(JSON.stringify(f.tab.settingItems), /Account|Project notes/);
      assert.match(JSON.stringify(f.tab.settingItems), /can't find the mdbase app/);
    }
    f.reopen();
    assert.match(f.root.textContent!, /can't find the mdbase app/);
    assert.equal(f.listeners(), 1);
    f.unload();
    assert.equal(f.listeners(), 0);
    const content = f.root.textContent;
    f.set({ daemon: "running" });
    assert.equal(f.root.textContent, content);
    f.dom.window.close();
  });

  test(`${version}: subscription exists before display and tears down on unload`, () => {
    const f = fixture();
    assert.equal(f.listeners(), 1);
    f.tab.hide();
    f.reopen();
    f.reopen();
    assert.equal(f.listeners(), 1);
    f.unload();
    assert.equal(f.listeners(), 0);
    f.dom.window.close();
  });

  test(`${version}: rapid media toggles and multiple excluded folders accumulate even while controls hold focus`, async () => {
    const f = fixture();
    let device = { skip: [] as string[], folders: [] as string[] };
    const gates: (() => void)[] = [];
    const seen: { skip: string[]; folders: string[] }[] = [];
    const native = {
      get device() { return device; },
      setDevice: (next: { skip: string[]; folders: string[] }) => {
        device = { skip: [...next.skip], folders: [...next.folders] };
        seen.push(device);
        // NativeSync publishes the requested device filter immediately, before the full pass resolves.
        f.set({ direct: { text: "Syncing", statusKind: "busy", phase: { kind: "ready" }, device, inclusion: null } as SyncSnapshot["direct"] });
        return new Promise<void>((resolve) => { gates.push(resolve); });
      },
    };
    (f.plugin.syncController as unknown as { native: unknown }).native = native;
    f.set({ direct: { text: "Synced", phase: { kind: "ready" }, device, inclusion: null } as SyncSnapshot["direct"] });

    const toggleFor = (name: string) => {
      const row = Array.from(f.root.querySelectorAll(".setting-item")).find((el) => el.firstElementChild?.textContent === name);
      assert.ok(row, `Missing setting row: ${name}`);
      return row.querySelector<HTMLInputElement>("input[type='checkbox']")!;
    };

    // Disable Images, then Audio while the checkbox holds focus and setDevice is still in flight.
    const images = toggleFor("Images");
    images.focus();
    images.checked = false;
    images.dispatchEvent(new f.dom.window.Event("change"));
    const audio = toggleFor("Audio");
    audio.focus();
    audio.checked = false;
    audio.dispatchEvent(new f.dom.window.Event("change"));
    assert.deepEqual(device.skip, ["image", "audio"]);
    assert.equal(toggleFor("Images").checked, false);
    assert.equal(toggleFor("Audio").checked, false);

    // Add two excluded folders in a row while the Add folder button holds focus.
    const addFirst = button(f.root, "Add folder");
    addFirst.focus();
    addFirst.click();
    const picker1 = (SuggestModal as unknown as { last: { getSuggestions(q: string): string[]; onChooseSuggestion(folder: string): void } }).last;
    assert.deepEqual(picker1.getSuggestions(""), ["Archive", "Drafts", "Media"]);
    picker1.onChooseSuggestion("Archive");

    const addSecond = button(f.root, "Add folder");
    addSecond.focus();
    addSecond.click();
    const picker2 = (SuggestModal as unknown as { last: { getSuggestions(q: string): string[]; onChooseSuggestion(folder: string): void } }).last;
    assert.deepEqual(picker2.getSuggestions(""), ["Drafts", "Media"]);
    picker2.onChooseSuggestion("Drafts");

    assert.deepEqual(device.folders, ["Archive", "Drafts"]);
    assert.match(f.root.textContent!, /Archive/);
    assert.match(f.root.textContent!, /Drafts/);

    // Remove the first folder; the second stays.
    button(f.root, "Sync Archive again").click();
    assert.deepEqual(device.folders, ["Drafts"]);
    assert.doesNotMatch(f.root.textContent!, /Archive/);
    assert.match(f.root.textContent!, /Drafts/);

    for (const release of gates) release();
    await settle();
    assert.deepEqual(seen.at(-1), { skip: ["image", "audio"], folders: ["Drafts"] });
    f.unload();
    f.dom.window.close();
  });
}
