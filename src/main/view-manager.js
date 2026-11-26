const { WebContentsView, webContents, shell, nativeTheme, Menu, clipboard, app, screen, Notification, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const {
  getSessionForApp,
  PROMPT_PERMISSIONS,
  PERMISSION_MENU_LABELS,
  PERMISSION_ICONS,
  getAppPermissionState,
  permissionStates,
  setAppPermissionState,
  registerAppWebContents,
  isPermissionGranted,
} = require('./session-manager');
const { rootDomain, siteOf, looksLikeAuthFlow } = require('./url-utils');
const { watchTitleCount, watchAppBadge } = require('./unread-tracker');
const configStore = require('./config-store');
const { LazyOverlay } = require('./lazy-overlay');
const {
  APP_META_CHANGED,
  NAV_STATE_CHANGED,
  UNREAD_CHANGED,
  TABS_CHANGED,
  ACTIVE_VIEW_CHANGED,
  APPS_CHANGED,
  GROUP_MENU_OPENED,
  PERMISSION_MENU_OPENED,
  TAB_MENU_CLOSED,
  START_TAB_RENAME,
} = require('../renderer/shared/ipc-channels');

const SIDEBAR_WIDTH = 54; // adjust to final design; must match --sidebar-width in sidebar/styles.css
const TITLEBAR_HEIGHT = 36; // must match --titlebar-height in sidebar/styles.css
// Matches the sidebar app-button's border-radius (styles.css .app-button);
// adjust the value here and in corner-mask/index.html together if it looks off.
const CORNER_RADIUS = 7;
// The webview itself can't take a CSS border (it's a native view), so its
// bounds are inset by this much on the top/left and #webview-border-top/
// -left (styles.css) draw a line in the resulting gap.
const BORDER_WIDTH = 1;
// The corner mask's box needs to be this much bigger than CORNER_RADIUS
// alone so its border ring's outer edge lands exactly at the real radius —
// see corner-mask/index.html. Must match --corner-box-size in styles.css.
const CORNER_BOX_SIZE = CORNER_RADIUS + BORDER_WIDTH;
// Generous fixed size for the tooltip overlay box — the tooltip pill inside
// it is left-aligned and sized to its own text (with ellipsis if it doesn't
// fit), so this only needs to be large enough for realistic titles.
const TOOLTIP_WIDTH = 260;
const TOOLTIP_HEIGHT = 24;
// Taller variant when a group label is showing as its own line above the
// title (see tooltip-overlay/index.html) rather than appended onto it —
// must match that file's own two-line layout height.
const TOOLTIP_HEIGHT_WITH_LABEL = 40;
// No native auto-sizing across the WebContentsView boundary, so this box is
// sized here to exactly fit tab-menu/index.html's content — these must
// match that file's own #menu padding/gap and row heights (see its comment).
const TAB_MENU_WIDTH = 280;
const TAB_MENU_ROW_HEIGHT = 30;
const TAB_MENU_GAP = 6;
const TAB_MENU_PADDING = 8;
// Rows below the URL field: primary view only offers duplicate/open-
// externally (2); a tab also offers promoting itself to an app or to
// primary (4); the "new tab" flavor (see openNewTabMenu) offers none of
// these — there's no existing view yet to act on — just the field itself.
function tabMenuHeight(actionRows) {
  const rows = 1 + actionRows; // + the URL field itself
  return TAB_MENU_PADDING * 2 + rows * TAB_MENU_ROW_HEIGHT + (rows - 1) * TAB_MENU_GAP;
}

// Same no-native-autosize situation as the tab menu above — these must
// match group-menu/index.html's own padding/gap/row-height values.
const GROUP_MENU_WIDTH = 260;
const GROUP_MENU_PADDING = 10;
const GROUP_MENU_GAP = 10;
const GROUP_MENU_LABEL_HEIGHT = 30;
// 18px dot + clearance for the selected-state ring, which extends a few px
// beyond the dot itself (see .swatch.selected's box-shadow).
const GROUP_MENU_SWATCH_ROW_HEIGHT = 28;
const GROUP_MENU_HEIGHT =
  GROUP_MENU_PADDING * 2 + GROUP_MENU_LABEL_HEIGHT + GROUP_MENU_GAP + GROUP_MENU_SWATCH_ROW_HEIGHT;
// The find bar (find-bar/index.html) sits in the page's top-right corner,
// like a browser's: 6px padding around a 28px-tall row, plus its border.
const FIND_BAR_WIDTH = 340;
const FIND_BAR_HEIGHT = 42;
const FIND_BAR_MARGIN = 12;

// Same no-native-autosize situation, for the per-app site-permissions
// popover — must match permission-menu/index.html's own padding/gap/row
// values. One row per PROMPT_PERMISSIONS entry, plus a title row on top.
const PERMISSION_MENU_WIDTH = 300;
const PERMISSION_MENU_PADDING = 10;
const PERMISSION_MENU_GAP = 8;
const PERMISSION_MENU_TITLE_HEIGHT = 18;
const PERMISSION_MENU_ROW_HEIGHT = 30;
const PERMISSION_MENU_ROW_COUNT = PROMPT_PERMISSIONS.size;
const PERMISSION_MENU_HEIGHT =
  PERMISSION_MENU_PADDING * 2 +
  PERMISSION_MENU_TITLE_HEIGHT +
  PERMISSION_MENU_GAP +
  PERMISSION_MENU_ROW_COUNT * PERMISSION_MENU_ROW_HEIGHT +
  (PERMISSION_MENU_ROW_COUNT - 1) * PERMISSION_MENU_GAP;

// How often checkIdleViews() sweeps for eligible-and-idle views — a fixed
// cadence separate from the user-configurable idle threshold itself
// (configStore.getHibernationIdleMinutes), so lowering that threshold takes
// effect within one sweep instead of needing a restart.
const HIBERNATE_CHECK_INTERVAL_MS = 2 * 60 * 1000;

// Passed to every pinned-app WebContentsView's webPreferences.additionalArguments
// (which Electron appends to that renderer's own process.argv — the
// documented way to hand a preload script a small flag) so
// webview-preload.js can gate its dev-only debug logging the same way
// index.js's appMenu gates its own debug menu item on app.isPackaged.
// Computed once here rather than inline in getOrCreate/getOrCreateTabView
// since `app` is shadowed by their own app-config parameter in both.
const DEV_PRELOAD_ARGS = app.isPackaged ? [] : ['--ballast-dev'];

// See getOrCreate's 'close' handler.
const SELF_CLOSE_REOPEN_MIN_MS = 5000;

// What attachWindowOpenHandler returns for a popup it lets open as a real
// window (sign-in popups, Slack's huddle window) — the opener relationship
// those depend on only survives if Electron creates the window itself.
// Sign-in popups always get a sign-in-sized window centered over Ballast
// (positioned afterwards, in did-create-window — see
// attachWindowOpenHandler). Their own requested size/position can't be
// trusted here: the page works it out from its own window metrics, which
// inside an embedded view describe Ballast's whole window or the primary
// monitor instead (Figma's "Continue with Google" opened Ballast-sized when
// snapped, or centered on the primary monitor otherwise). Other popups
// (Slack's huddle window) keep the size they ask for, falling back to the
// same default when they don't name one.
const POPUP_DEFAULT_WIDTH = 610;
const POPUP_DEFAULT_HEIGHT = 700;

function popupHasSize(features) {
  return /(?:^|,)\s*(?:width|height)\s*=/i.test(features || '');
}

function popupWindow(useDefaultBounds) {
  return {
    action: 'allow',
    overrideBrowserWindowOptions: {
      ...(useDefaultBounds ? { width: POPUP_DEFAULT_WIDTH, height: POPUP_DEFAULT_HEIGHT } : {}),
      // Slack asks for show=no — its own desktop app reveals the window
      // itself later, which a browser (and this) never does. A browser
      // ignores that feature anyway; Electron honors it, leaving the huddle
      // window open but invisible. A default-bounds popup starts hidden too,
      // but only until did-create-window has moved it into place and shows
      // it, so it never flashes up somewhere else first.
      show: !useDefaultBounds,
      autoHideMenuBar: true,
      icon: path.join(__dirname, '..', '..', 'assets', 'icons', 'Ballast_Icon.png'),
      webPreferences: { contextIsolation: true, sandbox: true },
    },
  };
}

// Friendly service names for notification titles (see webview-preload.js's
// Notification wrapper) — every toast otherwise just says "Ballast", with
// no hint which pinned app it came from. Matched by hostname suffix against
// where the app actually is now (lastUrl), not its stored name, which is
// often whatever page it was added from (a login or search page). Anything
// not listed falls back to its bare hostname.
const APP_LABELS = [
  ['mail.google.com', 'Gmail'],
  ['calendar.google.com', 'Google Calendar'],
  ['messages.google.com', 'Google Messages'],
  ['keep.google.com', 'Google Keep'],
  ['slack.com', 'Slack'],
  ['whatsapp.com', 'WhatsApp'],
  ['telegram.org', 'Telegram'],
  ['discord.com', 'Discord'],
];

function appLabel(appConfig) {
  let hostname;
  try {
    hostname = new URL(appConfig.lastUrl || appConfig.url).hostname;
  } catch {
    return appConfig.name || '';
  }
  const match = APP_LABELS.find(([suffix]) => hostname === suffix || hostname.endsWith('.' + suffix));
  return match ? match[1] : hostname.replace(/^www\./, '');
}

// Apps whose notifications stay on screen until dismissed instead of
// fading after a few seconds — an event reminder is easy to miss otherwise,
// unlike a chat message that's still waiting in the app when you're back.
// Shown by main itself, with a Dismiss button — see
// showPersistentNotification.
const PERSISTENT_NOTIFICATION_APPS = new Set(['Google Calendar']);

function escapeXml(text) {
  return String(text).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c]);
}

// Windows toast for showPersistentNotification: "reminder" keeps it on
// screen until dealt with, and the one Dismiss button carries Electron's
// own action arguments so it reports as an 'action' for notification `id`.
function reminderToastXml({ id, title, body, iconPath }) {
  const image = iconPath ? `<image placement="appLogoOverride" hint-crop="none" src="${escapeXml(iconPath)}"/>` : '';
  return `<toast scenario="reminder">
  <visual><binding template="ToastGeneric">
    <text>${escapeXml(title)}</text>
    <text>${escapeXml(body)}</text>
    ${image}
  </binding></visual>
  <actions>
    <action activationType="foreground" arguments="${escapeXml(`type=action&action=0&tag=${id}`)}" content="Dismiss"/>
  </actions>
</toast>`;
}

// DEV_PRELOAD_ARGS plus the app's label and notification style — same
// additionalArguments mechanism, read back by webview-preload.js.
function preloadArgsFor(appConfig) {
  const label = appLabel(appConfig);
  const args = [...DEV_PRELOAD_ARGS, `--ballast-app-label=${label}`];
  if (PERSISTENT_NOTIFICATION_APPS.has(label)) args.push('--ballast-persistent-notifications');
  return args;
}

