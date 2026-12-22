/* 悬浮待办 · 跨平台前端编排入口 (Tauri v2 + Native ES Modules) */
import { parseClassification, resolveClassification, editText } from './classification.js';
import { createClassificationUI } from './classification-ui.js';
import { reorderVisibleItems } from './todo-order.js';
import { createWindowController } from './window-controller.js';
import { isCompact } from './window-layout.js';
import { SyncStore } from './sync-store.js';
import { dateInZone, shiftDate, setTaskOrder, currentEntities, writeRevision } from './sync-model.js';
import { openSyncSettings, confirmImport } from './sync-ui.js';
import { openLanSettings } from './lan-ui.js';
import { createUpdateChecker } from './update-ui.js';
import { DAY_KEYS, DAY_TITLE, DEFAULT_TIME_ZONE } from './shared.js';
import { detectPlatform, applyPlatformClasses, createPlatformBridge } from './platform.js';
import { nowHHMM, parseTime, parseQuickInput } from './task-parser.js';
import {
  createDefaultState,
  dayItems,
  addTask,
  toggleTask,
  deleteTask,
  updateTask,
  moveTask,
  clearCompletedTasks,
  addRecurringTask,
  toggleRecurringTask,
  deleteRecurringTask,
  updateRecurringTaskTitle,
  pinTaskAsRecurring,
  unpinRecurringTask,
  captureTaskDeleteSnapshot,
  captureRecurringDeleteSnapshot,
  captureClearCompletedSnapshot,
  restoreDeleteSnapshot,
} from './task-actions.js';
import { closeTopModal, closeAllModals } from './modal.js';
import { createDragSortController } from './drag-sort.js';
import { createMobileViewportController } from './mobile-viewport.js';
import { createWindowChromeController } from './window-chrome.js';
import { buildFloatingHtml, buildPanelHtml, celebrate } from './app-view.js';
import {
  openRowMenu,
  openRecurringRowMenu,
  closeMenu,
  hasOpenMenu,
  openDetailEditor,
  openSettings as openSettingsDialog,
  syncOpenSettingsSwitches,
  syncOpenSettingsSurface,
} from './settings-ui.js';

const platform = detectPlatform();
const platformProfile = platform.profile;
applyPlatformClasses(platform);
const bridge = createPlatformBridge({ platform });

let syncStore = null;
let memoSaveTimer = null;

const timeZone = () => syncStore?.doc?.sync?.timeZone || DEFAULT_TIME_ZONE;
const todayStr = (d = new Date()) => dateInZone(timeZone(), d);
const yesterdayStr = () => shiftDate(todayStr(), -1);

/* ---------------- 状态初始化与持久化 ---------------- */

let state = createDefaultState({ today: todayStr() });
syncStore = new SyncStore({
  invoke: (name, args) => bridge.invoke(name, args),
  native: platform.isNative,
  mobile: platform.isMobile,
  onChange: (view) => { state = view; render(); },
  onStatus: () => window.dispatchEvent(new Event('todo-sync-status')),
});

try {
  state = await syncStore.init(state);
  if (platform.isWindows && state.settings.showOnDesktop) {
    state.settings.alwaysOnTop = false;
  }
} catch (error) {
  document.getElementById('app').textContent = `本地数据库无法打开，已停止写入以保留数据。请重启或恢复备份。${error}`;
  throw error;
}

function save() {
  clearTimeout(memoSaveTimer);
  memoSaveTimer = null;
  syncStore.commit(state);
}

function saveLocal() {
  syncStore.commitLocal(state);
}

/* 跨天只更新展示，历史完成状态和删除记录留在数据库中。 */
function rollOverIfNeeded() {
  if (state.lastActiveDate !== todayStr()) {
    save();
    state = syncStore.refresh(false);
  }
}

/* ---------------- 控制器与交互状态 ---------------- */

const app = document.getElementById('app');

const classificationUI = createClassificationUI({
  getState: () => state,
  save,
  render,
  openSettings,
});

const windowUI = createWindowController({
  api: bridge.windowApi,
  moveToScreen: (x, y) => bridge.setWindowScreenPosition(x, y),
  onChange: () => { updateCompact(false); render(); },
  onError: (error) => {
    console.error('Failed to change floating window', error);
    classificationUI.showNotice('窗口切换失败，请重试');
  },
  mobile: platform.isMobile,
});

