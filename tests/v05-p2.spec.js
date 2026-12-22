import { test, expect } from '@playwright/test';
import { newDocument, commitView, writeRevision, dateInZone } from '../src/domain/sync-model.js';

const CACHE_KEY = 'floating-todo/v3-preview';
const today = () => dateInZone();
const makeBase = () => ({
  schemaVersion: 3,
  selectedDay: 'today',
  projects: [{ id: 'p1', name: '架构', color: '#397fe5' }],
  tags: [{ id: 't1', name: '性能', color: '#ae65d6' }],
  colorCounters: { projects: 1, tags: 1 },
  itemsByDay: {
    today: [
      { id: 't-keep', title: '保留节点测试', detail: '', time: '10:00', completed: false, notified: false, createdAt: 2, projectId: 'p1', tagIds: ['t1'] },
      { id: 't-other', title: '修复 #42 细节', detail: '详细说明', time: '14:30', completed: false, notified: false, createdAt: 1, projectId: null, tagIds: [] },
    ],
    tomorrow: [],
    dayAfterTomorrow: [],
  },
  recurringItems: [
    { id: 'r1', title: '晨间站会', detail: '', time: '09:30', completed: false, notified: false, createdAt: 1, projectId: null, tagIds: [] },
    { id: 'r2', title: '喝水打卡', detail: '', time: null, completed: false, notified: false, createdAt: 2, projectId: null, tagIds: [] },
  ],
  settings: { alwaysOnTop: true, showOnDesktop: false, opacity: 0.7, appearance: 'light', customBg: null, memoEnabled: true, clickThrough: false, shadowEnabled: true, remindersEnabled: true },
  memo: { text: '备忘内容', expanded: false },
  lastActiveDate: today(),
});

test('Phase 2: keyed reconciler preserves #main-input DOM/focus/draft and untouched rows during external sync update', async ({ page }) => {
  const doc = newDocument();
  const empty = { ...makeBase(), projects: [], tags: [], itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] }, recurringItems: [] };
  commitView(doc, empty, makeBase());

  await page.addInitScript(({ key, rawDoc }) => {
    let saved = rawDoc;
    let gen = 1;
    window.__TAURI_INTERNALS__ = {};
    window.__pushExternalTask = (rev) => {
      const current = JSON.parse(saved);
      current.revisions.push(rev);
      current.localGeneration = ++gen;
      saved = JSON.stringify(current);
      window.dispatchEvent(new Event('floatingtodo-storage-changed'));
    };
    window.__TAURI__ = {
      core: {
        invoke: async (cmd, args = {}) => {
          if (cmd === 'storage_load') return saved;
          if (cmd === 'storage_save') {
            const next = JSON.parse(args.json);
            next.localGeneration = ++gen;
            saved = JSON.stringify(next);
            return gen;
          }
          if (cmd === 'set_window_surface') return 'flat';
          if (cmd === 'take_pending_deep_links') return [];
          return null;
        },
      },
    };
  }, { key: CACHE_KEY, rawDoc: JSON.stringify({ ...doc, localGeneration: 1 }) });

  await page.goto('/');
  await expect(page.locator('[data-row="t-keep"]')).toBeVisible();

  // Tag live DOM nodes with identity markers and start typing in #main-input
  await page.evaluate(() => {
    document.getElementById('main-input').__sentinel = 'same-input';
    document.querySelector('[data-row="t-keep"]').__sentinel = 'same-row';
  });
  const input = page.locator('#main-input');
  await input.click();
  await input.fill('正在输入的草稿 #性');
  await expect(page.getByRole('listbox')).toBeVisible();

  // Simulate an external widget/sync storage update adding a brand-new task
  const externalRev = writeRevision(newDocument(), 'task', 't-external', {
    id: 't-external', kind: 'one_off', title: '外部小组件新增', detail: '', time: null,
    completed: false, createdAt: 99, scheduledDate: today(), projectId: null, tagIds: [],
  });
  await page.evaluate((rev) => window.__pushExternalTask(rev), externalRev);

  // New task renders, while #main-input DOM node, focus, text, autocomplete, and untouched row node are preserved!
  await expect(page.locator('[data-row="t-external"]')).toBeVisible();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue('正在输入的草稿 #性');
  await expect(page.getByRole('listbox')).toBeVisible();
  const preserved = await page.evaluate(() => ({
    inputSame: document.getElementById('main-input')?.__sentinel === 'same-input',
    rowSame: document.querySelector('[data-row="t-keep"]')?.__sentinel === 'same-row',
  }));
  expect(preserved).toEqual({ inputSame: true, rowSame: true });
});

