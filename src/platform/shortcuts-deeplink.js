/* Platform global shortcuts, deep link router (floatingtodo://), and Android hardware Back bridge. */
import { DAY_KEYS } from '../shared.js';

export function setupShortcutsAndDeepLinks({
  platform,
  bridge,
  windowUI,
  store,
  chromeUI,
  classificationUI,
  dragSort,
  closeMenu,
  hasOpenMenu,
  closeTopModal,
  closeAllModals,
  openQuickCapture,
  expandWindow,
  syncOpenSettingsSwitches,
  render,
  win = window,
  doc = document,
}) {
  async function triggerQuickCapture() {
    closeMenu();
    closeAllModals({ restoreFocus: false });
    if (windowUI.floating) {
      await openQuickCapture();
      return;
    }
    if (store.compact) await expandWindow();
    store.focusMain = true;
    render();
    setTimeout(() => {
      const mi = doc.getElementById('main-input');
      if (mi instanceof HTMLInputElement) {
        mi.focus({ preventScroll: true });
        mi.select();
      }
    }, 60);
  }

  function handleDeepLink(rawUrl) {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    try {
      const url = new URL(rawUrl);
      if (url.protocol !== 'floatingtodo:') return false;
      const action = (url.hostname || url.pathname.replace(/^\/+/, '')).toLowerCase();
      if (action === 'quick-capture') {
        triggerQuickCapture();
        return true;
      }
      if (action === 'open') {
        const day = url.searchParams.get('day');
        if (DAY_KEYS.includes(day)) {
          store.state.selectedDay = day;
          store.saveLocal();
        }
        closeMenu();
        closeAllModals({ restoreFocus: false });
        render();
        return true;
      }
    } catch {
      // Ignore malformed deep link URLs.
    }
    return false;
  }

  function handleBack() {
    if (classificationUI.hasAutocomplete()) {
      classificationUI.closeAutocomplete();
      return true;
    }
    if (hasOpenMenu()) {
      closeMenu({ restoreFocus: true });
      return true;
    }
    if (closeTopModal()) return true;
    if (dragSort.isDragging()) {
      dragSort.cancel();
      return true;
    }
    if (store.composerEditId) {
      store.cancelEdit();
      return true;
    }
    if (store.recurEditId) {
      store.recurEditId = null;
      store.recurDraft = '';
      render();
      return true;
    }
    if (store.recurringComposerOpen) {
      store.recurringComposerOpen = false;
      store.recurDraft = '';
      render();
      return true;
    }
    return false;
  }

  win.__floatingTodoHandleBack = handleBack;
  bridge.setupDeepLinks(handleDeepLink);

  if (!platform.isMobile) {
    bridge.listen?.('quick-capture', () => { triggerQuickCapture(); });
    bridge.listen?.('toggle-passthrough', () => {
      store.state.settings.clickThrough = !store.state.settings.clickThrough;
      store.saveLocal();
      syncOpenSettingsSwitches(store.state.settings);
      chromeUI.applyWindowChrome();
    });
    bridge.listen?.('toggle-desktop-mode', () => {
      if (!platform.isWindows) return;
      store.state.settings.showOnDesktop = !store.state.settings.showOnDesktop;
      if (store.state.settings.showOnDesktop) store.state.settings.alwaysOnTop = false;
      store.saveLocal();
      syncOpenSettingsSwitches(store.state.settings);
      render();
    });
  }

  return {
    triggerQuickCapture,
    handleDeepLink,
    handleBack,
  };
}
