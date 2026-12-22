import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import {
  newDocument,
  writeRevision,
  mergeRevisions,
  entityHeads,
  currentEntities,
  categoryAliases,
  conflicts,
  commitView,
  projectView,
  canonical,
} from '../src/domain/sync-model.js';

const baseView = () => ({
  schemaVersion: 3,
  selectedDay: 'today',
  projects: [],
  tags: [],
  colorCounters: { projects: 0, tags: 0 },
  itemsByDay: { today: [], tomorrow: [], dayAfterTomorrow: [] },
  recurringItems: [],
  settings: { opacity: 0.7 },
  memo: { text: '', expanded: false },
  lastActiveDate: '2026-10-20',
});

function serializeMap(map) {
  return canonical(
    [...map.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => [k, Array.isArray(v) ? v.map((r) => r.revisionId) : v?.revisionId ?? v]),
  );
}

test('sync-model 5,000-revision incremental index matches full rebuild 100% and commits single toggle in < 8ms', () => {
  const doc = newDocument();
  const base = baseView();
  let ts = 1_700_000_000_000;

  // Seed categories + 50 active tasks, then evolve history to 5,000+ revisions.
  writeRevision(doc, 'projects', 'p-work', { id: 'p-work', name: 'Work', color: '#397fe5' }, { now: ++ts });
  writeRevision(doc, 'tags', 't-urgent', { id: 't-urgent', name: 'Urgent', color: '#ae65d6' }, { now: ++ts });

  const taskCount = 50;
  for (let i = 0; i < taskCount; i++) {
    const id = `task-${i}`;
    writeRevision(doc, 'task', id, {
      id,
      kind: 'one_off',
      title: `Task ${i}`,
      detail: '',
      time: null,
      completed: false,
      createdAt: i + 1,
      scheduledDate: '2026-10-20',
      projectId: i % 2 === 0 ? 'p-work' : null,
      tagIds: i % 3 === 0 ? ['t-urgent'] : [],
    }, { now: ++ts });
    writeRevision(doc, 'order', id, { position: i }, { now: ++ts });
  }

  // Append historical edits until >= 5,000 revisions exist.
  let round = 0;
  while (doc.revisions.length < 5000) {
    const id = `task-${round % taskCount}`;
    writeRevision(doc, 'task', id, {
      id,
      kind: 'one_off',
      title: `Task ${round % taskCount} rev ${round}`,
      detail: '',
      time: null,
      completed: round % 2 === 1,
      createdAt: (round % taskCount) + 1,
      scheduledDate: '2026-10-20',
      projectId: (round % taskCount) % 2 === 0 ? 'p-work' : null,
      tagIds: (round % taskCount) % 3 === 0 ? ['t-urgent'] : [],
    }, { now: ++ts });
    round++;
  }
  assert.ok(doc.revisions.length >= 5000);

  // Warm the incremental index and project view.
  const viewBefore = projectView(doc, base, '2026-10-20');
  const viewAfter = structuredClone(viewBefore);
  viewAfter.itemsByDay.today[0].completed = !viewAfter.itemsByDay.today[0].completed;

  // Benchmark 10 single-task toggle commits on a 5,000+ revision history.
  let curBefore = viewBefore;
  let curAfter = viewAfter;
  const durations = [];
  for (let i = 0; i < 10; i++) {
    const t0 = performance.now();
    commitView(doc, curBefore, curAfter);
    const entities = currentEntities(doc);
    const dt = performance.now() - t0;
    durations.push(dt);
    assert.ok(entities.size > 0);
    curBefore = curAfter;
    curAfter = structuredClone(curBefore);
    curAfter.itemsByDay.today[0].completed = !curAfter.itemsByDay.today[0].completed;
  }

  const avgMs = durations.reduce((a, b) => a + b, 0) / durations.length;
  const medianMs = [...durations].sort((a, b) => a - b)[Math.floor(durations.length / 2)];
  console.log(`[bench] 5000+ rev (${doc.revisions.length}) toggle+commit: avg=${avgMs.toFixed(3)}ms median=${medianMs.toFixed(3)}ms`);
  assert.ok(medianMs < 8, `expected single toggle commit < 8ms, got median=${medianMs.toFixed(3)}ms`);

  // Verify 100% parity between incrementally cached index and fresh full rebuild on a clone.
  const freshClone = structuredClone(doc);
  assert.equal(serializeMap(categoryAliases(doc)), serializeMap(categoryAliases(freshClone)));
  assert.equal(serializeMap(entityHeads(doc)), serializeMap(entityHeads(freshClone)));
  assert.equal(serializeMap(currentEntities(doc)), serializeMap(currentEntities(freshClone)));
  assert.equal(conflicts(doc).length, conflicts(freshClone).length);
});

test('incremental index handles out-of-order parent arrival and category alias merges identically to full rebuild', () => {
  const src = newDocument();
  const r1 = writeRevision(src, 'task', 't1', {
    id: 't1', kind: 'one_off', title: 'v1', detail: '', time: null,
    completed: false, createdAt: 1, scheduledDate: '2026-10-20', projectId: null, tagIds: [],
  }, { now: 100 });
  const r2 = writeRevision(src, 'task', 't1', {
    id: 't1', kind: 'one_off', title: 'v2', detail: '', time: null,
    completed: true, createdAt: 1, scheduledDate: '2026-10-20', projectId: null, tagIds: [],
  }, { now: 200 });

  const dst = newDocument();
  // Arrive child before parent
  mergeRevisions(dst, [r2]);
  assert.equal(currentEntities(dst).size, 0);
  // Arrive parent -> unblocks child incrementally
  mergeRevisions(dst, [r1]);
  assert.equal(currentEntities(dst).get('task:t1')?.payload.title, 'v2');

  // Alias merge triggers full index rebuild seamlessly
  writeRevision(dst, 'projects', 'p2', { id: 'p2', name: 'Design', color: '#111111' }, { now: 300 });
  const peer = newDocument();
  writeRevision(peer, 'projects', 'p1', { id: 'p1', name: 'design', color: '#222222' }, { now: 400 });
  mergeRevisions(dst, peer.revisions);

  const fresh = structuredClone(dst);
  assert.equal(serializeMap(categoryAliases(dst)), serializeMap(categoryAliases(fresh)));
  assert.equal(serializeMap(entityHeads(dst)), serializeMap(entityHeads(fresh)));
  assert.equal(serializeMap(currentEntities(dst)), serializeMap(currentEntities(fresh)));
});
