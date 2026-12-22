/* Mobile viewport pinch-zoom lock and unified iOS/Android soft-keyboard inset controller.
 * Lifts only the active input container (#main-input, #memo-input, or #recur-input) above
 * the keyboard while keeping the rest of the mobile UI stationary. */

const KEYBOARD_THRESHOLD = 60;
const KEYBOARD_GAP = 10;

export function untransformedBottomInPanel(el, panelEl) {
  let y = el.offsetHeight;
  let cur = el;
  while (cur && cur !== panelEl) {
    y += cur.offsetTop;
    cur = cur.offsetParent;
  }
  let parent = el.parentElement;
  while (parent && parent !== panelEl) {
    y -= parent.scrollTop || 0;
    parent = parent.parentElement;
  }
  return y;
}

export function createMobileViewportController({
  app,
  enabled = false,
  win = window,
  doc = document,
}) {
  if (!enabled) {
    return { sync() {}, dispose() {} };
  }

  let lastTarget = null; // 'main' | 'memo' | 'recur' | null
  let focusOutTimer = null;

  const preventGesture = (e) => e.preventDefault();
  const preventPinchMove = (e) => {
    if (e.touches && e.touches.length > 1) e.preventDefault();
  };

  for (const evt of ['gesturestart', 'gesturechange', 'gestureend']) {
    doc.addEventListener(evt, preventGesture, { passive: false });
  }
  doc.addEventListener('touchmove', preventPinchMove, { passive: false });

  function sync() {
    const vv = win.visualViewport;
    const root = doc.documentElement;
    const panelEl = doc.getElementById('panel');
    const layoutH = win.innerHeight || root.clientHeight || 0;
    const vvH = Math.round(vv?.height || layoutH);
    const vvKeyboardInset = Math.max(0, Math.round(layoutH - vvH));
    const nativeKeyboardInset = Math.max(0, Math.round(Number(win.__nativeKeyboardInset) || 0));
    const keyboardInset = Math.max(vvKeyboardInset, nativeKeyboardInset);
    const keyboardOpen = keyboardInset > KEYBOARD_THRESHOLD;
    const visibleH = Math.max(0, Math.round(layoutH - (keyboardOpen ? keyboardInset : 0)));

    if (win.scrollY !== 0 || root.scrollTop !== 0 || doc.body.scrollTop !== 0) {
      win.scrollTo(0, 0);
    }
    const offsetTop = Math.max(0, Math.round(vv?.offsetTop || 0));
    root.style.setProperty('--mobile-vv-offset-top', `${offsetTop}px`);
    if (visibleH > 0) root.style.setProperty('--mobile-visual-height', `${visibleH}px`);
    root.style.setProperty('--mobile-keyboard-inset', `${keyboardOpen ? keyboardInset : 0}px`);

    const active = doc.activeElement;
    if (active?.id === 'main-input' || active?.closest?.('.main-composer')) {
      lastTarget = 'main';
    } else if (active?.id === 'memo-input' || active?.closest?.('.memo')) {
      lastTarget = 'memo';
    } else if (active?.id === 'recur-input' || active?.closest?.('.recurring .composer')) {
      lastTarget = 'recur';
    } else if (
      !keyboardOpen ||
      (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT'))
    ) {
      lastTarget = null;
    }

    let composerLift = 0;
    let memoLift = 0;
    let recurLift = 0;

    if (keyboardOpen && panelEl) {
      const computeLift = (selector) => {
        const el = app.querySelector(selector);
        if (!el) return 0;
        return Math.max(0, Math.round(untransformedBottomInPanel(el, panelEl) - (visibleH - KEYBOARD_GAP)));
      };
      const computeRecurLift = () => {
        const el = app.querySelector('.recurring .composer');
        if (!el) return 0;
        const recurring = el.closest?.('.recurring');
        const isFixed = win.getComputedStyle?.(el)?.position === 'fixed';
        let bottom;
        if (isFixed && recurring) {
          // When pinned with position:fixed, measure the resting bottom of .recurring
          // (adding composer height back if .recurring isn't overflow-clamped) so subsequent
          // sync() frames stay stable instead of oscillating.
          const recurringBottom = untransformedBottomInPanel(recurring, panelEl);
          const overflows = (recurring.scrollHeight || 0) > (recurring.clientHeight || 0) + 1;
          bottom = recurringBottom + (overflows ? 0 : el.offsetHeight);
        } else {
          bottom = untransformedBottomInPanel(el, panelEl);
        }
        return Math.max(0, Math.round(bottom - (visibleH - KEYBOARD_GAP)));
      };
      if (lastTarget === 'main') composerLift = computeLift('.main-composer');
      else if (lastTarget === 'memo') memoLift = computeLift('.memo');
      else if (lastTarget === 'recur') recurLift = computeRecurLift();
    }

    root.style.setProperty('--mobile-composer-lift', `${composerLift}px`);
    root.classList.toggle('mobile-composer-lifted', composerLift > 0);
    root.style.setProperty('--mobile-memo-lift', `${memoLift}px`);
    root.classList.toggle('mobile-memo-lifted', memoLift > 0);
    root.style.setProperty('--mobile-recur-lift', `${recurLift}px`);
    root.classList.toggle('mobile-recur-lifted', recurLift > 0);
  }

  const onFocusIn = () => {
    sync();
    win.requestAnimationFrame(sync);
  };
  const onFocusOut = () => {
    clearTimeout(focusOutTimer);
    focusOutTimer = setTimeout(sync, 60);
  };

  win.visualViewport?.addEventListener('resize', sync);
  win.visualViewport?.addEventListener('scroll', sync);
  win.addEventListener('scroll', sync, { passive: true });
  win.addEventListener('floatingtodo-keyboard-inset', sync);
  doc.addEventListener('focusin', onFocusIn);
  doc.addEventListener('focusout', onFocusOut);
  sync();

  return {
    sync,
    dispose() {
      clearTimeout(focusOutTimer);
      for (const evt of ['gesturestart', 'gesturechange', 'gestureend']) {
        doc.removeEventListener(evt, preventGesture);
      }
      doc.removeEventListener('touchmove', preventPinchMove);
      win.visualViewport?.removeEventListener('resize', sync);
      win.visualViewport?.removeEventListener('scroll', sync);
      win.removeEventListener('scroll', sync);
      win.removeEventListener('floatingtodo-keyboard-inset', sync);
      doc.removeEventListener('focusin', onFocusIn);
      doc.removeEventListener('focusout', onFocusOut);
    },
  };
}
