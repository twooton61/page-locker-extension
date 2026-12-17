const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { test } = require("node:test");
const vm = require("node:vm");

const scopeSource = readFileSync(`${__dirname}/../lock-scope.js`, "utf8");
const contentSource = readFileSync(`${__dirname}/../content.js`, "utf8");
const backgroundSource = readFileSync(`${__dirname}/../background.js`, "utf8");
const LOCKS_KEY = "pageLockerUrlLocks";
const HREF = "https://example.com/work";
const PAGE_KEY = `page:${HREF}`;

function event() {
  const listeners = [];
  return {
    addListener(listener) { listeners.push(listener); },
    async emit(...args) {
      await Promise.all(listeners.map((listener) => listener(...args)));
    },
  };
}

function fakeElement(tagName) {
  const listeners = new Map();
  const element = {
    tagName, style: {}, attributes: {}, children: [], parent: null, textContent: "",
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, listener) { listeners.set(name, listener); },
    click() { listeners.get("click")?.({}); },
    attachShadow() { this.shadowRoot = fakeElement("#shadow-root"); return this.shadowRoot; },
    appendChild(child) { child.parent = this; this.children.push(child); return child; },
    remove() {
      if (!this.parent) return;
      this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    },
  };
  return element;
}

function createPage(href, initialTitle, { activation } = {}) {
  let title = initialTitle;
  let pendingMutation = false;
  const observers = new Set();
  const listeners = new Map();
  const documentListeners = new Map();
  const messages = [];
  const timers = new Map();
  let now = 0;
  let nextTimer = 0;
  const page = {
    nextTitle: null, alerts: [], promptCount: 0,
    confirmResult: true, confirmCount: 0, sentMessages: [],
  };
  const document = {
    head: {},
    documentElement: fakeElement("html"),
    createElement: fakeElement,
    get title() { return title; },
    set title(value) { title = value; pendingMutation = true; },
    addEventListener(name, listener) {
      if (!documentListeners.has(name)) documentListeners.set(name, new Set());
      documentListeners.get(name).add(listener);
    },
    removeEventListener(name, listener) { documentListeners.get(name)?.delete(listener); },
  };
  const context = vm.createContext({
    document,
    ...(activation ? { navigator: { userActivation: activation } } : {}),
    location: { href },
    URL,
    Date: class extends Date { static now() { return now; } },
    window: {
      addEventListener(name, listener) { listeners.set(name, listener); },
      removeEventListener(name) { listeners.delete(name); },
      emit(name, event = {}) { listeners.get(name)?.(event); },
      prompt(_message, defaultTitle) {
        page.promptCount++;
        page.promptDefault = defaultTitle;
        return page.nextTitle;
      },
      alert(message) { page.alerts.push(message); },
      confirm() { page.confirmCount++; return page.confirmResult; },
      setTimeout(callback, delay) {
        timers.set(++nextTimer, { callback, at: now + delay });
        return nextTimer;
      },
    },
    chrome: { runtime: {
      id: "page-locker-test",
      sendMessage(message) { page.sentMessages.push(message); return Promise.resolve(); },
      onMessage: {
      addListener(listener) { messages.push(listener); },
    } } },
    MutationObserver: class {
      constructor(callback) { this.callback = callback; }
      observe() { observers.add(this); }
      disconnect() { observers.delete(this); }
    },
  });
  return Object.assign(page, {
    context,
    document,
    listeners,
    emitDocument(name, properties = {}) {
      const event = {
        button: 0, defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        stopImmediatePropagation() { this.stopped = true; },
        ...properties,
      };
      for (const listener of documentListeners.get(name) || []) {
        listener(event);
        if (event.stopped) break;
      }
      return event;
    },
    clickLink(href) {
      const link = { href, getAttribute() { return null; }, hasAttribute() { return false; } };
      return this.emitDocument("click", { target: { closest() { return link; } } });
    },
    banners() {
      return document.documentElement.children.filter((child) => child.tagName === "page-locker-banner");
    },
    advanceTimers(duration) {
      const end = now + duration;
      while (true) {
        const next = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!next || next[1].at > end) break;
        now = next[1].at;
        timers.delete(next[0]);
        next[1].callback();
      }
      now = end;
    },
    inject() { vm.runInContext(scopeSource, context); vm.runInContext(contentSource, context); },
    message(message) {
      let response;
      for (const listener of messages) {
        listener(message, {}, (value) => { response = value; });
      }
      return response;
    },
    flushTitles() {
      let count = 0;
      while (pendingMutation) {
        assert.ok(count++ < 10, "title observer must settle");
        pendingMutation = false;
        for (const observer of observers) observer.callback();
      }
    },
    setSiteTitle(value) {
      document.title = value;
      this.flushTitles();
    },
  });
}

