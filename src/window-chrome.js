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
  let nativeSurfaceInFlight = false;
  let inFlightSurfaceKey = null;
  let pendingNativeSurface = null;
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

  function buildNativeSurfaceRequest(surface) {
    const settings = getState().settings;
    const mode = platform.isMobile ? 'panel' : windowUI.mode;
    const vibrancy = wantsNativeVibrancy(surface);
    const radius = mode === 'mini' ? 18 : 24;
    const inset = 12;
    const theme = settings.appearance || 'system';
    const opacity = platform.isMobile ? 1 : Number(settings.opacity ?? 0.78);
    const customBg = settings.customBg ? rgbToHex(settings.customBg, null) : null;
    const key = `${vibrancy}|${surface}|${theme}|${mode}|${radius}|${inset}|${opacity.toFixed(2)}|${customBg ?? ''}`;
    return {
      key,
      payload: { vibrancy, surface, theme, radius, inset, opacity, customBg },
    };
  }

  function dispatchNativeSurface(req) {
    const root = doc.documentElement;
    nativeSurfaceInFlight = true;
    inFlightSurfaceKey = req.key;
    pendingNativeSurfaceRetry = false;

    let surfacePromise;
    try {
      surfacePromise = Promise.resolve(bridge.setWindowSurface(req.payload));
    } catch {
      surfacePromise = Promise.resolve('off');
    }

    surfacePromise
      .catch(() => 'off')
      .then((applied) => {
        nativeSurfaceInFlight = false;
        inFlightSurfaceKey = null;

        if (pendingNativeSurface) {
          const next = pendingNativeSurface;
          pendingNativeSurface = null;
          if (!platform.isNative || !bridge.invoke) {
            lastNativeSurfaceKey = null;
            pendingNativeSurfaceRetry = false;
            root.dataset.nativeGlass = 'off';
            return;
          }
          if (!platform.isMobile && windowUI.transitioning) {
            lastNativeSurfaceKey = null;
            pendingNativeSurfaceRetry = false;
            return;
          }
          dispatchNativeSurface(next);
          return;
        }

        root.dataset.nativeGlass = applied;
        if (platform.isMac && req.payload.vibrancy && applied === 'off') {
          lastNativeSurfaceKey = null;
          if (pendingNativeSurfaceRetry) {
            pendingNativeSurfaceRetry = false;
            if (!windowUI.transitioning) {
              const currentSurface = resolvedSurfaceStyle();
              if (wantsNativeVibrancy(currentSurface)) {
                syncNativeSurface(currentSurface);
              }
            }
          }
        } else {
          lastNativeSurfaceKey = req.key;
          pendingNativeSurfaceRetry = false;
        }
      });
  }

  function syncNativeSurface(surface) {
    const root = doc.documentElement;
    if (!platform.isNative || !bridge.invoke) {
      pendingNativeSurface = null;
      pendingNativeSurfaceRetry = false;
      lastNativeSurfaceKey = null;
      root.dataset.nativeGlass = 'off';
      return;
    }
    // Wait for desktop window bounds to settle during mode transitions before sizing native glass.
    if (!platform.isMobile && windowUI.transitioning) return;

    const req = buildNativeSurfaceRequest(surface);
    if (nativeSurfaceInFlight) {
      if (pendingNativeSurface) {
        if (pendingNativeSurface.key === req.key) return;
      } else if (inFlightSurfaceKey === req.key) {
        return;
      }
      pendingNativeSurface = req;
      pendingNativeSurfaceRetry = false;
      return;
    }

    if (lastNativeSurfaceKey === req.key) return;
    dispatchNativeSurface(req);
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