const chromeUI = createWindowChromeController({
  platform,
  platformProfile,
  bridge,
  windowUI,
  getState: () => state,
  save: saveLocal,
  render,
  onSurfaceChange: () => syncOpenSettingsSurface(chromeUI.shouldShowShadowToggle()),
});

const updateChecker = createUpdateChecker({
  invoke: bridge.invoke ? (name) => bridge.invoke(name) : null,
  listen: bridge.listen ? (event, handler) => bridge.listen(event, handler) : null,
  openExternal: bridge.openExternal,
  notice: (text) => classificationUI.showNotice(text),
});

const mobileViewport = createMobileViewportController({
  app,
  enabled: platform.isMobile,
});

let compact = false;
let draft = '';
let composerEditId = null;
let composerEditDay = null;
let recurDraft = '';
let recurringComposerOpen = false;
let recurringCollapsed = false;
let recurEditId = null;
let focusMain = false;
let focusRecur = false;
let quickDraft = '';
let quickDay = state.selectedDay;
let quickError = '';
let quickMessage = '';
let listScrollTop = 0;

function clearEditIfMatches(id) {
  if (composerEditId === id) { composerEditId = null; composerEditDay = null; draft = ''; }
  if (recurEditId === id) { recurEditId = null; recurDraft = ''; }
}

/* ---------------- 拖拽排序控制器 ---------------- */

function dragItems(row) {
  return row.dataset.kind === 'recurring' ? state.recurringItems : dayItems(state, row.dataset.day);
}

const dragSort = createDragSortController({
  app,
  getItems: dragItems,
  isFiltered: (item) => classificationUI.filtered(item),
  onDragActivate: () => closeMenu(),
  onCommit: (row, orderedIds) => {
    const ordered = reorderVisibleItems(dragItems(row), orderedIds);
    setTaskOrder(syncStore.doc, ordered.map((item) => item.id), row.dataset.row);
    if (row.dataset.kind === 'recurring') state.recurringItems = ordered;
    else state.itemsByDay[row.dataset.day] = ordered;
    save();
    state = syncStore.refresh(false);
  },
  onAfterRender: (id, scrollTop) => {
    render();
    const row = [...app.querySelectorAll('[data-row]')].find((el) => el.dataset.row === id);
    if (row) {
      if (scrollTop !== null) row.parentElement.scrollTop = scrollTop;
      row.querySelector('.drag-handle')?.focus({ preventScroll: true });
    }
  },
});

/* ---------------- 视图渲染 ---------------- */

function restoreFocus(restoreInput) {
  if (restoreInput && !focusMain && !focusRecur) {
    const field = document.getElementById(restoreInput.id);
    if (field) {
      field.focus({ preventScroll: true });
      if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
    }
  }
  if (focusMain) {
    const mi = document.getElementById('main-input');
    if (mi) { mi.focus({ preventScroll: true }); mi.setSelectionRange(mi.value.length, mi.value.length); }
    focusMain = false;
  }
  if (focusRecur) {
    const ri = document.getElementById('recur-input');
    if (ri) ri.focus({ preventScroll: true });
    focusRecur = false;
  }
}

function render() {
  if (classificationUI.isComposing()) return;
  dragSort.cancel();
  const oldInput = document.activeElement;
  const restoreInput = oldInput?.matches?.('#main-input, #quick-input, #recur-input, #memo-input')
    ? { id: oldInput.id, start: oldInput.selectionStart, end: oldInput.selectionEnd }
    : null;
  rollOverIfNeeded();
  chromeUI.applyWindowChrome();
  document.documentElement.dataset.windowMode = windowUI.mode;
  document.documentElement.dataset.floating = String(windowUI.floating);
  document.documentElement.dataset.expandX = windowUI.direction.horizontal;
  document.documentElement.dataset.expandY = windowUI.direction.vertical;

  const currentList = app.querySelector('.list');
  if (!windowUI.transitioning && currentList) listScrollTop = currentList.scrollTop;

  if (windowUI.floating) {
    app.innerHTML = buildFloatingHtml({ state, mode: windowUI.mode, quickDraft, quickDay, quickError, quickMessage });
    app.querySelector('.mini-bar')?.addEventListener('mousedown', onDragStart);
    classificationUI.afterRender();
    if (windowUI.mode === 'quick' && restoreInput?.id === 'quick-input') {
      const field = document.getElementById('quick-input');
      if (field) {
        field.focus();
        if (restoreInput.start != null) field.setSelectionRange(restoreInput.start, restoreInput.end);
      }
    }
    return;
  }

  app.innerHTML = buildPanelHtml({
    state,
    today: todayStr(),
    compact,
    isMobile: platform.isMobile,
    platformProfile,
    classificationUI,
    draft,
    composerEditId,
    recurDraft,
    recurringComposerOpen,
    recurringCollapsed,
  });
  const renderedList = app.querySelector('.list');
  if (renderedList) renderedList.scrollTop = listScrollTop;
  classificationUI.afterRender();
  restoreFocus(restoreInput);
  if (!platform.isMobile) {
    app.querySelector('.header')?.addEventListener('mousedown', onDragStart);
  }
  mobileViewport.sync();
}

