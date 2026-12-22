/* Centralized application state store: UI drafts, edit modes, undo snapshots, and task/recurring actions. */
import { DAY_TITLE } from '../shared.js';
import { parseClassification, resolveClassification, editText } from '../domain/classification.js';
import { parseTime, parseQuickInput } from '../domain/task-parser.js';
import { currentEntities, setTaskOrder, writeRevision } from '../domain/sync-model.js';
import {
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
} from '../domain/task-actions.js';

export function createAppStore({
  initialState,
  syncStore,
  todayStr,
  yesterdayStr,
  onRender,
  showToast,
  isFiltered,
  onClearClassificationFilters,
}) {
  let state = initialState;
  let memoSaveTimer = null;
  const undoStack = [];

  const ui = {
    compact: false, draft: '', composerEditId: null, composerEditDay: null,
    recurDraft: '', recurringComposerOpen: false, recurringCollapsed: false, recurEditId: null,
    focusMain: false, focusRecur: false, quickDraft: '', quickDay: initialState.selectedDay,
    quickError: '', quickMessage: '', listScrollTop: 0,
    get state() { return state; },
    set state(v) { state = v; },
    get undoCount() { return undoStack.length; },
  };

  function save() {
    clearTimeout(memoSaveTimer);
    memoSaveTimer = null;
    syncStore.commit(state);
  }

  function saveLocal() {
    syncStore.commitLocal(state);
  }

  function scheduleMemoSave(text) {
    state.memo.text = text;
    clearTimeout(memoSaveTimer);
    memoSaveTimer = setTimeout(save, 400);
  }

  function flushMemoSave() {
    if (memoSaveTimer) save();
  }

  function hasPendingMemoSave() {
    return Boolean(memoSaveTimer);
  }

  function rollOverIfNeeded() {
    if (state.lastActiveDate !== todayStr()) {
      save();
      state = syncStore.refresh(false);
    }
  }

  function clearEditIfMatches(id) {
    if (ui.composerEditId === id) {
      ui.composerEditId = null;
      ui.composerEditDay = null;
      ui.draft = '';
    }
    if (ui.recurEditId === id) {
      ui.recurEditId = null;
      ui.recurDraft = '';
    }
  }

  function mutateAndRender(fn) {
    rollOverIfNeeded();
    const result = fn();
    if (result) save();
    onRender();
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

  function restoreUndoEntry(entry) {
    if (!entry?.snapshot?.entries?.length) return false;
    rollOverIfNeeded();
    const restored = restoreDeleteSnapshot(state, entry.snapshot);
    if (!restored.length) return false;
    save();
    let restoredOrder = false;
    for (const item of restored) {
      if (entry.savedPositions.has(item.id)) {
        writeRevision(syncStore.doc, 'order', item.id, { position: entry.savedPositions.get(item.id) });
        restoredOrder = true;
      }
    }
    if (restoredOrder) {
      syncStore.persist();
      syncStore.schedule();
    }
    state = syncStore.refresh(false);
    onRender();
    return true;
  }

  function showUndoDeleteToast(message, snapshot, savedPositions) {
    if (!snapshot?.entries?.length) return;
    const entry = { snapshot, savedPositions };
    undoStack.push(entry);
    if (undoStack.length > 20) undoStack.shift();
    showToast(message, {
      actionLabel: '撤销',
      duration: 5000,
      variant: 'undo',
      onAction: () => {
        const idx = undoStack.indexOf(entry);
        if (idx >= 0) undoStack.splice(idx, 1);
        restoreUndoEntry(entry);
      },
    });
  }

  function commitMain() {
    const t = ui.draft.trim();
    if (!t) return null;
    const parsed = parseClassification(t);
    let savedTask;
    rollOverIfNeeded();
    if (ui.composerEditId) {
      if (!parsed.title) { showToast('请填写任务标题'); return null; }
      const existing = state.itemsByDay[ui.composerEditDay]?.find((it) => it.id === ui.composerEditId);
      if (!existing) { cancelEdit(); return null; }
      const parsedTime = parseTime(parsed.title);
      const nextTitle = parsedTime
        ? parsed.title.replace(parsedTime.match, ' ').replace(/\s+/g, ' ').trim()
        : parsed.title;
      if (!nextTitle) { showToast('请填写任务标题'); return null; }
      savedTask = updateTask(state, ui.composerEditId, ui.composerEditDay, {
        title: nextTitle,
        ...(parsedTime ? { time: parsedTime.time } : {}),
        classification: resolveClassification(state, parsed.tokens),
      });
      ui.composerEditId = null;
      ui.composerEditDay = null;
      save();
    } else {
      const { day, time, title } = parseQuickInput(parsed.title, state.selectedDay);
      if (!title) { showToast('请填写任务标题'); return null; }
      savedTask = addTask(state, { title, day, time, classification: resolveClassification(state, parsed.tokens) });
      if (day !== state.selectedDay) state.selectedDay = day;
      save();
    }
    ui.draft = '';
    ui.focusMain = true;
    onRender();
    if (savedTask && !isFiltered(savedTask)) {
      showToast('任务已保存，当前筛选未包含它', true);
    }
    return savedTask;
  }

  function startEdit(id, day) {
    const it = state.itemsByDay[day]?.find((i) => i.id === id);
    if (!it) return;
    state.selectedDay = day;
    ui.composerEditId = id;
    ui.composerEditDay = day;
    ui.draft = editText(state, it);
    ui.focusMain = true;
    onRender();
  }

  function cancelEdit() {
    ui.composerEditId = null;
    ui.composerEditDay = null;
    ui.draft = '';
    ui.focusMain = true;
    onRender();
  }

  function commitRecur() {
    const t = ui.recurDraft.trim();
    if (!t) return null;
    const classified = parseClassification(t);
    if (!classified.title) { showToast('请填写任务标题'); return null; }
    let savedTask;
    rollOverIfNeeded();
    if (ui.recurEditId) {
      const existing = state.recurringItems.find((it) => it.id === ui.recurEditId);
      if (existing) {
        const parsedTime = parseTime(classified.title);
        const nextTitle = parsedTime
          ? classified.title.replace(parsedTime.match, ' ').replace(/\s+/g, ' ').trim()
          : classified.title;
        if (!nextTitle) { showToast('请填写任务标题'); return null; }
        savedTask = updateRecurringTaskTitle(
          state,
          ui.recurEditId,
          nextTitle,
          resolveClassification(state, classified.tokens),
          parsedTime ? parsedTime.time : undefined,
        );
        if (savedTask) save();
      }
      ui.recurEditId = null;
    } else {
      const parsed = parseTime(classified.title);
      const time = parsed ? parsed.time : null;
      const title = parsed ? classified.title.replace(parsed.match, ' ').replace(/\s+/g, ' ').trim() : classified.title;
      if (!title) { showToast('请填写任务标题'); return null; }
      savedTask = addRecurringTask(state, { title, time, classification: resolveClassification(state, classified.tokens) });
      if (savedTask) save();
    }
    ui.recurDraft = '';
    ui.focusRecur = true;
    onRender();
    if (savedTask && !isFiltered(savedTask)) {
      showToast('任务已保存，当前筛选未包含它', true);
    }
    return savedTask;
  }

  function startRecurEdit(id) {
    const it = state.recurringItems.find((i) => i.id === id);
    if (!it) return;
    ui.recurringCollapsed = false;
    ui.recurringComposerOpen = true;
    ui.recurEditId = id;
    ui.recurDraft = editText(state, it);
    ui.focusRecur = true;
    onRender();
  }

  function commitQuick() {
    if (!ui.quickDraft.trim()) return false;
    const parsed = parseClassification(ui.quickDraft.trim());
    const { day, time, title } = parseQuickInput(parsed.title, ui.quickDay);
    if (!title) {
      ui.quickError = '请填写任务标题';
      onRender();
      return false;
    }
    rollOverIfNeeded();
    addTask(state, { title, day, time, classification: resolveClassification(state, parsed.tokens) });
    save();
    ui.quickDraft = '';
    ui.quickError = '';
    ui.quickMessage = `已添加到${DAY_TITLE[day]}`;
    return true;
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
    onRender();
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
    onRender();
    if (ok && snapshot) {
      const title = snapshot.entries[0]?.item?.title || '每天待办';
      showUndoDeleteToast(`已删除每天任务「${title}」`, snapshot, savedPositions);
    }
    return ok;
  }

  function clearCompletedWithUndo(day) {
    rollOverIfNeeded();
    const snapshot = captureClearCompletedSnapshot(state, day, isFiltered);
    const savedPositions = captureOrderPositions(snapshot);
    const removed = clearCompletedTasks(state, day, isFiltered);
    if (removed) {
      if (ui.composerEditId && ui.composerEditDay === day && !state.itemsByDay[day].some((t) => t.id === ui.composerEditId)) {
        clearEditIfMatches(ui.composerEditId);
      }
      save();
    }
    onRender();
    if (removed && snapshot) {
      showUndoDeleteToast(`已清除 ${removed} 项已完成任务`, snapshot, savedPositions);
    }
    return removed;
  }

  function resetAfterImport() {
    onClearClassificationFilters?.();
    ui.draft = '';
    ui.recurDraft = '';
    ui.composerEditId = null;
    ui.composerEditDay = null;
    ui.recurEditId = null;
    undoStack.length = 0;
  }

  return Object.assign(ui, {
    save,
    saveLocal,
    scheduleMemoSave,
    flushMemoSave,
    hasPendingMemoSave,
    rollOverIfNeeded,
    clearEditIfMatches,
    mutateAndRender,
    commitMain,
    startEdit,
    cancelEdit,
    commitRecur,
    startRecurEdit,
    commitQuick,
    toggleTask: (id, day) => mutateAndRender(() => toggleTask(state, id, day)),
    toggleRecurring: (id) => mutateAndRender(() => toggleRecurringTask(state, id, todayStr(), yesterdayStr())),
    updateDetail: (id, day, { title, detail, time, metadata }) =>
      mutateAndRender(() => updateTask(state, id, day, { title, detail, time, classification: metadata })),
    pinTask: (id, day) => mutateAndRender(() => {
      const item = pinTaskAsRecurring(state, id, day);
      if (!item) return null;
      clearEditIfMatches(id);
      setTaskOrder(syncStore.doc, state.recurringItems.map((t) => t.id), item.id);
      return item;
    }),
    unpinTask: (id) => mutateAndRender(() => {
      const item = unpinRecurringTask(state, id, todayStr());
      if (!item) return null;
      clearEditIfMatches(id);
      setTaskOrder(syncStore.doc, state.itemsByDay.today.map((t) => t.id), item.id);
      return item;
    }),
    moveTask: (id, from, dest) => mutateAndRender(() => {
      const item = moveTask(state, id, from, dest, todayStr());
      if (!item) return null;
      clearEditIfMatches(id);
      setTaskOrder(syncStore.doc, state.itemsByDay[dest].map((t) => t.id), item.id);
      return item;
    }),
    deleteTaskWithUndo,
    deleteRecurringWithUndo,
    clearCompletedWithUndo,
    undoLastDelete: () => restoreUndoEntry(undoStack.pop()),
    resetAfterImport,
    dispose: () => { clearTimeout(memoSaveTimer); memoSaveTimer = null; },
  });
}