function createExtension(savedLocks = {}) {
  const storage = { [LOCKS_KEY]: structuredClone(savedLocks) };
  const tabs = new Map();
  const menus = [];
  const actions = new Map();
  function updateAction({ tabId, ...values }) {
    actions.set(tabId, { ...actions.get(tabId), ...values });
  }
  const chrome = {
    runtime: { onInstalled: event(), onStartup: event(), onMessage: event() },
    action: {
      onClicked: event(),
      async setIcon(value) { updateAction(value); },
      async setBadgeText(value) { updateAction(value); },
      async setTitle(value) { updateAction(value); },
    },
    contextMenus: {
      create(menu) { menus.push(menu); },
      onClicked: event(),
    },
    tabs: {
      onActivated: event(), onUpdated: event(),
      async get(id) { return { id, url: tabs.get(id).context.location.href }; },
      async query(query) {
        const result = await Promise.all([...tabs.keys()].map(this.get));
        return query.active ? result.slice(0, 1) : result;
      },
      async sendMessage(id, message) { return tabs.get(id).message(message); },
    },
    scripting: {
      async executeScript({ target }) { tabs.get(target.tabId).inject(); },
    },
    storage: { local: {
      async get(key) { return structuredClone({ [key]: storage[key] }); },
      async set(values) { Object.assign(storage, structuredClone(values)); },
    } },
  };
  const backgroundContext = vm.createContext({ chrome, console, URL });
  backgroundContext.importScripts = () => vm.runInContext(scopeSource, backgroundContext);
  vm.runInContext(backgroundSource, backgroundContext);
  return {
    chrome, storage, menus, actions,
    page(id = 1, title = "Work", href = HREF) {
      const page = createPage(href, title);
      tabs.set(id, page);
      return page;
    },
    async toggle(id = 1) { await chrome.action.onClicked.emit(await chrome.tabs.get(id)); },
    async rename(title, id = 1) {
      tabs.get(id).nextTitle = title;
      await chrome.contextMenus.onClicked.emit(
        { menuItemId: "page-locker-rename" }, await chrome.tabs.get(id)
      );
      for (const page of tabs.values()) page.flushTitles();
    },
  };
}

test("locking prompts for a title and saves it for matching tabs", async () => {
  const extension = createExtension();
  const page = extension.page();
  const duplicate = extension.page(2, "Another copy");
  page.nextTitle = "  Project dashboard  ";
  await extension.toggle();
  assert.equal(page.promptCount, 1);
  assert.equal(page.promptDefault, "Work", "the default omits the lock prefix");
  assert.equal(page.document.title, "🔒 Project dashboard");
  assert.equal(duplicate.document.title, "🔒 Project dashboard");
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "Project dashboard");
  assert.equal(page.listeners.has("beforeunload"), true);

  await extension.toggle();
  assert.equal(page.promptCount, 1, "unlocking must not prompt");
});

for (const title of [null, "   "]) {
  test(`locking keeps the original title when the prompt returns ${JSON.stringify(title)}`, async () => {
    const extension = createExtension();
    const page = extension.page();
    page.nextTitle = title;
    await extension.toggle();
    assert.equal(page.promptCount, 1);
    assert.equal(page.document.title, "🔒 Work");
    assert.ok(extension.storage[LOCKS_KEY][HREF]);
    assert.equal(page.listeners.has("beforeunload"), true);
  });
}