/* ---------------- 悬浮模式与提交逻辑 ---------------- */

function onDragStart(e) {
  if (platform.isMobile || e.button !== 0 || e.target.closest('button, input, select, textarea')) return;
  bridge.startDragging();
}

async function collapseWindow() {
  if (!platformProfile.capabilities.miniBar) return;
  const listEl = app.querySelector('.list');
  if (listEl) listScrollTop = listEl.scrollTop;
  closeMenu();
  classificationUI.closeAutocomplete();
  classificationUI.clearNotice();
  if (await windowUI.setMode('mini')) app.querySelector('.mini-count')?.focus({ preventScroll: true });
}

async function expandWindow() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('panel')) app.querySelector('[data-act="collapse"]')?.focus({ preventScroll: true });
}

async function openQuickCapture() {
  if (platform.isMobile) return;
  if (!quickDraft.trim()) quickDay = state.selectedDay;
  quickError = '';
  quickMessage = '';
  if (await windowUI.setMode('quick')) document.getElementById('quick-input')?.focus();
}

async function closeQuickCapture() {
  if (platform.isMobile) return;
  classificationUI.closeAutocomplete();
  if (await windowUI.setMode('mini')) app.querySelector('.mini-add')?.focus({ preventScroll: true });
}

async function toggleRecentTasks() {
  if (platform.isMobile) return;
  const next = windowUI.mode === 'stack' ? 'tasks' : windowUI.mode === 'tasks' ? 'mini' : 'stack';
  if (await windowUI.setMode(next)) app.querySelector('.mini-peek')?.focus({ preventScroll: true });
}

async function commitQuick() {
  if (!quickDraft.trim() || classificationUI.isComposing()) return;
  const parsed = parseClassification(quickDraft.trim());
  const { day, time, title } = parseQuickInput(parsed.title, quickDay);
  if (!title) { quickError = '请填写任务标题'; render(); return; }
  rollOverIfNeeded();
  addTask(state, { title, day, time, classification: resolveClassification(state, parsed.tokens) });
  save();
  quickDraft = '';
  quickError = '';
  quickMessage = `已添加到${DAY_TITLE[day]}`;
  await closeQuickCapture();
}

function commitMain() {
  const t = draft.trim();
  if (!t) return;
  const parsed = parseClassification(t);
  let savedTask;
  rollOverIfNeeded();
  if (composerEditId) {
    if (!parsed.title) { classificationUI.showNotice('请填写任务标题'); return; }
    const existing = state.itemsByDay[composerEditDay]?.find((it) => it.id === composerEditId);
    if (!existing) { cancelEdit(); return; }
    const parsedTime = parseTime(parsed.title);
    const nextTitle = parsedTime
      ? parsed.title.replace(parsedTime.match, ' ').replace(/\s+/g, ' ').trim()
      : parsed.title;
    if (!nextTitle) { classificationUI.showNotice('请填写任务标题'); return; }
    savedTask = updateTask(state, composerEditId, composerEditDay, {
      title: nextTitle,
      ...(parsedTime ? { time: parsedTime.time } : {}),
      classification: resolveClassification(state, parsed.tokens),
    });
    composerEditId = null;
    composerEditDay = null;
    save();
  } else {
    const { day, time, title } = parseQuickInput(parsed.title, state.selectedDay);
    if (!title) { classificationUI.showNotice('请填写任务标题'); return; }
    savedTask = addTask(state, { title, day, time, classification: resolveClassification(state, parsed.tokens) });
    if (day !== state.selectedDay) state.selectedDay = day;
    save();
  }
  draft = '';
  focusMain = true;
  render();
  if (savedTask && !classificationUI.filtered(savedTask)) {
    classificationUI.showNotice('任务已保存，当前筛选未包含它', true);
  }
}

