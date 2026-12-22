/* Settings panel, detail editor dialog, and task row context menu. */
import { DAY_KEYS, DAY_TITLE, ICONS, esc, hexToRgb, rgbToHex } from './shared.js';
import { openModal } from './modal.js';
import { normalizeOpacity } from './task-actions.js';
import { createPlatformProfile } from './platform-profile.js';

let activeMenuCleanup = null;
let activeMenuRestoreEl = null;
let openSettingsModal = null;

function switchHtml({ key, label, on, id = '' }) {
  const idAttr = id ? ` id="${esc(id)}"` : '';
  return `<button type="button" class="switch ${on ? 'on' : ''}"${idAttr} data-s="${esc(key)}" role="switch" aria-checked="${Boolean(on)}" aria-label="${esc(label)}"></button>`;
}

function setSwitchState(el, on) {
  if (!el) return;
  el.classList.toggle('on', Boolean(on));
  el.setAttribute('aria-checked', String(Boolean(on)));
}

/* ---------------- 行浮层菜单 ---------------- */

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

  const menuItems = () => [...menu.querySelectorAll('[role="menuitem"]')].filter((el) => !el.disabled);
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
    const current = items.indexOf(document.activeElement);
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
    const b = e.target.closest('[data-m]');
    if (!b) return;
    const action = b.dataset.m;
    closeMenu({ restoreFocus: false });
    onAction(action);
  });
}

