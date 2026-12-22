/* Unified platform detection and native Tauri bridge adapter.
 * Strictly gates desktop-only window capabilities off mobile platforms while
 * allowing cross-platform commands (surface/theme sync, storage, deep links, backup). */
import { createPlatformProfile } from './platform-profile.js';

export { createPlatformProfile };

export function detectPlatform(env = {}) {
  const nav = typeof navigator !== 'undefined' ? navigator : {};
  const win = typeof window !== 'undefined' ? window : {};
  const userAgent = String(env.userAgent ?? nav.userAgent ?? '');
  const platformStr = String(env.platform ?? nav.platform ?? '');
  const maxTouchPoints = Number(env.maxTouchPoints ?? nav.maxTouchPoints ?? 0);
  const hasTauriInternals = Boolean(
    'hasTauriInternals' in env ? env.hasTauriInternals : win.__TAURI_INTERNALS__,
  );
  const hasTauri = Boolean(
    'hasTauri' in env ? env.hasTauri : (hasTauriInternals || win.__TAURI__),
  );

  let os = 'web';
  if (/Android/i.test(userAgent)) {
    os = 'android';
  } else if (
    /iPhone|iPad|iPod/i.test(userAgent) ||
    ((/Macintosh/i.test(userAgent) || (!userAgent && platformStr === 'MacIntel')) && maxTouchPoints > 1)
  ) {
    os = 'ios';
  } else if (/Windows/i.test(userAgent)) {
    os = 'windows';
  } else if (/Macintosh|Mac OS X/i.test(userAgent)) {
    os = 'macos';
  } else if (/Linux/i.test(userAgent)) {
    os = 'linux';
  } else if (!userAgent && /Mac/i.test(platformStr)) {
    os = 'macos';
  }

  const isAndroid = os === 'android';
  const isIOS = os === 'ios';
  const isMobile = isAndroid || isIOS;
  const isWindows = os === 'windows';
  const isMac = os === 'macos';
  const isDesktop = !isMobile;

  const base = {
    os,
    isAndroid,
    isIOS,
    isMobile,
    isWindows,
    isMac,
    isDesktop,
    isNative: hasTauriInternals,
    hasTauri,
    defaultSurfaceStyle: isMac ? 'liquid' : 'flat',
    shortcutLabel: isMac ? '⌘⇧Space' : 'Ctrl+Shift+Space',
  };
  base.profile = createPlatformProfile(base);
  return base;
}

export function applyPlatformClasses(platform, root = document.documentElement) {
  if (!root?.classList) return;
  if (platform.isMobile) root.classList.add('platform-mobile');
  if (platform.os !== 'web') root.classList.add(`platform-${platform.os}`);
  if (root.dataset) {
    const profile = platform.profile || createPlatformProfile(platform);
    root.dataset.platformStyle = profile.visualStyle;
  }
}