function startEdit(id, day) {
  const it = state.itemsByDay[day]?.find((i) => i.id === id);
  if (!it) return;
  state.selectedDay = day;
  composerEditId = id;
  composerEditDay = day;
  draft = editText(state, it);
  focusMain = true;
  render();
}

function cancelEdit() {
  composerEditId = null;
  composerEditDay = null;
  draft = '';
  focusMain = true;
  render();
}

function commitRecur() {
  const t = recurDraft.trim();
  if (!t) return;
  const classified = parseClassification(t);
  if (!classified.title) { classificationUI.showNotice('请填写任务标题'); return; }
  let savedTask;
  rollOverIfNeeded();
  if (recurEditId) {
    const existing = state.recurringItems.find((it) => it.id === recurEditId);
    if (existing) {
      const parsedTime = parseTime(classified.title);
      const nextTitle = parsedTime
        ? classified.title.replace(parsedTime.match, ' ').replace(/\s+/g, ' ').trim()
        : classified.title;
      if (!nextTitle) { classificationUI.showNotice('请填写任务标题'); return; }
      savedTask = updateRecurringTaskTitle(
        state,
        recurEditId,
        nextTitle,
        resolveClassification(state, classified.tokens),
        parsedTime ? parsedTime.time : undefined,
      );
      if (savedTask) save();
    }
    recurEditId = null;
  } else {
    const parsed = parseTime(classified.title);
    const time = parsed ? parsed.time : null;
    const title = parsed ? classified.title.replace(parsed.match, ' ').replace(/\s+/g, ' ').trim() : classified.title;
    if (!title) { classificationUI.showNotice('请填写任务标题'); return; }
    savedTask = addRecurringTask(state, { title, time, classification: resolveClassification(state, classified.tokens) });
    if (savedTask) save();
  }
  recurDraft = '';
  focusRecur = true;
  render();
  if (savedTask && !classificationUI.filtered(savedTask)) {
    classificationUI.showNotice('任务已保存，当前筛选未包含它', true);
  }
}

function startRecurEdit(id) {
  const it = state.recurringItems.find((i) => i.id === id);
  if (!it) return;
  recurringCollapsed = false;
  recurringComposerOpen = true;
  recurEditId = id;
  recurDraft = editText(state, it);
  focusRecur = true;
  render();
}

function openSettings() {
  openSettingsDialog({
    getState: () => state,
    platform,
    platformProfile,
    bridge,
    syncStore,
    classificationUI,
    updateChecker,
    resolvedSurfaceStyle: chromeUI.resolvedSurfaceStyle,
    shouldShowShadowToggle: chromeUI.shouldShowShadowToggle,
    save,
    saveLocal,
    applyWindowChrome: chromeUI.applyWindowChrome,
    render,
    openLanSettings,
    openSyncSettings,
    confirmImport,
    onImportComplete: () => {
      classificationUI.filters.project = '';
      classificationUI.filters.tags = [];
      draft = '';
      recurDraft = '';
      composerEditId = null;
      composerEditDay = null;
      recurEditId = null;
      chromeUI.applyWindowChrome();
      render();
    },
  });
}

/* ---------------- 提醒通知 ---------------- */

let checkingReminders = false;

async function checkReminders() {
  if (checkingReminders) return;
  checkingReminders = true;
  try {
    rollOverIfNeeded();
    if (state.settings.remindersEnabled === false) return;
    const now = nowHHMM(timeZone());
    const dueIds = [];
    for (const [kind, list] of [['today', state.itemsByDay.today], ['recurring', state.recurringItems]]) {
      for (const it of list) {
        if (it.time && !it.completed && !it.notified && it.time <= now) dueIds.push({ kind, id: it.id });
      }
    }
    if (!dueIds.length) return;
    // Verify permission BEFORE marking tasks notified so denied/pending permissions never silence reminders forever.
    if (!(await bridge.ensureNotifyPermission())) return;

    const toSend = [];
    for (const entry of dueIds) {
      const list = entry.kind === 'recurring' ? state.recurringItems : state.itemsByDay.today;
      const it = list.find((task) => task.id === entry.id);
      if (it && it.time && !it.completed && !it.notified) {
        it.notified = true;
        toSend.push(it);
      }
    }
    if (toSend.length) {
      save();
      toSend.forEach((it) => {
        bridge.sendNotification({ title: '悬浮待办 · 到点提醒', body: `${it.time}　${it.title}` });
      });
    }
  } finally {
    checkingReminders = false;
  }
}

