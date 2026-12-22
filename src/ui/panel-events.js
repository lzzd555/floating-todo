/* Panel DOM event delegation for clicks, inputs, scroll tracking, and keyboard navigation. */
import { DAY_KEYS } from '../shared.js';
import { celebrate } from './app-view.js';
import { openRowMenu, openRecurringRowMenu, openDetailEditor } from './row-menu.js';

export function bindPanelEvents({
  app,
  store,
  windowUI,
  platformProfile,
  bridge,
  classificationUI,
  render,
  openSettings,
  collapseWindow,
  expandWindow,
  openQuickCapture,
  closeQuickCapture,
  toggleRecentTasks,
}) {
  app.addEventListener('click', async (e) => {
    if (e.target.closest('[data-class-ui]')) return;
    const link = e.target.closest('a[data-link]');
    if (link) { e.preventDefault(); bridge.openExternal(link.dataset.link); return; }

    const el = e.target.closest('[data-act]');
    if (!el) return;
    const { act, id, day } = el.dataset;

    switch (act) {
      case 'day':
        store.state.selectedDay = day;
        store.listScrollTop = 0;
        app.querySelector('.list')?.scrollTo(0, 0);
        store.saveLocal();
        render();
        break;
      case 'toggle': {
        const res = store.toggleTask(id, day);
        if (res?.wasOpen) celebrate(el);
        break;
      }
      case 'rtoggle': {
        const res = store.toggleRecurring(id);
        if (res?.wasOpen) celebrate(el);
        break;
      }
      case 'del': store.deleteTaskWithUndo(id, day); break;
      case 'rdel': store.deleteRecurringWithUndo(id); break;
      case 'unpin': store.unpinTask(id); break;
      case 'clear': store.clearCompletedWithUndo(day); break;
      case 'edit': store.startEdit(id, day); break;
      case 'redit': store.startRecurEdit(id); break;
      case 'submit': store.commitMain(); break;
      case 'canceledit': store.cancelEdit(); break;
      case 'rcollapse':
        store.recurringCollapsed = !store.recurringCollapsed;
        if (store.recurringCollapsed) store.recurringComposerOpen = false;
        render();
        break;
      case 'raddtoggle':
        store.recurringCollapsed = false;
        store.recurringComposerOpen = !store.recurringComposerOpen;
        store.focusRecur = store.recurringComposerOpen;
        render();
        break;
      case 'raddsubmit': store.commitRecur(); break;
      case 'expand': expandWindow(); break;
      case 'peek': toggleRecentTasks(); break;
      case 'mini-complete': {
        const task = store.state.itemsByDay[day]?.find((item) => item.id === id);
        if (task && !task.completed) store.toggleTask(id, day);
        else render();
        (app.querySelector('.mini-complete') || app.querySelector('.mini-peek'))?.focus({ preventScroll: true });
        break;
      }
      case 'collapse': collapseWindow(); break;
      case 'quick-toggle': windowUI.mode === 'quick' ? closeQuickCapture() : openQuickCapture(); break;
      case 'quick-close': closeQuickCapture(); break;
      case 'quick-submit':
        if (!classificationUI.isComposing() && store.commitQuick()) await closeQuickCapture();
        break;
      case 'settings': openSettings(); break;
      case 'memotoggle': store.state.memo.expanded = !store.state.memo.expanded; store.saveLocal(); render(); break;
      case 'rmenu': {
        const task = store.state.recurringItems.find((i) => i.id === id);
        openRecurringRowMenu({
          anchorEl: el,
          task,
          onAction: (m) => {
            if (m === 'redit') store.startRecurEdit(id);
            else if (m === 'categories') classificationUI.openTaskCategories(task);
            else if (m === 'unpin') store.unpinTask(id);
            else if (m === 'rdel') store.deleteRecurringWithUndo(id);
          },
        });
        break;
      }
      case 'menu': {
        const task = store.state.itemsByDay[day]?.find((i) => i.id === id);
        openRowMenu({
          day,
          anchorEl: el,
          task,
          onAction: (m) => {
            if (m === 'edit') store.startEdit(id, day);
            else if (m === 'detail') {
              openDetailEditor({
                day,
                task,
                classificationUI,
                onSave: (payload) => store.updateDetail(id, day, payload),
              });
            } else if (m === 'categories') classificationUI.openTaskCategories(task);
            else if (m === 'pin') store.pinTask(id, day);
            else if (m === 'del') store.deleteTaskWithUndo(id, day);
            else if (m.startsWith('move:')) store.moveTask(id, day, m.slice(5));
          },
        });
        break;
      }
    }
  });

  app.addEventListener('input', (e) => {
    if (e.target.id === 'quick-input') {
      store.quickDraft = e.target.value;
      store.quickError = '';
      const submitBtn = app.querySelector('[data-act="quick-submit"]');
      if (submitBtn) submitBtn.disabled = !store.quickDraft.trim();
      const errEl = app.querySelector('.quick-error');
      if (errEl) errEl.hidden = true;
    } else if (e.target.id === 'main-input') {
      store.draft = e.target.value;
      app.querySelector('[data-act="submit"]')?.classList.toggle('off', !store.draft.trim());
    } else if (e.target.id === 'recur-input') {
      store.recurDraft = e.target.value;
    } else if (e.target.id === 'memo-input') {
      store.scheduleMemoSave(e.target.value);
    }
  });

  app.addEventListener('change', (e) => { if (e.target.id === 'quick-day') store.quickDay = e.target.value; });
  app.addEventListener('scroll', (e) => {
    if (!windowUI.transitioning && e.target.matches?.('.list')) store.listScrollTop = e.target.scrollTop;
  }, true);
  app.addEventListener('focusout', (e) => { if (e.target.id === 'memo-input') store.flushMemoSave(); });

  app.addEventListener('keydown', async (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && !e.shiftKey) {
      if (e.target.id === 'quick-input') { e.preventDefault(); if (!classificationUI.isComposing() && store.commitQuick()) await closeQuickCapture(); return; }
      if (e.target.id === 'main-input') { e.preventDefault(); store.commitMain(); return; }
      if (e.target.id === 'recur-input') { e.preventDefault(); store.commitRecur(); return; }
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.matches?.('.row .body')) {
      e.preventDefault();
      const { act, id, day } = e.target.dataset;
      if (act === 'edit') store.startEdit(id, day);
      else if (act === 'redit') store.startRecurEdit(id);
      return;
    }
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && e.target.matches?.('.day-seg[role="tab"]')) {
      e.preventDefault();
      const idx = DAY_KEYS.indexOf(e.target.dataset.day);
      if (idx >= 0) {
        const nextDay = DAY_KEYS[(idx + (e.key === 'ArrowRight' ? 1 : -1) + DAY_KEYS.length) % DAY_KEYS.length];
        store.state.selectedDay = nextDay;
        store.listScrollTop = 0;
        store.saveLocal();
        render();
        app.querySelector(`.day-seg[data-day="${nextDay}"]`)?.focus({ preventScroll: true });
      }
      return;
    }
    if (e.key === 'Escape' && e.target.id === 'main-input') {
      if (store.composerEditId) store.cancelEdit();
      else if (platformProfile.capabilities.miniBar) collapseWindow();
      else e.target.blur();
    }
    if (e.key === 'Escape' && windowUI.mode === 'quick') { e.preventDefault(); closeQuickCapture(); }
  });

  document.addEventListener('keydown', async (e) => {
    if (e.key === 'Escape' && ['stack', 'tasks'].includes(windowUI.mode)) {
      e.preventDefault();
      if (await windowUI.setMode('mini')) app.querySelector('.mini-peek')?.focus({ preventScroll: true });
    }
  });
}