test("locking prompts before syncing a frozen background tab", async () => {
  const extension = createExtension();
  const page = extension.page();
  extension.page(2, "Frozen", "https://example.com/other");
  const executeScript = extension.chrome.scripting.executeScript;
  extension.chrome.scripting.executeScript = (options) =>
    options.target.tabId === 2 ? new Promise(() => {}) : executeScript(options);
  page.nextTitle = "Named";

  void extension.toggle();
  for (let i = 0; i < 50; i++) await new Promise(setImmediate);

  assert.equal(page.promptCount, 1);
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "Named");
});

test("the toolbar menu renames a locked URL and updates matching tabs", async () => {
  const extension = createExtension();
  const page = extension.page();
  const duplicate = extension.page(2, "Another copy");
  const differentUrl = extension.page(3, "Other page", `${HREF}/other`);
  await extension.chrome.runtime.onInstalled.emit();
  assert.equal(extension.menus[0].contexts[0], "action");
  await extension.toggle();
  const lockedAt = extension.storage[LOCKS_KEY][HREF].lockedAt;
  await extension.rename("  Project dashboard  ");

  assert.equal(page.document.title, "🔒 Project dashboard");
  assert.equal(duplicate.document.title, "🔒 Project dashboard");
  assert.equal(differentUrl.document.title, "Other page");
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "Project dashboard");
  assert.equal(extension.storage[LOCKS_KEY][HREF].lockedAt, lockedAt);
  const unload = { preventDefault() { this.prevented = true; } };
  page.listeners.get("beforeunload")(unload);
  assert.equal(unload.prevented, true);
});

test("saved names survive a page reload and service worker restart", async () => {
  const extension = createExtension();
  extension.page();
  await extension.toggle();
  await extension.rename("My work");
  const reloaded = extension.page(1, "Reloaded site title");
  await extension.chrome.tabs.onUpdated.emit(1, { status: "complete" });
  reloaded.flushTitles();
  assert.equal(reloaded.document.title, "🔒 My work");
  assert.equal(reloaded.promptCount, 0);

  const restarted = createExtension(extension.storage[LOCKS_KEY]);
  const restored = restarted.page(1, "Fresh site title");
  await restarted.chrome.runtime.onStartup.emit();
  restored.flushTitles();
  assert.equal(restored.document.title, "🔒 My work");
  assert.equal(restored.promptCount, 0);
});

test("clearing a name restores the latest site title and keeps the lock", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.toggle();
  await extension.rename("My work");
  page.setSiteTitle("New notification (1)");
  assert.equal(page.document.title, "🔒 My work");
  await extension.rename("   ");
  assert.equal(page.document.title, "🔒 New notification (1)");
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "");
  page.setSiteTitle("New notification (2)");
  assert.equal(page.document.title, "🔒 New notification (2)");
});

test("unlocking keeps the custom name without the lock prefix", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.toggle();
  await extension.rename("My work");
  page.setSiteTitle("Latest site title");
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.document.title, "My work");
  assert.equal(page.listeners.has("beforeunload"), false);
  assert.equal(extension.storage[LOCKS_KEY][HREF].locked, false);
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "My work");
  assert.equal(extension.actions.get(1).path[16], "icons/page-16.png");

  page.nextTitle = null;
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.document.title, "🔒 My work");
  assert.equal(page.listeners.has("beforeunload"), true);
});

test("unlocking a page without a name restores the latest site title", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.toggle();
  page.setSiteTitle("Latest site title");
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.document.title, "Latest site title");
  assert.deepEqual(extension.storage[LOCKS_KEY], {});
});

test("cancelling a rename leaves the saved name intact", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.toggle();
  await extension.rename("My work");
  await extension.rename(null);
  assert.equal(page.promptDefault, "My work");
  assert.equal(page.document.title, "🔒 My work");
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "My work");
});