/* ---------------- DOM 事件委托 ---------------- */

function mutateAndRender(fn) {
  rollOverIfNeeded();
  const result = fn();
  if (result) save();
  render();
  return result;
}

function captureOrderPositions(snapshot) {
  if (!snapshot?.entries?.length) return new Map();
  const entities = currentEntities(syncStore.doc);
  const positions = new Map();
  for (const { item } of snapshot.entries) {
    const orderRev = entities.get(`order:${item.id}`);
    if (orderRev && !orderRev.deleted && Number.isFinite(orderRev.payload?.position)) {
      positions.set(item.id, orderRev.payload.position);
    }
  }
  return positions;
}

function showUndoDeleteToast(message, snapshot, savedPositions) {
  if (!snapshot?.entries?.length) return;
  classificationUI.showNotice(message, {
    actionLabel: '撤销',
    duration: 5000,
    variant: 'undo',
    onAction: () => {
      rollOverIfNeeded();
      const restored = restoreDeleteSnapshot(state, snapshot);
      if (!restored.length) return;
      save();
      let restoredOrder = false;
      for (const item of restored) {
        if (savedPositions.has(item.id)) {
          writeRevision(syncStore.doc, 'order', item.id, { position: savedPositions.get(item.id) });
          restoredOrder = true;
        }
      }
      if (restoredOrder) {
        syncStore.persist();
        syncStore.schedule();
      }
      state = syncStore.refresh(false);
      render();
    },
  });
}

function deleteTaskWithUndo(id, day) {
  rollOverIfNeeded();
  const snapshot = captureTaskDeleteSnapshot(state, id, day);
  const savedPositions = captureOrderPositions(snapshot);
  const ok = deleteTask(state, id, day);
  if (ok) {
    clearEditIfMatches(id);
    save();
  }
  render();
  if (ok && snapshot) {
    const title = snapshot.entries[0]?.item?.title || '待办';
    showUndoDeleteToast(`已删除「${title}」`, snapshot, savedPositions);
  }
  return ok;
}

function deleteRecurringWithUndo(id) {
  rollOverIfNeeded();
  const snapshot = captureRecurringDeleteSnapshot(state, id);
  const savedPositions = captureOrderPositions(snapshot);
  const ok = deleteRecurringTask(state, id);
  if (ok) {
    clearEditIfMatches(id);
    save();
  }
  render();
  if (ok && snapshot) {
    const title = snapshot.entries[0]?.item?.title || '每天待办';
    showUndoDeleteToast(`已删除每天任务「${title}」`, snapshot, savedPositions);
  }
  return ok;
}

function clearCompletedWithUndo(day) {
  rollOverIfNeeded();
  const predicate = (item) => classificationUI.filtered(item);
  const snapshot = captureClearCompletedSnapshot(state, day, predicate);
  const savedPositions = captureOrderPositions(snapshot);
  const removed = clearCompletedTasks(state, day, predicate);
  if (removed) {
    if (composerEditId && composerEditDay === day && !state.itemsByDay[day].some((t) => t.id === composerEditId)) {
      clearEditIfMatches(composerEditId);
    }
    save();
  }
  render();
  if (removed && snapshot) {
    showUndoDeleteToast(`已清除 ${removed} 项已完成任务`, snapshot, savedPositions);
  }
  return removed;
}

