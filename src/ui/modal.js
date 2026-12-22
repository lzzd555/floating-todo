/* Unified accessible modal/overlay manager with Sticky Header, Scrollable Body,
 * Sticky Footer, Escape handling, Tab focus trapping, focus restoration, and Android Back support. */
import { esc } from '../shared.js';

export function renderSwitch({ attr, label, on, id = '' }) {
  const idAttr = id ? ` id="${esc(id)}"` : '';
  return `<button type="button" class="switch ${on ? 'on' : ''}"${idAttr} ${attr} role="switch" aria-checked="${Boolean(on)}" aria-label="${esc(label)}"></button>`;
}

export function setSwitchState(el, on) {
  if (!el) return;
  el.classList.toggle('on', Boolean(on));
  el.setAttribute('aria-checked', String(Boolean(on)));
}

export function isSwitchOn(el) {
  return Boolean(el && (el.getAttribute('aria-checked') === 'true' || el.classList.contains('on')));
}

const stack = [];
let keyListenerAttached = false;

function onGlobalKeydown(e) {
  if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || !stack.length) return;
  e.preventDefault();
  e.stopImmediatePropagation();
  closeTopModal();
}

function syncKeyListener() {
  if (stack.length > 0 && !keyListenerAttached) {
    document.addEventListener('keydown', onGlobalKeydown, true);
    keyListenerAttached = true;
  } else if (stack.length === 0 && keyListenerAttached) {
    document.removeEventListener('keydown', onGlobalKeydown, true);
    keyListenerAttached = false;
  }
}

export function hasOpenModal() {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (!stack[i].overlay.isConnected) {
      const [removed] = stack.splice(i, 1);
      removed.cleanupOnly();
    }
  }
  syncKeyListener();
  return stack.length > 0;
}

export function closeTopModal() {
  if (!hasOpenModal()) return false;
  stack.at(-1).close();
  return true;
}

export function closeAllModals({ excludeSelector = null, restoreFocus = false } = {}) {
  for (let i = stack.length - 1; i >= 0; i--) {
    if (excludeSelector && stack[i].overlay.matches(excludeSelector)) continue;
    stack[i].close({ restoreFocus });
  }
  document.querySelectorAll('.overlay').forEach((el) => {
    if (excludeSelector && el.matches(excludeSelector)) return;
    el.remove();
  });
}

export function openModal({
  title,
  bodyHtml = '',
  overlayClass = 'overlay',
  panelClass = 'settings',
  headerClass = 'sheet-header',
  back = null,
  backLabel = '返回设置',
  closeAttr = 'data-modal-close',
  backAttr = 'data-modal-back',
  closeBtnClass = 'icon-btn sm',
  bodyWrapperAttr = '',
  footerHtml = '',
  stickyFooter = false,
  exclusive = true,
  autoFocus = true,
  onClose = null,
}) {
  if (exclusive) closeAllModals({ restoreFocus: false });

  const previousFocus = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = overlayClass;
  const backButton = back
    ? `<button type="button" class="${closeBtnClass}" ${backAttr} aria-label="${esc(backLabel)}">‹</button>`
    : '';
  const bodyAttr = bodyWrapperAttr ? ` ${bodyWrapperAttr}` : '';
  const bodyContent = `<div class="modal-body"${bodyAttr}>${bodyHtml}</div>`;
  const footerClass = stickyFooter ? 'modal-footer sticky-footer' : 'modal-footer';
  const footerContent = footerHtml ? `<div class="${footerClass}">${footerHtml}</div>` : '';

  overlay.innerHTML = `<section class="${panelClass}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
    <div class="${headerClass} modal-header">${backButton}<h2>${esc(title)}</h2><button type="button" class="${closeBtnClass}" ${closeAttr} aria-label="关闭">×</button></div>
    ${bodyContent}
    ${footerContent}
  </section>`;

  let closed = false;
  const closeSelector = `[${closeAttr}]`;
  const backSelector = `[${backAttr}]`;

  function cleanupOnly() {
    if (closed) return;
    closed = true;
    try { onClose?.(); } catch { /* ignore */ }
  }

  function close({ restoreFocus = true } = {}) {
    if (closed) return;
    closed = true;
    const idx = stack.indexOf(entry);
    if (idx >= 0) stack.splice(idx, 1);
    overlay.remove();
    syncKeyListener();
    try { onClose?.(); } catch { /* ignore */ }
    if (restoreFocus && previousFocus instanceof HTMLElement && previousFocus.isConnected) {
      previousFocus.focus({ preventScroll: true });
    }
  }

  const entry = { overlay, close, cleanupOnly };

  overlay.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (e.target === overlay || target?.closest(closeSelector)) {
      close();
      return;
    }
    if (back && target?.closest(backSelector)) {
      close({ restoreFocus: false });
      back();
    }
  });

  overlay.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab') return;
    const focusables = /** @type {HTMLElement[]} */ ([
      ...overlay.querySelectorAll('button, input, select, textarea, [tabindex]:not([tabindex="-1"])'),
    ]).filter((el) => !/** @type {HTMLButtonElement} */ (el).disabled && el.offsetParent !== null);
    if (!focusables.length) return;
    if (e.shiftKey && document.activeElement === focusables[0]) {
      e.preventDefault();
      focusables.at(-1)?.focus();
    } else if (!e.shiftKey && document.activeElement === focusables.at(-1)) {
      e.preventDefault();
      focusables[0]?.focus();
    }
  });

  document.body.appendChild(overlay);
  stack.push(entry);
  syncKeyListener();

  if (autoFocus) {
    /** @type {HTMLElement | null} */ (overlay.querySelector('button, input, select, textarea'))?.focus({ preventScroll: true });
  }

  return { overlay, close };
}
