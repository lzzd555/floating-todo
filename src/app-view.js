/* Pure HTML view builders for full panel, compact panel, floating mini/quick/tasks bar,
 * plus task completion confetti animation. */
import { DAY_KEYS, DAY_TITLE, ICONS, esc, linkify } from './shared.js';
import { formatDateLabel } from './task-parser.js';
import { dayItems, incompleteCount } from './task-actions.js';
import { recentTasks } from './todo-order.js';

const CONFETTI_COLORS = ['#007aff', '#28cd41', '#ff9500', '#ff3b30', '#af52de'];

export function buildRowHtml(it, day, kind, { compact, classificationUI }) {
  const safeId = esc(it.id);
  const safeDay = esc(day);
  const badge = kind === 'recurring' && compact ? `<span class="badge">${ICONS.repeat}</span>` : '';
  const detail = !compact && it.detail ? `<div class="detail">${linkify(it.detail)}</div>` : '';
  let actions = '';
  if (!compact) {
    if (kind === 'recurring') {
      actions = `<div class="actions">
        <button type="button" class="icon-btn sm" data-class-ui="task" data-task="${safeId}" title="项目与标签">#</button>
        <button type="button" class="icon-btn sm" data-act="unpin" data-id="${safeId}" title="取消每天">${ICONS.pinOff}</button>
        <button type="button" class="icon-btn sm" data-act="rdel" data-id="${safeId}" title="删除">${ICONS.trash}</button>
      </div>`;
    } else {
      actions = `<div class="actions">
        <button type="button" class="icon-btn sm" data-act="menu" data-id="${safeId}" data-day="${safeDay}" title="更多">${ICONS.dots}</button>
        <button type="button" class="icon-btn sm" data-act="del" data-id="${safeId}" data-day="${safeDay}" title="删除">${ICONS.trash}</button>
      </div>`;
    }
  }
  const editAct = kind === 'recurring' ? 'redit' : 'edit';
  const timeChip = it.time ? `<span class="time-chip">${ICONS.clock}${esc(it.time)}</span>` : '';
  const streakChip =
    kind === 'recurring' && it.streak > 0
      ? `<span class="streak-chip" title="已连续 ${it.streak} 天">🔥${it.streak}</span>`
      : '';
  const meta = classificationUI.rowMetadata(it, compact);
  return `<div class="row ${it.completed ? 'done' : ''}" data-row="${safeId}" data-kind="${kind}" data-day="${safeDay}"${classificationUI.rowStyle(it)}>
    <div class="check ${it.completed ? 'on' : ''}" data-act="${kind === 'recurring' ? 'rtoggle' : 'toggle'}" data-id="${safeId}" data-day="${safeDay}">${it.completed ? ICONS.check : ''}</div>
    <div class="body" data-act="${editAct}" data-id="${safeId}" data-day="${safeDay}">
      <div class="title">${esc(it.title)}${timeChip}${streakChip}</div>
      ${compact ? '' : meta}
      ${detail}
    </div>
    ${compact ? meta : ''}${badge}${actions}
    <button type="button" class="drag-handle" title="拖拽排序（Alt + ↑ / ↓）" aria-label="拖拽排序：${esc(it.title)}" aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown">${ICONS.grip}</button>
  </div>`;
}

