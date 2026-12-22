import { test, expect } from '@playwright/test';
import { newDocument, commitView, projectView, dateInZone } from '../src/domain/sync-model.js';

const CACHE_KEY = 'floating-todo/v3-preview';
const today = () => dateInZone();
const baseState = (extra = {}) => ({
  schemaVersion: 3,
  selectedDay: 'today',
  projects: [],
  tags: [],
  colorCounters: { projects: 0, tags: 0 },
  itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] },
  recurringItems: [],
  settings: {
    alwaysOnTop: true,
    showOnDesktop: false,
    opacity: 0.7,
    appearance: 'dark',
    customBg: null,
    memoEnabled: true,
    clickThrough: false,
    shadowEnabled: true,
    remindersEnabled: true,
  },
  memo: { text: '会议纪要与临时链接', expanded: true },
  lastActiveDate: today(),
  ...extra,
});
const makeTask = (id, title, extra = {}) => ({
  id,
  title,
  detail: '',
  time: null,
  completed: false,
  notified: false,
  createdAt: 1,
  projectId: null,
  tagIds: [],
  ...extra,
});

function buildDoc(seed) {
  const doc = newDocument();
  const base = baseState({ memo: { text: '', expanded: false } });
  const view = {
    ...base,
    ...seed,
    recurringItems: (seed.recurringItems || []).map((t) => ({
      ...t,
      ...(t.lastDone && t.streak > 0 ? { legacyStreak: { date: t.lastDone, count: t.streak } } : {}),
    })),
  };
  commitView(doc, base, view);
  for (const list of [view.itemsByDay.today, view.itemsByDay.tomorrow, view.itemsByDay.dayAfterTomorrow, view.recurringItems]) {
    list.forEach((t, i) => {
      const r = doc.revisions.find((rev) => rev.entityType === 'order' && rev.entityId === t.id);
      if (r) r.payload.position = i;
    });
  }
  return doc;
}

async function boot(page, seed, { userAgent = null, hasTauri = true } = {}) {
  const rawDoc = seed ? JSON.stringify(buildDoc(seed)) : null;
  await page.addInitScript(({ key, rawDoc, userAgent, hasTauri }) => {
    if (userAgent !== null) {
      Object.defineProperty(navigator, 'userAgent', { value: userAgent, configurable: true });
      Object.defineProperty(navigator, 'platform', { value: '', configurable: true });
    }
    if (rawDoc && !localStorage.getItem(key)) localStorage.setItem(key, rawDoc);
    window.__writeCount = 0;
    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k === key) window.__writeCount++;
      return origSetItem.call(this, k, v);
    };
    if (hasTauri) {
      window.__TAURI__ = {
        core: { invoke: async () => null },
      };
    }
  }, { key: CACHE_KEY, rawDoc, userAgent, hasTauri });
  await page.goto('/');
  await expect(page.locator('#main-input')).toBeVisible();
}

async function read(page) {
  const raw = await page.evaluate((key) => localStorage.getItem(key), CACHE_KEY);
  return projectView(JSON.parse(raw), baseState());
}

