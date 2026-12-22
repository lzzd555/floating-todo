/* Pure cross-platform profile & capability matrix.
 * Decouples platform-agnostic domain logic from platform-specific visual style,
 * interaction patterns, and runtime capabilities across macOS, Windows, iOS, Android, and Web. */

export const VISUAL_STYLES = {
  macos: 'macos-glass',
  windows: 'windows-fluent',
  ios: 'ios-hig',
  android: 'android-material',
  linux: 'web-clean',
  web: 'web-clean',
};

export function normalizePlatformId(input) {
  const raw = typeof input === 'string' ? input : input?.os;
  const normalized = String(raw || '').toLowerCase();
  if (normalized === 'macos' || normalized === 'windows' || normalized === 'ios' || normalized === 'android' || normalized === 'linux') {
    return normalized;
  }
  return 'web';
}

export function createPlatformProfile(platformInput = {}) {
  const isShorthand = typeof platformInput === 'string';
  const id = normalizePlatformId(platformInput);
  const isNative = isShorthand ? id !== 'web' : Boolean(platformInput?.isNative);
  const hasTauri = isShorthand ? id !== 'web' : Boolean(platformInput?.hasTauri ?? platformInput?.isNative);

  const family =
    id === 'ios' || id === 'android'
      ? 'mobile'
      : id === 'web'
        ? 'web'
        : 'desktop';

  const visualStyle = VISUAL_STYLES[id] || 'web-clean';

  if (family === 'web') {
    return {
      id,
      family,
      visualStyle,
      capabilities: {
        windowControls: false,
        liquidGlass: false,
        desktopPin: false,
        clickThrough: false,
        autostart: false,
        miniBar: false,
        nativeUpdates: false,
        backupNative: false,
        lanSync: false,
        webdavSync: false,
        desktopShortcuts: false,
      },
      interaction: {
        shortcutModifier: '',
        quickCaptureShortcut: '',
        rowActionMode: 'hover-overlay',
        modalPresentation: 'dialog',
        toastPlacement: 'bottom',
        trayLabel: '',
      },
    };
  }

  if (family === 'mobile') {
    const isAndroid = id === 'android';
    return {
      id,
      family,
      visualStyle,
      capabilities: {
        windowControls: false,
        liquidGlass: false,
        desktopPin: false,
        clickThrough: false,
        autostart: false,
        miniBar: false,
        nativeUpdates: false,
        backupNative: true,
        lanSync: true,
        webdavSync: true,
        desktopShortcuts: false,
      },
      interaction: {
        shortcutModifier: '',
        quickCaptureShortcut: '',
        rowActionMode: 'menu-only',
        modalPresentation: isAndroid ? 'material-dialog' : 'bottom-sheet',
        toastPlacement: isAndroid ? 'snackbar-bottom' : 'bottom',
        trayLabel: '',
      },
    };
  }

  // Desktop family: macos | windows | linux
  const isMac = id === 'macos';
  const isWindows = id === 'windows';
  return {
    id,
    family,
    visualStyle,
    capabilities: {
      windowControls: true,
      liquidGlass: isMac && isNative,
      desktopPin: isWindows && hasTauri,
      clickThrough: hasTauri,
      autostart: hasTauri,
      miniBar: true,
      nativeUpdates: hasTauri,
      backupNative: hasTauri,
      lanSync: hasTauri,
      webdavSync: hasTauri,
      desktopShortcuts: hasTauri,
    },
    interaction: {
      shortcutModifier: isMac ? '⌘' : 'Ctrl',
      quickCaptureShortcut: isMac ? '⌘⇧Space' : 'Ctrl+Shift+Space',
      rowActionMode: 'hover-overlay',
      modalPresentation: 'dialog',
      toastPlacement: 'bottom',
      trayLabel: isMac ? '菜单栏图标' : '系统托盘',
    },
  };
}
