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

async function flushMicrotasks(turns = 6) {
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
  let inFlight = 0;
  let maxInFlight = 0;

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = createDeferred();
      pending.push({ payload, deferred });
      return deferred.promise.finally(() => { inFlight -= 1; });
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
  assert.equal(inFlight, 1);

  // Resize fires BEFORE initial request resolves -> queues retry without issuing concurrent IPC.
  chrome.retryNativeSurfaceOnResize();
  assert.equal(pending.length, 1);
  assert.equal(maxInFlight, 1);

  // Initial request resolves as transient 'off' -> queued resize retry fires immediately after settle.
  pending[0].deferred.resolve('off');
  await flushMicrotasks();
  assert.equal(pending.length, 2);
  assert.equal(pending[1].payload.vibrancy, true);
  assert.equal(maxInFlight, 1);

  // Retry succeeds -> vibrancy becomes active and later resizes do not spam IPC.
  pending[1].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(inFlight, 0);

  chrome.retryNativeSurfaceOnResize();
  await flushMicrotasks();
  assert.equal(pending.length, 2);
});

test('serialized coalescing keeps native backdrop and DOM in sync across rapid ON -> OFF -> ON bursts', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState({ surfaceStyle: 'glass' });
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let nativeBackdrop = 'off';

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const deferred = createDeferred();
      calls.push({ payload, deferred });
      return deferred.promise.then((applied) => {
        // Model native AppKit backdrop mutation occurring when the IPC executes natively.
        nativeBackdrop = payload.vibrancy ? applied : 'off';
        return applied;
      }).finally(() => {
        inFlight -= 1;
      });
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

  // Scenario A: Rapid ON -> OFF -> ON while initial ON is still in flight.
  chrome.applyWindowChrome(); // Dispatches ON #1
  state.settings.surfaceStyle = 'flat';
  chrome.applyWindowChrome(); // Coalesced in pending slot (OFF)
  state.settings.surfaceStyle = 'glass';
  chrome.applyWindowChrome(); // Overwrites pending slot with final ON

  // Strictly serialized: only ON #1 is in flight; OFF was never sent concurrently.
  assert.equal(calls.length, 1);
  assert.equal(maxInFlight, 1);

  // Even if ON #1 resolves as transient 'off', superseded call does not overwrite DOM; pending ON #2 flushes next.
  calls[0].deferred.resolve('off');
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.vibrancy, true);
  assert.equal(maxInFlight, 1);

  calls[1].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(nativeBackdrop, 'vibrancy');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(inFlight, 0);

  // Scenario B: Settled ON -> start OFF (in flight) -> rapidly switch back ON before OFF settles.
  state.settings.surfaceStyle = 'flat';
  chrome.applyWindowChrome(); // Dispatches OFF #3
  state.settings.surfaceStyle = 'glass';
  chrome.applyWindowChrome(); // Queued in pending slot; CANNOT race ahead of OFF #3!

  assert.equal(calls.length, 3);
  assert.equal(calls[2].payload.vibrancy, false);
  assert.equal(maxInFlight, 1);

  // OFF #3 executes natively and settles -> does NOT leave DOM stuck at 'off'; immediately flushes ON #4.
  calls[2].deferred.resolve('off');
  await flushMicrotasks();
  assert.equal(calls.length, 4);
  assert.equal(calls[3].payload.vibrancy, true);
  assert.equal(maxInFlight, 1);

  // ON #4 executes natively AFTER OFF #3 -> both native backdrop and DOM converge to 'vibrancy'.
  calls[3].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(nativeBackdrop, 'vibrancy');
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
  assert.equal(maxInFlight, 1);
  assert.equal(inFlight, 0);

  // Cache is warm at final ON key; redundant apply does not re-dispatch.
  chrome.applyWindowChrome();
  assert.equal(calls.length, 4);
});

test('bridge rejection or synchronous throw never wedges the serialized native surface queue', async () => {
  const platform = detectPlatform({
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
    platform: 'MacIntel',
    hasTauriInternals: true,
  });
  const doc = createFakeDoc();
  const state = createTestState({ surfaceStyle: 'glass', opacity: 0.78 });
  const windowUI = { mode: 'panel', transitioning: false };
  const calls = [];
  let mode = 'reject';

  const bridge = {
    invoke: () => {},
    appWindow: null,
    setIgnoreCursorEvents: () => {},
    setWindowSurface(payload) {
      const deferred = createDeferred();
      calls.push({ payload, deferred });
      if (mode === 'throw') {
        throw new Error('sync boom');
      }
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

  chrome.applyWindowChrome();
  state.settings.opacity = 0.5;
  chrome.applyWindowChrome(); // Queued behind #0
  assert.equal(calls.length, 1);

  // Reject #0 -> queue must recover and flush #1 cleanly.
  calls[0].deferred.reject(new Error('ipc failure'));
  await flushMicrotasks();
  assert.equal(calls.length, 2);
  assert.equal(calls[1].payload.opacity, 0.5);

  calls[1].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');

  // Synchronous throw also settles cleanly without wedging future calls.
  mode = 'throw';
  state.settings.opacity = 0.4;
  chrome.applyWindowChrome();
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'off');

  mode = 'resolve';
  chrome.applyWindowChrome();
  assert.equal(calls.length, 4);
  calls[3].deferred.resolve('vibrancy');
  await flushMicrotasks();
  assert.equal(doc.documentElement.dataset.nativeGlass, 'vibrancy');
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
