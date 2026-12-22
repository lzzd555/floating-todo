import { test, expect } from '@playwright/test';

test('Phase 3: clean empty state, contextual placeholder, pill clear-filter button, and zero console warnings', async ({ page }) => {
  const consoleIssues = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' || msg.type() === 'warning') consoleIssues.push(msg.text());
  });
  await page.setViewportSize({ width: 340, height: 560 });
  await page.goto('/');

  // Boot deep-link script ran externally without inline script
  const bootReady = await page.evaluate(() => Array.isArray(window.__pendingDeepLinks));
  expect(bootReady).toBe(true);

  // Empty state omits redundant subtitle and slogan, hides filter bar, shows contextual placeholder
  await expect(page.locator('.header .titles p')).toHaveCount(0);
  await expect(page.locator('.filter-bar')).toHaveCount(0);
  await expect(page.locator('.empty .a')).toHaveText('今天暂无待办');
  await expect(page.locator('.empty .b')).toHaveCount(0);
  await expect(page.locator('#main-input')).toHaveAttribute('placeholder', /添加待办/);
  await expect(page.locator('.count-pill')).toHaveAttribute('title', '收起为悬浮栏');

  // Add task -> concise header count appears; filter to empty -> pill clear button works
  await page.locator('#main-input').fill('整理周报 +工作 #重要');
  await page.locator('#main-input').press('Enter');
  await expect(page.locator('.header .titles p')).toHaveText('今天 1 项');
  await page.locator('[data-class-ui="filter-projects"]').click();
  await page.locator('[data-filter-project="none"]').click();
  await expect(page.locator('.empty .a')).toHaveText('没有匹配待办');
  await expect(page.locator('.empty-clear-btn')).toBeVisible();
  await page.locator('.empty-clear-btn').click();
  await expect(page.locator('.row .title')).toHaveText('整理周报');
  expect(consoleIssues).toEqual([]);
});

test('Phase 3: Settings title, no emoji tips wall, direct category creation, and clean recurring actions', async ({ page }) => {
  await page.addInitScript(() => {
    window.__TAURI_INTERNALS__ = {};
    let saved = null;
    window.__TAURI__ = {
      core: {
        invoke: async (name, args = {}) => {
          if (name === 'storage_load') return saved;
          if (name === 'storage_save') { saved = args.json; return (args.expectedGeneration || 0) + 1; }
          if (name === 'installed_version') return '0.5.0-alpha.1';
          if (name === 'set_window_surface') return { applied: false };
          return null;
        },
      },
      window: {
        getCurrentWindow: () => ({
          setAlwaysOnTop: async () => {},
          setIgnoreCursorEvents: async () => {},
          setShadow: async () => {},
        }),
      },
      autostart: { isEnabled: async () => false },
    };
  });
  await page.setViewportSize({ width: 340, height: 560 });
  await page.goto('/');

  // Settings uses concise title, unified role="switch", and no emoji tips wall
  await page.locator('[data-act="settings"]').click();
  await expect(page.locator('.settings .modal-header h2')).toHaveText('设置');
  await expect(page.locator('.settings-tips')).toHaveCount(0);
  await expect(page.locator('input.toggle-switch')).toHaveCount(0);

  // Toggling clickThrough ON closes settings and shows contextual recovery toast
  await page.locator('[data-s="clickThrough"]').click();
  await expect(page.locator('.classification-notice')).toContainText('已开启鼠标穿透');

  // Reopen settings -> direct project & tag creation inside category manager
  await page.locator('[data-act="settings"]').click();
  await page.locator('[data-s="categories"]').click();
  await page.locator('[data-entry-create-name]').fill('核心重构');
  await page.locator('[data-entry-create-btn]').click();
  await expect(page.locator('[data-entry-name]').first()).toHaveValue('核心重构');

  await page.locator('[data-kind="tags"]').click();
  await page.locator('[data-entry-create-name]').fill('里程碑');
  await page.locator('[data-entry-create-name]').press('Enter');
  await expect(page.locator('[data-entry-name]').first()).toHaveValue('里程碑');
  await page.locator('[data-panel="close"]').click();

  // Filter bar now appears with newly created categories
  await expect(page.locator('.filter-bar')).toBeVisible();

  // Recurring row desktop actions do not include redundant '#' button
  await page.locator('#main-input').fill('每天阅读');
  await page.locator('#main-input').press('Enter');
  await page.locator('.row [data-act="menu"]').click();
  await page.locator('[data-m="pin"]').click();
  await expect(page.locator('.recurring .row .actions [data-class-ui="task"]')).toHaveCount(0);
  await expect(page.locator('.recurring .row .actions [data-act="unpin"]')).toHaveCount(1);
});

test('Phase 3: LAN & WebDAV progressive disclosure, unified switches, and compact quick capture', async ({ page }) => {
  await page.addInitScript(() => {
    window.__TAURI_INTERNALS__ = {};
    let saved = null;
    window.__TAURI__ = {
      core: {
        invoke: async (name, args = {}) => {
          if (name === 'storage_load') return saved;
          if (name === 'storage_save') { saved = args.json; return (args.expectedGeneration || 0) + 1; }
          if (name === 'lan_device_name') return 'Test Mac';
          if (name === 'lan_status') return { enabled: false, port: 0, iroh: { enabled: false }, peers: [], candidates: [] };
          return null;
        },
      },
    };
  });
  await page.setViewportSize({ width: 340, height: 560 });
  await page.goto('/');

  // LAN modal: hides active panel when disabled, collapses relay inside details, no Tailscale/Iroh jargon, uses role="switch"
  await page.locator('[data-act="settings"]').click();
  await page.locator('[data-s="lan"]').click();
  await expect(page.locator('[data-lan-enabled]')).toHaveAttribute('role', 'switch');
  await expect(page.locator('[data-lan-iroh]')).toHaveAttribute('role', 'switch');
  await expect(page.locator('input.toggle-switch')).toHaveCount(0);
  await expect(page.locator('[data-lan-active-panel]')).toBeHidden();
  await expect(page.locator('.sync-advanced')).not.toHaveAttribute('open', '');
  const lanText = await page.locator('.sync-settings').textContent();
  expect(lanText).not.toMatch(/Tailscale|Iroh/i);

  // Back to settings -> WebDAV modal: unified switch, unconfigured hides "待上传 N"
  await page.locator('[data-lan-back]').click();
  await page.locator('[data-s="sync"]').click();
  await expect(page.locator('[data-sync-enabled]')).toHaveAttribute('role', 'switch');
  await expect(page.locator('input.toggle-switch')).toHaveCount(0);
  await expect(page.locator('[data-sync-status]')).toHaveText('未开启同步');
  await expect(page.locator('[data-sync-status]')).not.toContainText('待上传');
  await page.locator('[data-sync-close]').click();

  // Quick capture in 340x560 web viewport uses compact height (not full-screen stretch) and unified '×'
  await page.locator('.count-pill').click();
  await page.locator('[data-act="quick-toggle"]').click();
  await expect(page.locator('.quick-capture')).toBeVisible();
  await expect(page.locator('[data-act="quick-close"]')).toHaveText('×');
  const qcBox = await page.locator('.quick-capture').boundingBox();
  expect(qcBox.height).toBeLessThan(220);
});