export function openRowMenu({ id, day, anchorEl, task, onAction }) {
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

/* ---------------- 描述编辑弹窗 ---------------- */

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
    ${classificationUI.metadataFields(task)}
    <div class="category-error" data-de-error role="alert"></div>
    <div class="set-row">
      <button type="button" class="link-btn" data-de="cancel">取消</button>
      <button type="button" class="link-btn primary" data-de="save">保存详情</button>
    </div>`;

  const { overlay, close } = openModal({
    title: `${DAY_TITLE[day]}待办详情`,
    bodyHtml,
    closeAttr: 'data-de="cancel"',
    autoFocus: false,
  });

  const timeInput = overlay.querySelector('#de-time');
  const clearTimeBtn = overlay.querySelector('[data-de="clear-time"]');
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
    if (e.target.closest('[data-de="clear-time"]')) {
      if (timeInput) timeInput.value = '';
      syncClearTimeBtn();
      return;
    }
    const b = e.target.closest('[data-de="save"]');
    if (!b) return;
    const title = overlay.querySelector('#de-title').value;
    if (!title.trim()) {
      overlay.querySelector('[data-de-error]').textContent = '请填写任务标题';
      overlay.querySelector('#de-title')?.focus();
      return;
    }
    const detail = overlay.querySelector('#de-detail').value;
    const time = timeInput?.value?.trim() || null;
    const metadata = classificationUI.readMetadata(overlay);
    close();
    onSave({ title, detail, time, metadata });
  });
  overlay.querySelector('#de-title')?.focus();
}

/* ---------------- 设置面板 ---------------- */

export function syncOpenSettingsSwitches(settings) {
  if (!openSettingsModal) return;
  const { overlay, close } = openSettingsModal;
  if (!overlay.isConnected) {
    openSettingsModal = null;
    return;
  }
  if (settings.clickThrough) {
    close({ restoreFocus: false });
    return;
  }
  setSwitchState(overlay.querySelector('[data-s="clickThrough"]'), settings.clickThrough);
  setSwitchState(overlay.querySelector('[data-s="alwaysOnTop"]'), settings.alwaysOnTop);
  setSwitchState(overlay.querySelector('[data-s="showOnDesktop"]'), settings.showOnDesktop);
}

export function syncOpenSettingsSurface(showShadowToggle) {
  if (!openSettingsModal) return;
  const { overlay } = openSettingsModal;
  if (!overlay.isConnected) {
    openSettingsModal = null;
    return;
  }
  const shadowRow = overlay.querySelector('[data-shadow-row]');
  if (shadowRow) shadowRow.hidden = !showShadowToggle;
}

export function openSettings({
  getState,
  platform,
  platformProfile = platform?.profile || createPlatformProfile(platform),
  bridge,
  syncStore,
  classificationUI,
  updateChecker,
  resolvedSurfaceStyle,
  shouldShowShadowToggle,
  save,
  saveLocal = save,
  applyWindowChrome,
  render,
  openLanSettings,
  openSyncSettings,
  confirmImport,
  onImportComplete,
}) {
  const reopen = () => openSettings({
    getState, platform, platformProfile, bridge, syncStore, classificationUI, updateChecker,
    resolvedSurfaceStyle, shouldShowShadowToggle, save, saveLocal, applyWindowChrome, render,
    openLanSettings, openSyncSettings, confirmImport, onImportComplete,
  });

  const caps = platformProfile.capabilities;
  const interaction = platformProfile.interaction;
  const s = getState().settings;
  const showShadowToggle = typeof shouldShowShadowToggle === 'function'
    ? shouldShowShadowToggle()
    : (caps.windowControls && resolvedSurfaceStyle() === 'flat');
  const opacity = normalizeOpacity(s.opacity);
  const bgHex = s.customBg ? rgbToHex(s.customBg) : '#dceaff';
  const shadowOn = s.shadowEnabled !== false;
  const remindersOn = s.remindersEnabled !== false;
  const showSyncGroup = caps.lanSync || caps.webdavSync || caps.backupNative;
  const showDesktopAlwaysOnTop = caps.windowControls && caps.clickThrough;

  const tipsLines = [];
  if (caps.desktopShortcuts && interaction.quickCaptureShortcut) {
    tipsLines.push(`💡 全局快捷键 <b>${esc(interaction.quickCaptureShortcut)}</b> 可在任意应用中唤起并聚焦输入框，快速记一笔。`);
  }
  tipsLines.push('⏰ 输入「明天 15:00 开会」会自动识别日期与提醒时间。');
  tipsLines.push('输入 <b>#标签</b> 或 <b>+项目</b> 可分类，方向键选择、Tab / Enter 补全。');
  if (caps.clickThrough && interaction.trayLabel) {
    tipsLines.push(`🖱️ 开启鼠标穿透后浮窗不再挡点击，可从<b>${esc(interaction.trayLabel)}「切换鼠标穿透」</b>关回来。`);
  }

  const bodyHtml = `
    <section class="settings-group" aria-labelledby="settings-window-title">
      <h3 id="settings-window-title">${caps.windowControls ? '窗口与行为' : '通用'}</h3>
      ${showDesktopAlwaysOnTop ? `<div class="set-row"><span>始终置顶</span>${switchHtml({ key: 'alwaysOnTop', label: '始终置顶', on: s.alwaysOnTop })}</div>` : ''}
      ${caps.desktopPin ? `<div class="set-row"><span>固定在桌面（Win+D 后仍显示）</span>${switchHtml({ key: 'showOnDesktop', label: '固定在桌面', on: s.showOnDesktop })}</div>` : ''}
      ${caps.clickThrough ? `<div class="set-row"><span>鼠标穿透（点击落到下层）</span>${switchHtml({ key: 'clickThrough', label: '鼠标穿透', on: s.clickThrough })}</div>` : ''}
      ${caps.autostart ? `<div class="set-row"><span>开机自启动</span>${switchHtml({ key: 'autostart', label: '开机自启动', on: false, id: 'autostart-sw' })}</div>` : ''}
      <div class="set-row"><span>开启备忘录</span>${switchHtml({ key: 'memoEnabled', label: '开启备忘录', on: s.memoEnabled })}</div>
    </section>
    <section class="settings-group" aria-labelledby="settings-appearance-title">
      <h3 id="settings-appearance-title">外观</h3>
      <div>
        <div class="settings-field-label">主题</div>
        <div class="seg-control">
          <button type="button" class="${s.appearance === 'system' ? 'on' : ''}" data-ap="system">跟随系统</button>
          <button type="button" class="${s.appearance === 'light' ? 'on' : ''}" data-ap="light">浅色</button>
          <button type="button" class="${s.appearance === 'dark' ? 'on' : ''}" data-ap="dark">深色</button>
        </div>
      </div>
      <div class="set-row"><span>背景色</span>
        <div class="set-row-actions">
          <input type="color" id="bg-color" aria-label="自定义背景色" value="${bgHex}"/>
          <button type="button" class="link-btn ${s.customBg ? '' : 'muted'}" data-s="resetBg">恢复默认</button>
        </div>
      </div>
      ${caps.windowControls ? `<div>
        <div class="set-row"><span>透明度</span><span class="set-muted" data-opacity-label>${Math.round(opacity * 100)}%</span></div>
        <input type="range" id="op-range" aria-label="透明度" min="0.2" max="0.95" step="0.01" value="${opacity}"/>
      </div>
      <div class="set-row" data-shadow-row ${showShadowToggle ? '' : 'hidden'}><span>窗口阴影</span>${switchHtml({ key: 'shadowEnabled', label: '窗口阴影', on: shadowOn })}</div>` : ''}
    </section>
    <section class="settings-group" aria-labelledby="settings-categories-title">
      <h3 id="settings-categories-title">分类</h3>
      <button type="button" class="data-btn" data-s="categories"><span>项目与标签</span><span aria-hidden="true">›</span></button>
    </section>
    ${showSyncGroup ? `<section class="settings-group" aria-labelledby="settings-sync-title">
      <h3 id="settings-sync-title">同步与备份</h3>
      ${caps.lanSync ? '<button type="button" class="data-btn" data-s="lan"><span>局域网与跨网同步</span><span aria-hidden="true">›</span></button>' : ''}
      ${caps.webdavSync ? '<button type="button" class="data-btn" data-s="sync"><span>WebDAV 同步与冲突</span><span aria-hidden="true">›</span></button>' : ''}
      ${caps.backupNative ? `<div class="set-row">
        <button type="button" class="data-btn" data-s="export">${ICONS.download}<span>导出备份</span></button>
        <button type="button" class="data-btn" data-s="import">${ICONS.upload}<span>导入备份</span></button>
      </div>` : ''}
    </section>` : ''}
    ${caps.nativeUpdates ? '<section class="settings-group" data-update-panel></section>' : ''}
    <section class="settings-group" aria-labelledby="settings-notifications-title">
      <h3 id="settings-notifications-title">通知</h3>
      <div class="set-row"><span>本机到点提醒</span>${switchHtml({ key: 'remindersEnabled', label: '本机到点提醒', on: remindersOn })}</div>
    </section>
    <div class="settings-tips">${tipsLines.join('<br>')}</div>`;

  let localSaveTimer = null;
  let localSaveDirty = false;
  function flushLocalSave() {
    clearTimeout(localSaveTimer);
    localSaveTimer = null;
    if (!localSaveDirty) return;
    localSaveDirty = false;
    saveLocal();
  }
  function scheduleLocalSave() {
    localSaveDirty = true;
    clearTimeout(localSaveTimer);
    localSaveTimer = setTimeout(flushLocalSave, 200);
  }

  const modalHandle = openModal({
    title: '小组件设置',
    bodyHtml,
    closeAttr: 'data-s="close"',
    onClose: () => {
      flushLocalSave();
      if (openSettingsModal === modalHandle) openSettingsModal = null;
    },
  });
  openSettingsModal = modalHandle;
  const { overlay, close } = modalHandle;

  async function handleExport() {
    try {
      const json = JSON.stringify(syncStore.backup(getState()), null, 2);
      const result = await bridge.exportData(json);
      if (result === null || result === false) return;
      if (typeof result === 'string' && result) {
        classificationUI.showNotice(platform.isMobile ? '备份已导出，请保存或分享文件' : '备份已导出');
      } else if (result === true) {
        classificationUI.showNotice('备份已导出');
      }
    } catch (error) {
      classificationUI.showNotice('导出失败：' + String(error?.message || error));
    }
  }

  async function handleImport() {
    try {
      const content = await bridge.importData();
      if (!content) return;
      const parsed = JSON.parse(content);
      const revisions = await syncStore.prepareImport(parsed);
      const counts = syncStore.previewImport(revisions);
      close({ restoreFocus: false });
      confirmImport(counts, async () => {
        await syncStore.import(revisions);
        onImportComplete();
      });
    } catch (error) {
      classificationUI.showNotice('导入失败：' + String(error?.message || error));
    }
  }

  overlay.addEventListener('click', (e) => {
    const sw = e.target.closest('[data-s]');
    if (sw) {
      const key = sw.dataset.s;
      const state = getState();
      if (key === 'close') return; // Handled by modal close handler.

      if (key === 'alwaysOnTop') {
        state.settings.alwaysOnTop = !state.settings.alwaysOnTop;
        if (state.settings.alwaysOnTop) state.settings.showOnDesktop = false;
        setSwitchState(sw, state.settings.alwaysOnTop);
        setSwitchState(overlay.querySelector('[data-s="showOnDesktop"]'), state.settings.showOnDesktop);
      } else if (key === 'showOnDesktop') {
        state.settings.showOnDesktop = !state.settings.showOnDesktop;
        if (state.settings.showOnDesktop) state.settings.alwaysOnTop = false;
        setSwitchState(sw, state.settings.showOnDesktop);
        setSwitchState(overlay.querySelector('[data-s="alwaysOnTop"]'), state.settings.alwaysOnTop);
      } else if (key === 'shadowEnabled') {
        state.settings.shadowEnabled = state.settings.shadowEnabled === false;
        setSwitchState(sw, state.settings.shadowEnabled);
      } else if (key === 'memoEnabled') {
        state.settings.memoEnabled = !state.settings.memoEnabled;
        if (state.settings.memoEnabled) state.memo.expanded = true;
        setSwitchState(sw, state.settings.memoEnabled);
      } else if (key === 'resetBg') {
        state.settings.customBg = null;
        const colorInput = overlay.querySelector('#bg-color');
        if (colorInput) colorInput.value = '#dceaff';
        sw.classList.add('muted');
        clearTimeout(localSaveTimer);
        localSaveTimer = null;
        localSaveDirty = false;
        saveLocal();
        applyWindowChrome();
        return;
      } else if (key === 'clickThrough') {
        state.settings.clickThrough = !state.settings.clickThrough;
        setSwitchState(sw, state.settings.clickThrough);
        saveLocal();
        if (state.settings.clickThrough) close({ restoreFocus: false });
        applyWindowChrome();
        return;
      } else if (key === 'autostart') {
        bridge.toggleAutostart().then((next) => {
          if (next !== null && overlay.isConnected) setSwitchState(sw, next);
        });
        return;
      } else if (key === 'lan') {
        close({ restoreFocus: false });
        openLanSettings(syncStore, reopen);
        return;
      } else if (key === 'sync') {
        close({ restoreFocus: false });
        openSyncSettings(syncStore, reopen);
        return;
      } else if (key === 'remindersEnabled') {
        state.settings.remindersEnabled = state.settings.remindersEnabled === false;
        setSwitchState(sw, state.settings.remindersEnabled);
      } else if (key === 'export') {
        handleExport();
        return;
      } else if (key === 'categories') {
        close({ restoreFocus: false });
        classificationUI.openManager('projects', reopen);
        return;
      } else if (key === 'import') {
        handleImport();
        return;
      }
      saveLocal();
      applyWindowChrome();
      render();
      return;
    }

    const ap = e.target.closest('button[data-ap]');
    if (ap && overlay.contains(ap)) {
      const state = getState();
      state.settings.appearance = ap.dataset.ap;
      overlay.querySelectorAll('button[data-ap]').forEach((b) => b.classList.toggle('on', b === ap));
      saveLocal();
      applyWindowChrome();
    }
  });

  const opRange = overlay.querySelector('#op-range');
  opRange?.addEventListener('input', (e) => {
    const state = getState();
    state.settings.opacity = normalizeOpacity(e.target.value);
    const labelEl = overlay.querySelector('[data-opacity-label]');
    if (labelEl) labelEl.textContent = `${Math.round(state.settings.opacity * 100)}%`;
    applyWindowChrome();
    scheduleLocalSave();
  });
  opRange?.addEventListener('change', flushLocalSave);

  const bgColor = overlay.querySelector('#bg-color');
  bgColor?.addEventListener('input', (e) => {
    const state = getState();
    const rgb = hexToRgb(e.target.value);
    if (!rgb) return;
    state.settings.customBg = rgb;
    overlay.querySelector('[data-s="resetBg"]')?.classList.remove('muted');
    applyWindowChrome();
    scheduleLocalSave();
  });
  bgColor?.addEventListener('change', flushLocalSave);

  const updatePanel = overlay.querySelector('[data-update-panel]');
  if (updatePanel) updateChecker.mount(updatePanel);

  if (caps.autostart) {
    bridge.isAutostartEnabled().then((enabled) => {
      if (overlay.isConnected) setSwitchState(overlay.querySelector('#autostart-sw'), enabled);
    });
  }
}
