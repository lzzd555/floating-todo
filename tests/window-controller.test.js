import test from 'node:test';
import assert from 'node:assert/strict';
import { createWindowController } from '../src/platform/window-controller.js';

function createMockWindowApi({ width = 340, height = 560, scale = 1 } = {}) {
  const state = {
    x: 1000,
    y: 80,
    width: width * scale,
    height: height * scale,
    scale,
    resizable: true,
    min: null,
    failNextSize: false,
    calls: [],
  };
  class PhysicalSize { constructor(w, h) { this.width = w; this.height = h; } }
  class LogicalSize { constructor(w, h) { this.width = w; this.height = h; } }
  const win = {
    outerPosition: async () => ({ x: state.x, y: state.y }),
    innerSize: async () => ({ width: state.width, height: state.height }),
    scaleFactor: async () => state.scale,
    setMinSize: async (size) => { state.min = size; state.calls.push(['min', size.width, size.height]); },
    setResizable: async (v) => { state.resizable = v; state.calls.push(['resizable', v]); },
    setSize: async (size) => {
      state.calls.push(['size', size.width, size.height]);
      if (state.failNextSize) {
        state.failNextSize = false;
        throw new Error('resize failed');
      }
      state.width = size.width;
      state.height = size.height;
    },
  };
  return {
    state,
    api: {
      getCurrentWindow: () => win,
      PhysicalSize,
      LogicalSize,
      currentMonitor: async () => ({ workArea: { position: { x: 0, y: 0 }, size: { width: 1920 * scale, height: 1080 * scale } } }),
    },
    moveToScreen: async (x, y) => {
      state.x = x;
      state.y = y;
      state.calls.push(['move', x, y]);
    },
  };
}

test('mobile window controller stays locked in panel mode and never touches native window APIs', async () => {
  const mock = createMockWindowApi();
  let changes = 0;
  const ctrl = createWindowController({
    api: mock.api,
    moveToScreen: mock.moveToScreen,
    onChange: () => { changes++; },
    onError: () => { throw new Error('unexpected error'); },
    mobile: true,
    getViewportSize: () => ({ width: 390, height: 844 }),
  });
  assert.equal(await ctrl.setMode('mini'), false);
  assert.equal(await ctrl.setMode('quick'), false);
  assert.equal(await ctrl.setMode('panel'), true);
  assert.equal(ctrl.mode, 'panel');
  assert.equal(ctrl.floating, false);
  assert.equal(changes, 0);
  assert.equal(mock.state.calls.length, 0);
});

test('desktop window controller serializes transitions and round-trips full size and anchor', async () => {
  const mock = createMockWindowApi({ width: 400, height: 640, scale: 1.5 });
  let viewport = { width: 400, height: 640 };
  const ctrl = createWindowController({
    api: mock.api,
    moveToScreen: mock.moveToScreen,
    onChange: () => {
      viewport = { width: Math.round(mock.state.width / mock.state.scale), height: Math.round(mock.state.height / mock.state.scale) };
    },
    onError: (e) => { throw e; },
    getViewportSize: () => viewport,
  });

  const before = { x: mock.state.x, y: mock.state.y };
  assert.equal(await ctrl.setMode('mini'), true);
  assert.equal(ctrl.mode, 'mini');
  assert.equal(ctrl.floating, true);
  assert.equal(mock.state.resizable, false);
  assert.equal(mock.state.x + mock.state.width, before.x + 600);

  // Queue back-to-back transitions to verify serialization
  const p1 = ctrl.setMode('quick');
  const p2 = ctrl.setMode('panel');
  assert.deepEqual(await Promise.all([p1, p2]), [true, true]);
  assert.equal(ctrl.mode, 'panel');
  assert.equal(mock.state.resizable, true);
  assert.equal(mock.state.width, 600);
  assert.equal(mock.state.height, 960);
  assert.equal(mock.state.x, before.x);
  assert.equal(mock.state.y, before.y);
});

test('failed native resize restores previous mode and bounds and allows later retry', async () => {
  const mock = createMockWindowApi({ width: 340, height: 560, scale: 1 });
  const errors = [];
  const ctrl = createWindowController({
    api: mock.api,
    moveToScreen: mock.moveToScreen,
    onChange: () => {},
    onError: (e) => errors.push(e),
    getViewportSize: () => ({ width: mock.state.width, height: mock.state.height }),
  });

  mock.state.failNextSize = true;
  assert.equal(await ctrl.setMode('mini'), false);
  assert.equal(errors.length, 1);
  assert.equal(ctrl.mode, 'panel');
  assert.equal(mock.state.resizable, true);
  assert.equal(mock.state.width, 340);
  assert.equal(mock.state.height, 560);

  // Subsequent transition succeeds cleanly.
  assert.equal(await ctrl.setMode('mini'), true);
  assert.equal(ctrl.mode, 'mini');
});