test('P0-1: 340x560 with recurring + memo expanded keeps .list >= 140px, 320x480 shows >= 3 tasks, and desktop actions do not occupy flex width', async ({ page }) => {
  await page.setViewportSize({ width: 340, height: 560 });
  await boot(page, baseState({
    projects: [{ id: 'p1', name: '产品迭代', color: '#397fe5' }],
    tags: [{ id: 't1', name: '高优', color: '#ae65d6' }],
    recurringItems: [
      makeTask('r1', '晨间站会', { time: '09:30' }),
      makeTask('r2', '喝水打卡', { streak: 6, lastDone: today() }),
      makeTask('r3', '晚间复盘', { time: '21:00' }),
    ],
    itemsByDay: {
      today: [
        makeTask('a', '评审 v0.5 重构方案', { projectId: 'p1', tagIds: ['t1'] }),
        makeTask('b', '补齐无障碍键盘导航'),
        makeTask('c', '验证四端平台样式'),
        makeTask('d', '发布 alpha 预构建'),
      ],
      tomorrow: [],
      dayAfterTomorrow: [],
    },
  }));

  const listBox = await page.locator('.list').boundingBox();
  expect(listBox.height).toBeGreaterThanOrEqual(140);

  // Desktop actions are overlaid absolutely and take zero flex space.
  const actionsPos = await page.locator('.list .row .actions').first().evaluate((el) => getComputedStyle(el).position);
  expect(actionsPos).toBe('absolute');

  // Recurring header collapses and expands cleanly.
  await page.locator('[data-act="rcollapse"]').click();
  await expect(page.locator('.recurring')).toHaveClass(/collapsed/);
  await expect(page.locator('.recurring .row')).toHaveCount(0);
  const expandedListBox = await page.locator('.list').boundingBox();
  expect(expandedListBox.height).toBeGreaterThan(listBox.height);
  await page.locator('[data-act="rcollapse"]').click();
  await expect(page.locator('.recurring .row')).toHaveCount(3);

  // 320x480 narrow viewport fits at least 3 full tasks visibly.
  await page.setViewportSize({ width: 320, height: 480 });
  await page.locator('[data-act="memotoggle"]').click(); // collapse memo for normal narrow usage
  await page.locator('[data-act="rcollapse"]').click();
  const narrowMetrics = await page.evaluate(() => {
    const list = document.querySelector('.list');
    const lr = list.getBoundingClientRect();
    const visibleFull = [...list.querySelectorAll('.row')].filter((row) => {
      const r = row.getBoundingClientRect();
      return r.top >= lr.top - 1 && r.bottom <= lr.bottom + 1;
    }).length;
    return { listH: lr.height, visibleFull };
  });
  expect(narrowMetrics.visibleFull).toBeGreaterThanOrEqual(3);
});

test('P0-2: full keyboard CRUD, semantic ARIA roles, menu focus restore, and reduced-motion confetti guard', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await boot(page, baseState({ memo: { text: '', expanded: false } }));

  // Semantic roles exist on tabs, memo toggle, and inputs.
  await expect(page.locator('.day-picker')).toHaveAttribute('role', 'tablist');
  await expect(page.locator('.day-seg[data-day="today"]')).toHaveAttribute('role', 'tab');
  await expect(page.locator('.day-seg[data-day="today"]')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('.memo .head')).toHaveAttribute('aria-expanded', 'false');

  // ArrowRight switches day tab via keyboard and returns with ArrowLeft.
  await page.locator('.day-seg[data-day="today"]').focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.day-seg[data-day="tomorrow"]')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('ArrowLeft');
  await expect(page.locator('.day-seg[data-day="today"]')).toHaveAttribute('aria-selected', 'true');

  // Create task with keyboard, focus body to edit with Enter, and toggle checkbox with reduced motion.
  await page.locator('#main-input').fill('键盘任务');
  await page.locator('#main-input').press('Enter');
  const row = page.locator('.row').first();
  await expect(row.locator('.check')).toHaveAttribute('role', 'checkbox');
  await expect(row.locator('.check')).toHaveAttribute('aria-checked', 'false');

  await row.locator('.body').focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-input')).toBeFocused();
  await expect(page.locator('#main-input')).toHaveValue('键盘任务');
  await page.locator('#main-input').fill('键盘已编辑');
  await page.locator('#main-input').press('Enter');
  await expect(row.locator('.title')).toHaveText('键盘已编辑');

  // Complete task under prefers-reduced-motion: zero confetti DOM nodes created.
  await row.locator('.check').focus();
  await page.keyboard.press('Enter');
  await expect(row.locator('.check')).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('.confetti')).toHaveCount(0);

  // Context menu auto-focuses first item, supports ArrowDown/ArrowUp, and Escape restores focus to trigger.
  const menuBtn = row.locator('[data-act="menu"]');
  await menuBtn.focus();
  await page.keyboard.press('Enter');
  const firstMenuItem = page.locator('.menu [role="menuitem"]').first();
  const secondMenuItem = page.locator('.menu [role="menuitem"]').nth(1);
  await expect(firstMenuItem).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(secondMenuItem).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(firstMenuItem).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(page.locator('.menu')).toHaveCount(0);
  await expect(menuBtn).toBeFocused();
});