export function buildFloatingHtml({ state, mode, quickDraft, quickDay, quickError, quickMessage }) {
  const count = incompleteCount(state);
  const capturing = mode === 'quick';
  const preview = ['stack', 'tasks'].includes(mode);
  const expanded = mode === 'tasks';
  const recent = recentTasks(state.itemsByDay);
  return `<div class="mini-bar" aria-label="悬浮待办栏">
    <span class="mini-grip" title="拖动悬浮栏" aria-hidden="true">${ICONS.grip}</span>
    <button type="button" class="mini-count ${count === 0 ? 'zero' : ''}" data-act="expand" title="展开待办面板" aria-label="${DAY_TITLE[state.selectedDay]} ${count} 件待办，展开完整面板"><span>${DAY_TITLE[state.selectedDay]}</span><strong>${count > 99 ? '99+' : count}</strong></button>
    <span class="mini-divider" aria-hidden="true"></span>
    <button type="button" class="mini-add" data-act="quick-toggle" title="快速新增待办" aria-label="快速新增待办" aria-expanded="${capturing}">${ICONS.plus}</button>
    <button type="button" class="mini-peek" data-act="peek" title="${preview ? expanded ? '收起最近任务' : '展开三个任务' : '查看最近任务'}" aria-label="${preview ? expanded ? '收起最近任务' : '展开三个任务' : '查看最近任务'}" aria-expanded="${preview}">${ICONS.chevron}</button>
    <span class="sr-only" role="status">${esc(quickMessage)}</span>
  </div>${capturing ? `<section class="quick-capture" aria-label="快速新增待办">
    <div class="quick-heading"><span>记下一件事</span><button type="button" class="icon-btn sm" data-act="quick-close" aria-label="收起输入框" title="收起并保留草稿">${ICONS.x}</button></div>
    <div class="composer quick-composer"><input id="quick-input" placeholder="接下来要做什么？" value="${esc(quickDraft)}" /></div>
    <div class="quick-error" role="alert" ${quickError ? '' : 'hidden'}>${esc(quickError)}</div>
    <div class="quick-footer"><select id="quick-day" aria-label="新待办的日期">${DAY_KEYS.map((day) => `<option value="${day}" ${day === quickDay ? 'selected' : ''}>${DAY_TITLE[day]}</option>`).join('')}</select><span>Enter 添加</span><button type="button" class="send" data-act="quick-submit" aria-label="保存待办" ${quickDraft.trim() ? '' : 'disabled'}>${ICONS.arrowUp}</button></div>
  </section>` : preview ? `<section class="mini-tasks ${expanded ? 'expanded' : 'stacked'}" aria-label="最近三个任务">
    ${recent.length ? recent.map((item, index) => `<article class="mini-task" style="--stack-index:${index}" ${!expanded && index > 0 ? 'aria-hidden="true" inert' : ''}>
      <button type="button" class="check mini-complete" data-act="mini-complete" data-id="${esc(item.id)}" data-day="${item.day}" aria-label="完成：${esc(item.title)}" title="完成任务">${ICONS.check}</button>
      ${expanded ? '<div class="mini-task-body">' : '<button type="button" class="mini-task-body" data-act="peek" aria-label="展开最近任务">'}<strong>${esc(item.title)}</strong><span>${DAY_TITLE[item.day]}${item.time ? ' · ' + esc(item.time) : ''}${item.detail ? ' · ' + esc(item.detail) : ''}</span>${expanded ? '</div>' : '</button>'}
    </article>`).join('') : '<div class="mini-empty" role="status">今明后三天暂无待办</div>'}
  </section>` : ''}`;
}

