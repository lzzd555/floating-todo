import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createDefaultState } from '../src/domain/task-actions.js';
import { createCategory } from '../src/domain/classification.js';

test('index.html externalizes boot-deeplink script with zero inline scripts and Tauri CSP locks script-src to self', () => {
  const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(html, /<script src="\/platform\/boot-deeplink\.js"><\/script>/);
  const inlineScripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(inlineScripts.length, 0, 'index.html must not contain inline <script> blocks');

  const tauriConf = JSON.parse(readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8'));
  const csp = tauriConf.app?.security?.csp;
  assert.equal(typeof csp, 'string');
  assert.ok(csp.includes("default-src 'self'"), 'CSP must restrict default-src');
  assert.ok(csp.includes("script-src 'self'"), 'CSP must lock script-src to self');
  const scriptDirective = csp.split(';').map((s) => s.trim()).find((s) => s.startsWith('script-src'));
  assert.ok(scriptDirective && !scriptDirective.includes('unsafe-inline'), 'script-src must not allow unsafe-inline');
});

test('package.json maintains zero runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0, 'runtime dependencies must stay empty');
});

test('createCategory creates projects and tags with validation and color assignment', () => {
  const state = createDefaultState();
  const project = createCategory(state, 'projects', '产品规划', '#397fe5');
  assert.equal(project.name, '产品规划');
  assert.equal(project.color, '#397fe5');
  assert.equal(state.projects.length, 1);

  const tag = createCategory(state, 'tags', '高优');
  assert.equal(tag.name, '高优');
  assert.match(tag.color, /^#[0-9a-f]{6}$/i);

  assert.throws(() => createCategory(state, 'projects', '  '), /名称不能为空/);
  assert.throws(() => createCategory(state, 'projects', '产品规划'), /已有同名分类/);
  assert.throws(() => createCategory(state, 'tags', '错误色', 'not-a-color'), /颜色格式不正确/);
});