// Electron's default UA appends "Electron/x.y.z", which is exactly what
// sites like WhatsApp Web and Teams sniff for to show an "unsupported
// browser, please update" nag — regardless of how current the actual
// Chromium underneath is (see spec section 10). Presenting as plain desktop
// Chrome, at the real Chromium version this build ships, avoids that
// without actually lying about the rendering engine. Windows-only for now;
// revisit the platform string if/when macOS support is added.
const DESKTOP_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${process.versions.chrome} Safari/537.36`;

// What a view falls back to after hitting a Cloudflare challenge (see
// attachCloudflareFallback): Cloudflare can tell this isn't real Chrome no
// matter how consistently it's dressed up (even with matching "Google
// Chrome" client-hint brands), so DESKTOP_USER_AGENT never passes its
// "Just a moment..." check — but an honest Electron UA passes it on its
// own in a few seconds. Electron's default minus the app's own name token.
const HONEST_USER_AGENT =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) ` +
  `Chrome/${process.versions.chrome} Electron/${process.versions.electron} Safari/537.36`;

const cloudflareFallbackSessions = new WeakSet();

// Only ordinary web pages are ever opened as tabs — page content can point
// a link or image at file://, a custom protocol, ...
function isWebUrl(url) {
  return /^https?:[/][/]/i.test(url || '');
}