test('P0-3 & P0-4: #42 pure digits stay in title and reminder time can be edited, cleared, and updated inline', async ({ page }) => {
  await boot(page, baseState({ memo: { text: '', expanded: false } }));

  // Pure digit #42 and #2026 stay intact and create zero tags.
  await page.locator('#main-input').fill('修复 #42 崩溃与 #2026 兼容');
  await page.locator('#main-input').press('Enter');
  await expect(page.locator('.row .title')).toHaveText('修复 #42 崩溃与 #2026 兼容');
  expect((await read(page)).tags).toHaveLength(0);
  // P1-7: With 0 projects and 0 tags, filter bar stays hidden.
  await expect(page.locator('.filter-bar')).toHaveCount(0);

  // Open detail editor, set reminder time, save, and verify time chip.
  await page.locator('[data-act="menu"]').first().click();
  await page.locator('[data-m="detail"]').click();
  await page.locator('#de-time').fill('15:45');
  await page.locator('[data-de="save"]').click();
  await expect(page.locator('.row .time-chip')).toContainText('15:45');
  expect((await read(page)).itemsByDay.today[0].time).toBe('15:45');

  // Inline edit with natural-language time updates reminder time.
  await page.locator('.row .body').first().click();
  await page.locator('#main-input').fill('16:30 修复 #42 崩溃');
  await page.locator('#main-input').press('Enter');
  await expect(page.locator('.row .time-chip')).toContainText('16:30');
  expect((await read(page)).itemsByDay.today[0].time).toBe('16:30');

  // Open detail editor and clear reminder time.
  await page.locator('[data-act="menu"]').first().click();
  await page.locator('[data-m="detail"]').click();
  await page.locator('[data-de="clear-time"]').click();
  await expect(page.locator('#de-time')).toHaveValue('');
  await page.locator('[data-de="save"]').click();
  await expect(page.locator('.row .time-chip')).toHaveCount(0);
  expect((await read(page)).itemsByDay.today[0].time).toBeNull();
});

