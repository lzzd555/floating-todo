import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform, applyPlatformClasses, createPlatformBridge } from '../src/platform/platform.js';

test('detectPlatform identifies macOS, Windows, Android, iOS, iPadOS desktop-UA, Linux, and Web', () => {
  const mac = detectPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 0 });
  assert.equal(mac.os, 'macos');
  assert.equal(mac.isMac, true);
  assert.equal(mac.isMobile, false);
  assert.equal(mac.defaultSurfaceStyle, 'liquid');
  assert.equal(mac.shortcutLabel, '⌘⇧Space');

  const ipadDesktopUa = detectPlatform({ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)', platform: 'MacIntel', maxTouchPoints: 5 });
  assert.equal(ipadDesktopUa.os, 'ios');
  assert.equal(ipadDesktopUa.isIOS, true);
  assert.equal(ipadDesktopUa.isMobile, true);
  assert.equal(ipadDesktopUa.isDesktop, false);
  assert.equal(ipadDesktopUa.defaultSurfaceStyle, 'flat');

  const iphone = detectPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' });
  assert.equal(iphone.os, 'ios');
  assert.equal(iphone.isMobile, true);

  const android = detectPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15; Pixel 9)' });
  assert.equal(android.os, 'android');
  assert.equal(android.isAndroid, true);
  assert.equal(android.isMobile, true);
  assert.equal(android.defaultSurfaceStyle, 'flat');

  const win = detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32' });
  assert.equal(win.os, 'windows');
  assert.equal(win.isWindows, true);
  assert.equal(win.isMobile, false);
  assert.equal(win.defaultSurfaceStyle, 'flat');
  assert.equal(win.shortcutLabel, 'Ctrl+Shift+Space');

  const linux = detectPlatform({ userAgent: 'Mozilla/5.0 (X11; Linux x86_64)' });
  assert.equal(linux.os, 'linux');
  assert.equal(linux.isDesktop, true);
  assert.equal(linux.defaultSurfaceStyle, 'flat');

  const web = detectPlatform({ userAgent: '', platform: '' });
  assert.equal(web.os, 'web');
  assert.equal(web.isDesktop, true);
  assert.equal(web.defaultSurfaceStyle, 'flat');
});

test('applyPlatformClasses applies platform-mobile and platform-<os> classes', () => {
  const classes = new Set();
  const fakeRoot = { classList: { add: (...names) => { for (const n of names) classes.add(n); } } };
  applyPlatformClasses(detectPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15)' }), fakeRoot);
  assert.deepEqual([...classes].sort(), ['platform-android', 'platform-mobile']);

  classes.clear();
  applyPlatformClasses(detectPlatform({ userAgent: 'Mozilla/5.0 (Windows NT 10.0)' }), fakeRoot);
  assert.deepEqual([...classes], ['platform-windows']);
});

test('mobile bridge strictly blocks desktop-only window APIs while syncing native surface theme', async () => {
  const calls = [];
  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)', hasTauriInternals: true });
  const tauri = {
    core: {
      invoke: async (cmd, args) => {
        calls.push({ cmd, args });
        if (cmd === 'set_window_surface') return 'flat';
        return null;
      },
    },
    window: {
      getCurrentWindow: () => {
        calls.push({ cmd: 'getCurrentWindow' });
        return {
          setAlwaysOnTop: async () => { calls.push({ cmd: 'setAlwaysOnTop' }); },
          setIgnoreCursorEvents: async () => { calls.push({ cmd: 'setIgnoreCursorEvents' }); },
          startDragging: async () => { calls.push({ cmd: 'startDragging' }); },
          startResizeDragging: async () => { calls.push({ cmd: 'startResizeDragging' }); },
        };
      },
    },
    autostart: {
      isEnabled: async () => { calls.push({ cmd: 'autostart.isEnabled' }); return true; },
      enable: async () => { calls.push({ cmd: 'autostart.enable' }); },
    },
  };

  const bridge = createPlatformBridge({ platform, tauri, win: null });
  assert.equal(bridge.windowApi, null);
  assert.equal(bridge.appWindow, null);
  await bridge.setAlwaysOnTop(true);
  await bridge.setIgnoreCursorEvents(true);
  await bridge.setDesktopMode(true);
  await bridge.setWindowScreenPosition(10, 20);
  bridge.startDragging();
  bridge.startResizeDragging('East');
  assert.equal(await bridge.isAutostartEnabled(), false);
  assert.equal(await bridge.toggleAutostart(), null);
  assert.equal(calls.length, 0);

  // Mobile DOES invoke set_window_surface so native status bar & backing color sync with theme/customBg.
  const surfaceResult = await bridge.setWindowSurface({
    liquidGlass: false,
    surface: 'flat',
    theme: 'dark',
    radius: 24,
    inset: 12,
    opacity: 1,
    customBg: '#112233',
  });
  assert.equal(surfaceResult, 'flat');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, 'set_window_surface');
  assert.equal(calls[0].args.liquidGlass, false);
  assert.equal(calls[0].args.theme, 'dark');
  assert.equal(calls[0].args.customBg, '#112233');
});

test('setupDeepLinks drains early pre-module buffer without duplicates and dispose cleans up listeners', async () => {
  const received = [];
  const winListeners = new Map();
  let tauriUnlistens = 0;

  const earlyListener = (e) => { fakeWin.__pendingDeepLinks.push(e.detail); };
  const fakeWin = {
    __pendingDeepLinks: ['floatingtodo://open?day=tomorrow'],
    __earlyDeepLinkListener: earlyListener,
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, new Set());
      winListeners.get(name).add(fn);
    },
    removeEventListener(name, fn) {
      winListeners.get(name)?.delete(fn);
    },
  };
  fakeWin.addEventListener('floatingtodo-deep-link', earlyListener);

  const platform = detectPlatform({ userAgent: 'Mozilla/5.0 (Linux; Android 15)', hasTauriInternals: true });
  const tauri = {
    core: { invoke: async (cmd) => cmd === 'take_pending_deep_links' ? ['floatingtodo://quick-capture'] : null },
    event: { listen: async () => () => { tauriUnlistens++; } },
  };
  const bridge = createPlatformBridge({ platform, tauri, win: fakeWin });
  bridge.setupDeepLinks((url) => received.push(url));

  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(received, ['floatingtodo://open?day=tomorrow', 'floatingtodo://quick-capture']);
  assert.equal(fakeWin.__pendingDeepLinks.length, 0);
  assert.equal(fakeWin.__earlyDeepLinkListener, undefined);

  // Dispatching a live custom event invokes the handler exactly once.
  for (const fn of winListeners.get('floatingtodo-deep-link') || []) {
    fn({ detail: 'floatingtodo://open?day=today' });
  }
  assert.deepEqual(received, [
    'floatingtodo://open?day=tomorrow',
    'floatingtodo://quick-capture',
    'floatingtodo://open?day=today',
  ]);

  bridge.dispose();
  assert.equal(tauriUnlistens, 1);
  assert.equal(winListeners.get('floatingtodo-deep-link')?.size ?? 0, 0);
});