test("locks saved before custom titles still work, including a site's lock prefix", async () => {
  const extension = createExtension({ [HREF]: { href: HREF, lockedAt: "earlier" } });
  const page = extension.page(1, "🔒 Private work");
  await extension.chrome.runtime.onStartup.emit();
  page.flushTitles();
  assert.equal(page.document.title, "🔒 Private work");
  await extension.rename("Custom");
  assert.equal(page.promptDefault, "🔒 Private work");
  assert.equal(page.document.title, "🔒 Custom");
  await extension.rename("   ");
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.document.title, "🔒 Private work");
  assert.deepEqual(extension.storage[LOCKS_KEY], {});
});

test("renaming an unlocked page saves a name without locking it", async () => {
  const extension = createExtension();
  const page = extension.page();
  const duplicate = extension.page(2, "Another copy");
  const differentUrl = extension.page(3, "Other page", `${HREF}?filter=open`);
  await extension.rename("  Project dashboard  ");
  assert.equal(page.alerts.length, 0);
  assert.equal(page.document.title, "Project dashboard");
  assert.equal(duplicate.document.title, "Project dashboard");
  assert.equal(differentUrl.document.title, "Other page", "names default to the exact URL");
  assert.deepEqual(extension.storage[LOCKS_KEY], {
    [HREF]: { href: HREF, mode: "exact", locked: false, title: "Project dashboard" },
  });
  assert.equal(page.listeners.has("beforeunload"), false);
  assert.equal(extension.actions.get(1).path[16], "icons/page-16.png");
  assert.equal(extension.actions.get(1).title, "Page Locker: click to lock this page");

  page.setSiteTitle("New notification (1)");
  assert.equal(page.document.title, "Project dashboard");

  const restarted = createExtension(extension.storage[LOCKS_KEY]);
  const restored = restarted.page(1, "Fresh site title");
  await restarted.chrome.runtime.onStartup.emit();
  restored.flushTitles();
  assert.equal(restored.document.title, "Project dashboard");
  assert.equal(restored.listeners.has("beforeunload"), false);

  await extension.rename("");
  assert.equal(page.document.title, "New notification (1)");
  assert.deepEqual(extension.storage[LOCKS_KEY], {});
});

test("accepting the site's title unchanged saves no name", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.rename("Work");
  assert.equal(page.promptDefault, "Work");
  assert.deepEqual(extension.storage[LOCKS_KEY], {});
  page.setSiteTitle("Inbox (3)");
  assert.equal(page.document.title, "Inbox (3)");
});

test("locking a renamed page keeps its name", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.rename("My work");
  page.nextTitle = null;
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.promptDefault, "My work");
  assert.equal(page.document.title, "🔒 My work");
  assert.equal(extension.storage[LOCKS_KEY][HREF].locked, undefined);
  assert.equal(extension.storage[LOCKS_KEY][HREF].title, "My work");
});

test("a name-only rule does not hide a broader lock", async () => {
  const extension = createExtension({
    "domain:example.com": { href: "https://example.com/other", mode: "domain", title: "" },
    [HREF]: { href: HREF, mode: "exact", locked: false, title: "Named page" },
  });
  const page = extension.page();
  const other = extension.page(2, "Other", "https://example.com/other");
  await extension.chrome.runtime.onStartup.emit();
  page.flushTitles();
  assert.equal(page.context.__pageLocker.getState().mode, "domain");
  assert.equal(page.document.title, "🔒 Named page");
  assert.equal(other.document.title, "🔒 Other");
  assert.match(extension.actions.get(1).title, /domain locked/);

  // Unlocking removes the broader lock and leaves the page's name.
  await extension.toggle();
  page.flushTitles();
  assert.equal(page.document.title, "Named page");
  assert.equal(other.context.__pageLocker.getState().enabled, false);
  assert.deepEqual(Object.keys(extension.storage[LOCKS_KEY]), [HREF]);
});