app.addEventListener('click', (e) => {
  if (e.target.closest('[data-class-ui]')) return;
  const link = e.target.closest('a[data-link]');
  if (link) { e.preventDefault(); bridge.openExternal(link.dataset.link); return; }

  const el = e.target.closest('[data-act]');
  if (!el) return;
  const { act, id, day } = el.dataset;

  switch (act) {
    case 'day':
      state.selectedDay = day;
      listScrollTop = 0;
      app.querySelector('.list')?.scrollTo(0, 0);
      saveLocal();
      render();
      break;
    case 'toggle': {
      const res = mutateAndRender(() => toggleTask(state, id, day));
      if (res?.wasOpen) celebrate(el);
      break;
    }
    case 'rtoggle': {
      const res = mutateAndRender(() => toggleRecurringTask(state, id, todayStr(), yesterdayStr()));
      if (res?.wasOpen) celebrate(el);
      break;
    }
    case 'del':
      deleteTaskWithUndo(id, day);
      break;
    case 'rdel':
      deleteRecurringWithUndo(id);
      break;
    case 'unpin':
      mutateAndRender(() => {
        const item = unpinRecurringTask(state, id, todayStr());
        if (!item) return null;
        clearEditIfMatches(id);
        setTaskOrder(syncStore.doc, state.itemsByDay.today.map((t) => t.id), item.id);
        return item;
      });
      break;
    case 'clear':
      clearCompletedWithUndo(day);
      break;
    case 'edit': startEdit(id, day); break;
    case 'redit': startRecurEdit(id); break;
    case 'submit': commitMain(); break;
    case 'canceledit': cancelEdit(); break;
    case 'rcollapse':
      recurringCollapsed = !recurringCollapsed;
      if (recurringCollapsed) recurringComposerOpen = false;
      render();
      break;
    case 'raddtoggle':
      recurringCollapsed = false;
      recurringComposerOpen = !recurringComposerOpen;
      focusRecur = recurringComposerOpen;
      render();
      break;
    case 'raddsubmit': commitRecur(); break;
    case 'expand': expandWindow(); break;
    case 'peek': toggleRecentTasks(); break;
    case 'mini-complete': {
      const task = state.itemsByDay[day]?.find((item) => item.id === id);
      if (task && !task.completed) mutateAndRender(() => toggleTask(state, id, day));
      else render();
      (app.querySelector('.mini-complete') || app.querySelector('.mini-peek'))?.focus({ preventScroll: true });
      break;
    }
    case 'collapse': collapseWindow(); break;
    case 'quick-toggle': windowUI.mode === 'quick' ? closeQuickCapture() : openQuickCapture(); break;
    case 'quick-close': closeQuickCapture(); break;
    case 'quick-submit': commitQuick(); break;
    case 'settings': openSettings(); break;
    case 'memotoggle': state.memo.expanded = !state.memo.expanded; saveLocal(); render(); break;
    case 'rmenu': {
      const task = state.recurringItems.find((i) => i.id === id);
      openRecurringRowMenu({
        anchorEl: el,
        task,
        onAction: (m) => {
          if (m === 'redit') startRecurEdit(id);
          else if (m === 'categories') classificationUI.openTaskCategories(task);
          else if (m === 'unpin') {
            mutateAndRender(() => {
              const item = unpinRecurringTask(state, id, todayStr());
              if (!item) return null;
              clearEditIfMatches(id);
              setTaskOrder(syncStore.doc, state.itemsByDay.today.map((t) => t.id), item.id);
              return item;
            });
          } else if (m === 'rdel') {
            deleteRecurringWithUndo(id);
          }
        },
      });
      break;
    }
    case 'menu': {
      const task = state.itemsByDay[day]?.find((i) => i.id === id);
      openRowMenu({
        id,
        day,
        anchorEl: el,
        task,
        onAction: (m) => {
          if (m === 'edit') startEdit(id, day);
          else if (m === 'detail') {
            openDetailEditor({
              day,
              task,
              classificationUI,
              onSave: ({ title, detail, time, metadata }) =>
                mutateAndRender(() => updateTask(state, id, day, { title, detail, time, classification: metadata })),
            });
          } else if (m === 'categories') classificationUI.openTaskCategories(task);
          else if (m === 'pin') {
            mutateAndRender(() => {
              const item = pinTaskAsRecurring(state, id, day);
              if (!item) return null;
              clearEditIfMatches(id);
              setTaskOrder(syncStore.doc, state.recurringItems.map((t) => t.id), item.id);
              return item;
            });
          } else if (m === 'del') {
            deleteTaskWithUndo(id, day);
          } else if (m.startsWith('move:')) {
            const dest = m.slice(5);
            mutateAndRender(() => {
              const item = moveTask(state, id, day, dest, todayStr());
              if (!item) return null;
              clearEditIfMatches(id);
              setTaskOrder(syncStore.doc, state.itemsByDay[dest].map((t) => t.id), item.id);
              return item;
            });
          }
        },
      });
      break;
    }
  }
});

