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

  function resolvedSurfaceStyle() {
    if (platform.isMobile) return 'flat';
    const value = getState().settings.surfaceStyle;
    return value === 'flat' || value === 'glass' ? value : platform.defaultSurfaceStyle;
  }

  function syncNativeSurface(surface) {
    const root = doc.documentElement;
    if (!platform.isNative || !bridge.invoke) {
      root.dataset.nativeGlass = 'off';
      return;
    }
    // Wait for desktop window bounds to settle during mode transitions before sizing native glass.
    if (!platform.isMobile && windowUI.transitioning) return;

    const settings = getState().settings;
    const mode = platform.isMobile ? 'panel' : windowUI.mode;
    const supportsNativeGlass = !platform.isMobile && (mode === 'panel' || mode === 'mini');
    const vibrancy = surface === 'glass' && supportsNativeGlass;
    const radius = mode === 'mini' ? 18 : 24;
    const inset = 12;
    const theme = settings.appearance || 'system';
    const opacity = platform.isMobile ? 1 : Number(settings.opacity ?? 0.78);
    const customBg = settings.customBg ? rgbToHex(settings.customBg, null) : null;
    const key = `${vibrancy}|${surface}|${theme}|${mode}|${radius}|${inset}|${opacity.toFixed(2)}|${customBg ?? ''}`;
    if (lastNativeSurfaceKey === key) return;
    lastNativeSurfaceKey = key;

    bridge
      .setWindowSurface({ vibrancy, surface, theme, radius, inset, opacity, customBg })
      .then((applied) => {
        if (lastNativeSurfaceKey === key) {
          root.dataset.nativeGlass = applied;
          if (vibrancy && applied === 'off') {
            lastNativeSurfaceKey = null;
          }
        }
      });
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
  };
}