test("repeated injection adds only one link confirmation", () => {
  const page = createPage(HREF, "Work");
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  // Repeated injection must not accumulate click or Turbo handlers.
  for (let i = 0; i < 30; i++) page.inject();
  assert.equal(page.clickLink(`${HREF}/next`).defaultPrevented, false);
  page.advanceTimers(100);
  assert.equal(page.emitDocument("turbo:before-visit", {
    detail: { url: `${HREF}/next` },
  }).defaultPrevented, false);
  const unload = { preventDefault() { this.prevented = true; } };
  page.listeners.get("beforeunload")(unload);
  assert.equal(unload.prevented, undefined);
  assert.equal(page.confirmCount, 1);
});

test("cancelling a visit continues to protect the page", () => {
  const page = createPage(HREF, "Work");
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  page.confirmResult = false;
  const click = page.clickLink(`${HREF}/next`);
  assert.equal(click.defaultPrevented, true);
  assert.equal(click.stopped, true);
  assert.equal(page.emitDocument("turbo:before-visit", {
    detail: { url: `${HREF}/next` },
  }).defaultPrevented, true);
  const unload = { preventDefault() { this.prevented = true; } };
  page.listeners.get("beforeunload")(unload);
  assert.equal(unload.prevented, true);
});

test("a cancelled native tab close stays protected across reconciliation", () => {
  const page = createPage(HREF, "Work");
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  for (let i = 0; i < 50; i++) {
    page.inject();
    page.context.__pageLocker.setLocked(true, HREF);
  }
  const handler = page.listeners.get("beforeunload");
  for (let attempt = 0; attempt < 2; attempt++) {
    const unload = { preventDefault() { this.prevented = true; } };
    handler(unload);
    assert.equal(unload.prevented, true);
    assert.equal(unload.returnValue, true);
    assert.equal(page.confirmCount, 0, "tab close must use only the native dialog");
  }
});

for (const trigger of ["click", "turbo:before-visit", "beforeunload", "title"]) {
  test(`stale scripts retire on ${trigger} after an extension reload`, () => {
    const page = createPage(HREF, "Work");
    page.inject();
    page.context.__pageLocker.setLocked(true, HREF);
    page.flushTitles();
    page.context.chrome.runtime.id = undefined;
    if (trigger === "beforeunload") {
      const unload = { preventDefault() { this.prevented = true; } };
      page.listeners.get("beforeunload")(unload);
      assert.equal(unload.prevented, undefined);
    } else if (trigger === "title") {
      page.setSiteTitle("Updated work");
    } else if (trigger === "click") {
      assert.equal(page.clickLink(`${HREF}/next`).defaultPrevented, false);
    } else {
      assert.equal(page.emitDocument(trigger, {
        detail: { url: `${HREF}/next` },
      }).defaultPrevented, false);
    }
    assert.equal(page.confirmCount, 0);
    assert.equal(page.listeners.has("beforeunload"), false);
    assert.equal(page.context.__pageLocker.getState().enabled, false);
  });
}

async function chooseMode(extension, mode, id = 1) {
  await extension.chrome.contextMenus.onClicked.emit(
    { menuItemId: `page-locker-${mode}` }, await extension.chrome.tabs.get(id)
  );
}

