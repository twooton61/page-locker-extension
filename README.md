# page-locker

A tiny Chrome (Manifest V3) extension that locks selected URLs so Chrome asks for
confirmation before you navigate away, reload, or close them - useful when a page
has unsaved work, long-running state, or anything else you do not want to lose by
accident.

![page-locker locked page icon](icons/page-locked-128.png)

Click the toolbar icon on a normal web page to toggle an exact URL lock, including
the query string and fragment (the part after `#`).
Right-click the toolbar icon to choose the lock scope:

- **Lock exact URL (including query string)** - protects the full URL, including
  query parameters and the fragment. Changing a filter URL leaves this scope.
- **Lock page (allow query string changes)** - protects the current URL path.
  Query parameters and fragments can change, including filters that use
  `history.pushState`, while the lock and custom title stay active.
- **Lock domain (allow all paths and queries)** - allows navigation anywhere on
  the current hostname, such as `app.slack.com` or `3.basecamp.com`, and warns
  before following a link to another hostname. Subdomains are separate hosts.

Choosing a scope replaces saved rules covering the current URL. Existing saved
locks keep their original exact URL behavior. The tooltip shows the active mode.
When locked, page-locker applies these cues:

- **Navigation confirmation** - a standard `beforeunload` handler asks Chrome to
  show its built-in leave-page dialog before the document unloads, and an
  in-page guard catches app-level link navigation in single-page apps.
- **Title prefix** - a lock emoji is added to the page title so the tab is easy
  to spot in the tab strip.
- **Locked toolbar state** - the extension icon changes to the locked page icon,
  and the toolbar tooltip switches to the unlock action.
- **Not-active banner** - Chrome only shows the leave-page dialog after you
  click or type in the page. Until then, including tabs restored after a
  browser restart, an amber banner at the top of the page says the lock is not
  active yet. Click anywhere on the page, including the banner, to hide it.

Locks are saved by scope. Returning to a matching URL reapplies the navigation
confirmation and lock title automatically, including in other open tabs. Click
the toolbar icon on a locked page to remove all saved rules covering its URL.
Removing a rule also updates other tabs covered by that rule.

When you lock a page, a prompt lets you rename its tab. Cancel or leave the
name blank to keep the site's title. To rename any page, locked or not,
right-click the toolbar icon and choose **Rename page…**. Names survive reloads
and browser restarts. A locked page shows its name after the lock emoji. An
unlocked page shows just the name, with no extra marker.

A locked page's name is saved with its lock scope. An unlocked page's name
covers its exact URL. Unlocking keeps the name. To remove a name, rename the
page with a blank name, and the tab follows the site's title again.

## Zero dependencies

This extension is, and is intended to stay, **zero-dependency**: no npm packages,
no build step, no bundler, no runtime CDN fetches - just plain vanilla JavaScript
and the standard Chrome extension APIs. The folder you clone is the folder you
load.

## Install (unpacked)

1. Clone or download this repo.
2. Open `chrome://extensions`.
3. Toggle **Developer mode** on (top right).
4. Click **Load unpacked** and select this folder.

## Usage notes

Modern browsers control the exact confirmation dialog text, and Chrome only
shows the dialog after the page has received user interaction (the not-active
banner marks pages that have not). Restricted pages
such as `chrome://` pages cannot be locked because extensions cannot inject
content scripts there.

Locks are stored in `chrome.storage.local`, so they survive navigation and
browser restarts. The extension requests host access for normal web pages so it
can reapply a saved lock when a matching URL loads again. On browser startup,
page-locker checks open tabs and re-arms any restored tab whose URL matches a
saved lock.

Link clicks and Turbo visits inside the selected scope proceed without a prompt.
Closing or reloading the tab still uses Chrome's confirmation dialog. Chrome does
not expose the destination URL to `beforeunload`, so address-bar navigation,
forms, and other full document navigations outside the link guard can still show
a confirmation within the same scope. Scripted History API changes and browser
Back/Forward within a document cannot be cancelled by this guard; the saved scope
is reapplied to the resulting URL.

## How it works

- `manifest.json` - Manifest V3 metadata, toolbar action, icons, storage and
  scripting permissions, and host access for normal web pages.
- `background.js` - service worker that toggles saved URL locks, updates the
  toolbar icon/title, and reapplies locks after navigation.
- `lock-scope.js` - shared URL, page, and hostname matching rules.
- `content.js` - idempotent page script that owns the `beforeunload` listener,
  in-page navigation guard, title prefix, and not-active banner for the loaded
  document.
- `icons/` - editable SVG sources and PNG exports for the unlocked and locked
  unified page-and-lock icons. The page forms the lock body: a blue outline
  with a transparent interior means unlocked; an amber fill means locked.
- `scripts/render-icons.sh` - regenerates the 16, 32, 48, and 128 px PNGs from
  the SVGs. Requires `rsvg-convert` (librsvg) only when editing icons; the
  extension still loads directly without a build step.

## Tests

Run `node --test tests/page-locker.test.cjs` (Node.js 18 or newer).
