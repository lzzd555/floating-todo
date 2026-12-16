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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(turns = 4) {
  for (let i = 0; i < turns; i += 1) {
    await Promise.resolve();
  }
}

function createTestState(overrides = {}) {
  return {
    settings: {
      appearance: 'system',
      surfaceStyle: 'glass',
      opacity: 0.78,
      shadowEnabled: true,
      clickThrough: false,
      alwaysOnTop: true,
      showOnDesktop: false,
      customBg: null,
      ...overrides,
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
  const state = createTestState();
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
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 1);
  assert.equal(surfaceCalls[0].vibrancy, true);
  assert.equal(surfaceCalls[0].radius, 24);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

  // 2. Retry with identical settings now succeeds with 'vibrancy'.
  nextApplied = 'vibrancy';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 2);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.78');

  // 3. Redundant call with identical settings is deduplicated once applied.
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 2);

  // 4. Opacity change updates CSS var and syncs native surface without losing vibrancy.
  state.settings.opacity = 0.35;
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.length, 3);
  assert.equal(surfaceCalls[2].opacity, 0.35);
  assert.equal(doc.documentElement.style.getPropertyValue('--opacity'), '0.35');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');

  // 5. Mini mode uses 18px corner radius with vibrancy enabled; quick mode disables native vibrancy.
  windowUI.mode = 'mini';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).vibrancy, true);
  assert.equal(surfaceCalls.at(-1).radius, 18);

  windowUI.mode = 'quick';
  nextApplied = 'off';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).vibrancy, false);
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

  // 6. Switching to flat mode in panel disables vibrancy and stays off.
  windowUI.mode = 'panel';
  state.settings.surfaceStyle = 'flat';
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(surfaceCalls.at(-1).vibrancy, false);
  assert.equal(doc.documentElement.dataset.surface, 'flat');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');
});

test('resize overlapping in-flight startup request triggers retry once transient off settles', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState();
  const windowUI = { mode: 'panel', transitioning: false };
  const pending = [];

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      const deferred = createDeferred();
      pending.push({ payload, deferred });
      return deferred.promise;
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

  // Initial startup request is in flight (dataset.nativeGlass is not yet set).
  chrome.applyWindowChrome();
  assert.equal(pending.length, 1);

  // Resize fires BEFORE initial request resolves -> must queue a pending retry without issuing a duplicate yet.
  chrome.retryNativeSurfaceOnResize();
  assert.equal(pending.length, 1);

  // Initial request resolves as transient 'off' -> queued resize retry fires immediately.
  pending[0].deferred.resolve('off');
  await flushMicrotasks();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].payload.vibrancy, true);

  // Retry succeeds -> vibrancy becomes active and later resizes do not spam IPC.
  pending[1].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');

  chrome.retryNativeSurfaceOnResize();
  await flushMicrotasks();
  assert.equal(pending.length, 2);
});

test('out-of-order ON -> OFF -> ON resolution ignores stale responses', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState({ surfaceStyle: 'glass' });
  const windowUI = { mode: 'panel', transitioning: false };
  const pending = [];

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      const deferred = createDeferred();
      pending.push({ payload, deferred });
      return deferred.promise;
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

  // 1. Initial ON (req #0, key matches final ON!)
  chrome.applyWindowChrome();
  // 2. Switch OFF (req #1)
  state.settings.surfaceStyle = 'flat';
  chrome.applyWindowChrome();
  // 3. Switch back ON (req #2, same key as req #0!)
  state.settings.surfaceStyle = 'glass';
  chrome.applyWindowChrome();

  assert.equal(pending.length, 3);
  assert.equal(pending[0].payload.vibrancy, true);
  assert.equal(pending[1].payload.vibrancy, false);
  assert.equal(pending[2].payload.vibrancy, true);

  // Latest ON (#2) resolves first as 'vibrancy'.
  pending[2].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');

  // Stale OFF (#1) and stale initial ON (#0, same key!) resolve late as 'off'.
  pending[1].deferred.resolve('off');
  pending[0].deferred.resolve('off');
  await flushMicrotasks();

  // Active vibrancy must remain intact, no stale retry fired, and cache remains warm.
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(pending.length, 3);
  chrome.applyWindowChrome();
  assert.equal(pending.length, 3);
});

test('non-macOS platforms gate resize retry and avoid redundant native surface IPC in glass mode', async () => {
  for (const env of [
    { userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', platform: 'Win32', hasTauriInternals: true },
    { userAgent: 'Mozilla/5.0 (X11; Linux x86_64)', platform: 'Linux x86_64', hasTauriInternals: true },
  ]) {
    const platform = detectPlatform(env);
    const doc = createFakeDoc();
    const state = createTestState({ surfaceStyle: 'glass' });
    const windowUI = { mode: 'panel', transitioning: false };
    let callCount = 0;

    const bridge = {
      invoke: () => {},
      appWindow: null,
      setIgnoreCursorEvents: () => {},
      async setWindowSurface() {
        callCount += 1;
        return 'off';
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

    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(callCount, 1);
    assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

    // Neither resize retries nor redundant renders should re-emit setWindowSurface on Windows/Linux.
    chrome.retryNativeSurfaceOnResize();
    chrome.applyWindowChrome();
    await flushMicrotasks();
    assert.equal(callCount, 1);
  }
});