for (const mode of ["exact", "page", "domain"]) {
  test(`${mode} mode persists, restores, and renames matching tabs`, async () => {
    const extension = createExtension();
    const href = `${HREF}?filter=open`;
    const page = extension.page(1, "Work", href);
    const query = extension.page(2, "Filtered", `${HREF}?filter=closed#results`);
    const path = extension.page(3, "Other path", "https://example.com/other");
    const outside = extension.page(4, "Other domain", "https://example.com.evil.test/work");
    await chooseMode(extension, mode);
    const key = mode === "exact" ? href : mode === "page" ? `page:${HREF}` : "domain:example.com";
    assert.equal(extension.storage[LOCKS_KEY][key].mode, mode);
    assert.equal(page.context.__pageLocker.getState().enabled, true);
    assert.equal(query.context.__pageLocker.getState().enabled, mode !== "exact");
    assert.equal(path.context.__pageLocker.getState().enabled, mode === "domain");
    assert.equal(outside.context.__pageLocker.getState().enabled, false);
    await extension.rename("Workspace");
    assert.equal(extension.storage[LOCKS_KEY][key].title, "Workspace");
    if (mode !== "exact") assert.equal(query.document.title, "🔒 Workspace");
    if (mode === "domain") assert.equal(path.document.title, "🔒 Workspace");

    const restarted = createExtension(extension.storage[LOCKS_KEY]);
    const restored = restarted.page(1, "Restored", href);
    await restarted.chrome.runtime.onStartup.emit();
    assert.equal(restored.context.__pageLocker.getState().mode, mode);
    assert.equal(restored.document.title, "🔒 Workspace");
    await extension.toggle();
    assert.deepEqual(Object.keys(extension.storage[LOCKS_KEY]), [key]);
    assert.equal(extension.storage[LOCKS_KEY][key].locked, false);
    assert.equal(page.context.__pageLocker.getState().enabled, false);
    assert.equal(query.context.__pageLocker.getState().enabled, false);
    assert.equal(path.context.__pageLocker.getState().enabled, false);
    if (mode === "domain") assert.equal(path.document.title, "Workspace");
  });
}

for (const mode of ["exact", "page", "domain"]) {
  test(`${mode} navigation guards respect scope and still protect closing the tab`, () => {
    const href = `${HREF}?filter=open`;
    const page = createPage(href, "Work");
    page.inject();
    page.context.__pageLocker.setLocked(true, href, "", mode);
    page.confirmResult = false;
    assert.equal(page.clickLink(`${HREF}?filter=closed`).defaultPrevented, mode === "exact");
    page.advanceTimers(3100);
    assert.equal(page.clickLink("https://example.com/other").defaultPrevented, mode !== "domain");
    page.advanceTimers(3100);
    assert.equal(page.clickLink("https://example.com.evil.test/work").defaultPrevented, true);
    assert.equal(page.clickLink("https://sub.example.com/work").defaultPrevented, true);
    const unload = { preventDefault() { this.prevented = true; } };
    page.listeners.get("beforeunload")(unload);
    assert.equal(unload.prevented, true);
  });
}

test("page scope stays locked across query changes", async () => {
  const extension = createExtension();
  const page = extension.page(1, "Filters", `${HREF}?filter=open`);
  await chooseMode(extension, "page");
  assert.equal(extension.storage[LOCKS_KEY][PAGE_KEY].mode, "page");
  assert.match(extension.actions.get(1).title, /page locked/);
  await extension.rename("My filters");
  // Chrome emits tabs.onUpdated for History API URL changes.
  page.context.location.href = `${HREF}?filter=closed#results`;
  await extension.chrome.tabs.onUpdated.emit(1, { url: page.context.location.href });
  assert.equal(page.context.__pageLocker.getState().enabled, true);
  assert.equal(page.document.title, "🔒 My filters");
  assert.equal(page.confirmCount, 0);
  await extension.toggle();
  assert.equal(extension.storage[LOCKS_KEY][PAGE_KEY].locked, false);
  assert.equal(page.document.title, "My filters");
});

test("internal domain navigation skips unload confirmation then protects the new page", () => {
  const page = createPage(HREF, "Work");
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF, "", "domain");
  page.clickLink("https://example.com/next");
  const unload = { preventDefault() { this.prevented = true; } };
  page.listeners.get("beforeunload")(unload);
  assert.equal(unload.prevented, undefined);
  assert.equal(page.confirmCount, 0);
  page.context.location.href = "https://example.com/next";
  page.advanceTimers(100);
  const close = { preventDefault() { this.prevented = true; } };
  page.listeners.get("beforeunload")(close);
  assert.equal(close.prevented, true);
});

