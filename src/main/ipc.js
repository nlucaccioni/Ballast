const { ipcMain, Menu } = require('electron');
const channels = require('../renderer/shared/ipc-channels');
const configStore = require('./config-store');
const { getAppPermissionState, setAppPermissionState } = require('./session-manager');

// ctx's viewManager/mainWindow are read on every message rather than
// captured once: these handlers are registered once per process, while the
// window (and its ViewManager) can be replaced — macOS keeps running with
// no window and makes a new one on activate.
function registerIpcHandlers(ctx, appMenu) {
  ipcMain.handle(channels.GET_APPS, () => ({
    apps: configStore.getApps().map((app) => ({
      ...app,
      ...ctx.viewManager.getMeta(app.id),
      unreadCount: ctx.viewManager.getUnreadCount(app.id),
    })),
    groups: configStore.getGroups(),
    items: configStore.getSidebarOrder(),
  }));

  ipcMain.handle(channels.SWITCH_APP, (event, appId) => {
    const app = configStore.getApp(appId);
    if (!app) throw new Error(`Unknown app id: ${appId}`);
    ctx.viewManager.show(appId, app);
    return { activeId: appId };
  });

  ipcMain.handle(channels.ADD_APP, async (event, { url }) => {
    if (!url) throw new Error('addApp requires a url');
    const app = await configStore.addApp({ url });
    ctx.viewManager.warmUp([app]);
    return app;
  });

  ipcMain.handle(channels.REMOVE_APP, (event, appId) => {
    const wasActive = ctx.viewManager.activeId === appId;
    // destroy() looks up this app's open tabs to tear them down too — it
    // has to run before the app record (and those tabs with it) is deleted.
    ctx.viewManager.destroy(appId);
    configStore.removeApp(appId);

    let newActiveId = null;
    if (wasActive) {
      const nextApp = configStore.getFirstApp();
      if (nextApp) {
        newActiveId = nextApp.id;
        ctx.viewManager.show(nextApp.id, nextApp);
      }
    }
    return { removedId: appId, newActiveId };
  });

  ipcMain.handle(channels.MOVE_SIDEBAR_ITEM, (event, { itemType, itemId, referenceType, referenceId, before }) => {
    configStore.moveSidebarItem(itemType, itemId, referenceType, referenceId, before);
    return {};
  });

  ipcMain.handle(channels.CREATE_GROUP, (event, { sourceAppId, targetAppId, before }) => {
    const group = configStore.createGroupFromApps(sourceAppId, targetAppId, before);
    return { group };
  });

  ipcMain.handle(channels.MERGE_INTO_GROUP, (event, { groupId, appId, referenceAppId, before }) => {
    configStore.addAppToGroup(groupId, appId, referenceAppId, before);
    return {};
  });

  ipcMain.handle(channels.UNGROUP_APP, (event, appId) => {
    configStore.removeAppFromGroup(appId);
    return {};
  });

  ipcMain.handle(channels.REORDER_GROUP_MEMBERS, (event, { groupId, appIds }) => {
    configStore.reorderGroupMembers(groupId, appIds);
    return {};
  });

  ipcMain.on(channels.HIDE_ACTIVE_VIEW, () => ctx.viewManager.hideActive());
  ipcMain.on(channels.SHOW_ACTIVE_VIEW, () => ctx.viewManager.showActive());

  ipcMain.on(channels.SHOW_TOOLTIP, (event, { title, label, x, y, placement }) =>
    ctx.viewManager.showTooltip(title, label, x, y, placement)
  );
  ipcMain.on(channels.HIDE_TOOLTIP, () => ctx.viewManager.hideTooltip());

  ipcMain.on(channels.OPEN_APP_MENU, (event, position) => {
    appMenu.popup({ window: ctx.mainWindow, x: position?.x, y: position?.y });
  });

  ipcMain.on(channels.OPEN_APP_CONTEXT_MENU, (event, { appId, x, y, inGroup }) => {
    const group = inGroup ? configStore.getGroups().find((g) => g.appIds.includes(appId)) : null;
    const app = configStore.getApp(appId);
    const contextMenu = Menu.buildFromTemplate([
      ...(inGroup
        ? [
            {
              label: 'Remove from group',
              click: () => ctx.mainWindow.webContents.send(channels.APP_CONTEXT_MENU_UNGROUP, appId),
            },
          ]
        : []),
      {
        label: 'Remove from sidebar',
        click: () => ctx.mainWindow.webContents.send(channels.APP_CONTEXT_MENU_REMOVE, appId),
      },
      { type: 'separator' },
      { label: 'Site permissions...', click: () => ctx.viewManager.openPermissionMenu(appId, x, y) },
      // A quick shortcut for the one permission most worth muting in a
      // hurry — same underlying 'notifications' grant the Site permissions
      // popover's own toggle controls (see session-manager.js), just
      // surfaced directly here instead of needing two more clicks to get
      // to it. Unmuting clears the grant ('ask') rather than storing an
      // explicit Allow — notifications are allowed by default anyway (see
      // DEFAULT_ALLOW_PERMISSIONS), so that's back to the untouched state.
      {
        label: 'Mute notifications',
        type: 'checkbox',
        checked: !!app && getAppPermissionState(app, 'notifications') === 'block',
        enabled: !!app,
        click: () => {
          if (!app) return;
          const next = getAppPermissionState(app, 'notifications') === 'block' ? 'ask' : 'block';
          setAppPermissionState(app, 'notifications', next);
        },
      },
      // Plain webContents-level audio muting — unrelated to the permission
      // grant above, so this mutes even a page that never asked to play
      // sound in the first place (notification dings, autoplay video, etc).
      {
        label: 'Mute sound',
        type: 'checkbox',
        checked: !!app?.audioMuted,
        enabled: !!app,
        click: () => ctx.viewManager.setAppAudioMuted(appId, !app.audioMuted),
      },
      // Disabled when there's nothing loaded to hibernate (already
      // hibernated) or it's the one currently on screen (hibernateApp
      // itself guards this too, but greying it out here says why up front
      // instead of a click silently doing nothing).
      {
        label: 'Hibernate app',
        enabled: ctx.viewManager.views.has(appId) && ctx.viewManager.views.get(appId) !== ctx.viewManager.focusedView,
        click: () => ctx.viewManager.hibernateApp(appId),
      },
      ...(group
        ? [{ type: 'separator' }, { label: 'Customize group...', click: () => ctx.viewManager.openGroupMenu(group.id, x, y) }]
        : []),
    ]);
    contextMenu.popup({ window: ctx.mainWindow, x, y });
  });

  // Right-clicking empty space inside a group's own container (not one of
  // its app buttons, which have their own menu above) — opens the same
  // color/label popover directly, with nothing else to pick from a native
  // menu first.
  ipcMain.on(channels.OPEN_GROUP_CONTEXT_MENU, (event, { groupId, x, y }) => {
    ctx.viewManager.openGroupMenu(groupId, x, y);
  });

  ipcMain.on(channels.NAV_BACK, () => ctx.viewManager.navBack());
  ipcMain.on(channels.NAV_FORWARD, () => ctx.viewManager.navForward());
  ipcMain.on(channels.NAV_RELOAD, () => ctx.viewManager.navReload());
  ipcMain.handle(channels.NAV_GET_STATE, () => ctx.viewManager.getNavState());

  ipcMain.handle(channels.SWITCH_TAB, (event, { appId, tabId }) => {
    if (!tabId) {
      ctx.viewManager.showAppPrimary(appId);
      return {};
    }
    const tab = configStore.getTabs(appId).find((t) => t.id === tabId);
    if (tab) ctx.viewManager.showTab(appId, tab);
    return {};
  });

  ipcMain.handle(channels.CLOSE_TAB, (event, { appId, tabId }) => {
    ctx.viewManager.closeTab(appId, tabId);
    return {};
  });

  ipcMain.handle(channels.REORDER_TABS, (event, { appId, tabIds }) => {
    ctx.viewManager.reorderTabs(appId, tabIds);
    return {};
  });

  ipcMain.handle(channels.RENAME_TAB, (event, { appId, tabId, name }) => {
    ctx.viewManager.renameTab(appId, tabId, name);
    return {};
  });

  ipcMain.on(channels.REQUEST_TAB_RENAME, (event, { appId, tabId }) => ctx.viewManager.startTabRename(appId, tabId));

  ipcMain.on(channels.OPEN_TAB_MENU, (event, { appId, tabId, x, y }) => ctx.viewManager.openTabMenu(appId, tabId, x, y));
  ipcMain.on(channels.OPEN_NEW_TAB_MENU, (event, { appId, x, y }) => ctx.viewManager.openNewTabMenu(appId, x, y));
  ipcMain.on(channels.CLOSE_TAB_MENU, () => ctx.viewManager.closeTabMenu());

  // Plain OS right-click menu — doesn't switch focus to the chip first,
  // unlike the URL-field overlay above (which needs to be looking at a
  // live view to show its current address).
  ipcMain.on(channels.OPEN_TAB_CONTEXT_MENU, (event, { appId, tabId, x, y }) => {
    const isPrimary = !tabId;
    // Naming only applies to secondary tabs — the primary chip *is* the
    // app, and shows the app's own title.
    const tab = isPrimary ? null : configStore.getTabs(appId).find((t) => t.id === tabId);
    const nameItems = tab
      ? [
          { label: 'Rename tab...', click: () => ctx.viewManager.startTabRename(appId, tabId) },
          ...(tab.customTitle ? [{ label: 'Reset name', click: () => ctx.viewManager.resetTabName(appId, tabId) }] : []),
          ...(tab.customTitleStale
            ? [{ label: 'Keep name here', click: () => ctx.viewManager.keepTabNameHere(appId, tabId) }]
            : []),
          { type: 'separator' },
        ]
      : [];
    const contextMenu = Menu.buildFromTemplate([
      ...nameItems,
      { label: 'Duplicate tab', click: () => ctx.viewManager.duplicateTab(appId, tabId) },
      ...(isPrimary
        ? []
        : [
            { label: 'Open as new app', click: () => ctx.viewManager.promoteTab(appId, tabId) },
            { label: 'Set as primary', click: () => ctx.viewManager.setTabPrimary(appId, tabId) },
          ]),
      { label: 'Open in default browser', click: () => ctx.viewManager.openTabExternal(appId, tabId) },
    ]);
    contextMenu.popup({ window: ctx.mainWindow, x, y });
  });

  // These come from the tab-menu overlay's own preload (tab-menu-preload.js),
  // which inlines its channel names rather than requiring shared/ipc-channels
  // (see tooltip-preload.js for why) — not from channels.* above.
  ipcMain.on('tab-menu:navigate', (event, url) => ctx.viewManager.tabMenuNavigate(url));
  ipcMain.on('tab-menu:duplicate', () => ctx.viewManager.tabMenuDuplicate());
  ipcMain.on('tab-menu:promote', () => ctx.viewManager.tabMenuPromote());
  ipcMain.on('tab-menu:set-primary', () => ctx.viewManager.tabMenuSetPrimary());
  ipcMain.on('tab-menu:open-external', () => ctx.viewManager.tabMenuOpenExternal());

  // Same deal for the group color/label popover's own preload
  // (group-menu-preload.js) — 'group-menu:close' is also sent from the
  // sidebar's own preload (see sidebar-preload.js's closeGroupMenu) when a
  // click lands elsewhere in the sidebar; both land here identically since
  // closing doesn't need to know which one asked.
  ipcMain.on('group-menu:set-color', (event, color) => ctx.viewManager.groupMenuSetColor(color));
  ipcMain.on('group-menu:set-label', (event, label) => ctx.viewManager.groupMenuSetLabel(label));
  ipcMain.on('group-menu:close', () => ctx.viewManager.closeGroupMenu());

  // Same deal for the per-app site-permissions popover's own preload
  // (permission-menu-preload.js) — 'permission-menu:close' is also sent
  // from the sidebar's own preload when a click lands elsewhere in the
  // sidebar (see sidebar-preload.js's closePermissionMenu).
  ipcMain.on('permission-menu:set-state', (event, { permission, state }) =>
    ctx.viewManager.permissionMenuSetState(permission, state)
  );
  ipcMain.on('permission-menu:close', () => ctx.viewManager.closePermissionMenu());

  // Same deal again for the all-apps permissions audit page's own preload
  // (permissions-page-preload.js) — this one has no sidebar-side trigger to
  // share 'close' with, since it's opened from the app menu, not a context
  // menu, and closes itself entirely from within its own backdrop/Escape
  // handling (see permissions-page/index.js).
  ipcMain.on('permissions-page:set-state', (event, { appId, permission, state }) =>
    ctx.viewManager.permissionsPageSetState(appId, permission, state)
  );
  ipcMain.on('permissions-page:close', () => ctx.viewManager.closePermissionsPage());

  // Same deal again for the memory/hibernation settings page's own preload
  // (hibernation-page-preload.js) — also opened from the app menu, closes
  // itself the same way permissions-page does.
  ipcMain.on('hibernation-page:set-mode', (event, mode) => ctx.viewManager.hibernationPageSetMode(mode));
  ipcMain.on('hibernation-page:set-tabs-enabled', (event, enabled) => ctx.viewManager.hibernationPageSetTabsEnabled(enabled));
  ipcMain.on('hibernation-page:set-idle-minutes', (event, minutes) => ctx.viewManager.hibernationPageSetIdleMinutes(minutes));
  ipcMain.on('hibernation-page:set-app-policy', (event, { appId, policy }) =>
    ctx.viewManager.hibernationPageSetAppPolicy(appId, policy)
  );
  ipcMain.on('hibernation-page:close', () => ctx.viewManager.closeHibernationPage());

  // Same deal for the find bar's own preload (find-bar-preload.js).
  ipcMain.on('find-bar:find', (event, { text, forward }) => ctx.viewManager.findInPage(String(text || ''), forward !== false));
  ipcMain.on('find-bar:close', () => ctx.viewManager.closeFindBar());

  // GET_THEME is handled synchronously in main/index.js itself (ipcMain.on
  // + event.returnValue), not here — see its own comment for why.

  // REPORT_UNREAD is handled per-view via webContents.ipc, not here — see
  // unread-tracker.js's watchAppBadge for why (it needs the view's own
  // appId, which a shared ipcMain handler here doesn't have without extra
  // event.sender bookkeeping).
}

module.exports = { registerIpcHandlers };