app.addEventListener('input', (e) => {
  if (e.target.id === 'quick-input') {
    quickDraft = e.target.value;
    quickError = '';
    const submitBtn = app.querySelector('[data-act="quick-submit"]');
    if (submitBtn) submitBtn.disabled = !quickDraft.trim();
    const errEl = app.querySelector('.quick-error');
    if (errEl) errEl.hidden = true;
  } else if (e.target.id === 'main-input') {
    draft = e.target.value;
    app.querySelector('[data-act="submit"]')?.classList.toggle('off', !draft.trim());
  } else if (e.target.id === 'recur-input') {
    recurDraft = e.target.value;
  } else if (e.target.id === 'memo-input') {
    state.memo.text = e.target.value;
    clearTimeout(memoSaveTimer);
    memoSaveTimer = setTimeout(save, 400);
  }
});

app.addEventListener('change', (e) => { if (e.target.id === 'quick-day') quickDay = e.target.value; });
app.addEventListener('scroll', (e) => {
  if (!windowUI.transitioning && e.target.matches?.('.list')) listScrollTop = e.target.scrollTop;
}, true);
app.addEventListener('keydown', (e) => {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    if (e.target.id === 'quick-input') { e.preventDefault(); commitQuick(); return; }
    if (e.target.id === 'main-input') { e.preventDefault(); commitMain(); return; }
    if (e.target.id === 'recur-input') { e.preventDefault(); commitRecur(); return; }
  }
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.row .body')) {
    e.preventDefault();
    const { act, id, day } = e.target.dataset;
    if (act === 'edit') startEdit(id, day);
    else if (act === 'redit') startRecurEdit(id);
    return;
  }
  if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.matches?.('.day-seg[role="tab"]')) {
    e.preventDefault();
    const idx = DAY_KEYS.indexOf(e.target.dataset.day);
    if (idx >= 0) {
      const nextDay = DAY_KEYS[(idx + (e.key === 'ArrowRight' ? 1 : -1) + DAY_KEYS.length) % DAY_KEYS.length];
      state.selectedDay = nextDay;
      listScrollTop = 0;
      saveLocal();
      render();
      app.querySelector(`.day-seg[data-day="${nextDay}"]`)?.focus({ preventScroll: true });
    }
    return;
  }
  if (e.key === 'Escape' && e.target.id === 'main-input') {
    if (composerEditId) cancelEdit();
    else if (platformProfile.capabilities.miniBar) collapseWindow();
    else e.target.blur();
  }
  if (e.key === 'Escape' && windowUI.mode === 'quick') { e.preventDefault(); closeQuickCapture(); }
});
app.addEventListener('focusout', (e) => { if (e.target.id === 'memo-input' && memoSaveTimer) save(); });
document.addEventListener('keydown', async (e) => {
  if (e.key === 'Escape' && ['stack', 'tasks'].includes(windowUI.mode)) {
    e.preventDefault();
    if (await windowUI.setMode('mini')) app.querySelector('.mini-peek')?.focus({ preventScroll: true });
  }
});

/* ---------------- 桌面窗口缩放、悬浮收起 ---------------- */

if (!platform.isMobile) {
  document.querySelectorAll('.resize').forEach((h) => {
    h.addEventListener('mousedown', (e) => {
      if (e.button !== 0 || windowUI.floating || windowUI.transitioning) return;
      e.preventDefault();
      bridge.startResizeDragging(h.dataset.dir);
    });
  });
  document.addEventListener('pointerdown', (event) => {
    if (windowUI.mode === 'quick' && !event.target.closest('.quick-capture, .mini-bar, .category-suggestions')) {
      closeQuickCapture();
    }
  });
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (windowUI.mode === 'quick' && !windowUI.transitioning && !document.hasFocus() && document.activeElement?.tagName !== 'SELECT') {
        closeQuickCapture();
      }
    }, 80);
  });
}

