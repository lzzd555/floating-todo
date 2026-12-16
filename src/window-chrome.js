/* Window chrome, native surface/theme sync (macOS Liquid Glass/Vibrancy,
 * Windows/Linux theme, iOS/Android status bar & backing color), and Windows desktop mode. */
import { rgbToHex } from './shared.js';

export function createWindowChromeController({
  platform,
  bridge,
  windowUI,
  getState,
  save,
  render,
  doc = document,
}) {
  let appliedWindowMode = null;
  let pendingWindowMode = null;
  let windowModeTask = Promise.resolve();
  let lastNativeSurfaceKey = null;
  let nativeSurfaceSeq = 0;
  let nativeSurfaceInFlight = false;
  let pendingNativeSurfaceRetry = false;

  function resolvedSurfaceStyle() {
    if (platform.isMobile) return 'flat';
    const value = getState().settings.surfaceStyle;
    return value === 'flat' || value === 'glass' ? value : platform.defaultSurfaceStyle;
  }

  function wantsNativeVibrancy(surface) {
    if (platform.isMobile) return false;
    const mode = windowUI.mode;
    return surface === 'glass' && (mode === 'panel' || mode === 'mini');
  }

  function syncNativeSurface(surface) {
    const root = doc.documentElement;
    if (!platform.isNative || !bridge.invoke) {
      nativeSurfaceSeq += 1;
      nativeSurfaceInFlight = false;
      pendingNativeSurfaceRetry = false;
      lastNativeSurfaceKey = null;
      root.dataset.nativeGlass = 'off';
      return;
    }
    // Wait for desktop window bounds to settle during mode transitions before sizing native glass.
    if (!platform.isMobile && windowUI.transitioning) return;

    const settings = getState().settings;
    const mode = platform.isMobile ? 'panel' : windowUI.mode;
    const vibrancy = wantsNativeVibrancy(surface);
    const radius = mode === 'mini' ? 18 : 24;
    const inset = 12;
    const theme = settings.appearance || 'system';
    const opacity = platform.isMobile ? 1 : Number(settings.opacity ?? 0.78);
    const customBg = settings.customBg ? rgbToHex(settings.customBg, null) : null;
    const key = `${vibrancy}|${surface}|${theme}|${mode}|${radius}|${inset}|${opacity.toFixed(2)}|${customBg ?? ''}`;
    if (lastNativeSurfaceKey === key) return;
    lastNativeSurfaceKey = key;
    pendingNativeSurfaceRetry = false;

    const seq = ++nativeSurfaceSeq;
    nativeSurfaceInFlight = true;

    let surfacePromise;
    try {
      surfacePromise = Promise.resolve(
        bridge.setWindowSurface({ vibrancy, surface, theme, radius, inset, opacity, customBg }),
      );
    } catch {
      surfacePromise = Promise.resolve('off');
    }

    surfacePromise
      .catch(() => 'off')
      .then((applied) => {
        if (seq !== nativeSurfaceSeq) return;
        nativeSurfaceInFlight = false;
        root.dataset.nativeGlass = applied;
        if (platform.isMac && vibrancy && applied === 'off') {
          lastNativeSurfaceKey = null;
          if (pendingNativeSurfaceRetry) {
            pendingNativeSurfaceRetry = false;
            const currentSurface = resolvedSurfaceStyle();
            if (wantsNativeVibrancy(currentSurface)) {
              syncNativeSurface(currentSurface);
            }
          }
        } else {
          pendingNativeSurfaceRetry = false;
        }
      });
  }

  function retryNativeSurfaceOnResize() {
    if (!platform.isMac || !platform.isNative || !bridge.invoke) return;
    if (windowUI.transitioning) return;
    const surface = resolvedSurfaceStyle();
    if (!wantsNativeVibrancy(surface)) return;
    if (nativeSurfaceInFlight) {
      pendingNativeSurfaceRetry = true;
      return;
    }
    const activeGlass = doc.documentElement.dataset.nativeGlass;
    if (activeGlass !== 'vibrancy' && activeGlass !== 'liquid') {
      lastNativeSurfaceKey = null;
      syncNativeSurface(surface);
    }
  }

  function applyWindowMode() {
    if (platform.isMobile || !bridge.appWindow) return;
    const settings = getState().settings;
    const requestedMode =
      platform.isWindows && settings.showOnDesktop
        ? 'desktop'
        : settings.alwaysOnTop
          ? 'topmost'
          : 'normal';
    if (appliedWindowMode === requestedMode || pendingWindowMode === requestedMode) return;

    pendingWindowMode = requestedMode;
    windowModeTask = windowModeTask
      .then(async () => {
        if (pendingWindowMode !== requestedMode) return;

        if (requestedMode === 'desktop') {
          await bridge.setAlwaysOnTop(false);
          await bridge.setDesktopMode(true);
        } else {
          if (platform.isWindows) await bridge.setDesktopMode(false);
          await bridge.setAlwaysOnTop(requestedMode === 'topmost');
        }

        appliedWindowMode = requestedMode;
        if (pendingWindowMode === requestedMode) pendingWindowMode = null;
      })
      .catch((error) => {
        console.error('Failed to update window mode', error);
        if (pendingWindowMode === requestedMode) pendingWindowMode = null;
        appliedWindowMode = null;
        const current = getState();
        if (requestedMode === 'desktop' && current.settings.showOnDesktop) {
          current.settings.showOnDesktop = false;
          save();
          render();
        }
      });
  }

  function applyWindowChrome() {
    const root = doc.documentElement;
    const settings = getState().settings;
    const surface = resolvedSurfaceStyle();
    root.dataset.theme = settings.appearance;
    root.dataset.surface = surface;
    root.dataset.shadow = settings.shadowEnabled !== false ? 'on' : 'off';
    root.style.setProperty('--opacity', platform.isMobile ? '1' : settings.opacity);
    if (settings.customBg) {
      root.style.setProperty('--panel-top', settings.customBg);
      root.style.setProperty('--panel-bottom', settings.customBg);
    } else {
      root.style.removeProperty('--panel-top');
      root.style.removeProperty('--panel-bottom');
    }
    syncNativeSurface(surface);
    if (!platform.isMobile) {
      bridge.setIgnoreCursorEvents(!!settings.clickThrough);
      applyWindowMode();
    }
  }

  return {
    resolvedSurfaceStyle,
    applyWindowChrome,
    retryNativeSurfaceOnResize,
  };
}
