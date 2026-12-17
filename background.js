// Background service worker for page-locker.
// Click the extension action to persistently toggle a beforeunload lock for the
// active URL, including its query string and fragment. Saved rules are locks
// or, with `locked: false`, custom tab names for unlocked pages.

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
    title: "Rename page…",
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
      // A custom name outlives its lock as a name-only rule.
      for (const [key, lock] of Object.entries(locks)) {
        if (!scope.isLocked(lock)) continue;
        if (!scope.matches(lock, href) && key !== state.lockKey) continue;
        if (lock.title) {
          locks[key] = { ...lock, locked: false };
        } else {
          delete locks[key];
        }
      }
      await writeLocks(locks);
      await reconcileTab(tab.id);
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
    await promptForTitle(tab.id);
    await syncOpenTabs();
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
  const existing = locks[key];
  // Replace all covering locks so the selected mode takes effect immediately.
  // Name-only rules stay, so a broader name keeps naming its other pages.
  for (const [ruleKey, lock] of Object.entries(locks)) {
    if (scope.isLocked(lock) && scope.matches(lock, href)) delete locks[ruleKey];
  }
  locks[key] = {
    href,
    mode,
    lockedAt: new Date().toISOString(),
    title: existing?.title || previous?.title || "",
  };
  await writeLocks(locks);
  // Apply and name the clicked tab before syncing others: a frozen
  // background tab can stall the sync and would hold back the prompt.
  await reconcileTab(tabId);
  await promptForTitle(tabId);
  await syncOpenTabs();
}

async function promptForTitle(tabId) {
  try {
    await reconcileTab(tabId);
    const state = await getPageState(tabId);
    const response = await chrome.tabs.sendMessage(tabId, {
      source: "page-locker",
      type: "prompt-title",
    });
    if (typeof response?.title !== "string") return;

    const currentState = await getPageState(tabId);
    if (!state.href || currentState.href !== state.href) return;

    const locks = await readLocks();
    saveTitle(locks, state.href, response.title);
    await writeLocks(locks);
    await reconcileTab(tabId);
  } catch (error) {
    console.warn("page-locker: unable to rename page", error);
  }
}

function saveTitle(locks, href, title) {
  if (!title) {
    // Clear every name covering this URL so the site's title shows again.
    for (const [key, rule] of Object.entries(locks)) {
      if (!rule.title || !scope.matches(rule, href)) continue;
      if (scope.isLocked(rule)) {
        locks[key] = { ...rule, title: "" };
      } else {
        delete locks[key];
      }
    }
    return;
  }

  // A locked page keeps its name with its lock scope. An unlocked page
  // updates the name covering it, or gets a name for its exact URL.
  const target = scope.find(locks, href) || scope.findName(locks, href);
  if (target) {
    locks[target.key] = { ...locks[target.key], title };
  } else {
    locks[scope.key(href, "exact")] = { href, mode: "exact", locked: false, title };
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
    const locks = href ? await readLocks() : {};
    const lock = href ? scope.find(locks, href) : null;
    const name = href ? scope.findName(locks, href) : null;
    const shouldLock = Boolean(lock);
    const lockedHref = shouldLock ? lock.href : "";
    const title = name?.title || "";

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
