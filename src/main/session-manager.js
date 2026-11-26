const { session, dialog } = require('electron');
const Store = require('electron-store');
const configStore = require('./config-store');
const { siteOf } = require('./url-utils');

const permissionStore = new Store({ name: 'permissions' });

const configuredPartitions = new Set();

// Sessions are configured once per process, but the window their prompts
// belong to can be replaced (macOS keeps running with no window and makes
// a new one on activate) — so prompts look up the current one instead of
// capturing whichever existed when the session was first configured.
let parentWindow = null;

function dialogParent() {
  return parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined;
}

// Sensitive enough that a site shouldn't get them without the user actually
// seeing and approving the request — mirrors what Chrome itself gates
// behind its address-bar permission bubble.
const PROMPT_PERMISSIONS = new Set(['media', 'geolocation', 'notifications', 'clipboard-read', 'display-capture']);

// None of the apps this is built for (Gmail, Slack, Calendar, ...) have a
// legitimate use for these; deny outright instead of prompting for
// something a user has no context to judge.
const DENY_PERMISSIONS = new Set(['midi', 'midiSysex', 'hid', 'serial', 'usb', 'window-management']);

// Prompted permissions that start out allowed instead of unanswered. Electron's
// permission check is a plain yes/no with no "not asked yet" answer, so an
// unanswered permission reads to the page as "denied" — and unlike the mic
// (requested on use), sites read notification permission *before* ever
// asking, see "denied", and never ask at all: Slack and co. just silently
// never notify. Allowed by default instead, like the native desktop apps
// themselves; still blockable per app (Site permissions, or the sidebar's
// right-click "Mute notifications"), just never asked about.
const DEFAULT_ALLOW_PERMISSIONS = new Set(['notifications']);

const PERMISSION_LABELS = {
  media: 'use your camera and microphone',
  geolocation: 'know your location',
  notifications: 'show notifications',
  'clipboard-read': 'read your clipboard',
  'display-capture': 'share your screen',
};

// Short display names for the per-app "Site permissions" menu (see ipc.js) —
// PERMISSION_LABELS above is phrased for the prompt sentence instead
// ("wants to use your camera and microphone"), too long for a menu row.
const PERMISSION_MENU_LABELS = {
  media: 'Camera & Microphone',
  geolocation: 'Location',
  notifications: 'Notifications',
  'clipboard-read': 'Clipboard',
  'display-capture': 'Screen Sharing',
};

// Inner SVG shape markup (no wrapping <svg> tag) for each permission's icon
// in the permission-menu/permissions-page overlays — lucide-static icons
// (ISC license), copied inline the same way sidebar/index.html's own icons
// are (see that file's comment): no bundler, so these can't be loaded from
// node_modules at runtime; see node_modules/lucide-static/icons for the
// originals (camera.svg, map-pin.svg, bell.svg, clipboard.svg,
// screen-share.svg). There's no separate 'camera'/'microphone' pair to
// split media's icon between — see the 'media' comment on PERMISSION_LABELS.
const PERMISSION_ICONS = {
  media:
    '<path d="M13.997 4a2 2 0 0 1 1.76 1.05l.486.9A2 2 0 0 0 18.003 7H20a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2h1.997a2 2 0 0 0 1.759-1.048l.489-.904A2 2 0 0 1 10.004 4z" /><circle cx="12" cy="13" r="3" />',
  geolocation:
    '<path d="M20 10c0 4.993-5.539 10.193-7.399 11.799a1 1 0 0 1-1.202 0C9.539 20.193 4 14.993 4 10a8 8 0 0 1 16 0" /><circle cx="12" cy="10" r="3" />',
  notifications:
    '<path d="M10.268 21a2 2 0 0 0 3.464 0" /><path d="M3.262 15.326A1 1 0 0 0 4 17h16a1 1 0 0 0 .74-1.673C19.41 13.956 18 12.499 18 8A6 6 0 0 0 6 8c0 4.499-1.411 5.956-2.738 7.326" />',
  'clipboard-read':
    '<rect width="8" height="4" x="8" y="2" rx="1" ry="1" /><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2" />',
  'display-capture':
    '<path d="M13 3H4a2 2 0 0 0-2 2v10a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-3" /><path d="M8 21h8" /><path d="M12 17v4" /><path d="m17 8 5-5" /><path d="M17 3h5v5" />',
};

