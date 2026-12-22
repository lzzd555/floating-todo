import test from 'node:test';
import assert from 'node:assert/strict';
import { untransformedBottomInPanel, createMobileViewportController } from '../src/platform/mobile-viewport.js';

test('untransformedBottomInPanel subtracts ancestor scrollTop inside scrollable containers', () => {
  const panel = { offsetTop: 0, offsetHeight: 844, offsetParent: null, parentElement: null, scrollTop: 0 };
  const recurring = { offsetTop: 190, offsetHeight: 354, offsetParent: panel, parentElement: panel, scrollTop: 106 };
  const composer = { offsetTop: 406, offsetHeight: 44, offsetParent: recurring, parentElement: recurring, scrollTop: 0 };

  assert.equal(untransformedBottomInPanel(composer, panel), 44 + 406 + 190 - 106);
});

test('mobile recur-input lift stays stable across repeated syncs when CSS pins it with position:fixed', () => {
  const vars = new Map();
  const classes = new Set();
  const panel = { offsetTop: 0, offsetHeight: 844, offsetParent: null, parentElement: null, scrollTop: 0 };
  const recurring = {
    offsetTop: 190,
    offsetHeight: 354,
    offsetParent: panel,
    parentElement: panel,
    scrollTop: 106,
    scrollHeight: 460,
    clientHeight: 354,
  };
  const recurComposer = {
    offsetTop: 406,
    offsetHeight: 44,
    offsetParent: recurring,
    parentElement: recurring,
    scrollTop: 0,
    closest: (sel) => (sel === '.recurring' ? recurring : null),
  };
  const activeInput = { id: 'recur-input', tagName: 'INPUT', closest: (sel) => (sel === '.recurring .composer' ? recurComposer : null) };

  const root = {
    clientHeight: 844,
    scrollTop: 0,
    style: { setProperty: (k, v) => vars.set(k, v) },
    classList: {
      toggle: (name, force) => (force ? classes.add(name) : classes.delete(name)),
      contains: (name) => classes.has(name),
    },
  };
  const doc = {
    documentElement: root,
    body: { scrollTop: 0 },
    activeElement: activeInput,
    getElementById: (id) => (id === 'panel' ? panel : null),
    addEventListener() {},
    removeEventListener() {},
  };
  const win = {
    innerHeight: 844,
    scrollY: 0,
    __nativeKeyboardInset: 360,
    visualViewport: null,
    scrollTo() {},
    requestAnimationFrame() {},
    addEventListener() {},
    removeEventListener() {},
    getComputedStyle: (el) => ({
      position: el === recurComposer && classes.has('mobile-recur-lifted') ? 'fixed' : 'static',
    }),
  };
  const app = {
    querySelector: (sel) => (sel === '.recurring .composer' ? recurComposer : null),
  };

  const ctrl = createMobileViewportController({ app, enabled: true, win, doc });
  // Frame 1: scrolled bottom is 534 vs visibleH - 10 = 474 -> lift = 60px
  assert.equal(vars.get('--mobile-recur-lift'), '60px');
  assert.equal(classes.has('mobile-recur-lifted'), true);

  // Frame 2: composer is now position:fixed (offsetParent=null, offsetTop=430) — must stay lifted without flickering!
  recurComposer.offsetParent = null;
  recurComposer.offsetTop = 430;
  ctrl.sync();
  assert.equal(classes.has('mobile-recur-lifted'), true);
  assert.equal(vars.get('--mobile-recur-lift'), '70px');

  // Keyboard closes -> cleanly unlifts
  win.__nativeKeyboardInset = 0;
  ctrl.sync();
  assert.equal(classes.has('mobile-recur-lifted'), false);
  assert.equal(vars.get('--mobile-recur-lift'), '0px');

  ctrl.dispose();
});