test('Phase 2: 320x480 detail modal pins Cancel/Save in sticky footer without scrolling, and modular CSS loads cleanly', async ({ page }) => {
  const cssResponses = [];
  const consoleErrors = [];
  page.on('response', (res) => { if (res.url().endsWith('.css')) cssResponses.push({ url: res.url(), status: res.status() }); });
  page.on('console', (msg) => { if (msg.type() === 'error' || msg.type() === 'warning') consoleErrors.push(msg.text()); });

  const doc = newDocument();
  const empty = { ...makeBase(), projects: [], tags: [], itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] }, recurringItems: [] };
  commitView(doc, empty, makeBase());
  await page.addInitScript(({ key, rawDoc }) => {
    localStorage.setItem(key, rawDoc);
  }, { key: CACHE_KEY, rawDoc: JSON.stringify(doc) });

  await page.setViewportSize({ width: 320, height: 480 });
  await page.goto('/');
  await expect(page.locator('[data-row="t-other"]')).toBeVisible();

  // All modular CSS @import files loaded with HTTP 200
  expect(cssResponses.length).toBeGreaterThanOrEqual(10);
  expect(cssResponses.every((r) => r.status === 200)).toBe(true);

  // Open detail editor on 320x480 -> Cancel & Save buttons are immediately in viewport inside sticky footer
  await page.locator('[data-row="t-other"] [data-act="menu"]').click();
  await page.locator('[data-m="detail"]').click();
  await expect(page.locator('.modal-footer.sticky-footer')).toBeVisible();
  await expect(page.locator('.modal-footer.sticky-footer [data-de="cancel"]')).toBeInViewport();
  await expect(page.locator('.modal-footer.sticky-footer [data-de="save"]')).toBeInViewport();
  const footerBefore = await page.locator('.modal-footer.sticky-footer').boundingBox();
  await page.locator('.settings .modal-body').evaluate((el) => { el.scrollTop = el.scrollHeight; });
  const footerAfter = await page.locator('.modal-footer.sticky-footer').boundingBox();
  expect(Math.round(footerAfter.y)).toBe(Math.round(footerBefore.y));
  expect(consoleErrors).toEqual([]);
});

test('P2-4: LAN modal stops polling when disabled and polls on-demand only while enabled and open', async ({ page }) => {
  await page.addInitScript(({ doc }) => {
    let saved = JSON.stringify(doc);
    let enabled = false;
    window.__lanStatusCalls = 0;
    window.__TAURI_INTERNALS__ = {};
    window.__TAURI__ = {
      core: {
        invoke: async (name, args = {}) => {
          if (name === 'storage_load') return saved;
          if (name === 'storage_save') { saved = args.json; return (args.expectedGeneration || 0) + 1; }
          if (name === 'lan_device_name') return 'Dev Mac';
          if (name === 'lan_start') { enabled = true; return { enabled: true }; }
          if (name === 'lan_stop') { enabled = false; return null; }
          if (name === 'lan_pull') return [];
          if (name === 'lan_codes') return { dynamic: '123456', fixed: '12345678', expires: Date.now() + 60000 };
          if (name === 'lan_status') {
            window.__lanStatusCalls++;
            return { enabled, port: 47831, iroh: { enabled: false }, peers: [], candidates: [] };
          }
          return null;
        },
      },
    };
  }, { doc: newDocument() });

  await page.goto('/');
  await page.locator('[data-act="settings"]').click();
  await page.locator('[data-s="lan"]').click();
  await expect(page.locator('[data-lan-status]')).toHaveText('已关闭');

  // Wait 2.3s while LAN is disabled: zero idle polling calls!
  const callsAfterOpen = await page.evaluate(() => window.__lanStatusCalls);
  expect(callsAfterOpen).toBe(1);
  await page.waitForTimeout(2300);
  expect(await page.evaluate(() => window.__lanStatusCalls)).toBe(1);

  // Enable LAN: polling activates while modal is open
  await page.locator('[data-lan-enabled]').check();
  await page.locator('[data-lan-save]').click();
  await expect(page.locator('[data-lan-status]')).toContainText('已开启');
  const callsAfterEnable = await page.evaluate(() => window.__lanStatusCalls);
  await page.waitForTimeout(1400);
  expect(await page.evaluate(() => window.__lanStatusCalls)).toBeGreaterThan(callsAfterEnable);

  // Close modal: polling stops immediately
  await page.locator('[data-lan-close]').click();
  const callsAfterClose = await page.evaluate(() => window.__lanStatusCalls);
  await page.waitForTimeout(1400);
  expect(await page.evaluate(() => window.__lanStatusCalls)).toBe(callsAfterClose);
});