test("switching modes preserves the name and removes the old rule", async () => {
  const extension = createExtension();
  const page = extension.page();
  await extension.toggle();
  await extension.rename("Workspace");
  await chooseMode(extension, "domain");
  assert.deepEqual(Object.keys(extension.storage[LOCKS_KEY]), ["domain:example.com"]);
  assert.equal(page.context.__pageLocker.getState().mode, "domain");
  assert.equal(page.document.title, "🔒 Workspace");
  await chooseMode(extension, "page");
  assert.deepEqual(Object.keys(extension.storage[LOCKS_KEY]), [`page:${HREF}`]);
  assert.equal(page.context.__pageLocker.getState().mode, "page");
});

test("unlock removes overlapping rules rather than re-arming a broader lock", async () => {
  const extension = createExtension({
    [HREF]: { href: HREF },
    "domain:example.com": { href: HREF, mode: "domain" },
  });
  const page = extension.page();
  await extension.chrome.runtime.onStartup.emit();
  await extension.toggle();
  assert.deepEqual(extension.storage[LOCKS_KEY], {});
  assert.equal(page.context.__pageLocker.getState().enabled, false);
});

test("the action menu exposes all three lock modes", async () => {
  const extension = createExtension();
  await extension.chrome.runtime.onInstalled.emit();
  for (const mode of ["exact", "page", "domain"]) {
    assert.ok(extension.menus.some((menu) => menu.id === `page-locker-${mode}`));
  }
});

test("file pages support the default exact URL lock without a hostname scope", async () => {
  const extension = createExtension();
  const page = extension.page(1, "Local file", "file:///home/example/work.html");
  await extension.toggle();
  assert.equal(page.context.__pageLocker.getState().enabled, true);
  await extension.toggle();
  assert.equal(page.context.__pageLocker.getState().enabled, false);
});

test("reload still prompts in broad modes when no link navigation is pending", () => {
  for (const mode of ["page", "domain"]) {
    const page = createPage(HREF, "Work");
    page.inject();
    page.context.__pageLocker.setLocked(true, HREF, "", mode);
    page.clickLink(HREF);
    const unload = { preventDefault() { this.prevented = true; } };
    page.listeners.get("beforeunload")(unload);
    assert.equal(unload.prevented, true);
  }
});


test("toolbar icons and tooltips update on lock and unlock without reloading", async () => {
  const extension = createExtension();
  extension.page();
  extension.page(2, "Duplicate", HREF);
  await extension.toggle();
  for (const id of [1, 2]) {
    assert.equal(extension.actions.get(id).path[16], "icons/page-locked-16.png");
    assert.match(extension.actions.get(id).title, /exact URL locked.*click to unlock/);
  }
  await extension.toggle();
  for (const id of [1, 2]) {
    assert.equal(extension.actions.get(id).path[16], "icons/page-16.png");
    assert.equal(extension.actions.get(id).title, "Page Locker: click to lock this page");
  }
});

test("the clicked page locks and updates its icon before a slow background tab responds", async () => {
  const extension = createExtension();
  extension.page(1, "Background", "https://other.test/");
  const active = extension.page(2);
  const inject = extension.chrome.scripting.executeScript;
  let release;
  let reached;
  const blocked = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { reached = resolve; });
  extension.chrome.scripting.executeScript = async (options) => {
    if (options.target.tabId === 1) {
      reached();
      await blocked;
    }
    return inject(options);
  };
  const toggling = extension.toggle(2);
  await entered;
  try {
    assert.equal(active.listeners.has("beforeunload"), true);
    assert.equal(extension.actions.get(2).path[16], "icons/page-locked-16.png");
    assert.match(extension.actions.get(2).title, /click to unlock/);
  } finally {
    release();
    await toggling;
  }
});

test("tab activation refreshes the icon before content-script injection completes", async () => {
  const extension = createExtension({ [PAGE_KEY]: { href: HREF, mode: "page" } });
  extension.page();
  const inject = extension.chrome.scripting.executeScript;
  let release;
  let reached;
  const blocked = new Promise((resolve) => { release = resolve; });
  const entered = new Promise((resolve) => { reached = resolve; });
  extension.chrome.scripting.executeScript = async (options) => {
    reached();
    await blocked;
    return inject(options);
  };
  const activating = extension.chrome.tabs.onActivated.emit({ tabId: 1 });
  await entered;
  try {
    assert.equal(extension.actions.get(1).path[16], "icons/page-locked-16.png");
    assert.match(extension.actions.get(1).title, /click to unlock/);
  } finally {
    release();
    await activating;
  }
});