function updateCompact(redraw = true) {
  windowUI.observeSize();
  const nextCompact = !platform.isMobile && !windowUI.floating && isCompact({ width: window.innerWidth, height: window.innerHeight });
  const changed = nextCompact !== compact;
  compact = nextCompact;
  document.documentElement.classList.toggle('compact', nextCompact);
  if (changed && redraw) render();
  if (redraw) chromeUI.retryNativeSurfaceOnResize();
}
window.addEventListener('resize', () => updateCompact());

/* ---------------- 全局快捷键、Deep Link 与 Android 返回键 ---------------- */

async function triggerQuickCapture() {
  closeMenu();
  closeAllModals({ restoreFocus: false });
  if (windowUI.floating) { await openQuickCapture(); return; }
  if (compact) await expandWindow();
  focusMain = true;
  render();
  setTimeout(() => {
    const mi = document.getElementById('main-input');
    if (mi) { mi.focus({ preventScroll: true }); mi.select(); }
  }, 60);
}

function handleDeepLink(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'floatingtodo:') return false;
    const action = (url.hostname || url.pathname.replace(/^\/+/, '')).toLowerCase();
    if (action === 'quick-capture') { triggerQuickCapture(); return true; }
    if (action === 'open') {
      const day = url.searchParams.get('day');
      if (DAY_KEYS.includes(day)) { state.selectedDay = day; save(); }
      closeMenu();
      closeAllModals({ restoreFocus: false });
      render();
      return true;
    }
  } catch { /* ignore malformed URLs */ }
  return false;
}

window.__floatingTodoHandleBack = () => {
  if (classificationUI.hasAutocomplete()) { classificationUI.closeAutocomplete(); return true; }
  if (hasOpenMenu()) { closeMenu({ restoreFocus: true }); return true; }
  if (closeTopModal()) return true;
  if (dragSort.isDragging()) { dragSort.cancel(); return true; }
  if (composerEditId) { cancelEdit(); return true; }
  if (recurEditId) { recurEditId = null; recurDraft = ''; render(); return true; }
  if (recurringComposerOpen) { recurringComposerOpen = false; recurDraft = ''; render(); return true; }
  return false;
};

bridge.setupDeepLinks(handleDeepLink);

if (!platform.isMobile) {
  bridge.listen?.('quick-capture', () => { triggerQuickCapture(); });
  bridge.listen?.('toggle-passthrough', () => {
    state.settings.clickThrough = !state.settings.clickThrough;
    saveLocal();
    syncOpenSettingsSwitches(state.settings);
    chromeUI.applyWindowChrome();
  });
  bridge.listen?.('toggle-desktop-mode', () => {
    if (!platform.isWindows) return;
    state.settings.showOnDesktop = !state.settings.showOnDesktop;
    if (state.settings.showOnDesktop) state.settings.alwaysOnTop = false;
    saveLocal();
    syncOpenSettingsSwitches(state.settings);
    render();
  });
}

/* ---------------- 启动与生命周期清理 ---------------- */

updateCompact(false);
render();

const refreshTimer = setInterval(() => render(), 5 * 60 * 1000);
const reminderTimer = setInterval(checkReminders, 30 * 1000);
checkReminders();

syncStore.notice = (text) => classificationUI.showNotice(text);
syncStore.canSync = () =>
  !classificationUI.isComposing() &&
  !memoSaveTimer &&
  !composerEditId &&
  !recurEditId &&
  !document.querySelector('.overlay:not(.sync-overlay)');
syncStore.start();
if (platformProfile.capabilities.nativeUpdates) updateChecker.start();

window.addEventListener('pagehide', () => { if (memoSaveTimer) save(); });
document.addEventListener('visibilitychange', () => { if (document.hidden && memoSaveTimer) save(); });

let lastStorageError = '';
window.addEventListener('todo-sync-status', () => {
  if (syncStore.storageError && syncStore.storageError !== lastStorageError) {
    classificationUI.showNotice(syncStore.error);
  }
  lastStorageError = syncStore.storageError || '';
});

window.addEventListener('beforeunload', () => {
  clearInterval(refreshTimer);
  clearInterval(reminderTimer);
  clearTimeout(memoSaveTimer);
  updateChecker.stop();
  syncStore.stop();
  chromeUI.dispose();
  dragSort.dispose();
  mobileViewport.dispose();
  classificationUI.destroy();
  bridge.dispose();
});
