// Background service worker for page-locker.
// Click the extension action to persistently toggle a beforeunload lock for the
// active URL, including its query string and fragment.

importScripts("lock-scope.js");
const scope = globalThis.pageLockerScope;
const LOCK_MODES = {
  exact: "Lock exact URL (including query string)",
  page: "Lock page (allow query string changes)",
  domain: "Lock domain (allow all paths and queries)",
};

const LOCKS_KEY = "pageLockerUrlLocks";
const RENAME_MENU_ID = "page-locker-rename";
const LOCK_TITLES = {
  exact: "exact URL locked",
  page: "page locked (query changes allowed)",
  domain: "domain locked",
};
const TITLE_LOCK = "Page Locker: click to lock this page";
const TITLE_UNAVAILABLE = "Page Locker: cannot lock this page";
const PAGE_ICONS = {
  16: "icons/page-16.png",
  32: "icons/page-32.png",
  48: "icons/page-48.png",
  128: "icons/page-128.png",
};
const LOCKED_ICONS = {
  16: "icons/page-locked-16.png",
  32: "icons/page-locked-32.png",
  48: "icons/page-locked-48.png",
  128: "icons/page-locked-128.png",
};

let memoryLocks = {};

chrome.runtime.onInstalled.addListener(async () => {
  chrome.contextMenus.create({
    id: RENAME_MENU_ID,
    title: "Rename locked page…",
    contexts: ["action"],
  });
  for (const [mode, title] of Object.entries(LOCK_MODES)) {
    chrome.contextMenus.create({
      id: `page-locker-${mode}`,
      title,
      contexts: ["action"],
    });
  }
  await renderDefaultAction();
  await syncOpenTabs();
});

chrome.runtime.onStartup.addListener(async () => {
  await renderDefaultAction();
  await syncOpenTabs();
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab || !Number.isInteger(tab.id)) return;

  try {
    await ensureContentScript(tab.id);

    const state = await getPageState(tab.id);
    const href = state.href || tab.url || "";
    if (!href) throw new Error("missing tab URL");

    const storedLock = await readLock(href);
    if (state.enabled || storedLock) {
      const locks = await readLocks();
      // Unlock all rules covering this URL so a broader rule cannot re-arm it.
      for (const [key, lock] of Object.entries(locks)) {
        if (scope.matches(lock, href) || key === state.lockKey) delete locks[key];
      }
      await writeLocks(locks);
      await renderAction(tab.id, false);
      await setPageLocked(tab.id, false, href);
      await syncOpenTabs();
    } else {
      await lockTab(tab.id, href, "exact");
    }
  } catch (error) {
    console.warn("page-locker: unable to toggle lock", error);
    await renderUnavailable(tab.id);
  }
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (!Number.isInteger(tab?.id)) return;
  if (info.menuItemId === RENAME_MENU_ID) {
    await promptForLockedTitle(tab.id);
    return;
  }
  const mode = String(info.menuItemId).replace("page-locker-", "");
  if (!Object.hasOwn(LOCK_MODES, mode)) return;
  try {
    await ensureContentScript(tab.id);
    const state = await getPageState(tab.id);
    await lockTab(tab.id, state.href || tab.url, mode);
  } catch (error) {
    console.warn("page-locker: unable to set lock mode", error);
    await renderUnavailable(tab.id);
  }
});

async function lockTab(tabId, href, mode) {
  const locks = await readLocks();
  const key = scope.key(href, mode);
  const previous = scope.find(locks, href);
  // Replace all covering rules so the selected mode takes effect immediately.
  for (const [key, lock] of Object.entries(locks)) {
    if (scope.matches(lock, href)) delete locks[key];
  }
  locks[key] = { href, mode, lockedAt: new Date().toISOString(), title: previous?.title || "" };
  await writeLocks(locks);
  // Apply the clicked tab first, even if another tab cannot respond yet.
  await reconcileTab(tabId);
  await syncOpenTabs();
  await promptForLockedTitle(tabId, !previous);
}

async function promptForLockedTitle(tabId, initialLock = false) {
  try {
    await reconcileTab(tabId);
    const state = await getPageState(tabId);
    const response = await chrome.tabs.sendMessage(tabId, {
      source: "page-locker",
      type: "prompt-title",
      initialLock,
    });
    if (!state.enabled || typeof response?.title !== "string") return;

    const currentState = await getPageState(tabId);
    if (!currentState.enabled || currentState.href !== state.href || currentState.lockKey !== state.lockKey) return;

    const locks = await readLocks();
    if (!locks[state.lockKey]) return;

    locks[state.lockKey] = { ...locks[state.lockKey], title: response.title };
    await writeLocks(locks);
    await reconcileTab(tabId);

    const tabs = await chrome.tabs.query({});
    await Promise.all(
      tabs
        .filter((other) => other.id !== tabId && scope.matches(locks[state.lockKey], other.url))
        .map((other) => reconcileTab(other.id))
    );
  } catch (error) {
    console.warn("page-locker: unable to rename locked page", error);
  }
}

