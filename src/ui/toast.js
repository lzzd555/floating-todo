/* Standalone global Toast & Undo Snackbar manager (decoupled from classification UI). */
import { esc } from '../shared.js';

let activeTimer = null;

export function clearToast(doc = document) {
  clearTimeout(activeTimer);
  activeTimer = null;
  doc.querySelector('.classification-notice')?.remove();
}

export function hasActiveToast(doc = document) {
  return Boolean(doc.querySelector('.classification-notice'));
}

export function showToast(message, options = false, doc = document) {
  clearToast(doc);
  const opts = typeof options === 'boolean'
    ? { hidden: options }
    : (options && typeof options === 'object' ? options : {});
  const {
    hidden = false,
    actionLabel = hidden ? '清除筛选查看' : '',
    onAction = null,
    duration = hidden ? 6000 : 5000,
    variant = 'default',
  } = opts;

  const notice = doc.createElement('div');
  notice.className = 'classification-notice';
  if (variant && variant !== 'default') notice.dataset.variant = variant;
  notice.setAttribute('role', 'status');
  notice.setAttribute('aria-live', 'polite');

  const actionHtml = actionLabel
    ? `<button type="button" class="toast-action" ${hidden && !onAction ? 'data-class-ui="clear"' : 'data-toast-action'}>${esc(actionLabel)}</button>`
    : '';
  notice.innerHTML = `<span>${esc(message)}</span>${actionHtml}<button type="button" class="toast-close" aria-label="关闭提示">×</button>`;

  if (onAction) {
    let triggered = false;
    notice.querySelector('[data-toast-action]')?.addEventListener('click', () => {
      if (triggered) return;
      triggered = true;
      clearToast(doc);
      onAction();
    });
  }
  notice.querySelector('.toast-close')?.addEventListener('click', () => clearToast(doc));
  doc.body.appendChild(notice);

  activeTimer = setTimeout(() => {
    notice.remove();
    activeTimer = null;
  }, duration);

  return notice;
}
