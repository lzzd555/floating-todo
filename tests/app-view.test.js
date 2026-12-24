import test from 'node:test';
import assert from 'node:assert/strict';
import { createDefaultState, addTask, toggleTask } from '../src/domain/task-actions.js';
import { buildPanelHtml, formatHeaderSummary } from '../src/ui/app-view.js';

function createStubClassificationUI({ hasFilters = false, predicate = () => true } = {}) {
  return {
    filtered: predicate,
    hasFilters: () => hasFilters,
    filterBar: () => '',
    rowStyle: () => '',
    rowMetadata: () => '',
  };
}

function extractHeaderSubtitle(html) {
  const match = html.match(/<div class="titles"><h1>悬浮待办<\/h1><p>([^<]*)<\/p><\/div>/);
  return match ? match[1] : null;
}

test('formatHeaderSummary covers today, non-today, empty, all-completed, and filtered branches', () => {
  assert.equal(formatHeaderSummary({ day: 'today', total: 3, incomplete: 3 }), '今天 3 项');
  assert.equal(formatHeaderSummary({ day: 'today', total: 2, incomplete: 0 }), '今天已全部完成');
  assert.equal(formatHeaderSummary({ day: 'today', total: 0, incomplete: 0 }), '今天暂无待办');

  assert.equal(formatHeaderSummary({ day: 'tomorrow', total: 2, incomplete: 1 }), '明天 1 项');
  assert.equal(formatHeaderSummary({ day: 'tomorrow', total: 1, incomplete: 0 }), '明天已全部完成');
  assert.equal(formatHeaderSummary({ day: 'tomorrow', total: 0, incomplete: 0 }), '明天暂无待办');

  assert.equal(formatHeaderSummary({ day: 'dayAfterTomorrow', total: 1, incomplete: 1 }), '后天 1 项');
  assert.equal(formatHeaderSummary({ day: 'dayAfterTomorrow', total: 1, incomplete: 0 }), '后天已全部完成');
  assert.equal(formatHeaderSummary({ day: 'dayAfterTomorrow', total: 0, incomplete: 0 }), '后天暂无待办');

  assert.equal(
    formatHeaderSummary({ day: 'today', total: 4, incomplete: 3, hasFilters: true, visibleTotal: 2, visibleIncomplete: 2 }),
    '今天筛选 2 项',
  );
  assert.equal(
    formatHeaderSummary({ day: 'tomorrow', total: 3, incomplete: 1, hasFilters: true, visibleTotal: 1, visibleIncomplete: 0 }),
    '明天筛选已全部完成',
  );
  assert.equal(
    formatHeaderSummary({ day: 'today', total: 2, incomplete: 2, hasFilters: true, visibleTotal: 0, visibleIncomplete: 0 }),
    '今天无匹配待办',
  );
  assert.equal(
    formatHeaderSummary({ day: 'dayAfterTomorrow', total: 0, incomplete: 0, hasFilters: true, visibleTotal: 0, visibleIncomplete: 0 }),
    '后天无匹配待办',
  );
});

test('buildPanelHtml always renders a non-empty header summary across day and filter states', () => {
  const state = createDefaultState({ today: '2026-12-24' });
  const baseArgs = {
    state,
    today: '2026-12-24',
    compact: false,
    isMobile: false,
    draft: '',
    composerEditId: null,
    recurDraft: '',
    recurringComposerOpen: false,
  };

  assert.equal(
    extractHeaderSubtitle(buildPanelHtml({ ...baseArgs, classificationUI: createStubClassificationUI() })),
    '今天暂无待办',
  );

  const task = addTask(state, { title: '整理发布清单', day: 'today', id: 't1' });
  assert.equal(
    extractHeaderSubtitle(buildPanelHtml({ ...baseArgs, classificationUI: createStubClassificationUI() })),
    '今天 1 项',
  );

  state.selectedDay = 'tomorrow';
  assert.equal(
    extractHeaderSubtitle(buildPanelHtml({ ...baseArgs, classificationUI: createStubClassificationUI() })),
    '明天暂无待办',
  );

  state.selectedDay = 'dayAfterTomorrow';
  assert.equal(
    extractHeaderSubtitle(buildPanelHtml({ ...baseArgs, classificationUI: createStubClassificationUI() })),
    '后天暂无待办',
  );

  state.selectedDay = 'today';
  assert.equal(
    extractHeaderSubtitle(
      buildPanelHtml({
        ...baseArgs,
        classificationUI: createStubClassificationUI({ hasFilters: true, predicate: () => false }),
      }),
    ),
    '今天无匹配待办',
  );

  toggleTask(state, task.id, 'today');
  assert.equal(
    extractHeaderSubtitle(buildPanelHtml({ ...baseArgs, classificationUI: createStubClassificationUI() })),
    '今天已全部完成',
  );
  assert.equal(
    extractHeaderSubtitle(
      buildPanelHtml({
        ...baseArgs,
        classificationUI: createStubClassificationUI({ hasFilters: true, predicate: () => true }),
      }),
    ),
    '今天筛选已全部完成',
  );
});