chrome.runtime.onMessage.addListener((message, sender) => {
  if (
    message &&
    message.source === "page-locker" &&
    message.type === "url-changed"
  ) {
    if (sender.tab && Number.isInteger(sender.tab.id)) {
      void reconcileTab(sender.tab.id);
    }
  }

  return false;
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  await reconcileTab(tabId);
});

chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (
    changeInfo.status === "complete" ||
    (changeInfo.url && !changeInfo.status)
  ) {
    await reconcileTab(tabId);
  } else if (changeInfo.url) {
    await syncActionFromUrl(tabId, changeInfo.url);
  }
});

async function ensureContentScript(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ["lock-scope.js", "content.js"],
  });
}

async function getPageState(tabId) {
  return await chrome.tabs.sendMessage(tabId, {
    source: "page-locker",
    type: "get-state",
  });
}

async function setPageLocked(tabId, enabled, href, title = "", mode = "exact", lockKey = "") {
  return await chrome.tabs.sendMessage(tabId, {
    source: "page-locker",
    type: "set-locked",
    enabled,
    href,
    title,
    mode,
    lockKey,
  });
}

async function reconcileTab(tabId) {
  const tab = await getTab(tabId);
  const tabHref = tab ? tab.url || tab.pendingUrl || "" : "";
  if (tabHref && !canInjectContentScript(tabHref)) {
    await renderUnavailable(tabId);
    return;
  }

  // Toolbar state depends on saved rules, not content-script responsiveness.
  await syncActionFromUrl(tabId, tabHref);
  if (tab && tab.discarded) return;

  try {
    await ensureContentScript(tabId);
    const state = await getPageState(tabId);
    const href = state.href || "";
    const lock = href ? await readLock(href) : null;
    const shouldLock = Boolean(lock);
    const lockedHref = shouldLock ? lock.href : "";
    const title = typeof lock?.title === "string" ? lock.title : "";

    if (
      state.enabled !== shouldLock ||
      state.lockedHref !== lockedHref ||
      state.customTitle !== title ||
      (shouldLock && (state.mode !== lock.mode || state.lockKey !== lock.key))
    ) {
      await setPageLocked(tabId, shouldLock, lockedHref, title, lock?.mode, lock?.key);
    }

    await renderAction(tabId, shouldLock, lock?.mode);
  } catch (error) {
    console.warn("page-locker: unable to reconcile tab", error);
    await renderUnavailable(tabId);
  }
}

async function syncActionFromUrl(tabId, href) {
  if (href && !canInjectContentScript(href)) {
    await renderUnavailable(tabId);
    return;
  }

  const lock = href ? await readLock(href) : null;
  await renderAction(tabId, Boolean(lock), lock?.mode);
}

async function syncOpenTabs() {
  try {
    const tabs = await chrome.tabs.query({});

    for (const tab of tabs) {
      if (!Number.isInteger(tab.id)) continue;

      const href = tab.url || tab.pendingUrl || "";
      if (href && canInjectContentScript(href)) {
        await reconcileTab(tab.id);
      } else if (href && !canInjectContentScript(href)) {
        await renderUnavailable(tab.id);
      } else {
        await renderAction(tab.id, false);
      }
    }
  } catch (error) {
    console.warn("page-locker: unable to sync open tabs", error);
  }
}

async function getTab(tabId) {
  try {
    return await chrome.tabs.get(tabId);
  } catch (_) {
    return null;
  }
}

function canInjectContentScript(href) {
  return /^(https?|file):/.test(href);
}

async function renderAction(tabId, enabled, mode = "exact") {
  await chrome.action.setIcon({
    tabId,
    path: enabled ? LOCKED_ICONS : PAGE_ICONS,
  });
  await chrome.action.setBadgeText({ tabId, text: "" });
  await chrome.action.setTitle({
    tabId,
    title: enabled ? `Page Locker: ${LOCK_TITLES[mode]} - click to unlock` : TITLE_LOCK,
  });
}

async function renderUnavailable(tabId) {
  await chrome.action.setIcon({ tabId, path: PAGE_ICONS });
  await chrome.action.setBadgeText({ tabId, text: "" });
  await chrome.action.setTitle({ tabId, title: TITLE_UNAVAILABLE });
}

async function renderDefaultAction() {
  await chrome.action.setIcon({ path: PAGE_ICONS });
  await chrome.action.setBadgeText({ text: "" });
  await chrome.action.setTitle({ title: TITLE_LOCK });
}

async function readLock(href) {
  if (!href) return null;

  const locks = await readLocks();
  return scope.find(locks, href);
}

async function readLocks() {
  if (chrome.storage && chrome.storage.local) {
    const got = await chrome.storage.local.get(LOCKS_KEY);
    return normalizeLocks(got[LOCKS_KEY]);
  }

  return { ...memoryLocks };
}

async function writeLocks(locks) {
  if (chrome.storage && chrome.storage.local) {
    await chrome.storage.local.set({ [LOCKS_KEY]: locks });
    return;
  }

  memoryLocks = { ...locks };
}

function normalizeLocks(locks) {
  if (!locks || typeof locks !== "object" || Array.isArray(locks)) {
    return {};
  }

  return locks;
}
