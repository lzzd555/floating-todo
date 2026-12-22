/* Periodic local due-time reminder notification scheduler. */
import { nowHHMM } from '../domain/task-parser.js';

export function createReminderService({
  getState,
  getTimeZone,
  rollOverIfNeeded,
  save,
  bridge,
}) {
  let checking = false;
  let timer = null;

  async function check() {
    if (checking) return;
    checking = true;
    try {
      rollOverIfNeeded();
      const state = getState();
      if (state.settings.remindersEnabled === false) return;
      const now = nowHHMM(getTimeZone());
      const dueIds = [];
      for (const [kind, list] of [['today', state.itemsByDay.today], ['recurring', state.recurringItems]]) {
        for (const it of list) {
          if (it.time && !it.completed && !it.notified && it.time <= now) dueIds.push({ kind, id: it.id });
        }
      }
      if (!dueIds.length) return;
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
      checking = false;
    }
  }

  return {
    check,
    start(intervalMs = 30 * 1000) {
      if (timer) return;
      timer = setInterval(check, intervalMs);
      check();
    },
    stop() {
      clearInterval(timer);
      timer = null;
    },
  };
}