for (const changedHref of [`${HREF}?filter=closed#results`, `${HREF}?filter=open#other`]) {
  test(`the default lock includes query strings and fragments: ${changedHref}`, async () => {
    const href = `${HREF}?filter=open#results`;
    const extension = createExtension();
    const page = extension.page(1, "Work", href);
    await extension.toggle();
    assert.equal(extension.storage[LOCKS_KEY][href].mode, "exact");
    assert.match(extension.actions.get(1).title, /exact URL locked/);
    page.confirmResult = false;
    assert.equal(page.clickLink(changedHref).defaultPrevented, true);
    assert.equal(page.confirmCount, 1);
    // Scripted URL changes cannot be cancelled, but must refresh the icon.
    page.context.location.href = changedHref;
    await extension.chrome.tabs.onUpdated.emit(1, { url: changedHref });
    assert.equal(page.context.__pageLocker.getState().enabled, false);
    assert.equal(extension.actions.get(1).path[16], "icons/page-16.png");
  });
}

test("a locked page without user activation shows a banner until it is clicked", () => {
  const activation = { hasBeenActive: false };
  const page = createPage(HREF, "Work", { activation });
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  assert.equal(page.banners().length, 1);
  const bar = page.banners()[0].shadowRoot.children[0];
  assert.match(bar.textContent, /isn't active yet/);
  assert.equal(page.listeners.has("pointerdown"), true);

  // Repeated lock messages keep a single banner.
  page.context.__pageLocker.setLocked(true, HREF);
  assert.equal(page.banners().length, 1);

  // An event that does not activate the page, such as Escape, keeps it.
  page.context.window.emit("keydown");
  page.advanceTimers(0);
  assert.equal(page.banners().length, 1);

  activation.hasBeenActive = true;
  page.context.window.emit("pointerdown");
  page.advanceTimers(0);
  assert.equal(page.banners().length, 0);
  assert.equal(page.listeners.has("pointerdown"), false);
  assert.equal(page.listeners.has("beforeunload"), true, "the lock itself stays on");
});

test("clicking the banner hides it", () => {
  const activation = { hasBeenActive: false };
  const page = createPage(HREF, "Work", { activation });
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  activation.hasBeenActive = true;
  page.banners()[0].shadowRoot.children[0].click();
  page.advanceTimers(0);
  assert.equal(page.banners().length, 0);
});

test("activation inside an iframe hides the banner on the next check", () => {
  const activation = { hasBeenActive: false };
  const page = createPage(HREF, "Work", { activation });
  page.inject();
  page.context.__pageLocker.setLocked(true, HREF);
  page.advanceTimers(5000);
  assert.equal(page.banners().length, 1, "polling must not stack banners");
  activation.hasBeenActive = true;
  page.advanceTimers(1000);
  assert.equal(page.banners().length, 0);
});

test("no banner when the page was already active, when unlocked, or without the API", () => {
  const active = createPage(HREF, "Work", { activation: { hasBeenActive: true } });
  active.inject();
  active.context.__pageLocker.setLocked(true, HREF);
  assert.equal(active.banners().length, 0);

  const unlocked = createPage(HREF, "Work", { activation: { hasBeenActive: false } });
  unlocked.inject();
  unlocked.context.__pageLocker.setLocked(true, HREF);
  unlocked.context.__pageLocker.setLocked(false);
  assert.equal(unlocked.banners().length, 0);
  assert.equal(unlocked.listeners.has("pointerdown"), false);

  const unsupported = createPage(HREF, "Work");
  unsupported.inject();
  unsupported.context.__pageLocker.setLocked(true, HREF);
  assert.equal(unsupported.banners().length, 0);
});