class ViewManager {
  constructor(win) {
    this.win = win;
    this.views = new Map(); // appId -> WebContentsView (each pinned app's own primary view)
    this.tabViews = new Map(); // tabId -> WebContentsView (lazily created — see getOrCreateTabView)
    this.activeTabByApp = new Map(); // appId -> tabId | null (null = that app's own primary view)
    this.focusedView = null; // whichever view (primary or tab) is currently attached/visible
    this.meta = new Map(); // appId -> { title, faviconUrl }
    this.persistentNotifications = new Map(); // see showPersistentNotification
    this.unread = new Map(); // appId -> count
    this.activeId = null; // which pinned app is selected in the sidebar
    this.theme = nativeTheme.shouldUseDarkColors ? 'dark' : 'light'; // kept current by setTheme(), read by any overlay that (re)loads later
    // appId (primary views) or tabId (tab views) -> Date.now() of last
    // creation/focus — see touchFocusTime/checkIdleViews. Distinct id
    // shapes (slug vs 'tab-...') mean the two kinds never collide sharing
    // one map.
    this.lastFocusedAt = new Map();

    this.win.on('resize', () => {
      if (this.focusedView) this.layout(this.focusedView);
      this.layoutPermissionsPage();
      this.layoutHibernationPage();
      this.layoutFindBar();
    });

    // Sweeps for idle, hibernation-eligible views on a fixed cadence — see
    // checkIdleViews for the actual eligibility rule (global mode + per-app
    // override + never the focused view).
    this.hibernateTimer = setInterval(() => this.checkIdleViews(), HIBERNATE_CHECK_INTERVAL_MS);

    // Closing the window doesn't end the views' pages — on macOS the app
    // keeps running and a new window gets its own ViewManager, so this
    // one's views and timer would otherwise live on, unreachable. The maps
    // are cleared before anything is closed so the self-close 'close'
    // handlers (getOrCreate/getOrCreateTabView) don't treat this as the
    // page closing itself and remove saved tabs.
    this.win.once('closed', () => {
      clearInterval(this.hibernateTimer);
      const pages = [
        ...this.views.values(),
        ...this.tabViews.values(),
        this.cornerMask,
        this.tooltipOverlay,
        ...this.loadedLazyOverlays(),
      ];
      this.views.clear();
      this.tabViews.clear();
      this.focusedView = null;
      this.findView = null;
      for (const view of pages) {
        if (!view.webContents.isDestroyed()) view.webContents.close();
      }
    });

    // Electron has no API to round a WebContentsView's own corner, so this
    // is a small transparent overlay painted with an inverse-rounded-corner
    // shape, sitting exactly over the content view's top-left corner.
    this.cornerMask = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'corner-mask-preload.js'),
        contextIsolation: true,
        sandbox: true,
      },
    });
    this.cornerMask.setBackgroundColor('#00000000');
    this.cornerMask.webContents.loadFile(
      path.join(__dirname, '..', 'renderer', 'corner-mask', 'index.html')
    );
    // Sending the initial theme right after loadFile() would race the
    // page's own preload/script registering its listener (loadFile is
    // async); waiting for did-finish-load guarantees it's actually ready.
    this.cornerMask.webContents.once('did-finish-load', () => this.sendThemeTo(this.cornerMask));
    this.cornerMask.setBounds({
      x: SIDEBAR_WIDTH,
      y: TITLEBAR_HEIGHT,
      width: CORNER_BOX_SIZE,
      height: CORNER_BOX_SIZE,
    });
    this.win.contentView.addChildView(this.cornerMask);

    // Same problem, same fix, for tooltips: a plain HTML tooltip in the
    // sidebar's own page renders *underneath* the active app view wherever
    // the two overlap, which is most of a tooltip's width once the sidebar
    // is as narrow as it is. This overlay sits above the app view instead.
    this.tooltipOverlay = new WebContentsView({
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'tooltip-preload.js'),
        contextIsolation: true,
        sandbox: true,
      },
    });
    this.tooltipOverlay.setBackgroundColor('#00000000');
    this.tooltipOverlay.webContents.loadFile(
      path.join(__dirname, '..', 'renderer', 'tooltip-overlay', 'index.html')
    );
    this.tooltipOverlay.webContents.once('did-finish-load', () => this.sendThemeTo(this.tooltipOverlay));
    this.win.contentView.addChildView(this.tooltipOverlay);

    // The rest of the overlays — the per-tab menu (URL field + duplicate/
    // promote/open-externally actions), a group's color/label popover, an
    // app's site-permissions popover, and the two full-window settings
    // pages — use the same float-above-the-app-view technique, but are
    // opened rarely, so each is only loaded while in use (see LazyOverlay).
    // The getters below keep `this.tabMenuOverlay` etc. working for the
    // open paths, which create on demand; close/theme/z-order paths use
    // `.existing` instead so they never create one just to close it.
    this.lazyOverlays = {
      tabMenu: new LazyOverlay(this.win, {
        name: 'tab-menu',
        onCreate: (view) => {
          this.sendThemeTo(view);
          // positionTabMenu gives this real OS focus on open (see its own
          // comment for why) — 'blur' is what then tells us the user
          // clicked away, wherever that click actually landed: a pinned
          // app's own WebContentsView (a separate native view the
          // sidebar's own click handlers have no visibility into at all),
          // the sidebar itself, even switching to a different OS window
          // entirely all blur this the same way. A much more general signal
          // than trying to listen for clicks everywhere they could happen.
          view.webContents.on('blur', () => this.closeTabMenu());
          // A freshly created menu is still loading when positionTabMenu
          // focuses it, which doesn't stick — focus again once it can take it.
          view.webContents.once('did-finish-load', () => {
            if (this.tabMenuContext) view.webContents.focus();
          });
        },
      }),
      groupMenu: new LazyOverlay(this.win, { name: 'group-menu', onCreate: (view) => this.sendThemeTo(view) }),
      permissionMenu: new LazyOverlay(this.win, { name: 'permission-menu', onCreate: (view) => this.sendThemeTo(view) }),
      // Unlike the popovers, these two are full-window modal layers (see
      // openPermissionsPage/openHibernationPage) — their own HTML does the
      // centering/backdrop, so they only ever need the whole content area.
      permissionsPage: new LazyOverlay(this.win, { name: 'permissions-page', onCreate: (view) => this.sendThemeTo(view) }),
      hibernationPage: new LazyOverlay(this.win, { name: 'hibernation-page', onCreate: (view) => this.sendThemeTo(view) }),
      findBar: new LazyOverlay(this.win, {
        name: 'find-bar',
        onCreate: (view) => {
          this.sendThemeTo(view);
          // Same as the tab menu: focus given while it's still loading
          // doesn't stick.
          view.webContents.once('did-finish-load', () => {
            if (this.findView) view.webContents.focus();
          });
        },
      }),
    };
    this.tabMenuContext = null; // { appId, tabId } while open, else null
    this.groupMenuContext = null; // groupId while open, else null
    this.permissionMenuContext = null; // appId while open, else null
    this.permissionsPageOpen = false;
    this.hibernationPageOpen = false;
    this.findView = null; // the view the find bar is searching while open, else null
    this.findText = ''; // last query, offered again the next time the bar opens
    this.findSessionText = null; // query of the search in progress — see findInPage

    // Ctrl+F from the sidebar too, not just from inside a page.
    this.attachFindShortcut(this.win.webContents);
  }

  get tabMenuOverlay() {
    return this.lazyOverlays.tabMenu.view;
  }

  get groupMenuOverlay() {
    return this.lazyOverlays.groupMenu.view;
  }

  get permissionMenuOverlay() {
    return this.lazyOverlays.permissionMenu.view;
  }

  get permissionsPageOverlay() {
    return this.lazyOverlays.permissionsPage.view;
  }

  get hibernationPageOverlay() {
    return this.lazyOverlays.hibernationPage.view;
  }

  get findBarOverlay() {
    return this.lazyOverlays.findBar.view;
  }

  // Only the lazy overlays currently loaded — see LazyOverlay.
  loadedLazyOverlays() {
    return Object.values(this.lazyOverlays)
      .map((overlay) => overlay.existing)
      .filter(Boolean);
  }

  // Every update the sidebar gets goes through here. Pages keep reporting
  // things (an unread count cleared on unload, a title change) while
  // Ballast is closing, after the window — and the sidebar's webContents
  // with it — is already gone; sending then throws "Object has been
  // destroyed" as an uncaught error dialog on the way out.
  sendToSidebar(channel, ...args) {
    if (this.win.isDestroyed() || this.win.webContents.isDestroyed()) return;
    this.win.webContents.send(channel, ...args);
  }

  sendThemeTo(view) {
    view.webContents.send('app:theme-changed', { theme: this.theme });
  }

  // Called from main/index.js whenever nativeTheme resolves to a different
  // theme (a menu selection, or the OS itself changing while "System" is
  // selected) — propagates to every overlay view; the sidebar's own copy
  // (mainWindow.webContents) is pushed separately by the caller, since it's
  // not one of these overlay views.
  setTheme(theme) {
    this.theme = theme;
    this.sendThemeTo(this.cornerMask);
    this.sendThemeTo(this.tooltipOverlay);
    this.loadedLazyOverlays().forEach((view) => this.sendThemeTo(view));
  }

  // Re-adding an existing child view moves it to the top of the z-order, so
  // call this after any addChildView() that might otherwise bury an overlay
  // under the app view it just attached.
  raiseOverlays() {
    this.win.contentView.addChildView(this.cornerMask);
    this.win.contentView.addChildView(this.tooltipOverlay);
    this.loadedLazyOverlays().forEach((view) => this.win.contentView.addChildView(view));
  }

  // placement 'right' (the sidebar's app icons): (x, y) is the point just
  // right of the trigger, vertically centered on it. 'below' (tab chips,
  // which sit side by side in a row): (x, y) is the trigger's bottom-left
  // corner, clamped so the tooltip can't run off the window's right edge.
  showTooltip(title, label, x, y, placement = 'right') {
    const height = label ? TOOLTIP_HEIGHT_WITH_LABEL : TOOLTIP_HEIGHT;
    let bounds;
    if (placement === 'below') {
      const [contentWidth] = this.win.getContentSize();
      bounds = { x: Math.max(8, Math.min(Math.round(x), contentWidth - TOOLTIP_WIDTH - 8)), y: Math.round(y) + 4 };
    } else {
      bounds = { x: Math.round(x), y: Math.round(y - height / 2) };
    }
    this.tooltipOverlay.setBounds({ ...bounds, width: TOOLTIP_WIDTH, height });
    this.tooltipOverlay.webContents.send('tooltip:update', { title, label, visible: true });
    this.raiseOverlays();
  }

  hideTooltip() {
    this.tooltipOverlay.webContents.send('tooltip:update', { visible: false });
    // Hiding the tooltip's HTML isn't enough on its own: the overlay view
    // itself is still a native view stacked above the app view, and a
    // transparent one still swallows the mouse — left in place, it silently
    // kills hover/clicks across a 260px-wide strip of whatever page is
    // underneath (e.g. Slack's channel list, right beside the sidebar). Park
    // it offscreen like every other overlay's close path does.
    this.tooltipOverlay.setBounds({ x: -10000, y: -10000, width: TOOLTIP_WIDTH, height: TOOLTIP_HEIGHT });
  }

  // Shared by openTabMenu/openNewTabMenu below — centers the overlay under
  // (x, the trigger's own horizontal midpoint) y (its bottom edge), clamped
  // so it can't run off either side of the window, and gives it real OS
  // keyboard focus so the URL field is immediately typeable — a WebContentsView
  // doesn't get that just from being made visible/positioned on screen, it's
  // a separate native view from whatever had focus before (the sidebar,
  // typically), and index.js's own urlInput.focus() call is a no-op without
  // this: focusing a page's own <input> can't itself pull OS-level focus
  // over to the WebContentsView that page is in.
  positionTabMenu(x, y, height) {
    const [contentWidth] = this.win.getContentSize();
    const centeredX = Math.round(x) - TAB_MENU_WIDTH / 2;
    const clampedX = Math.max(8, Math.min(centeredX, contentWidth - TAB_MENU_WIDTH - 8));
    this.tabMenuOverlay.setBounds({ x: clampedX, y: Math.round(y) + 4, width: TAB_MENU_WIDTH, height });
    this.tabMenuOverlay.webContents.focus();
  }

  // Opened by clicking a chip that's already active (see sidebar index.js)
  // — the app's own primary chip or one of its tabs — a small menu
  // centered below it for editing the current URL directly, duplicating
  // it, promoting a tab to its own pinned app or to primary, or handing it
  // off to the OS browser. tabId is null for the primary view's own menu.
  openTabMenu(appId, tabId, x, y) {
    const isPrimary = !tabId;
    let url;
    if (isPrimary) {
      const view = this.views.get(appId);
      const app = configStore.getApp(appId);
      if (!view || !app) return;
      url = view.webContents.getURL() || app.lastUrl || app.url;
    } else {
      const tab = configStore.getTabs(appId).find((t) => t.id === tabId);
      if (!tab) return;
      url = this.tabViews.get(tabId)?.webContents.getURL() || tab.url;
    }

    this.tabMenuContext = { appId, tabId: isPrimary ? null : tabId };
    this.positionTabMenu(x, y, tabMenuHeight(isPrimary ? 2 : 4));
    this.tabMenuOverlay.webContents.send('tab-menu:open', { url, isPrimary });
    this.raiseOverlays();
  }

  // The tab strip's own "+" button (see sidebar index.js) — same overlay as
  // openTabMenu above, positioned the same way, but with no existing
  // view/tab to show a URL for or act on: an empty field, none of the
  // duplicate/promote/set-primary/open-externally actions (see
  // tab-menu/index.js's onOpen), and submitting it creates a brand new tab
  // instead of navigating one that already exists (see tabMenuNavigate's
  // own isNewTab branch).
  openNewTabMenu(appId, x, y) {
    if (!configStore.getApp(appId)) return;
    this.tabMenuContext = { appId, tabId: null, isNewTab: true };
    this.positionTabMenu(x, y, tabMenuHeight(0));
    this.tabMenuOverlay.webContents.send('tab-menu:open', { url: '', isPrimary: true, isNewTab: true });
    this.raiseOverlays();
  }

  closeTabMenu() {
    this.tabMenuContext = null;
    this.sendToSidebar(TAB_MENU_CLOSED);
    const overlay = this.lazyOverlays.tabMenu.existing;
    if (!overlay) return;
    overlay.webContents.send('tab-menu:close');
    // Parked off-screen at a real size rather than collapsed to 0x0 — a
    // zero-size WebContentsView appears to stop compositing updates
    // entirely while hidden, which silently swallowed the animation-reset
    // DOM change sent above before it ever got a chance to actually paint;
    // by the time this reopened, the compositor's last real frame was
    // still the old fully-visible one. Keeping a real, constant viewport
    // size — just off the visible window — keeps it rendering normally
    // the whole time it's "closed".
    overlay.setBounds({ x: -10000, y: -10000, width: TAB_MENU_WIDTH, height: tabMenuHeight(4) });
    this.lazyOverlays.tabMenu.scheduleTeardown();
  }

  // Opened by right-clicking either a group's own empty container space or,
  // via the "Customize group" item, a member app's context menu — a small
  // popover for naming the group and picking its sidebar accent color.
  // Unlike the tab menu's actions, picking a color or editing the label
  // here doesn't close the popover itself (see group-menu/index.js) — it's
  // meant to stay open for further edits, only dismissed explicitly.
  openGroupMenu(groupId, x, y) {
    const group = configStore.getGroups().find((g) => g.id === groupId);
    if (!group) return;

    this.groupMenuContext = groupId;
    const [contentWidth] = this.win.getContentSize();
    const centeredX = Math.round(x) - GROUP_MENU_WIDTH / 2;
    const clampedX = Math.max(8, Math.min(centeredX, contentWidth - GROUP_MENU_WIDTH - 8));
    this.groupMenuOverlay.setBounds({
      x: clampedX,
      y: Math.round(y) + 4,
      width: GROUP_MENU_WIDTH,
      height: GROUP_MENU_HEIGHT,
    });
    this.groupMenuOverlay.webContents.send('group-menu:open', { label: group.label, color: group.color });
    this.raiseOverlays();
    // Lets the sidebar close this on the next click elsewhere regardless of
    // which trigger opened it — see GROUP_MENU_OPENED's own comment.
    this.sendToSidebar(GROUP_MENU_OPENED);
  }

  closeGroupMenu() {
    this.groupMenuContext = null;
    const overlay = this.lazyOverlays.groupMenu.existing;
    if (!overlay) return;
    overlay.webContents.send('group-menu:close');
    // Parked off-screen at a real size rather than collapsed to 0x0 — see
    // closeTabMenu's identical comment for why.
    overlay.setBounds({ x: -10000, y: -10000, width: GROUP_MENU_WIDTH, height: GROUP_MENU_HEIGHT });
    this.lazyOverlays.groupMenu.scheduleTeardown();
  }

  groupMenuSetColor(color) {
    if (!this.groupMenuContext) return;
    configStore.setGroupColor(this.groupMenuContext, color);
    this.sendToSidebar(APPS_CHANGED);
  }

  groupMenuSetLabel(label) {
    if (!this.groupMenuContext) return;
    configStore.setGroupLabel(this.groupMenuContext, label);
    this.sendToSidebar(APPS_CHANGED);
  }

  // Builds the { key, label, state } list both the per-app popover and the
  // all-apps audit table render as rows/columns — kept in one place so the
  // two UIs can't quietly drift apart on which permissions they show.
  permissionRowsForApp(app) {
    return [...PROMPT_PERMISSIONS].map((permission) => ({
      key: permission,
      label: PERMISSION_MENU_LABELS[permission] || permission,
      icon: PERMISSION_ICONS[permission] || '',
      state: getAppPermissionState(app, permission),
      states: permissionStates(permission),
    }));
  }

  // Opened via the per-app right-click menu's "Site permissions..." item
  // (see ipc.js) — a small popover for reviewing/changing what one app is
  // allowed to do, without needing to trigger a real permission prompt
  // again first (the whole reason this exists: there was previously no way
  // back from an accidental Block).
  openPermissionMenu(appId, x, y) {
    const app = configStore.getApp(appId);
    if (!app) return;

    this.permissionMenuContext = appId;
    const [contentWidth] = this.win.getContentSize();
    const centeredX = Math.round(x) - PERMISSION_MENU_WIDTH / 2;
    const clampedX = Math.max(8, Math.min(centeredX, contentWidth - PERMISSION_MENU_WIDTH - 8));
    this.permissionMenuOverlay.setBounds({
      x: clampedX,
      y: Math.round(y) + 4,
      width: PERMISSION_MENU_WIDTH,
      height: PERMISSION_MENU_HEIGHT,
    });
    this.permissionMenuOverlay.webContents.send('permission-menu:open', {
      title: this.getMeta(appId).title || app.name,
      permissions: this.permissionRowsForApp(app),
    });
    this.raiseOverlays();
    this.sendToSidebar(PERMISSION_MENU_OPENED);
  }

  closePermissionMenu() {
    this.permissionMenuContext = null;
    const overlay = this.lazyOverlays.permissionMenu.existing;
    if (!overlay) return;
    overlay.webContents.send('permission-menu:close');
    overlay.setBounds({ x: -10000, y: -10000, width: PERMISSION_MENU_WIDTH, height: PERMISSION_MENU_HEIGHT });
    this.lazyOverlays.permissionMenu.scheduleTeardown();
  }

  permissionMenuSetState(permission, state) {
    if (!this.permissionMenuContext) return;
    const app = configStore.getApp(this.permissionMenuContext);
    if (!app) return;
    setAppPermissionState(app, permission, state);
  }

  permissionRowForApp(app) {
    let hostname = app.url;
    try {
      hostname = new URL(app.lastUrl || app.url).hostname;
    } catch {
      // keep the raw url as a fallback label
    }
    return {
      type: 'app',
      id: app.id,
      title: this.getMeta(app.id).title || app.name,
      hostname,
      permissions: this.permissionRowsForApp(app),
    };
  }

  // The audit-everything view (opened from the app menu — see main/index.js)
  // — a full-window modal listing every pinned app against every permission
  // type at once, for reviewing the whole picture rather than one app at a
  // time. Its own HTML handles centering/backdrop, so this just needs to
  // cover the content area; layoutPermissionsPage() keeps it doing that
  // across a resize while it's open (see the constructor's win.on('resize')).
  //
  // Rows follow configStore.getSidebarOrder() — the same source the sidebar
  // itself renders from — rather than apps.json's own order, and a group's
  // members carry that group's own color (see permissionRowForApp's
  // groupColor) so the renderer can draw its accent bar, in the group's
  // own appIds order, so this always matches what's actually on screen
  // instead of drifting from it.
  openPermissionsPage() {
    this.permissionsPageOpen = true;
    this.layoutPermissionsPage();

    const groups = configStore.getGroups();
    const rows = [];
    for (const item of configStore.getSidebarOrder()) {
      if (item.type === 'app') {
        const app = configStore.getApp(item.id);
        if (app) rows.push(this.permissionRowForApp(app));
      } else if (item.type === 'group') {
        const group = groups.find((g) => g.id === item.id);
        if (!group) continue;
        for (const appId of group.appIds) {
          const app = configStore.getApp(appId);
          if (app) rows.push({ ...this.permissionRowForApp(app), groupColor: group.color || null });
        }
      }
    }

    // Column metadata (label/icon) is the same regardless of which app it
    // came from — PROMPT_PERMISSIONS's own iteration order — so it's sent
    // once here rather than repeated on every row.
    const columns = [...PROMPT_PERMISSIONS].map((permission) => ({
      key: permission,
      label: PERMISSION_MENU_LABELS[permission] || permission,
      icon: PERMISSION_ICONS[permission] || '',
    }));

    this.permissionsPageOverlay.webContents.send('permissions-page:open', { columns, rows });
    this.raiseOverlays();
  }

  layoutPermissionsPage() {
    if (!this.permissionsPageOpen) return;
    const [width, height] = this.win.getContentSize();
    this.permissionsPageOverlay.setBounds({ x: 0, y: TITLEBAR_HEIGHT, width, height: height - TITLEBAR_HEIGHT });
  }

  closePermissionsPage() {
    this.permissionsPageOpen = false;
    const overlay = this.lazyOverlays.permissionsPage.existing;
    if (!overlay) return;
    overlay.webContents.send('permissions-page:close');
    overlay.setBounds({ x: -10000, y: -10000, width: 800, height: 600 });
    this.lazyOverlays.permissionsPage.scheduleTeardown();
  }

  permissionsPageSetState(appId, permission, state) {
    const app = configStore.getApp(appId);
    if (!app) return;
    setAppPermissionState(app, permission, state);
  }

  hibernationRowForApp(app) {
    let hostname = app.url;
    try {
      hostname = new URL(app.lastUrl || app.url).hostname;
    } catch {
      // keep the raw url as a fallback label
    }
    return {
      id: app.id,
      title: this.getMeta(app.id).title || app.name,
      hostname,
      policy: app.hibernatePolicy || 'default',
    };
  }

  // Same shape as openPermissionsPage (see its own comment) — one settings
  // page rather than per-app context-menu toggles, so there's a single
  // place to see and change both the global default and every app's own
  // override at once.
  openHibernationPage() {
    this.hibernationPageOpen = true;
    this.layoutHibernationPage();

    const groups = configStore.getGroups();
    const rows = [];
    for (const item of configStore.getSidebarOrder()) {
      if (item.type === 'app') {
        const app = configStore.getApp(item.id);
        if (app) rows.push(this.hibernationRowForApp(app));
      } else if (item.type === 'group') {
        const group = groups.find((g) => g.id === item.id);
        if (!group) continue;
        for (const appId of group.appIds) {
          const app = configStore.getApp(appId);
          if (app) rows.push({ ...this.hibernationRowForApp(app), groupColor: group.color || null });
        }
      }
    }

    this.hibernationPageOverlay.webContents.send('hibernation-page:open', {
      mode: configStore.getHibernationMode(),
      tabsEnabled: configStore.getHibernateTabsEnabled(),
      idleMinutes: configStore.getHibernationIdleMinutes(),
      rows,
    });
    this.raiseOverlays();
  }

  layoutHibernationPage() {
    if (!this.hibernationPageOpen) return;
    const [width, height] = this.win.getContentSize();
    this.hibernationPageOverlay.setBounds({ x: 0, y: TITLEBAR_HEIGHT, width, height: height - TITLEBAR_HEIGHT });
  }

  closeHibernationPage() {
    this.hibernationPageOpen = false;
    const overlay = this.lazyOverlays.hibernationPage.existing;
    if (!overlay) return;
    overlay.webContents.send('hibernation-page:close');
    overlay.setBounds({ x: -10000, y: -10000, width: 800, height: 600 });
    this.lazyOverlays.hibernationPage.scheduleTeardown();
  }

  hibernationPageSetMode(mode) {
    configStore.setHibernationMode(mode);
  }

  hibernationPageSetTabsEnabled(enabled) {
    configStore.setHibernateTabsEnabled(enabled);
  }

  hibernationPageSetIdleMinutes(minutes) {
    configStore.setHibernationIdleMinutes(minutes);
  }

  hibernationPageSetAppPolicy(appId, policy) {
    configStore.setAppHibernatePolicy(appId, policy);
  }

  // Resolves whichever view/url a given tab (or, tabId === null, the app's
  // own primary view) refers to right now. Reads its *live* current page
  // rather than the stored record, which only reflects the last explicit
  // navigation (see attachWindowOpenHandler for the same reasoning) —
  // organic in-tab navigation shouldn't leave these actions acting on a
  // stale address. Shared by both the URL-field overlay's actions (which
  // key off whichever chip it's currently open for — see tabMenuContext)
  // and the plain right-click context menu (which acts on a specific
  // chip directly, without requiring the overlay to be open or switching
  // focus to it first — see sidebar index.js's handleChipContextMenu).
  // --- Find in page (Ctrl+F) ---
  //
  // The bar is its own overlay rather than part of the page, so the search
  // never matches the bar's own text and pages can't restyle or hide it.

  // Pinned apps and tabs send their shortcut from webview-preload.js (which
  // leaves it to pages that handle Ctrl+F themselves); the sidebar has no
  // such page, so its keys are caught here directly.
  attachFindShortcut(contents) {
    contents.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const modifier = process.platform === 'darwin' ? input.meta : input.control;
      const isFind = modifier && !input.alt && !input.shift && input.key.toLowerCase() === 'f';
      if (!isFind && input.key !== 'F3') return;
      event.preventDefault();
      this.onFindShortcut({ next: input.key === 'F3', forward: !input.shift });
    });
  }

  // Per-view half of the above, plus keeping the bar's match count current.
  attachFindInPage(view) {
    view.webContents.ipc.on('app:find-shortcut', (event, shortcut) => {
      if (view === this.focusedView) this.onFindShortcut(shortcut);
    });
    view.webContents.on('found-in-page', (event, result) => {
      if (view !== this.findView || !result.finalUpdate) return;
      this.lazyOverlays.findBar.existing?.webContents.send('find-bar:result', {
        activeMatchOrdinal: result.activeMatchOrdinal,
        matches: result.matches,
      });
    });
    // A new page is a new document to search — the next Enter starts over.
    view.webContents.on('did-navigate', () => {
      if (view === this.findView) this.findSessionText = null;
    });
  }

  // F3 steps through matches while the bar is open, and opens it otherwise
  // (as Ctrl+F always does), like a browser.
  onFindShortcut({ next, forward }) {
    if (next && this.findView && this.findText) this.findInPage(this.findText, forward);
    else this.openFindBar();
  }

  openFindBar() {
    const view = this.focusedView;
    if (!view || view.webContents.isDestroyed()) return;
    const alreadyOpen = this.findView === view;
    if (this.findView && !alreadyOpen) this.stopFind();
    this.findView = view;
    this.layoutFindBar();
    this.findBarOverlay.webContents.focus();
    // Reopening offers the last query again and re-runs it; Ctrl+F while
    // already open only puts the cursor back in the field.
    this.findBarOverlay.webContents.send('find-bar:open', { text: this.findText, alreadyOpen });
    this.raiseOverlays();
  }

  layoutFindBar() {
    if (!this.findView) return;
    const [width] = this.win.getContentSize();
    this.findBarOverlay.setBounds({
      x: width - FIND_BAR_WIDTH - FIND_BAR_MARGIN,
      y: TITLEBAR_HEIGHT + BORDER_WIDTH + FIND_BAR_MARGIN,
      width: FIND_BAR_WIDTH,
      height: FIND_BAR_HEIGHT,
    });
  }

  // A changed query starts a new search from the top; the same query again
  // (Enter, the arrows, F3) moves to the next/previous match of it.
  findInPage(text, forward) {
    const contents = this.findView?.webContents;
    if (!contents || contents.isDestroyed()) return;
    this.findText = text;
    if (!text) {
      contents.stopFindInPage('clearSelection');
      this.findSessionText = null;
      return;
    }
    const isNewSearch = text !== this.findSessionText;
    this.findSessionText = text;
    contents.findInPage(text, { forward, findNext: isNewSearch });
  }

  stopFind() {
    const contents = this.findView?.webContents;
    // Keeps the match that was current selected, like a browser does.
    if (contents && !contents.isDestroyed()) contents.stopFindInPage('keepSelection');
    this.findView = null;
    this.findSessionText = null;
  }

  // refocus hands typing back to the page that was searched — wanted when
  // the user closes the bar, not when it closes because they switched away.
  closeFindBar({ refocus = true } = {}) {
    if (!this.findView) return;
    const searched = this.findView;
    this.stopFind();
    const overlay = this.lazyOverlays.findBar.existing;
    if (overlay) {
      overlay.webContents.send('find-bar:close');
      overlay.setBounds({ x: -10000, y: -10000, width: FIND_BAR_WIDTH, height: FIND_BAR_HEIGHT });
      this.lazyOverlays.findBar.scheduleTeardown();
    }
    if (refocus && searched === this.focusedView && !searched.webContents.isDestroyed()) {
      searched.webContents.focus();
    }
  }

  // A tab restored from disk and never visited, or a hibernated view, has
  // no live page — view is null then and url falls back to the stored
  // record, so these actions still work on it.
  resolveTarget(appId, tabId) {
    const view = (tabId === null ? this.views.get(appId) : this.tabViews.get(tabId)) || null;
    let storedUrl;
    if (tabId === null) {
      const app = configStore.getApp(appId);
      storedUrl = app && (app.lastUrl || app.url);
    } else {
      storedUrl = configStore.getTabs(appId).find((t) => t.id === tabId)?.url;
    }
    const liveUrl = view && !view.webContents.isDestroyed() ? view.webContents.getURL() : '';
    const url = liveUrl || storedUrl;
    if (!url) return null;
    return { appId, tabId, view, url };
  }

  duplicateTab(appId, tabId) {
    const target = this.resolveTarget(appId, tabId);
    if (target) this.openTab(target.appId, { url: target.url });
  }

  // Pins the tab's current URL as a new, permanent sidebar app and closes
  // the tab it came from — the content moves to its new home rather than
  // existing in both places at once. Not offered for the primary view
  // itself (already a pinned app).
  async promoteTab(appId, tabId) {
    const target = this.resolveTarget(appId, tabId);
    if (!target || target.tabId === null) return;

    const newApp = await configStore.addApp({ url: target.url });
    this.warmUp([newApp]);
    this.closeTab(target.appId, target.tabId);
    this.show(newApp.id, newApp);
    this.sendToSidebar(APPS_CHANGED);
  }

  // Swaps a tab and the app's primary view: the tab's page becomes what
  // the app's own chip shows, and the primary's prior page becomes a new
  // (dormant, lazily-reloaded) tab in its place — nothing is lost, they
  // just trade roles. Reuses the existing primary WebContents (navigating
  // it via loadURL) rather than re-registering the tab's own view under a
  // new role, since every listener on a view is bound to the id it was
  // created for (see getOrCreate/getOrCreateTabView) and moving the object
  // itself would leave those reporting to the wrong place. Doesn't switch
  // focus to it unless the tab already was focused — this can be invoked
  // from a right-click without ever having made the tab active.
  setTabPrimary(appId, tabId) {
    const target = this.resolveTarget(appId, tabId);
    if (!target || target.tabId === null) return;
    const { url: tabUrl } = target;

    const app = configStore.getApp(appId);
    if (!app) return;
    // May be hibernated — then there's no page to navigate, and the
    // updated lastUrl below is what it wakes up on.
    const primaryView = this.views.get(appId);
    const oldPrimaryUrl = primaryView?.webContents.getURL() || app.lastUrl || app.url;
    const oldMeta = this.meta.get(appId) || {};
    const tabView = this.tabViews.get(tabId);
    const wasFocusedOnTab = tabView && this.focusedView === tabView;

    configStore.removeTab(appId, tabId);
    this.tabViews.delete(tabId);
    this.releaseView(tabView);
    if (wasFocusedOnTab) this.focusedView = null;

    if (oldPrimaryUrl) {
      configStore.addTab(appId, { url: oldPrimaryUrl, title: oldMeta.title, faviconUrl: oldMeta.faviconUrl });
    }

    configStore.updateAppLastUrl(appId, tabUrl);
    if (primaryView) primaryView.webContents.loadURL(tabUrl);
    this.emitTabsChanged(appId);

    if (wasFocusedOnTab) {
      this.activeTabByApp.set(appId, null);
      this.setFocusedView(primaryView || this.getOrCreate(configStore.getApp(appId)));
      this.emitActiveChanged();
      this.emitNavStateForFocused();
    }
  }

  openTabExternal(appId, tabId) {
    const target = this.resolveTarget(appId, tabId);
    if (target) shell.openExternal(target.url);
  }

  // The URL-field overlay's own actions — thin wrappers around the above,
  // keyed off whichever chip it's currently open for (tabMenuContext) and
  // closing it afterward. Captured before closeTabMenu() clears it.
  tabMenuNavigate(rawUrl) {
    const ctx = this.tabMenuContext;
    this.closeTabMenu();
    if (!ctx) return;
    const resolvedUrl = configStore.resolveAppUrl(rawUrl);
    if (ctx.isNewTab) {
      this.openTab(ctx.appId, { url: resolvedUrl });
      return;
    }
    const target = this.resolveTarget(ctx.appId, ctx.tabId);
    if (target?.view) target.view.webContents.loadURL(resolvedUrl);
  }

  tabMenuDuplicate() {
    const ctx = this.tabMenuContext;
    this.closeTabMenu();
    if (ctx) this.duplicateTab(ctx.appId, ctx.tabId);
  }

  async tabMenuPromote() {
    const ctx = this.tabMenuContext;
    this.closeTabMenu();
    if (ctx) await this.promoteTab(ctx.appId, ctx.tabId);
  }

  tabMenuSetPrimary() {
    const ctx = this.tabMenuContext;
    this.closeTabMenu();
    if (ctx) this.setTabPrimary(ctx.appId, ctx.tabId);
  }

  tabMenuOpenExternal() {
    const ctx = this.tabMenuContext;
    this.closeTabMenu();
    if (ctx) this.openTabExternal(ctx.appId, ctx.tabId);
  }

  // window.open() (Google's account chooser, SSO redirects, "open in new
  // tab" links, ...) would otherwise spawn an unmanaged native BrowserWindow
  // outside the app shell. Auth-flow-like or same-site targets navigate this
  // same view in place so login completes without leaving it; anything else
  // is treated as separate content and opens as a new tab under ownerAppId
  // rather than either hijacking this view or kicking out to the OS browser.
  // Shared by both a pinned app's own primary view and any tab view, so a
  // link clicked inside a tab spawns another tab alongside it (flat, not
  // nested) instead of being judged against the pinned app's own site.
  attachWindowOpenHandler(view, ownerAppId) {
    view.webContents.setWindowOpenHandler(({ url, disposition, features }) => {
      // A blank popup the page then draws into itself through the opener
      // relationship — Slack's huddle window ("Slack - Huddle Preview",
      // which both joining a huddle and popping one out go through) works
      // this way. It has no URL to load as a tab, and refusing it (the
      // non-web-URL check below would) silently breaks joining huddles
      // entirely, so let it open as a real window, same as a browser.
      if (url === 'about:blank' && disposition === 'new-window') {
        this.centerNextPopup = !popupHasSize(features);
        return popupWindow(this.centerNextPopup);
      }

      let parsed;
      try {
        parsed = new URL(url);
      } catch {
        return { action: 'deny' };
      }
      // Page content could window.open() a file:// or custom-protocol URI —
      // only ever act on ordinary web URLs; anything else is silently
      // dropped.
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { action: 'deny' };
      }

      // A real target="_blank" link (or middle/ctrl-click) always means
      // "open this as a new tab" — that's the page's own stated intent via
      // disposition, and it holds regardless of which domain the link
      // happens to point at. Judging by domain instead breaks e.g. Gmail,
      // which wraps outbound links through a google.com redirect page
      // before they reach their real destination: that redirect looks
      // "same site" as Gmail, so loading it into Gmail's own view (the old
      // approach here) let its own follow-up redirect hijack Gmail's view
      // right along with it, instead of landing in its own tab the way it
      // does in a real browser.
      if (disposition === 'foreground-tab' || disposition === 'background-tab') {
        this.openTab(ownerAppId, { url });
        return { action: 'deny' };
      }

      // Anything else here is an explicit popup window — window.open(url,
      // name, 'width=...,height=...') — which is how "Sign in with Google"
      // and other OAuth/SSO popups open. Those complete the *opener's*
      // sign-in: the popup hands the result back through window.opener and
      // then closes itself. So same-site or auth-flow-shaped targets open
      // as a real popup window, exactly like a browser. Loading them into
      // this same view instead (what this used to do) replaced the page
      // that was waiting for the result, and the popup's own closing then
      // took the whole tab down with it (e.g. Figma's Google login).
      // Anything else still becomes a tab rather than reaching the OS
      // browser.
      let currentRoot = null;
      try {
        currentRoot = rootDomain(new URL(view.webContents.getURL()).hostname);
      } catch {
        // no current page yet (e.g. still on the very first load) — fall
        // through and treat the target as a new site below
      }
      const isSameSite = currentRoot !== null && rootDomain(parsed.hostname) === currentRoot;
      const looksLikeAuth = looksLikeAuthFlow(parsed);

      if (isSameSite || looksLikeAuth) {
        this.centerNextPopup = true;
        return popupWindow(true);
      }
      this.openTab(ownerAppId, { url });
      return { action: 'deny' };
    });

    // The popup windows allowed above (popupWindow): links clicked inside
    // one get the same treatment as the page that opened it (tabs under
    // ownerAppId, not unmanaged windows), and it goes away with the main
    // window — otherwise a huddle popout left open would keep Ballast
    // running with no main window at all. No attachContextMenu: its menus
    // pop up relative to this.win, which would put them in the wrong place
    // over a separate window.
    view.webContents.on('did-create-window', (childWindow) => {
      // Positioned here, after creation, rather than via x/y in
      // popupWindow's options: an initial position across monitors at
      // negative coordinates or mixed scaling can land the window on the
      // wrong screen entirely. Clamped to the work area of whichever
      // display Ballast is on, so it's never partly off-screen.
      if (this.centerNextPopup) {
        const parent = this.win.getBounds();
        const area = screen.getDisplayMatching(parent).workArea;
        const { width, height } = childWindow.getBounds();
        const x = Math.round(parent.x + (parent.width - width) / 2);
        const y = Math.round(parent.y + (parent.height - height) / 2);
        childWindow.setBounds({
          x: Math.min(Math.max(x, area.x), area.x + area.width - width),
          y: Math.min(Math.max(y, area.y), area.y + area.height - height),
          width,
          height,
        });
        childWindow.show();
      }
      this.centerNextPopup = false;
      registerAppWebContents(childWindow.webContents, ownerAppId);
      this.attachWindowOpenHandler(childWindow, ownerAppId);
      const closeChild = () => {
        if (!childWindow.isDestroyed()) childWindow.close();
      };
      this.win.once('closed', closeChild);
      childWindow.once('closed', () => {
        if (!this.win.isDestroyed()) this.win.removeListener('closed', closeChild);
      });
    });
  }

  // Electron's own built-in fallback (what shows up when nothing handles
  // this event) is the same fixed seven items regardless of what was
  // actually clicked — no link/selection awareness at all. Rebuilding it
  // ourselves gets that normal-browser adaptiveness back; the plain-page
  // branch below is otherwise the same set Electron's default already had; see
  // configureDownloads (session-manager.js) for why "Save as..." here
  // actually prompts instead of silently landing in the default Downloads
  // folder.
  attachContextMenu(view, ownerAppId) {
    view.webContents.on('context-menu', (event, params) => {
      const items = [];

      if (params.mediaType === 'image') {
        items.push(
          ...(isWebUrl(params.srcURL)
            ? [{ label: 'Open image in new tab', click: () => this.openTab(ownerAppId, { url: params.srcURL }) }]
            : []),
          { label: 'Save image as...', click: () => view.webContents.downloadURL(params.srcURL) },
          { label: 'Copy image', click: () => view.webContents.copyImageAt(params.x, params.y) },
          { label: 'Copy image address', click: () => clipboard.writeText(params.srcURL) },
        );
      }

      if (params.linkURL) {
        if (items.length) items.push({ type: 'separator' });
        items.push(
          ...(isWebUrl(params.linkURL)
            ? [{ label: 'Open link in new tab', click: () => this.openTab(ownerAppId, { url: params.linkURL }) }]
            : []),
          { label: 'Save link as...', click: () => view.webContents.downloadURL(params.linkURL) },
          { label: 'Copy link', click: () => clipboard.writeText(params.linkURL) },
        );
      }

      if (params.isEditable) {
        // A text field's own menu, regardless of whether anything's
        // currently selected — Cut/Copy/Paste's enabled state follows
        // editFlags (e.g. Paste disabled on an empty clipboard) rather than
        // params.selectionText, which only covers Cut/Copy's case. Calling
        // the view's own methods directly (rather than role: 'cut' etc.,
        // which acts on whatever webContents Electron considers focused)
        // guarantees this targets the exact view that was right-clicked.
        if (items.length) items.push({ type: 'separator' });
        // Electron detects the misspelling and underlines it on its own
        // (session.spellCheckerEnabled defaults to true) — but unlike its
        // built-in context menu, rebuilding this one ourselves means we
        // have to surface the suggestions/add-to-dictionary actions
        // ourselves too, or a right-click on a misspelled word silently
        // loses them despite the underline still being there.
        if (params.misspelledWord) {
          if (params.dictionarySuggestions.length) {
            items.push(
              ...params.dictionarySuggestions.map((suggestion) => ({
                label: suggestion,
                click: () => view.webContents.replaceMisspelling(suggestion),
              }))
            );
          } else {
            items.push({ label: 'No spelling suggestions', enabled: false });
          }
          items.push(
            {
              label: 'Add to dictionary',
              click: () => view.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord),
            },
            { type: 'separator' }
          );
        }
        items.push(
          { label: 'Undo', enabled: params.editFlags.canUndo, click: () => view.webContents.undo() },
          { label: 'Redo', enabled: params.editFlags.canRedo, click: () => view.webContents.redo() },
          { type: 'separator' },
          { label: 'Cut', enabled: params.editFlags.canCut, click: () => view.webContents.cut() },
          { label: 'Copy', enabled: params.editFlags.canCopy, click: () => view.webContents.copy() },
          { label: 'Paste', enabled: params.editFlags.canPaste, click: () => view.webContents.paste() },
          // Strips formatting from the clipboard's content on the way in —
          // same as regular paste's condition, since matching style still
          // needs something on the clipboard to paste in the first place.
          { label: 'Paste as plain text', enabled: params.editFlags.canPaste, click: () => view.webContents.pasteAndMatchStyle() },
          { type: 'separator' },
          { label: 'Select all', enabled: params.editFlags.canSelectAll, click: () => view.webContents.selectAll() },
        );
        // OS-version-dependent even on a supported platform (see Electron's
        // isEmojiPanelSupported docs) — only offer it when it'll actually work.
        if (app.isEmojiPanelSupported()) {
          items.push({ type: 'separator' }, { label: 'Emoji', click: () => app.showEmojiPanel() });
        }
      } else if (params.selectionText) {
        if (items.length) items.push({ type: 'separator' });
        items.push({ label: 'Copy', role: 'copy' });
      }

      if (!params.linkURL && params.mediaType !== 'image' && !params.isEditable) {
        if (items.length) items.push({ type: 'separator' });
        items.push(
          { label: 'Back', accelerator: 'Alt+Left', enabled: view.webContents.canGoBack(), click: () => view.webContents.goBack() },
          { label: 'Forward', accelerator: 'Alt+Right', enabled: view.webContents.canGoForward(), click: () => view.webContents.goForward() },
          { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => view.webContents.reload() },
          { type: 'separator' },
          { label: 'Save as...', accelerator: 'CmdOrCtrl+S', click: () => view.webContents.downloadURL(view.webContents.getURL()) },
          { label: 'Print...', accelerator: 'CmdOrCtrl+P', click: () => view.webContents.print() },
          { type: 'separator' },
          { label: 'View page source', accelerator: 'CmdOrCtrl+U', click: () => view.webContents.loadURL(`view-source:${params.pageURL}`) },
          { label: 'Inspect', click: () => view.webContents.inspectElement(params.x, params.y) },
        );
      }

      Menu.buildFromTemplate(items).popup({ window: this.win });
    });
  }

  // Cloudflare's "Just a moment..." challenge never passes while a view
  // presents as Chrome (see HONEST_USER_AGENT) — the checkbox just spins or
  // re-appears forever. Cloudflare marks the challenge response itself
  // (cf-mitigated: challenge), so when a page load gets one, that view
  // switches to the honest UA and reloads once, which then passes without
  // any interaction. Only views that actually hit a challenge change, and
  // only once (a view already on the honest UA is left alone, so this can't
  // loop); everything else keeps the Chrome UA that sites like WhatsApp
  // need. One listener per session, limited to top-level page loads.
  attachCloudflareFallback(ses) {
    if (cloudflareFallbackSessions.has(ses)) return;
    cloudflareFallbackSessions.add(ses);
    ses.webRequest.onHeadersReceived({ urls: ['<all_urls>'], types: ['mainFrame'] }, (details, callback) => {
      callback({});
      const header = Object.entries(details.responseHeaders || {}).find(([name]) => name.toLowerCase() === 'cf-mitigated');
      if (!header || !header[1].some((value) => value.includes('challenge'))) return;
      const contents = webContents.fromId(details.webContentsId);
      if (!contents || contents.isDestroyed() || contents.getUserAgent() !== DESKTOP_USER_AGENT) return;
      // Deferred: reloading from inside the response callback for the very
      // load being replaced isn't safe.
      setImmediate(() => {
        if (contents.isDestroyed()) return;
        contents.setUserAgent(HONEST_USER_AGENT);
        contents.reload();
      });
    });
  }

  getOrCreate(app) {
    if (this.views.has(app.id)) return this.views.get(app.id);

    const view = new WebContentsView({
      webPreferences: {
        session: getSessionForApp(app, this.win),
        preload: path.join(__dirname, '..', 'preload', 'webview-preload.js'),
        contextIsolation: true,
        sandbox: true,
        additionalArguments: preloadArgsFor(app),
      },
    });
    view.webContents.setUserAgent(DESKTOP_USER_AGENT);
    registerAppWebContents(view.webContents, app.id);
    this.attachCloudflareFallback(view.webContents.session);
    view.webContents.setAudioMuted(!!app.audioMuted);
    // Reopens wherever this app was last left (e.g. which Google account
    // slot a Gmail app was on), falling back to the pinned URL the first
    // time an app is ever opened.
    view.webContents.loadURL(app.lastUrl || app.url);

    this.attachWindowOpenHandler(view, app.id);
    this.attachContextMenu(view, app.id);
    this.attachFindInPage(view);

    view.webContents.on('page-favicon-updated', (event, favicons) => {
      this.updateMeta(app.id, { faviconUrl: favicons[0] || null });
    });
    view.webContents.on('page-title-updated', (event, title) => {
      this.updateMeta(app.id, { title });
    });

    if (app.unreadStrategy === 'title-count') {
      watchTitleCount(view, (count) => this.updateUnread(app.id, count));
    }
    watchAppBadge(view, (count) => this.updateUnread(app.id, count));
    this.attachNotificationIpc(view, app.id);

    view.webContents.on('did-navigate', (event, url) => {
      if (this.focusedView === view) this.emitNavStateForFocused();
      this.maybeGraduateFromSearch(app.id, url);
      configStore.updateAppLastUrl(app.id, url);
    });
    view.webContents.on('did-navigate-in-page', (event, url, isMainFrame) => {
      if (this.focusedView === view) this.emitNavStateForFocused();
      // Gmail (and similar SPAs) move between inbox/thread/folder views via
      // hash changes, which only fire this event, never 'did-navigate' above
      // — without this, lastUrl stays frozen at whatever full navigation
      // happened to land on last (e.g. a deep-linked thread from an early
      // redirect), and never updates again even after the user's back at
      // the inbox. isMainFrame guards against iframes within the page (ads,
      // embeds) also firing this and clobbering it with their own url.
      if (isMainFrame) configStore.updateAppLastUrl(app.id, url);
    });

    // Same self-close hazard as getOrCreateTabView's — but a pinned app
    // can't just be closed, so drop the dead view and reopen the app fresh
    // if it's on screen (otherwise leave it asleep, like hibernation, until
    // it's next clicked). A page that closes itself the moment it loads
    // would make that reopen loop forever, so one that lived under a few
    // seconds is left asleep instead.
    const createdAt = Date.now();
    view.webContents.once('close', () => {
      if (this.views.get(app.id) !== view) return;
      const wasFocused = this.focusedView === view;
      this.views.delete(app.id);
      this.lastFocusedAt.delete(app.id);
      if (wasFocused) {
        this.win.contentView.removeChildView(view);
        this.focusedView = null;
      }
      const current = configStore.getApp(app.id);
      if (wasFocused && current && Date.now() - createdAt > SELF_CLOSE_REOPEN_MIN_MS) {
        this.show(app.id, current);
      } else {
        this.updateMeta(app.id, { hibernated: true });
      }
    });

    this.views.set(app.id, view);
    this.touchFocusTime(app.id);
    // Reaching this line means the view didn't already exist in this.views
    // — either genuinely first-time, or it just woke from hibernation
    // (hibernateApp deletes the map entry but leaves everything else, e.g.
    // the cached favicon/title, alone). Either way it's not hibernated now.
    this.updateMeta(app.id, { hibernated: false });
    return view;
  }

  // Lazily creates a tab's view on first visit (see showTab) — a tab
  // restored from disk on launch is just its url/title/favicon until then,
  // with no browser process behind it at all.
  getOrCreateTabView(appId, tab) {
    if (this.tabViews.has(tab.id)) return this.tabViews.get(tab.id);

    const app = configStore.getApp(appId);
    const view = new WebContentsView({
      webPreferences: {
        // Shares the parent app's session rather than getting its own —
        // this is content reached *from* that app (a tracking link in an
        // email, say), so any login state it needs should already be
        // there, and it's not worth scattering more persisted partitions
        // on disk for what's usually a one-off page.
        session: getSessionForApp(app, this.win),
        preload: path.join(__dirname, '..', 'preload', 'webview-preload.js'),
        contextIsolation: true,
        sandbox: true,
        additionalArguments: preloadArgsFor(app),
      },
    });
    view.webContents.setUserAgent(DESKTOP_USER_AGENT);
    registerAppWebContents(view.webContents, appId);
    this.attachCloudflareFallback(view.webContents.session);
    view.webContents.loadURL(tab.url);

    this.attachWindowOpenHandler(view, appId);
    this.attachContextMenu(view, appId);
    this.attachNotificationIpc(view, appId, tab.id);
    this.attachFindInPage(view);

    view.webContents.on('page-favicon-updated', (event, favicons) => {
      this.updateTabMeta(appId, tab.id, { faviconUrl: favicons[0] || null });
    });
    view.webContents.on('page-title-updated', (event, title) => {
      this.updateTabMeta(appId, tab.id, { title });
    });
    view.webContents.on('did-navigate', (event, url) => {
      if (this.focusedView === view) this.emitNavStateForFocused();
      // Keeps the stored record current for organic in-tab navigation (not
      // just the address-bar edit in tabMenuNavigate), so e.g. a dormant
      // tab restored after relaunch reopens wherever it was actually left,
      // not just where it started.
      this.updateTabMeta(appId, tab.id, { url });
    });
    view.webContents.on('did-navigate-in-page', (event, url, isMainFrame) => {
      if (this.focusedView === view) this.emitNavStateForFocused();
      // Same hash-only-navigation gap as getOrCreate's own handler above.
      if (isMainFrame) this.updateTabMeta(appId, tab.id, { url });
    });

    // A page can close itself (window.close()) — in a browser that closes
    // its tab, but here it destroys the WebContents and leaves this view
    // behind with webContents undefined, so the next thing to touch the
    // focused view (opening the tab menu, nav state, ...) throws and the
    // whole window stops responding. Close the tab the way the user closing
    // it would. 'close' (not 'destroyed') because only a page closing
    // itself fires it — 'destroyed' also fires for every view when Ballast
    // quits, which would wipe every saved tab on the way out.
    view.webContents.once('close', () => {
      if (this.tabViews.get(tab.id) === view) this.closeTab(appId, tab.id);
    });

    this.tabViews.set(tab.id, view);
    this.touchFocusTime(tab.id);
    return view;
  }

  // If an app is still pinned to a search-results page (from the add-app
  // omnibox not knowing the real URL) and the user clicks through to an
  // actual site, repoint the pinned app at it so it's what reopens next
  // launch. Only fires while the *stored* URL is still a search engine's —
  // once graduated, ordinary in-app navigation never re-triggers this.
  maybeGraduateFromSearch(appId, newUrl) {
    const app = configStore.getApp(appId);
    if (!app) return;
    let currentRoot, newRoot;
    try {
      currentRoot = rootDomain(new URL(app.url).hostname);
      newRoot = rootDomain(new URL(newUrl).hostname);
    } catch {
      return;
    }
    if (!configStore.SEARCH_ENGINE_ROOT_DOMAINS.has(currentRoot) || newRoot === currentRoot) return;
    configStore.updateAppUrl(appId, newUrl);
  }

  emitNavStateForFocused() {
    const contents = this.focusedView?.webContents;
    if (!contents || contents.isDestroyed()) return;
    const { navigationHistory } = contents;
    this.sendToSidebar(NAV_STATE_CHANGED, {
      canGoBack: navigationHistory.canGoBack(),
      canGoForward: navigationHistory.canGoForward(),
    });
  }

  navBack() {
    this.focusedView?.webContents.navigationHistory.goBack();
  }

  navForward() {
    this.focusedView?.webContents.navigationHistory.goForward();
  }

  navReload() {
    this.focusedView?.webContents.reload();
  }

  getNavState() {
    if (!this.focusedView) return { canGoBack: false, canGoForward: false };
    const { navigationHistory } = this.focusedView.webContents;
    return {
      canGoBack: navigationHistory.canGoBack(),
      canGoForward: navigationHistory.canGoForward(),
    };
  }

  // Create (and start loading) every configured app's view up front so
  // sidebar favicons/titles are available without requiring a click first.
  // Only one view is ever attached/visible at a time — see show(). Tabs are
  // deliberately not warmed up here; they stay dormant until visited.
  warmUp(apps) {
    apps.forEach((app) => this.getOrCreate(app));
  }

  updateMeta(appId, partial) {
    const current = this.meta.get(appId) || {};
    const next = { ...current, ...partial };
    this.meta.set(appId, next);
    this.sendToSidebar(APP_META_CHANGED, { appId, ...next });
    // Persisted so next launch can show it immediately instead of a
    // fallback letter while this app's page reloads over the network.
    configStore.updateAppMeta(appId, partial);
  }

  getMeta(appId) {
    return this.meta.get(appId) || {};
  }

  getAllMeta() {
    return Object.fromEntries(this.meta);
  }

  updateUnread(appId, count) {
    this.unread.set(appId, count);
    this.sendToSidebar(UNREAD_CHANGED, { appId, count });
  }

  getUnreadCount(appId) {
    return this.unread.get(appId) || 0;
  }

  updateTabMeta(appId, tabId, partial) {
    // A named tab is "stale" while it's on a different site from the one it
    // was named on. Recomputed on every navigation rather than set once, so
    // a detour through a sign-in page on another domain clears itself again
    // on the way back. Compared by root domain, not full URL — tracking
    // pages reload with fresh query params and bounce between www./track.
    // subdomains constantly, none of which means the name stopped fitting.
    if (partial.url) {
      const tab = configStore.getTabs(appId).find((t) => t.id === tabId);
      if (tab?.customTitle) {
        const site = siteOf(partial.url);
        partial = { ...partial, customTitleStale: !!(tab.customTitleSite && site && site !== tab.customTitleSite) };
      }
    }
    configStore.updateTab(appId, tabId, partial);
    this.emitTabsChanged(appId);
  }

  // Right-click "Rename tab..." or double-clicking a chip — the editing
  // itself happens inline in the sidebar, which then commits via renameTab.
  // The sidebar needs real OS keyboard focus to be typed into, which the
  // native context menu (or the tab menu overlay a first click may have
  // opened) doesn't hand back on its own.
  startTabRename(appId, tabId) {
    if (!configStore.getTabs(appId).some((t) => t.id === tabId)) return;
    this.closeTabMenu();
    this.win.webContents.focus();
    this.sendToSidebar(START_TAB_RENAME, { appId, tabId });
  }

  renameTab(appId, tabId, name) {
    const tab = configStore.getTabs(appId).find((t) => t.id === tabId);
    if (!tab) return;
    const trimmed = String(name || '').trim();
    if (!trimmed) {
      this.resetTabName(appId, tabId);
      return;
    }
    configStore.updateTab(appId, tabId, { customTitle: trimmed, customTitleSite: siteOf(tab.url), customTitleStale: false });
    this.emitTabsChanged(appId);
  }

  resetTabName(appId, tabId) {
    configStore.updateTab(appId, tabId, { customTitle: null, customTitleSite: null, customTitleStale: false });
    this.emitTabsChanged(appId);
  }

  // "Keep name here": the name still fits after moving sites (a carrier
  // handing a package off to another, say), so the current site becomes
  // the one it's compared against from now on.
  keepTabNameHere(appId, tabId) {
    const tab = configStore.getTabs(appId).find((t) => t.id === tabId);
    if (!tab?.customTitle) return;
    configStore.updateTab(appId, tabId, { customTitleSite: siteOf(tab.url), customTitleStale: false });
    this.emitTabsChanged(appId);
  }

  emitTabsChanged(appId) {
    this.sendToSidebar(TABS_CHANGED, { appId, tabs: configStore.getTabs(appId) });
  }

  reorderTabs(appId, tabIds) {
    configStore.reorderTabs(appId, tabIds);
    this.emitTabsChanged(appId);
  }

  emitActiveChanged() {
    this.sendToSidebar(ACTIVE_VIEW_CHANGED, {
      appId: this.activeId,
      tabId: this.activeId ? this.activeTabByApp.get(this.activeId) ?? null : null,
    });
  }

  touchFocusTime(key) {
    this.lastFocusedAt.set(key, Date.now());
  }

  // Whether an app is eligible to hibernate right now: an explicit 'never'
  // always wins, an explicit 'always' always hibernates, and 'default' (or
  // no override at all) falls back to the global mode — opt-in means
  // 'default' apps are protected unless the user turns opt-out on globally.
  isAppHibernateEligible(app) {
    const policy = app.hibernatePolicy || 'default';
    if (policy === 'never') return false;
    if (policy === 'always') return true;
    return configStore.getHibernationMode() === 'opt-out';
  }

  // Sweeps every loaded-but-not-focused view and hibernates whichever ones
  // are both eligible (isAppHibernateEligible, or hibernateTabsEnabled for
  // tabs) and have sat idle past the configurable threshold — see
  // hibernateApp/hibernateTab for what actually happens to the view.
  checkIdleViews() {
    const idleMs = configStore.getHibernationIdleMinutes() * 60 * 1000;
    const now = Date.now();

    for (const [appId, view] of this.views) {
      if (view === this.focusedView) continue;
      const app = configStore.getApp(appId);
      if (!app || !this.isAppHibernateEligible(app)) continue;
      const lastFocused = this.lastFocusedAt.get(appId) || 0;
      if (now - lastFocused > idleMs) this.hibernateApp(appId);
    }

    if (!configStore.getHibernateTabsEnabled()) return;
    for (const [tabId, view] of this.tabViews) {
      if (view === this.focusedView) continue;
      const lastFocused = this.lastFocusedAt.get(tabId) || 0;
      if (now - lastFocused > idleMs) this.hibernateTab(tabId);
    }
  }

  // Dormant views are never attached to win.contentView in the first place
  // — only setFocusedView ever adds one (see its own comment). Shut down
  // via releaseView like destroy() below, just without that method's other
  // cleanup (meta/unread/activeTabByApp all need to survive, so getOrCreate
  // can restore the sidebar icon instantly and rehydrate the exact same app
  // on next click rather than a blank slate).
  hibernateApp(appId) {
    const view = this.views.get(appId);
    // checkIdleViews already skips the focused view before ever calling
    // this, but the context menu's manual "Hibernate app" action can target
    // it directly — hibernating the view that's currently on screen would
    // detach it from bookkeeping while Electron keeps rendering it, leaving
    // a stale, unreachable WebContents behind once focus moves elsewhere.
    if (!view || view === this.focusedView) return;
    this.views.delete(appId);
    this.lastFocusedAt.delete(appId);
    this.releaseView(view);
    this.updateMeta(appId, { hibernated: true });
  }

  // "Mute sound" in the app's right-click menu — persists the choice (see
  // getOrCreate, which applies it to a freshly (re)created view too, e.g.
  // after waking from hibernation) and, if the view is already loaded,
  // applies it immediately via webContents' own audio-muting rather than
  // waiting for a reload.
  setAppAudioMuted(appId, muted) {
    configStore.setAppAudioMuted(appId, muted);
    this.views.get(appId)?.webContents.setAudioMuted(muted);
  }

  hibernateTab(tabId) {
    const view = this.tabViews.get(tabId);
    if (!view || view === this.focusedView) return;
    this.tabViews.delete(tabId);
    this.lastFocusedAt.delete(tabId);
    this.releaseView(view);
  }

  // Electron never tears down a WebContentsView's page by itself — dropping
  // the last reference to the view leaves its renderer process running
  // (and, if it was still attached, still in the window), just unreachable.
  // So everything that discards a view (hibernation, closing a tab,
  // removing an app, ...) shuts it down explicitly here. Callers remove it
  // from this.views/this.tabViews first: the self-close 'close' handlers in
  // getOrCreate/getOrCreateTabView check that, so a close from here isn't
  // mistaken for the page closing itself.
  releaseView(view) {
    if (!view) return;
    if (view === this.findView) this.closeFindBar({ refocus: false });
    if (!this.win.isDestroyed()) this.win.contentView.removeChildView(view);
    if (!view.webContents.isDestroyed()) view.webContents.close();
  }

  // Attaches `view` as the one visible content view, detaching whatever was
  // focused before. Shared by every path that changes what's on screen
  // (switching pinned apps, switching tabs, opening a new one, closing the
  // focused one) so there's a single place that owns the attach/detach and
  // layering, rather than each of those duplicating it.
  setFocusedView(view) {
    if (this.focusedView !== view) {
      // Anchored to a specific tab's chip — stale once focus moves anywhere
      // else, including a tabMenu action itself already having closed it.
      this.closeTabMenu();
      // Was searching the page being switched away from.
      this.closeFindBar({ refocus: false });
    }
    if (this.focusedView && this.focusedView !== view) {
      this.win.contentView.removeChildView(this.focusedView);
    }
    if (this.focusedView !== view) {
      this.win.contentView.addChildView(view);
    }
    this.layout(view);
    this.raiseOverlays();
    this.focusedView = view;
  }

  // Switching to a pinned app restores whichever of its tabs (or its own
  // primary view) was last focused, rather than always resetting to the
  // primary view — matches a browser window remembering which tab you were
  // on when you switch back to it.
  show(appId, app) {
    const tabId = this.activeTabByApp.get(appId) ?? null;
    if (tabId) {
      const tab = (configStore.getApp(appId)?.tabs || []).find((t) => t.id === tabId);
      if (tab) {
        this.showTab(appId, tab);
        return;
      }
      this.activeTabByApp.delete(appId); // stale reference (tab closed elsewhere) — fall through
    }

    const view = this.getOrCreate(app);
    this.touchFocusTime(appId);
    this.setFocusedView(view);
    this.activeId = appId;
    this.emitActiveChanged();
    this.emitNavStateForFocused();
  }

  showTab(appId, tab) {
    const view = this.getOrCreateTabView(appId, tab);
    this.touchFocusTime(tab.id);
    this.setFocusedView(view);
    this.activeId = appId;
    this.activeTabByApp.set(appId, tab.id);
    this.emitActiveChanged();
    this.emitNavStateForFocused();
  }

  showAppPrimary(appId) {
    this.activeTabByApp.set(appId, null);
    const app = configStore.getApp(appId);
    if (app) this.show(appId, app);
  }

  // See webview-preload.js's Notification wrapper. Per-view
  // webContents.ipc scoping (same as watchAppBadge), so each message
  // already knows which app it came from without any sender lookup.
  // tabId is null for an app's primary view.
  attachNotificationIpc(view, appId, tabId = null) {
    view.webContents.ipc.on('app:notification-clicked', () => this.focusFromNotification(appId, tabId));
    view.webContents.ipc.on('app:show-persistent-notification', (event, details) => {
      this.showPersistentNotification(appId, tabId, view, details);
    });
  }

  // A stay-on-screen notification for apps like Google Calendar (see
  // PERSISTENT_NOTIFICATION_APPS), shown from here rather than by the page,
  // so that dismissing one doesn't also jump to the app. Electron reports
  // every way of closing a stay-on-screen notification it builds itself —
  // Windows' own Close button included, which it always adds — as a plain
  // 'click', same as clicking the body. On Windows the toast's XML is
  // written here instead, with a single Dismiss button in Electron's own
  // action-argument format (type=action&action=0&tag=<this notification's
  // id>): that reports as 'action', the body still reports as 'click', and
  // Windows adds no Close button of its own to a toast that already has one.
  // Held in this.persistentNotifications until closed, both so events keep
  // arriving (an unreferenced Notification can be garbage-collected) and so
  // a newer one with the same tag replaces it, like a browser would.
  async showPersistentNotification(appId, tabId, view, { title, body, icon, tag } = {}) {
    // Main shows these itself, outside Chromium's own permission check, so
    // the app's notification choice (Site permissions, "Mute
    // notifications") is applied here instead.
    const appConfig = configStore.getApp(appId);
    if (!appConfig || !isPermissionGranted(appConfig.partition, view.webContents, 'notifications')) return;
    const image = await this.notificationIcon(view, icon);
    const notificationId = `ballast-${crypto.randomUUID()}`;
    const notification =
      process.platform === 'win32'
        ? new Notification({
            id: notificationId,
            toastXml: reminderToastXml({
              id: notificationId,
              title: String(title || ''),
              body: String(body || ''),
              iconPath: image ? this.notificationIconFile(icon, image) : null,
            }),
          })
        : new Notification({
            title: String(title || ''),
            body: String(body || ''),
            icon: image,
            timeoutType: 'never',
            actions: [{ type: 'button', text: 'Dismiss' }],
          });
    const key = tag ? `${appId}|${tag}` : Symbol('notification');
    const previous = this.persistentNotifications.get(key);
    this.persistentNotifications.set(key, notification);
    const forget = () => {
      if (this.persistentNotifications.get(key) === notification) this.persistentNotifications.delete(key);
    };
    notification.on('click', () => {
      forget();
      this.focusFromNotification(appId, tabId);
    });
    notification.on('action', () => {
      forget();
      notification.close();
    });
    notification.on('close', forget);
    if (previous) previous.close();
    notification.show();
  }

  // The page's icon URL as an image main's Notification can use (it takes
  // a NativeImage or file path, not a URL) — fetched through the app's own
  // session. Best-effort: no icon is fine, but a slow or broken one
  // shouldn't hold the notification up.
  async notificationIcon(view, iconUrl) {
    if (!/^https?:[/][/]/.test(iconUrl || '') || view.webContents.isDestroyed()) return undefined;
    try {
      const response = await Promise.race([
        view.webContents.session.fetch(iconUrl),
        new Promise((resolve) => setTimeout(() => resolve(null), 3000)),
      ]);
      if (!response || !response.ok) return undefined;
      const image = nativeImage.createFromBuffer(Buffer.from(await response.arrayBuffer()));
      return image.isEmpty() ? undefined : image;
    } catch {
      return undefined;
    }
  }

  // Toast XML can only reference an image by file path, so the icon is
  // written to Ballast's temp folder — one file per icon URL, reused across
  // notifications (Calendar sends the same logo every time).
  notificationIconFile(iconUrl, image) {
    try {
      const dir = path.join(app.getPath('temp'), 'ballast-notification-icons');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `${crypto.createHash('sha1').update(iconUrl).digest('hex')}.png`);
      if (!fs.existsSync(file)) fs.writeFileSync(file, image.toPNG());
      return file;
    } catch {
      return null;
    }
  }

  // A notification click: bring the window forward (it may be minimized or
  // behind other windows) and switch to the view it came from — the tab
  // (tabId), if it still exists, else the app's primary view.
  focusFromNotification(appId, tabId = null) {
    if (this.win.isDestroyed()) return;
    if (this.win.isMinimized()) this.win.restore();
    this.win.show();
    this.win.focus();
    const tab = tabId && configStore.getTabs(appId).find((t) => t.id === tabId);
    if (tab) this.showTab(appId, tab);
    else this.showAppPrimary(appId);
  }

  // A link that isn't the same site as (and doesn't look like an auth hop
  // from) the view it was clicked in — see attachWindowOpenHandler.
  openTab(appId, { url }) {
    const tab = configStore.addTab(appId, { url, title: url, faviconUrl: null });
    this.emitTabsChanged(appId);
    this.showTab(appId, tab);
  }

  closeTab(appId, tabId) {
    if (this.tabMenuContext?.tabId === tabId) this.closeTabMenu();

    const view = this.tabViews.get(tabId);
    const wasFocused = this.focusedView === view;

    if (wasFocused) {
      this.activeTabByApp.set(appId, null);
      const app = configStore.getApp(appId);
      if (app) this.setFocusedView(this.getOrCreate(app));
    }

    if (view) this.tabViews.delete(tabId);
    this.releaseView(view);
    this.lastFocusedAt.delete(tabId);
    configStore.removeTab(appId, tabId);
    this.emitActiveChanged();
    this.emitTabsChanged(appId);
    if (wasFocused) this.emitNavStateForFocused();
  }

  layout(view) {
    if (!view) return;
    const [width, height] = this.win.getContentSize();
    view.setBounds({
      x: SIDEBAR_WIDTH + BORDER_WIDTH,
      y: TITLEBAR_HEIGHT + BORDER_WIDTH,
      width: width - SIDEBAR_WIDTH - BORDER_WIDTH,
      height: height - TITLEBAR_HEIGHT - BORDER_WIDTH,
    });
  }

  // WebContentsViews render as a native layer on top of the sidebar's own
  // page, so full-window sidebar UI (dialogs, etc.) needs the active view
  // detached first or it'll be covered everywhere but the sidebar strip.
  hideActive() {
    this.closeFindBar({ refocus: false });
    if (this.focusedView) this.win.contentView.removeChildView(this.focusedView);
  }

  // TEMP debug aid for the Discord badge investigation — see index.js's menu
  // item. Remove once done.
  openDevToolsForActive() {
    if (this.focusedView) this.focusedView.webContents.openDevTools({ mode: 'detach' });
  }

  showActive() {
    if (!this.focusedView) return;
    this.win.contentView.addChildView(this.focusedView);
    this.layout(this.focusedView);
    this.raiseOverlays();
  }

  // Removing an app entirely — its own view and every tab view it has are
  // shut down (releaseView), not just forgotten.
  destroy(appId) {
    if (this.tabMenuContext?.appId === appId) this.closeTabMenu();

    const view = this.views.get(appId);
    if (view) {
      if (this.focusedView === view) this.focusedView = null;
      this.views.delete(appId);
      this.releaseView(view);
    }
    this.lastFocusedAt.delete(appId);

    for (const tab of configStore.getTabs(appId)) {
      const tabView = this.tabViews.get(tab.id);
      this.lastFocusedAt.delete(tab.id);
      if (!tabView) continue;
      if (this.focusedView === tabView) this.focusedView = null;
      this.tabViews.delete(tab.id);
      this.releaseView(tabView);
    }
    this.activeTabByApp.delete(appId);

    if (this.activeId === appId) this.activeId = null;
    this.meta.delete(appId);
    this.unread.delete(appId);
  }
}

module.exports = ViewManager;
