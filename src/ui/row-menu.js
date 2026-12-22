/* Accessible task row context menu (normal & recurring) and task detail editor dialog with sticky footer. */
import { DAY_KEYS, DAY_TITLE, ICONS, esc } from '../shared.js';
import { openModal } from './modal.js';

let activeMenuCleanup = null;
let activeMenuRestoreEl = null;

export function hasOpenMenu() {
  return Boolean(document.querySelector('.menu'));
}

export function closeMenu({ restoreFocus = false } = {}) {
  const restoreEl = restoreFocus ? activeMenuRestoreEl : null;
  activeMenuRestoreEl = null;
  if (activeMenuCleanup) {
    const fn = activeMenuCleanup;
    activeMenuCleanup = null;
    fn();
  }
  document.querySelector('.menu')?.remove();
  document.querySelector('.menu-mask')?.remove();
  if (restoreEl?.isConnected && typeof restoreEl.focus === 'function') {
    restoreEl.focus({ preventScroll: true });
  }
}

function mountAnchoredMenu({ anchorEl, itemsHtml, onAction }) {
  closeMenu();
  activeMenuRestoreEl = anchorEl || document.activeElement;

  const mask = document.createElement('div');
  mask.className = 'menu-mask';
  mask.addEventListener('click', () => closeMenu({ restoreFocus: true }));
  document.body.appendChild(mask);

  const menu = document.createElement('div');
  menu.className = 'menu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = itemsHtml;
  document.body.appendChild(menu);

  const r = anchorEl.getBoundingClientRect();
  const mw = menu.offsetWidth || 160;
  const mh = menu.offsetHeight || 200;
  const left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = r.top - mh - 6;
  top = Math.max(8, top);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;

  const menuItems = () => /** @type {HTMLButtonElement[]} */ ([...menu.querySelectorAll('[role="menuitem"]')]).filter((el) => !el.disabled);
  menuItems()[0]?.focus({ preventScroll: true });

  const onKeydown = (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      closeMenu({ restoreFocus: true });
      return;
    }
    const items = menuItems();
    if (!items.length) return;
    const current = items.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopImmediatePropagation();
      items[(current + 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopImmediatePropagation();
      items[(current - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (e.key === 'Home') {
      e.preventDefault();
      e.stopImmediatePropagation();
      items[0]?.focus({ preventScroll: true });
    } else if (e.key === 'End') {
      e.preventDefault();
      e.stopImmediatePropagation();
      items.at(-1)?.focus({ preventScroll: true });
    } else if (e.key === 'Tab') {
      e.preventDefault();
      closeMenu({ restoreFocus: true });
    }
  };
  document.addEventListener('keydown', onKeydown, true);
  activeMenuCleanup = () => document.removeEventListener('keydown', onKeydown, true);

  menu.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const b = /** @type {HTMLElement | null} */ (target?.closest('[data-m]'));
    if (!b) return;
    const action = b.dataset.m;
    closeMenu({ restoreFocus: false });
    onAction(action);
  });
}

export function openRowMenu({ day, anchorEl, task, onAction }) {
  if (!task) return;
  const others = DAY_KEYS.filter((d) => d !== day);
  const itemsHtml =
    `<button type="button" role="menuitem" data-m="edit">${ICONS.pencil}<span>编辑</span></button>` +
    `<button type="button" role="menuitem" data-m="detail">${ICONS.note}<span>${task.detail || task.time ? '编辑详情与提醒' : '添加描述与提醒'}</span></button>` +
    `<button type="button" role="menuitem" data-m="categories">#<span>项目与标签</span></button>` +
    `<button type="button" role="menuitem" data-m="pin">${ICONS.repeat}<span>设为每天</span></button>` +
    `<div class="sep"></div>` +
    others.map((d) => `<button type="button" role="menuitem" data-m="move:${d}">${ICONS.arrowRight}<span>移到${DAY_TITLE[d]}</span></button>`).join('') +
    `<div class="sep"></div>` +
    `<button type="button" role="menuitem" class="danger" data-m="del">${ICONS.trash}<span>删除</span></button>`;
  mountAnchoredMenu({ anchorEl, itemsHtml, onAction });
}

export function openRecurringRowMenu({ anchorEl, task, onAction }) {
  if (!task) return;
  const itemsHtml =
    `<button type="button" role="menuitem" data-m="redit">${ICONS.pencil}<span>编辑</span></button>` +
    `<button type="button" role="menuitem" data-m="categories">#<span>项目与标签</span></button>` +
    `<button type="button" role="menuitem" data-m="unpin">${ICONS.pinOff}<span>取消每天</span></button>` +
    `<div class="sep"></div>` +
    `<button type="button" role="menuitem" class="danger" data-m="rdel">${ICONS.trash}<span>删除</span></button>`;
  mountAnchoredMenu({ anchorEl, itemsHtml, onAction });
}

export function openDetailEditor({ day, task, classificationUI, onSave }) {
  if (!task) return;
  const hasTime = Boolean(task.time);
  const bodyHtml = `
    <div><div class="settings-field-label">标题</div>
    <div class="composer sm"><input id="de-title" aria-label="任务标题" value="${esc(task.title)}"/></div></div>
    <div><div class="settings-field-label">提醒时间</div>
    <div class="detail-time-row">
      <input type="time" id="de-time" aria-label="提醒时间" value="${esc(task.time || '')}"/>
      <button type="button" class="link-btn ${hasTime ? '' : 'muted'}" data-de="clear-time" ${hasTime ? '' : 'disabled'}>清除</button>
    </div></div>
    <div><div class="settings-field-label">描述</div>
    <div class="memo"><textarea id="de-detail" aria-label="任务描述" class="detail-textarea">${esc(task.detail)}</textarea></div></div>
    ${classificationUI.metadataFields(task)}`;

  const footerHtml = `
    <div class="category-error" data-de-error role="alert"></div>
    <div class="modal-footer-actions">
      <button type="button" class="link-btn" data-de="cancel">取消</button>
      <button type="button" class="link-btn primary" data-de="save">保存详情</button>
    </div>`;

  const { overlay, close } = openModal({
    title: `${DAY_TITLE[day]}待办详情`,
    bodyHtml,
    footerHtml,
    stickyFooter: true,
    closeAttr: 'data-de="cancel"',
    autoFocus: false,
  });

  const timeInput = /** @type {HTMLInputElement | null} */ (overlay.querySelector('#de-time'));
  const clearTimeBtn = /** @type {HTMLButtonElement | null} */ (overlay.querySelector('[data-de="clear-time"]'));
  const syncClearTimeBtn = () => {
    const empty = !timeInput?.value;
    if (clearTimeBtn) {
      clearTimeBtn.disabled = empty;
      clearTimeBtn.classList.toggle('muted', empty);
    }
  };
  timeInput?.addEventListener('input', syncClearTimeBtn);
  timeInput?.addEventListener('change', syncClearTimeBtn);

  overlay.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target?.closest('[data-de="clear-time"]')) {
      if (timeInput) timeInput.value = '';
      syncClearTimeBtn();
      return;
    }
    const b = target?.closest('[data-de="save"]');
    if (!b) return;
    const titleEl = /** @type {HTMLInputElement | null} */ (overlay.querySelector('#de-title'));
    const detailEl = /** @type {HTMLTextAreaElement | null} */ (overlay.querySelector('#de-detail'));
    const title = titleEl?.value || '';
    if (!title.trim()) {
      overlay.querySelector('[data-de-error]').textContent = '请填写任务标题';
      titleEl?.focus();
      return;
    }
    const detail = detailEl?.value || '';
    const time = timeInput?.value?.trim() || null;
    const metadata = classificationUI.readMetadata(overlay);
    close();
    onSave({ title, detail, time, metadata });
  });
  /** @type {HTMLInputElement | null} */ (overlay.querySelector('#de-title'))?.focus();
}