export function createPlatformBridge({
  platform = detectPlatform(),
  tauri = typeof window !== 'undefined' ? window.__TAURI__ : null,
  win = typeof window !== 'undefined' ? window : null,
} = {}) {
  const invokeFn = tauri?.core?.invoke
    ? (command, args) => tauri.core.invoke(command, args)
    : null;
  const listenFn = tauri?.event?.listen
    ? (event, handler) => tauri.event.listen(event, handler)
    : null;
  // Strictly never touch desktop window handles on mobile platforms.
  const windowApi = platform.isMobile ? null : tauri?.window ?? null;
  const appWindow = platform.isMobile ? null : windowApi?.getCurrentWindow?.() ?? null;

  let disposed = false;
  const cleanups = [];

  function addCleanup(fn) {
    if (typeof fn !== 'function') return;
    if (disposed) {
      try { fn(); } catch { /* ignore */ }
      return;
    }
    cleanups.push(fn);
  }

  function listen(event, handler) {
    if (!listenFn || disposed) return Promise.resolve(() => {});
    let unlisten = null;
    let cancelled = false;
    const promise = Promise.resolve()
      .then(() => listenFn(event, handler))
      .then((fn) => {
        if (typeof fn !== 'function') return () => {};
        if (cancelled || disposed) {
          try { fn(); } catch { /* ignore */ }
          return () => {};
        }
        unlisten = fn;
        addCleanup(() => {
          if (unlisten) {
            const stop = unlisten;
            unlisten = null;
            try { stop(); } catch { /* ignore */ }
          }
        });
        return fn;
      })
      .catch(() => () => {});
    return Object.assign(promise, {
      cancel() {
        cancelled = true;
        if (unlisten) {
          const stop = unlisten;
          unlisten = null;
          try { stop(); } catch { /* ignore */ }
        }
      },
    });
  }

  async function openExternal(url) {
    try {
      if (tauri?.opener?.openUrl) {
        await tauri.opener.openUrl(url);
        return;
      }
      if (invokeFn) {
        await invokeFn('plugin:opener|open_url', { url });
        return;
      }
    } catch {
      // Fall through to browser open.
    }
    win?.open?.(url, '_blank', 'noopener,noreferrer');
  }

  async function setWindowSurface({ liquidGlass = false, surface, theme, radius, inset, opacity, customBg = null }) {
    if (!platform.isNative || !invokeFn) return 'flat';
    try {
      const applied = await invokeFn('set_window_surface', {
        liquidGlass,
        surface,
        theme,
        radius,
        inset,
        opacity,
        customBg,
      });
      if (applied === 'liquid' || applied === 'pending' || applied === 'flat') return applied;
      return 'flat';
    } catch {
      return 'off';
    }
  }

  function setIgnoreCursorEvents(enabled) {
    if (platform.isMobile || !appWindow?.setIgnoreCursorEvents) return Promise.resolve();
    return appWindow.setIgnoreCursorEvents(!!enabled).catch(() => {});
  }

  function setAlwaysOnTop(enabled) {
    if (platform.isMobile || !appWindow?.setAlwaysOnTop) return Promise.resolve();
    return appWindow.setAlwaysOnTop(!!enabled);
  }

  function setDesktopMode(enabled) {
    if (!platform.isWindows || platform.isMobile || !invokeFn) return Promise.resolve();
    return invokeFn('set_desktop_mode', { enabled: !!enabled });
  }

  function setWindowScreenPosition(x, y) {
    if (platform.isMobile || !invokeFn) return Promise.resolve();
    return invokeFn('set_window_screen_position', { x, y });
  }

  function startDragging() {
    if (platform.isMobile || !appWindow?.startDragging) return;
    appWindow.startDragging().catch(() => {});
  }

  function startResizeDragging(dir) {
    if (platform.isMobile || !appWindow?.startResizeDragging) return;
    appWindow.startResizeDragging(dir).catch(() => {});
  }

  async function isAutostartEnabled() {
    if (platform.isMobile || !tauri?.autostart?.isEnabled) return false;
    try {
      return !!(await tauri.autostart.isEnabled());
    } catch {
      return false;
    }
  }

  async function toggleAutostart() {
    if (platform.isMobile || !tauri?.autostart) return null;
    try {
      const enabled = await tauri.autostart.isEnabled();
      if (enabled) await tauri.autostart.disable();
      else await tauri.autostart.enable();
      return !enabled;
    } catch {
      return null;
    }
  }

  async function ensureNotifyPermission() {
    try {
      const n = tauri?.notification;
      if (!n) return false;
      let granted = await n.isPermissionGranted();
      if (!granted && typeof n.requestPermission === 'function') {
        granted = (await n.requestPermission()) === 'granted';
      }
      return !!granted;
    } catch {
      return false;
    }
  }

  function sendNotification({ title, body }) {
    const n = tauri?.notification;
    if (!n?.sendNotification) return;
    return n.sendNotification({ title, body });
  }

  async function exportData(json) {
    if (!invokeFn) throw new Error('仅在客户端应用中支持导出备份');
    return invokeFn('export_data', { json });
  }

  async function importData() {
    if (!invokeFn) throw new Error('仅在客户端应用中支持导入备份');
    return invokeFn('import_data');
  }

  function setupDeepLinks(handler) {
    const dispatch = (payload) => {
      if (typeof payload === 'string') handler(payload);
      else if (Array.isArray(payload)) {
        for (const url of payload) handler(url);
      }
    };

    listen('deep-link', (event) => dispatch(event?.payload));

    if (win) {
      if (typeof win.__earlyDeepLinkListener === 'function') {
        win.removeEventListener('floatingtodo-deep-link', win.__earlyDeepLinkListener);
        delete win.__earlyDeepLinkListener;
      }
      const onCustomDeepLink = (e) => dispatch(e?.detail);
      win.addEventListener('floatingtodo-deep-link', onCustomDeepLink);
      addCleanup(() => win.removeEventListener('floatingtodo-deep-link', onCustomDeepLink));

      if (Array.isArray(win.__pendingDeepLinks) && win.__pendingDeepLinks.length) {
        const queued = win.__pendingDeepLinks.splice(0);
        dispatch(queued);
      }
    }

    if (invokeFn) {
      invokeFn('take_pending_deep_links')
        .then((urls) => dispatch(urls))
        .catch(() => {});
    }
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    while (cleanups.length) {
      const fn = cleanups.pop();
      try { fn(); } catch { /* ignore */ }
    }
  }

  return {
    platform,
    windowApi,
    appWindow,
    invoke: invokeFn,
    listen: listenFn ? listen : null,
    openExternal,
    setWindowSurface,
    setIgnoreCursorEvents,
    setAlwaysOnTop,
    setDesktopMode,
    setWindowScreenPosition,
    startDragging,
    startResizeDragging,
    isAutostartEnabled,
    toggleAutostart,
    ensureNotifyPermission,
    sendNotification,
    exportData,
    importData,
    setupDeepLinks,
    dispose,
  };
}
