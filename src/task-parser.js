/* Pure date/time and natural-language quick input parsing. */
import { DEFAULT_TIME_ZONE } from './shared.js';
import { shiftDate } from './sync-model.js';

const pad = (n) => String(n).padStart(2, '0');

export function formatDateLabel(todayIso, offset) {
  const [, month, day] = shiftDate(todayIso, offset).split('-').map(Number);
  return `${month}月${day}日`;
}

export function nowHHMM(timeZone = DEFAULT_TIME_ZONE, now = new Date()) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timeZone || DEFAULT_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
}

/* Parse reminder time like "15:00", "下午3点半", "晚上8点30", "中午1点", "9点"
 * while ignoring ports/colons inside URLs or invalid timestamps. */
export function parseTime(text) {
  const raw = String(text ?? '');
  // Mask URLs with equal-length spaces so port numbers like http://127.0.0.1:8080 are never parsed as times.
  const masked = raw.replace(/https?:\/\/\S+/g, (url) => ' '.repeat(url.length));

  const colonMatch = masked.match(/(?<![\d:])(\d{1,2}):(\d{2})(?![\d:])/);
  if (colonMatch) {
    const h = Number(colonMatch[1]);
    const mm = Number(colonMatch[2]);
    if (h >= 0 && h <= 23 && mm >= 0 && mm <= 59) {
      return {
        time: `${pad(h)}:${pad(mm)}`,
        match: raw.slice(colonMatch.index, colonMatch.index + colonMatch[0].length),
      };
    }
  }

  const cnMatch = masked.match(/(上午|早上|凌晨|下午|晚上|中午)?\s*(\d{1,2})\s*点(?:\s*(半|\d{1,2})(?:\s*分)?)?/);
  if (cnMatch && (cnMatch[1] || cnMatch[3] !== undefined || /点/.test(cnMatch[0]))) {
    let h = Number(cnMatch[2]);
    let mm = 0;
    if (cnMatch[3] === '半') mm = 30;
    else if (cnMatch[3]) mm = Number(cnMatch[3]);
    if (h > 23 || mm > 59) return null;

    const period = cnMatch[1];
    if ((period === '下午' || period === '晚上') && h < 12) h += 12;
    else if (period === '中午' && h >= 1 && h <= 6) h += 12;
    else if ((period === '凌晨' || period === '早上' || period === '上午') && h === 12) h = 0;

    if (h > 23) return null;
    return {
      time: `${pad(h)}:${pad(mm)}`,
      match: raw.slice(cnMatch.index, cnMatch.index + cnMatch[0].length),
    };
  }

  return null;
}

/* Parse optional leading day keyword (今天/今日/明天/后天) and reminder time. */
export function parseQuickInput(text, defaultDay) {
  let title = String(text ?? '').trim();
  let day = defaultDay;
  if (/^(今天|今日)/.test(title)) {
    day = 'today';
    title = title.replace(/^(今天|今日)\s*/, '');
  } else if (/^明天/.test(title)) {
    day = 'tomorrow';
    title = title.replace(/^明天\s*/, '');
  } else if (/^后天/.test(title)) {
    day = 'dayAfterTomorrow';
    title = title.replace(/^后天\s*/, '');
  }

  let time = null;
  const parsedTime = parseTime(title);
  if (parsedTime) {
    time = parsedTime.time;
    title = title.replace(parsedTime.match, ' ').replace(/\s+/g, ' ').trim();
  }
  return { day, time, title: title.trim() };
}