export function buildPanelHtml({
  state,
  today,
  compact,
  isMobile,
  classificationUI,
  draft,
  composerEditId,
  recurDraft,
  recurringComposerOpen,
}) {
  const day = compact ? 'today' : state.selectedDay;
  const recurring = state.recurringItems.filter(classificationUI.filtered);
  const showRecurring = day === 'today' && (recurring.length > 0 || recurringComposerOpen);
  const cnt = incompleteCount(state);
  let html = '';

  if (!compact) {
    const sub = cnt === 0 ? '这一页已经清空' : `${DAY_TITLE[state.selectedDay]}还有 ${cnt} 件事`;
    html += `<div class="header">
      <div class="titles"><h1>悬浮待办</h1><p>${sub}</p></div>
      <div class="spacer"></div>
      ${isMobile ? '' : `<button type="button" class="count-pill ${cnt === 0 ? 'zero' : ''}" data-act="collapse" title="收起为悬浮栏" aria-label="${cnt} 件待办，收起为悬浮栏">${cnt > 99 ? '99+' : cnt}</button>`}
      <button type="button" class="icon-btn" data-act="settings" title="设置">${ICONS.gear}</button>
    </div>`;

    html += '<div class="day-picker">';
    DAY_KEYS.forEach((d, i) => {
      html += `<div class="day-seg ${state.selectedDay === d ? 'sel' : ''}" data-act="day" data-day="${d}">
        <span class="t">${DAY_TITLE[d]}</span><span class="d">${formatDateLabel(today, i)}</span>
      </div>`;
    });
    html += '</div>';
    html += classificationUI.filterBar();
  } else {
    html += `<div class="compact-topbar">
      ${classificationUI.filterBar()}
      <button type="button" class="icon-btn sm expand-btn" data-act="expand" title="放大">${ICONS.expand}</button>
    </div>`;
  }

  if (showRecurring) {
    html += `<div class="recurring"><div class="head">
      <span class="ic">${ICONS.repeat}</span><span>每天</span><div class="spacer"></div>`;
    if (!compact) {
      html += `<button type="button" class="icon-btn sm" data-act="raddtoggle" title="添加每天常驻待办">${ICONS.plus}</button>`;
    }
    html += '</div>';
    recurring.forEach((it) => { html += buildRowHtml(it, 'today', 'recurring', { compact, classificationUI }); });
    if (!compact && recurringComposerOpen) {
      html += `<div class="composer sm"><span class="ic">${ICONS.repeat}</span>
        <input id="recur-input" placeholder="添加每天常驻待办" value="${esc(recurDraft)}"/>
        <button type="button" class="send" data-act="raddsubmit">${ICONS.arrowUp}</button></div>`;
    }
    html += '</div>';
  }

  const list = dayItems(state, day).filter(classificationUI.filtered);
  if (list.length === 0) {
    const a = classificationUI.hasFilters()
      ? '没有符合条件的任务'
      : showRecurring
        ? `${DAY_TITLE[day]}没有临时待办`
        : `${DAY_TITLE[day]}还没有待办`;
    const b = classificationUI.hasFilters()
      ? '<button type="button" class="link-btn" data-class-ui="clear">清除筛选</button>'
      : showRecurring
        ? '上方是每天常驻的事'
        : '写下一件真正要推进的事';
    html += `<div class="empty"><div class="ic">${ICONS.note}</div><div class="a">${a}</div><div class="b">${b}</div></div>`;
  } else {
    html += '<div class="list">';
    list.forEach((it) => { html += buildRowHtml(it, day, 'normal', { compact, classificationUI }); });
    html += '</div>';
  }

  if (!compact) {
    const visibleCompleted = list.filter((it) => it.completed).length;
    if (visibleCompleted > 0) {
      html += `<div class="clear-bar"><button type="button" data-act="clear" data-day="${day}">${ICONS.trash}<span>清除已完成（${visibleCompleted}）</span></button></div>`;
    }
    html += `<div class="composer main-composer">
      <span class="ic">${composerEditId ? ICONS.pencil : ICONS.plus}</span>
      <input id="main-input" placeholder="${composerEditId ? '编辑待办标题' : '添加' + DAY_TITLE[state.selectedDay] + '待办'}" value="${esc(draft)}"/>
      ${composerEditId ? `<button type="button" class="icon-btn sm" data-act="canceledit">${ICONS.x}</button>` : ''}
      <button type="button" class="send ${draft.trim() ? '' : 'off'}" data-act="submit">${ICONS.arrowUp}</button>
    </div>`;

    if (state.settings.memoEnabled) {
      html += `<div class="memo${state.memo.expanded ? ' expanded' : ''}"><div class="head" data-act="memotoggle">
        <span class="ic">${ICONS.note}</span><span>全局备忘录</span><div class="spacer"></div>
        <span class="memo-chev">${ICONS.chevron}</span></div>`;
      if (state.memo.expanded) {
        html += `<textarea id="memo-input" placeholder="记录临时想法、链接、会议号">${esc(state.memo.text)}</textarea>`;
      }
      html += '</div>';
    }
  }

  return html;
}

export function celebrate(anchorEl) {
  const r = anchorEl.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  for (let i = 0; i < 14; i++) {
    const p = document.createElement('div');
    p.className = 'confetti';
    p.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    p.style.left = `${cx}px`;
    p.style.top = `${cy}px`;
    const ang = (Math.PI * 2 * i) / 14 + Math.random() * 0.6;
    const dist = 26 + Math.random() * 30;
    p.style.setProperty('--dx', `${Math.cos(ang) * dist}px`);
    p.style.setProperty('--dy', `${Math.sin(ang) * dist - 18}px`);
    document.body.appendChild(p);
    setTimeout(() => p.remove(), 700);
  }
}
