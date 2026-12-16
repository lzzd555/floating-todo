import test from 'node:test';
import assert from 'node:assert/strict';
import { detectPlatform } from '../src/platform.js';
import { createWindowChromeController } from '../src/window-chrome.js';

function createFakeDoc() {
  const styles = new Map();
  return {
    documentElement: {
      dataset: {},
      style: {
        setProperty(name, value) { styles.set(name, String(value)); },
        removeProperty(name) { styles.delete(name); },
        getPropertyValue(name) { return styles.get(name) ?? ''; },
      },
    },
  };
}

test('window chrome syncs macOS vibrancy in panel/mini, disables in flat/quick, and retries after transient off', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = {
    settings: {
      appearance: 'system',
      surfaceStyle: 'glass',
      opacity: 0.78,
      shadowEnabled: true,
      clickThrough: false,
      alwaysOnTop: true,
      showOnDesktop: false,
      customBg: null,
    },
  };
  const windowUI = { mode: 'panel', transitioning: false };
  const surfaceCalls = [];
  let nextApplied = 'off'; // Simulate transient degenerate bounds on initial startup.

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    async setWindowSurface(payload) {
      surfaceCalls.push(payload);
      return nextApplied;
    },
  };

  const chrome = createWindowChromeController({
    platform,
    bridge,
    windowUI,
    getState: () => state,
    save: () => {},
    render: () => {},
    doc,
  });

  // 1. First sync returns 'off' transiently while vibrancy=true -> cache must clear to allow retry.
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.length, 1);
  assert.equal(surfaceCalls[0].vibrancy, true);
  assert.equal(surfaceCalls[0].radius, 24);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

  // 2. Retry with identical settings now succeeds with 'vibrancy'.
  nextApplied = 'vibrancy';
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.length, 2);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.78');

  // 3. Redundant call with identical settings is deduplicated once applied.
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.length, 2);

  // 4. Opacity change updates CSS var and syncs native surface without losing vibrancy.
  state.settings.opacity = 0.35;
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.length, 3);
  assert.equal(surfaceCalls[2].opacity, 0.35);
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.35');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');

  // 5. Mini mode uses 18px corner radius with vibrancy enabled; quick mode disables native vibrancy.
  windowUI.mode = 'mini';
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.at(-1).vibrancy, true);
  assert.equal(surfaceCalls.at(-1).radius, 18);

  windowUI.mode = 'quick';
  nextApplied = 'off';
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.at(-1).vibrancy, false);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

  // 6. Switching to flat mode in panel disables vibrancy and stays off.
  windowUI.mode = 'panel';
  state.settings.surfaceStyle = 'flat';
  chrome.applyWindowChrome();
  await Promise.resolve();
  assert.equal(surfaceCalls.at(-1).vibrancy, false);
  assert.equal(doc.documentElement.dataset.surface, 'flat');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
});
