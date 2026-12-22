import test from 'node:test';
import assert from 'node:assert/strict';
import { parseTime, parseQuickInput, formatDateLabel } from '../src/domain/task-parser.js';
import { esc, linkify, hexToRgb, rgbToHex } from '../src/shared.js';

test('parseTime parses 24h and Chinese expressions accurately', () => {
  assert.deepEqual(parseTime('15:00 开会'), { time: '15:00', match: '15:00' });
  assert.deepEqual(parseTime('9:05 复盘'), { time: '09:05', match: '9:05' });
  assert.deepEqual(parseTime('00:00 跨天'), { time: '00:00', match: '00:00' });
  assert.deepEqual(parseTime('23:59 阅读'), { time: '23:59', match: '23:59' });
  assert.deepEqual(parseTime('下午3点半 提交'), { time: '15:30', match: '下午3点半' });
  assert.deepEqual(parseTime('晚上8点30分 运动'), { time: '20:30', match: '晚上8点30分' });
  assert.deepEqual(parseTime('中午1点 午休'), { time: '13:00', match: '中午1点' });
  assert.deepEqual(parseTime('中午12点 吃饭'), { time: '12:00', match: '中午12点' });
  assert.deepEqual(parseTime('中午11点半 订餐'), { time: '11:30', match: '中午11点半' });
  assert.deepEqual(parseTime('凌晨12点 备份'), { time: '00:00', match: '凌晨12点' });
  assert.deepEqual(parseTime('9点 晨会'), { time: '09:00', match: '9点' });
});

test('parseTime ignores URL ports and out-of-range clock values', () => {
  assert.equal(parseTime('检查 http://127.0.0.1:8080/health'), null);
  assert.equal(parseTime('访问 https://example.com:1230/api'), null);
  assert.equal(parseTime('无效时间 25:00'), null);
  assert.equal(parseTime('无效分钟 12:99'), null);
  assert.equal(parseTime('时间戳 12:34:56'), null);
  assert.deepEqual(parseTime('查看 https://a.com:1230 15:30 开会'), { time: '15:30', match: '15:30' });
});

test('parseQuickInput extracts leading day keyword and reminder time', () => {
  assert.deepEqual(parseQuickInput('明天 15:30 提交方案', 'today'), {
    day: 'tomorrow',
    time: '15:30',
    title: '提交方案',
  });
  assert.deepEqual(parseQuickInput('后天 下午2点 复盘', 'today'), {
    day: 'dayAfterTomorrow',
    time: '14:00',
    title: '复盘',
  });
  assert.deepEqual(parseQuickInput('今日 写周报', 'tomorrow'), {
    day: 'today',
    time: null,
    title: '写周报',
  });
  assert.deepEqual(parseQuickInput('检查 http://127.0.0.1:1230 服务', 'tomorrow'), {
    day: 'tomorrow',
    time: null,
    title: '检查 http://127.0.0.1:1230 服务',
  });
});

test('formatDateLabel formats shifted month and day cleanly', () => {
  assert.equal(formatDateLabel('2026-10-31', 0), '10月31日');
  assert.equal(formatDateLabel('2026-10-31', 1), '11月1日');
});

test('linkify escapes HTML safely without corrupting quoted or parenthesized URLs', () => {
  assert.equal(esc(`<a "x"&'y'>`), '&lt;a &quot;x&quot;&amp;&#39;y&#39;&gt;');
  assert.equal(
    linkify('查看 "https://example.com/a?x=1&y=2"'),
    '查看 &quot;<a href="https://example.com/a?x=1&amp;y=2" data-link="https://example.com/a?x=1&amp;y=2" rel="noopener noreferrer">https://example.com/a?x=1&amp;y=2</a>&quot;',
  );
  assert.equal(
    linkify('参考 (https://example.com/foo).'),
    '参考 (<a href="https://example.com/foo" data-link="https://example.com/foo" rel="noopener noreferrer">https://example.com/foo</a>).',
  );
  assert.equal(
    linkify('维基 https://en.wikipedia.org/wiki/Foo_(bar)'),
    '维基 <a href="https://en.wikipedia.org/wiki/Foo_(bar)" data-link="https://en.wikipedia.org/wiki/Foo_(bar)" rel="noopener noreferrer">https://en.wikipedia.org/wiki/Foo_(bar)</a>',
  );
  assert.equal(
    linkify('<script>https://evil.test"onclick="x</script>'),
    '&lt;script&gt;<a href="https://evil.test" data-link="https://evil.test" rel="noopener noreferrer">https://evil.test</a>&quot;onclick=&quot;x&lt;/script&gt;',
  );
});

test('hexToRgb and rgbToHex convert safely and fall back on malformed inputs', () => {
  assert.equal(hexToRgb('#4a9b74'), '74, 155, 116');
  assert.equal(hexToRgb('#4a9b74', ','), '74,155,116');
  assert.equal(hexToRgb('bad'), null);
  assert.equal(rgbToHex('74, 155, 116'), '#4a9b74');
  assert.equal(rgbToHex('not-a-color', '#dceaff'), '#dceaff');
  assert.equal(rgbToHex('300, 0, 0', null), null);
});