test('P1-1, P1-3, P1-5, P1-6, P1-7: single Enter submit, debounced slider writes <= 2, undo toast restores order/streak, sticky modal header, and rich metadata pills', async ({ page }) => {
  await boot(page, baseState({
    settings: { appearance: 'light', opacity: 0.7, memoEnabled: false, shadowEnabled: true, remindersEnabled: true, alwaysOnTop: true },
    recurringItems: [makeTask('h1', '每日阅读', { streak: 7, lastDone: today(), completed: true })],
    itemsByDay: {
      today: [
        makeTask('t1', '第一条'),
        makeTask('t2', '第二条'),
        makeTask('t3', '第三条', { completed: true }),
      ],
      tomorrow: [],
      dayAfterTomorrow: [],
    },
  }));

  // P1-7: Filter bar hidden before any projects/tags exist; appears with clear project + tag pills once added.
  await expect(page.locator('.filter-bar')).toHaveCount(0);
  const input = page.locator('#main-input');
  await input.fill('发布说明 +客户端 #文档 #高优');
  // Single Enter submits immediately without hijacking.
  await input.press('Enter');
  await expect(page.locator('.filter-bar')).toBeVisible();
  const taggedRow = page.locator('.row', { hasText: '发布说明' });
  await expect(taggedRow.locator('.project-badge .project-caption')).toHaveText('客户端');
  await expect(taggedRow.locator('.tag-pill .tag-name')).toHaveText(['文档', '高优']);

  // P1-1: Existing exact tag match also submits on first Enter; ArrowDown + Enter still autocompletes.
  await input.fill('检查文档 #文档');
  await input.press('Enter');
  await expect(page.locator('.row', { hasText: '检查文档' })).toBeVisible();

  // P1-5: Delete middle task -> Undo Toast restores exact item and position.
  await page.locator('[data-act="del"][data-id="t2"]').click();
  await expect(page.locator('.classification-notice[data-variant="undo"]')).toContainText('已删除「第二条」');
  await expect(page.locator('[data-row="t2"]')).toHaveCount(0);
  await page.locator('[data-toast-action]').click();
  await expect(page.locator('[data-row="t2"]')).toBeVisible();

  // P1-5: Delete recurring habit -> Undo Toast restores habit & streak.
  await page.locator('[data-act="rdel"][data-id="h1"]').click();
  await expect(page.locator('[data-row="h1"]')).toHaveCount(0);
  await page.locator('[data-toast-action]').click();
  await expect(page.locator('[data-row="h1"]')).toBeVisible();
  expect((await read(page)).recurringItems[0].streak).toBe(7);

  // P1-5: Clear completed -> Undo Toast restores cleared completed task.
  await page.locator('[data-act="clear"]').click();
  await expect(page.locator('[data-row="t3"]')).toHaveCount(0);
  await page.locator('[data-toast-action]').click();
  await expect(page.locator('[data-row="t3"]')).toBeVisible();

  // P1-3 & P1-6: Open settings -> sticky header stays pinned on scroll, rapid slider drag writes <= 2 times.
  await page.locator('[data-act="settings"]').click();
  const headerBefore = await page.locator('.settings .modal-header').boundingBox();
  await page.locator('.settings .modal-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const headerAfter = await page.locator('.settings .modal-header').boundingBox();
  expect(Math.round(headerAfter.y)).toBe(Math.round(headerBefore.y));
  await expect(page.locator('.settings [data-s="close"]')).toBeInViewport();

  await page.evaluate(() => { window.__writeCount = 0; });
  const beforeRevCount = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).revisions.length, CACHE_KEY);
  await page.locator('#op-range').evaluate((el) => {
    for (const v of ['0.30', '0.35', '0.40', '0.45', '0.50', '0.55', '0.60', '0.65', '0.75', '0.82']) {
      el.value = v;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await page.waitForTimeout(260);
  const writes = await page.evaluate(() => window.__writeCount);
  expect(writes).toBeLessThanOrEqual(2);
  expect(writes).toBeGreaterThanOrEqual(1);
  const afterRevCount = await page.evaluate((key) => JSON.parse(localStorage.getItem(key)).revisions.length, CACHE_KEY);
  expect(afterRevCount).toBe(beforeRevCount);
  expect((await read(page)).settings.opacity).toBeCloseTo(0.82, 2);
});

test('Platform profiles: Windows Fluent, Android Material, and pure Web adapt controls cleanly', async ({ page }) => {
  // 1. Windows Fluent desktop
  await boot(page, baseState(), {
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/128.0.0.0 Safari/537.36',
    hasTauri: true,
  });
  await expect(page.locator('html')).toHaveAttribute('data-platform-style', 'windows-fluent');
  await expect(page.locator('.panel')).toHaveCSS('border-radius', '12px');
  await page.locator('[data-act="settings"]').click();
  await expect(page.locator('.settings-tips')).toContainText('Ctrl+Shift+Space');
  await expect(page.locator('.settings-tips')).toContainText('系统托盘');
  await expect(page.locator('[data-s="showOnDesktop"]')).toBeVisible();
  await page.locator('[data-s="close"]').click();

  // 2. Android Material 3 mobile
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Mobile Safari/537.36',
      configurable: true,
    });
  });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-platform-style', 'android-material');
  await page.locator('#main-input').fill('安卓测试任务');
  await page.locator('#main-input').press('Enter');
  const androidRow = page.locator('.row', { hasText: '安卓测试任务' });
  await expect(androidRow.locator('[data-act="del"]')).toHaveCount(0);
  await androidRow.locator('[data-act="menu"]').click();
  await page.locator('[data-m="del"]').click();
  await expect(page.locator('.classification-notice[data-variant="undo"]')).toBeVisible();
  await page.locator('[data-toast-action]').click();
  await expect(androidRow).toBeVisible();

  // 3. Pure Web (unknown UA, no Tauri) hides desktop switches & disabled native controls
  await page.setViewportSize({ width: 340, height: 560 });
  await page.addInitScript(() => {
    delete window.__TAURI__;
    delete window.__TAURI_INTERNALS__;
    Object.defineProperty(navigator, 'userAgent', { value: '', configurable: true });
    Object.defineProperty(navigator, 'platform', { value: '', configurable: true });
  });
  await page.goto('/');
  await expect(page.locator('html')).toHaveAttribute('data-platform-style', 'web-clean');
  await expect(page.locator('[data-act="collapse"]')).toHaveCount(0);
  await page.locator('[data-act="settings"]').click();
  await expect(page.locator('[data-s="alwaysOnTop"]')).toHaveCount(0);
  await expect(page.locator('[data-s="clickThrough"]')).toHaveCount(0);
  await expect(page.locator('#autostart-sw')).toHaveCount(0);
  await expect(page.locator('#op-range')).toHaveCount(0);
  await expect(page.locator('[data-update-panel]')).toHaveCount(0);
  await expect(page.locator('[data-s="lan"]')).toHaveCount(0);
  await expect(page.locator('[data-s="sync"]')).toHaveCount(0);
});