function originFromUrl(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

// Grants are keyed by partition+origin+permission and stored as a flat
// object (not via electron-store's own dot-notation key addressing, which
// would otherwise mis-parse an origin like "https://mail.google.com" as a
// nested path) so a choice made for one site doesn't leak to another that
// merely shares the same partition/session.
function grantKey(partitionName, origin, permission) {
  return `${partitionName}|${origin}|${permission}`;
}

function loadGrants() {
  return permissionStore.get('grants', {});
}

function saveGrant(key, allow) {
  const grants = loadGrants();
  grants[key] = allow;
  permissionStore.set('grants', grants);
}

// Which pinned app each page's WebContents belongs to (its primary view,
// its tabs, popups they open) — registered by ViewManager, so a permission
// request can be matched to the app-level choices the "Site permissions"
// UIs and "Mute notifications" make.
const appIdByWebContentsId = new Map();

function registerAppWebContents(contents, appId) {
  const id = contents.id;
  appIdByWebContentsId.set(id, appId);
  contents.once('destroyed', () => {
    if (appIdByWebContentsId.get(id) === appId) appIdByWebContentsId.delete(id);
  });
}

// App-level choices are keyed by app id, not by origin: an app's current
// origin drifts as it navigates (a workspace subdomain to app.slack.com, a
// sign-in hop, ...), and a choice keyed to whichever origin it happened to
// be on when the user set it would stop applying the moment it moved.
function appGrantKey(appId, permission) {
  return `app:${appId}|${permission}`;
}

// The stored decision for a request: the app-level choice for the app this
// page belongs to — only for origins on that app's own site, so an
// embedded third-party frame doesn't inherit it — else whatever an
// in-page prompt stored for this exact origin. undefined if neither.
function storedDecision(partitionName, contents, origin, permission) {
  const grants = loadGrants();
  const appId = contents && !contents.isDestroyed() ? appIdByWebContentsId.get(contents.id) : undefined;
  const app = appId ? configStore.getApp(appId) : null;
  if (app && siteOf(origin) === siteOf(app.url)) {
    const appKey = appGrantKey(app.id, permission);
    if (appKey in grants) return grants[appKey];
  }
  const key = grantKey(partitionName, origin, permission);
  return key in grants ? grants[key] : undefined;
}

// Whether a page may use a permission right now, for paths that bypass
// Chromium's own permission checks — main's persistent notifications (see
// ViewManager.showPersistentNotification).
function isPermissionGranted(partitionName, contents, permission) {
  if (!contents || contents.isDestroyed()) return false;
  const origin = originFromUrl(contents.getURL());
  if (!origin) return false;
  const decision = storedDecision(partitionName, contents, origin, permission);
  if (decision !== undefined) return decision;
  return DEFAULT_ALLOW_PERMISSIONS.has(permission);
}

// The state the "Site permissions" UIs show for an app: its app-level
// choice if one was made, else what a prompt stored for its current
// origin (how "I fat-fingered Block on this app" shows up), else the
// default.
function getAppPermissionState(app, permission) {
  const grants = loadGrants();
  const appKey = appGrantKey(app.id, permission);
  if (appKey in grants) return grants[appKey] ? 'allow' : 'block';
  const origin = originFromUrl(app.lastUrl || app.url);
  const key = origin && grantKey(app.partition, origin, permission);
  if (key && key in grants) return grants[key] ? 'allow' : 'block';
  return DEFAULT_ALLOW_PERMISSIONS.has(permission) ? 'allow' : 'ask';
}

// Which states the permission UIs offer for a permission — "Ask" is
// meaningless for a default-allowed one (it would never actually ask).
function permissionStates(permission) {
  return DEFAULT_ALLOW_PERMISSIONS.has(permission) ? ['allow', 'block'] : ['ask', 'allow', 'block'];
}

// Also clears the current origin's own prompt answer, so the result is
// exactly what was picked — "Ask" really asks again rather than falling
// back to an old Block.
function setAppPermissionState(app, permission, state) {
  const grants = loadGrants();
  const origin = originFromUrl(app.lastUrl || app.url);
  if (origin) delete grants[grantKey(app.partition, origin, permission)];
  const appKey = appGrantKey(app.id, permission);
  if (state === 'ask') delete grants[appKey];
  else grants[appKey] = state === 'allow';
  permissionStore.set('grants', grants);
}

function configurePermissions(partitionSession, partitionName) {
  if (configuredPartitions.has(partitionName)) return;
  configuredPartitions.add(partitionName);

  partitionSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const origin = originFromUrl(details.requestingUrl || webContents.getURL());
    if (!origin) {
      callback(false);
      return;
    }

    const key = grantKey(partitionName, origin, permission);
    const decision = storedDecision(partitionName, webContents, origin, permission);
    if (decision !== undefined) {
      callback(decision);
      return;
    }

    if (DENY_PERMISSIONS.has(permission)) {
      saveGrant(key, false);
      callback(false);
      return;
    }

    if (DEFAULT_ALLOW_PERMISSIONS.has(permission)) {
      callback(true);
      return;
    }

    if (!PROMPT_PERMISSIONS.has(permission)) {
      // Low-risk / needed for normal app function (fullscreen, pointer
      // lock, background sync, ...) — allow without prompting. Not
      // persisted, so narrowing this list later doesn't require migrating
      // stored grants.
      callback(true);
      return;
    }

    const label = PERMISSION_LABELS[permission] || permission;
    dialog
      .showMessageBox(dialogParent(), {
        type: 'question',
        buttons: ['Block', 'Allow'],
        defaultId: 1,
        cancelId: 0,
        title: 'Permission request',
        message: `${origin} wants to ${label}.`,
      })
      .then(({ response }) => {
        const allow = response === 1;
        saveGrant(key, allow);
        callback(allow);
      });
  });

  partitionSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    // Chromium hands this an origin *URL* with a trailing slash
    // ("https://app.slack.com/"), not the bare origin the request handler
    // above stores grants under — normalize it, or the lookup always misses
    // and an Allowed mic still reads as denied here. That's what collapses
    // a page's microphone list to a single unlabeled "Default" entry and
    // makes navigator.permissions report "denied" despite the grant.
    const origin = originFromUrl(requestingOrigin);
    if (!origin) return false;
    const decision = storedDecision(partitionName, webContents, origin, permission);
    if (decision !== undefined) return decision;
    if (DEFAULT_ALLOW_PERMISSIONS.has(permission)) return true;
    return !PROMPT_PERMISSIONS.has(permission) && !DENY_PERMISSIONS.has(permission);
  });
}

const configuredDownloadSessions = new Set();

// Without this, session.downloadURL() (what the context menu's "Save
// as.../Save link as..." use) saves silently straight to the default
// Downloads folder — no prompt at all. A real browser always asks where.
function configureDownloads(partitionSession) {
  if (configuredDownloadSessions.has(partitionSession)) return;
  configuredDownloadSessions.add(partitionSession);

  partitionSession.on('will-download', (event, item) => {
    const savePath = dialog.showSaveDialogSync(dialogParent(), { defaultPath: item.getFilename() });
    if (!savePath) {
      item.cancel();
      return;
    }
    item.setSavePath(savePath);
  });
}

function getSessionForApp(app, win) {
  parentWindow = win;
  // 'persist:xxx' survives restarts; without 'persist:' it's in-memory only
  const partitionSession = session.fromPartition(app.partition, { cache: true });
  configurePermissions(partitionSession, app.partition);
  configureDownloads(partitionSession);
  return partitionSession;
}

module.exports = {
  getSessionForApp,
  PROMPT_PERMISSIONS,
  PERMISSION_MENU_LABELS,
  PERMISSION_ICONS,
  getAppPermissionState,
  setAppPermissionState,
  permissionStates,
  registerAppWebContents,
  isPermissionGranted,
};
