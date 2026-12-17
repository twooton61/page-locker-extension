// Idempotent content script for page-locker.
// It owns exactly one navigation lock and custom tab name for this loaded
// document.

(() => {
  "use strict";

  const GLOBAL_KEY = "__pageLocker";
  const TITLE_PREFIX = "🔒 ";
  const CONFIRM_MESSAGE = "This page is locked. Leave it?";
  const ARM_MESSAGE =
    "🔒 Page Locker isn't active yet. Click anywhere on this page to turn on the leave warning.";
  // Events that can give the page user activation.
  const ARM_EVENTS = ["pointerdown", "mousedown", "keydown", "touchend"];
  const ARM_POLL_MS = 1000;

  if (globalThis[GLOBAL_KEY]) return;

  let enabled = false;
  let lockedHref = "";
  let mode = "exact";
  let lockKey = "";
  let titleObserver = null;
  let applyingTitle = false;
  let appliedTitle = null;
  let pageTitle = "";
  let customTitle = "";
  let allowNavigationUntil = 0;
  let armBanner = null;
  let armPoll = 0;

  function isLockActive() {
    if (!enabled) return false;

    // Reloading the extension invalidates its old scripts without removing
    // their DOM listeners. Those scripts must stop guarding the page.
    if (!chrome.runtime.id) {
      setLocked(false);
      return false;
    }

    return true;
  }

  function beforeUnload(event) {
    if (!isLockActive() || canNavigate()) return undefined;

    event.preventDefault();
    event.returnValue = true;
    return true;
  }

  // Chrome only shows the beforeunload dialog after the page has had a click
  // or keypress. Until then, tell the user the lock cannot warn them yet.
  function needsActivation() {
    const activation = globalThis.navigator && globalThis.navigator.userActivation;
    return Boolean(activation) && !activation.hasBeenActive;
  }

  function updateArmBanner() {
    if (isLockActive() && needsActivation()) {
      showArmBanner();
    } else {
      hideArmBanner();
    }
  }

  function onArmEvent() {
    window.setTimeout(updateArmBanner, 0);
  }

  function pollArmBanner() {
    // Clicks inside iframes activate this page without reaching its listeners.
    armPoll = window.setTimeout(() => {
      armPoll = 0;
      updateArmBanner();
    }, ARM_POLL_MS);
  }

  function showArmBanner() {
    if (!armPoll) pollArmBanner();
    if (armBanner) return;

    const root = document.documentElement || document.body;
    if (!root || typeof document.createElement !== "function") return;

    // A shadow root keeps site styles out. Styles are set through CSSOM so a
    // strict page Content-Security-Policy cannot block them.
    armBanner = document.createElement("page-locker-banner");
    Object.assign(armBanner.style, {
      all: "initial",
      position: "fixed",
      top: "0",
      left: "0",
      right: "0",
      zIndex: "2147483647",
    });
    const bar = document.createElement("div");
    bar.textContent = ARM_MESSAGE;
    bar.setAttribute("role", "status");
    Object.assign(bar.style, {
      boxSizing: "border-box",
      padding: "8px 16px",
      background: "#FBBF24",
      borderBottom: "2px solid #B45309",
      color: "#451A03",
      font: "600 14px/1.4 system-ui, sans-serif",
      textAlign: "center",
      cursor: "pointer",
    });
    // Clicking the banner itself gives the page user activation.
    bar.addEventListener("click", onArmEvent);
    armBanner.attachShadow({ mode: "closed" }).appendChild(bar);
    root.appendChild(armBanner);

    for (const name of ARM_EVENTS) window.addEventListener(name, onArmEvent, true);
  }

  function hideArmBanner() {
    if (!armBanner) return;

    for (const name of ARM_EVENTS) window.removeEventListener(name, onArmEvent, true);
    armBanner.remove();
    armBanner = null;
  }

  function getState() {
    return {
      enabled,
      href: location.href,
      lockedHref,
      mode,
      lockKey,
      customTitle,
    };
  }

  function setDocumentTitle(title) {
    applyingTitle = true;
    try {
      document.title = title;
    } finally {
      applyingTitle = false;
    }
  }

  // Locked pages get the lock prefix. Unlocked pages with a custom name show
  // just the name.
  function applyTitle() {
    if (applyingTitle || (!enabled && !customTitle)) return;
    if (!chrome.runtime.id) {
      setLocked(false);
      return;
    }

    if (document.title !== appliedTitle) {
      pageTitle = document.title;
    }

    const title = customTitle || pageTitle;
    const nextTitle = enabled && !title.startsWith(TITLE_PREFIX)
      ? `${TITLE_PREFIX}${title}`
      : title;
    appliedTitle = nextTitle;
    if (document.title !== nextTitle) setDocumentTitle(nextTitle);
  }

  function clearTitle() {
    if (appliedTitle !== null && document.title === appliedTitle) {
      setDocumentTitle(pageTitle);
    }

    appliedTitle = null;
  }

  function siteTitle() {
    return appliedTitle !== null && document.title === appliedTitle
      ? pageTitle
      : document.title;
  }

  function onClick(event) {
    if (!isLockActive() || event.defaultPrevented || canNavigate()) return;
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    const link = closestLink(event.target);
    if (!link || opensOutsideCurrentTab(link) || link.hasAttribute("download")) {
      return;
    }
    if (!isLeavingLockedUrl(link.href)) {
      allowScopedNavigation(link.href);
      return;
    }

    if (confirmNavigation()) return;

    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function onTurboBeforeVisit(event) {
    if (!isLockActive() || canNavigate()) return;

    const nextUrl = event.detail && event.detail.url;
    if (!nextUrl) return;
    if (!isLeavingLockedUrl(nextUrl)) {
      allowScopedNavigation(nextUrl);
      return;
    }

    if (confirmNavigation()) return;

    event.preventDefault();
  }

  function confirmNavigation() {
    if (!window.confirm(CONFIRM_MESSAGE)) return false;

    allowNavigationUntil = Date.now() + 3000;
    watchForUrlChange();
    return true;
  }

  function canNavigate() {
    return Date.now() < allowNavigationUntil;
  }

  function isLeavingLockedUrl(nextHref) {
    try {
      const next = new URL(nextHref, location.href).href;
      return !globalThis.pageLockerScope.matches({ href: lockedHref, mode }, next);
    } catch (_) {
      return false;
    }
  }

  function allowScopedNavigation(nextHref) {
    // A full document navigation within a broad scope also fires beforeunload.
    // Reloading the current URL still needs confirmation.
    if (new URL(nextHref, location.href).href !== location.href) {
      allowNavigationUntil = Date.now() + 3000;
      watchForUrlChange();
    }
  }

  function closestLink(target) {
    return target && typeof target.closest === "function"
      ? target.closest("a[href]")
      : null;
  }

  function opensOutsideCurrentTab(link) {
    const target = link.getAttribute("target");
    return Boolean(
      target && !["_self", "_top"].includes(target.toLowerCase())
    );
  }

  function watchForUrlChange() {
    const startHref = location.href;
    const deadline = Date.now() + 3000;

    const check = () => {
      if (!isLockActive()) return;

      if (location.href !== startHref) {
        allowNavigationUntil = 0;
        notifyUrlChanged();
        return;
      }

      if (Date.now() < deadline) {
        window.setTimeout(check, 100);
      }
    };

    window.setTimeout(check, 100);
  }

  function notifyUrlChanged() {
    try {
      const sent = chrome.runtime.sendMessage({
        source: "page-locker",
        type: "url-changed",
        href: location.href,
      });

      if (sent && typeof sent.catch === "function") {
        sent.catch(() => {});
      }
    } catch (_) {
      // Ignore: the background page may be unavailable during extension reloads.
    }
  }

  function startTitleObserver() {
    const root = document.head || document.documentElement;
    if (titleObserver || !root) return;

    titleObserver = new MutationObserver(() => {
      applyTitle();
    });
    titleObserver.observe(root, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  function stopTitleObserver() {
    if (!titleObserver) return;

    titleObserver.disconnect();
    titleObserver = null;
  }

  function setLocked(nextEnabled, href, title, nextMode = "exact", nextLockKey = "") {
    enabled = Boolean(nextEnabled);
    mode = nextMode;
    lockKey = enabled ? nextLockKey : "";
    lockedHref = enabled ? href || location.href : "";
    customTitle = typeof title === "string" ? title : "";

    window.removeEventListener("beforeunload", beforeUnload);
    document.removeEventListener("click", onClick, true);
    document.removeEventListener("turbo:before-visit", onTurboBeforeVisit, true);

    if (enabled) {
      window.addEventListener("beforeunload", beforeUnload);
      document.addEventListener("click", onClick, true);
      document.addEventListener("turbo:before-visit", onTurboBeforeVisit, true);
      updateArmBanner();
    } else {
      allowNavigationUntil = 0;
      hideArmBanner();
    }

    if (enabled || customTitle) {
      startTitleObserver();
      applyTitle();
    } else {
      stopTitleObserver();
      clearTitle();
    }

    return getState();
  }

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || message.source !== "page-locker") return false;

    if (message.type === "get-state") {
      sendResponse(getState());
      return false;
    }

    if (message.type === "set-locked") {
      sendResponse(setLocked(message.enabled, message.href, message.title, message.mode, message.lockKey));
      return false;
    }

    if (message.type === "prompt-title") {
      const original = siteTitle();
      const input = window.prompt(
        "Rename this tab. Leave blank to restore the site's title:",
        customTitle || original
      );
      const title = input === null ? null : input.trim();
      // Keeping the site's title saves no name, so the tab follows the site.
      sendResponse({ title: title === original ? "" : title });
      return false;
    }

    return false;
  });

  globalThis[GLOBAL_KEY] = {
    getState,
    setLocked,
  };
})();
